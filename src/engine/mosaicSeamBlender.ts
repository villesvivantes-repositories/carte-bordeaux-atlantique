import {
  TILE_PROJECTED_SPAN_M,
  projectLambertToScreenM,
} from '../shared/lambert93';
import type { MapOrientation } from '../shared/types';

export interface SeamBlendTileInput {
  key: string;
  tileId: string;
  centerE: number;
  centerN: number;
  imageUrl: string;
  isGemini: boolean;
  spanM?: number;
}

export interface BlendedMosaicCluster {
  id: string;
  dataUrl: string;
  /** Top-left position in meters relative to layout's (minX, minY) origin */
  leftM: number;
  topM: number;
  widthM: number;
  heightM: number;
  pixelWidth: number;
  pixelHeight: number;
  tileCount: number;
  hasOverlap: boolean;
  overlapM: number;
  modeLabel: string;
}

export interface BlendedMosaicResult {
  clusters: BlendedMosaicCluster[];
  hasAnyOverlap: boolean;
  maxOverlapM: number;
  totalTilesBlended: number;
  durationMs: number;
  cached?: boolean;
}

interface ProjectedTile {
  input: SeamBlendTileInput;
  sx: number;
  syDown: number;
  spanM: number;
  leftM: number;
  topM: number;
  rightM: number;
  bottomM: number;
}

interface LoadedClusterTile {
  proj: ProjectedTile;
  x0: number;
  y0: number;
  w: number;
  h: number;
  rgba: Uint8ClampedArray;
}

// Corner indices: 0 = TL, 1 = TR, 2 = BL, 3 = BR
interface CornerConstraint {
  tileA: number;
  cornerA: number;
  tileB: number;
  cornerB: number;
  /** Observed mean(B) - mean(A) for [R, G, B] */
  diffR: number;
  diffG: number;
  diffB: number;
  weight: number;
}

interface TouchingSeam {
  orientation: 'vertical' | 'horizontal';
  posPx: number;
  startPx: number;
  endPx: number;
}

export interface SeamBlendOptions {
  /** Unify open-ocean Atlantic water across tiles with continuous bathymetry & Ligne Claire swell (default true) */
  unifyOcean?: boolean;
  /** Skip persistent server cache lookup (default false) */
  bypassCache?: boolean;
  /** Override max cluster canvas dimension in px (default 4096) */
  maxCanvasPx?: number;
  /** Override desired pixel density in px/m (up to 4.0 = native 0.25 m/px HD detail!) */
  desiredPxPerM?: number;
  /** Align output cluster coordinates (leftM, topM) to an existing parent layout origin */
  referenceOrigin?: {
    originE: number;
    originN: number;
    globalMinXM: number;
    globalMinYM: number;
  };
}

const MOSAIC_CACHE_ALGO_VERSION = 'v9_clean_coverage';
const MEMORY_MOSAIC_CACHE = new Map<string, BlendedMosaicResult>();
const MAX_MEMORY_MOSAIC_ENTRIES = 8;
const HD_VIEWPORT_CACHE = new Map<string, BlendedMosaicResult>();
const MAX_HD_VIEWPORT_ENTRIES = 10;
const TILE_IMAGE_CACHE = new Map<string, HTMLImageElement>();
const MAX_TILE_IMAGE_CACHE = 180;

function getCachedTileImage(src: string): HTMLImageElement | null {
  const hit = TILE_IMAGE_CACHE.get(src);
  if (!hit) return null;
  TILE_IMAGE_CACHE.delete(src);
  TILE_IMAGE_CACHE.set(src, hit);
  return hit;
}

function putCachedTileImage(src: string, img: HTMLImageElement) {
  if (src.startsWith('data:')) return;
  if (TILE_IMAGE_CACHE.has(src)) TILE_IMAGE_CACHE.delete(src);
  TILE_IMAGE_CACHE.set(src, img);
  while (TILE_IMAGE_CACHE.size > MAX_TILE_IMAGE_CACHE) {
    const oldest = TILE_IMAGE_CACHE.keys().next().value;
    if (oldest) TILE_IMAGE_CACHE.delete(oldest);
    else break;
  }
}

/** Reject radiometric equalization across strong hue-class boundaries (prevents green land/error tiles from tinting blue Bassin water green!) */
function isRadiometricPairCompatible(
  a: [number, number, number, number],
  b: [number, number, number, number],
): boolean {
  if (a[3] <= 0 || b[3] <= 0) return false;
  const aBG = a[2] - a[1];
  const bBG = b[2] - b[1];
  const aRB = a[0] - a[2];
  const bRB = b[0] - b[2];
  // Hue divergence check (blue water vs green grass/forest has |d(B-G)| > 20 and |d(R-B)| > 28)
  if (Math.abs(bBG - aBG) > 16 || Math.abs(bRB - aRB) > 22) return false;
  // Also skip extreme brightness jumps (> 55 luma) caused by anomalous tiles
  const lumA = 0.299 * a[0] + 0.587 * a[1] + 0.114 * a[2];
  const lumB = 0.299 * b[0] + 0.587 * b[1] + 0.114 * b[2];
  if (Math.abs(lumB - lumA) > 48) return false;
  return true;
}

function putMemoryMosaicCache(fp: string, result: BlendedMosaicResult) {
  if (MEMORY_MOSAIC_CACHE.has(fp)) {
    MEMORY_MOSAIC_CACHE.delete(fp);
  }
  MEMORY_MOSAIC_CACHE.set(fp, result);
  while (MEMORY_MOSAIC_CACHE.size > MAX_MEMORY_MOSAIC_ENTRIES) {
    const oldest = MEMORY_MOSAIC_CACHE.keys().next().value;
    if (oldest) MEMORY_MOSAIC_CACHE.delete(oldest);
    else break;
  }
}

function computeMosaicFingerprint(
  tiles: SeamBlendTileInput[],
  view: MapOrientation,
  unifyOcean: boolean,
): string {
  // Deterministic 64-bit FNV-1a (two 32-bit halves) over sorted tile coordinates + image URLs
  const sorted = [...tiles].sort(
    (a, b) =>
      a.tileId.localeCompare(b.tileId) ||
      a.centerE - b.centerE ||
      a.centerN - b.centerN ||
      a.imageUrl.localeCompare(b.imageUrl),
  );
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const feed = (str: string) => {
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  };
  feed(`${MOSAIC_CACHE_ALGO_VERSION}|${view}|${unifyOcean ? '1' : '0'}|${sorted.length}`);
  for (const t of sorted) {
    feed(`|${t.tileId}:${t.centerE}:${t.centerN}:${t.spanM ?? TILE_PROJECTED_SPAN_M}:${t.imageUrl}`);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${MOSAIC_CACHE_ALGO_VERSION}_${view}_${sorted.length}t_${hex1}${hex2}`;
}

function canvasToTransparentDataUrl(canvas: HTMLCanvasElement, pixelArea: number): string {
  if (pixelArea <= 2_400_000) {
    return canvas.toDataURL('image/png');
  }
  // WebP preserves 100% alpha transparency (ZERO pitch-black boxes around non-rectangular clusters!)
  // while staying compact & crisp for 500+ tile mosaics
  const webp = canvas.toDataURL('image/webp', 0.93);
  if (webp.startsWith('data:image/webp')) return webp;
  return canvas.toDataURL('image/png');
}

const MAX_CLUSTER_CANVAS_PX = 4096;

async function loadImageCorsWithRetry(
  src: string,
  retries = 2,
): Promise<HTMLImageElement | null> {
  const cached = getCachedTileImage(src);
  if (cached && cached.complete && cached.naturalWidth > 0) {
    return cached;
  }
  for (let attempt = 0; attempt <= retries; attempt++) {
    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      el.onload = () => resolve(el);
      el.onerror = () => resolve(null);
      el.src = attempt === 0 ? src : `${src}${src.includes('?') ? '&' : '?'}r=${attempt}`;
    });
    if (img) {
      putCachedTileImage(src, img);
      return img;
    }
    if (attempt < retries) {
      await new Promise((r) => setTimeout(r, 120 * (attempt + 1)));
    }
  }
  return null;
}

/** Loads hundreds of mosaic tiles reliably without saturating browser/proxy HTTP connections (prevents black holes!) */
async function loadImagesBatched(
  urls: string[],
  concurrency = 16,
  signal?: AbortSignal,
): Promise<Array<HTMLImageElement | null>> {
  const results: Array<HTMLImageElement | null> = new Array(urls.length).fill(null);
  let cursor = 0;
  const worker = async () => {
    while (cursor < urls.length) {
      if (signal?.aborted) return;
      const idx = cursor++;
      results[idx] = await loadImageCorsWithRetry(urls[idx], 2);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, urls.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Computes robust trimmed mean RGB (rejects darkest 10% ink outlines & brightest 10% white highlights)
 * over a rectangular sub-region of a tile's RGBA buffer.
 */
function sampleRegionMeanRGB(
  rgba: Uint8ClampedArray,
  tileW: number,
  tileH: number,
  rx0: number,
  ry0: number,
  rx1: number,
  ry1: number,
): [number, number, number, number] {
  const xStart = Math.max(0, Math.min(tileW - 1, Math.floor(rx0)));
  const xEnd = Math.max(xStart + 1, Math.min(tileW, Math.ceil(rx1)));
  const yStart = Math.max(0, Math.min(tileH - 1, Math.floor(ry0)));
  const yEnd = Math.max(yStart + 1, Math.min(tileH, Math.ceil(ry1)));

  const area = (xEnd - xStart) * (yEnd - yStart);
  const stride = area > 4000 ? 2 : 1;

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (let y = yStart; y < yEnd; y += stride) {
    let idx = (y * tileW + xStart) * 4;
    const step = stride * 4;
    for (let x = xStart; x < xEnd; x += stride) {
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const a = rgba[idx + 3];
      idx += step;
      if (a < 200) continue;
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      // Ignore pure charcoal ink outlines (< 38) and pure specular highlights (> 246)
      if (luma < 38 || luma > 246) continue;
      sumR += r;
      sumG += g;
      sumB += b;
      count++;
    }
  }

  if (count < 8) {
    // Fallback without luma rejection for very dark/bright tiles
    sumR = 0;
    sumG = 0;
    sumB = 0;
    count = 0;
    for (let y = yStart; y < yEnd; y += stride) {
      let idx = (y * tileW + xStart) * 4;
      const step = stride * 4;
      for (let x = xStart; x < xEnd; x += stride) {
        if (rgba[idx + 3] >= 200) {
          sumR += rgba[idx];
          sumG += rgba[idx + 1];
          sumB += rgba[idx + 2];
          count++;
        }
        idx += step;
      }
    }
  }

  if (count === 0) return [128, 128, 128, 0];
  return [sumR / count, sumG / count, sumB / count, count];
}

/**
 * Fast O(W*H) separable 2-pass box blur (approximates Gaussian cleanly) for a single channel Float32Array.
 */
function separableBoxBlur(
  src: Float32Array,
  dst: Float32Array,
  tmp: Float32Array,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(1, Math.min(radius, Math.floor(Math.min(w, h) / 3)));
  const invWindow = 1 / (2 * r + 1);

  const boxH = (input: Float32Array, output: Float32Array) => {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let acc = input[row] * (r + 1);
      for (let x = 1; x <= r; x++) {
        acc += input[row + Math.min(w - 1, x)];
      }
      for (let x = 0; x < w; x++) {
        output[row + x] = acc * invWindow;
        const nextX = x + r + 1;
        const prevX = x - r;
        acc += input[row + (nextX < w ? nextX : w - 1)];
        acc -= input[row + (prevX >= 0 ? prevX : 0)];
      }
    }
  };

  const boxV = (input: Float32Array, output: Float32Array) => {
    for (let x = 0; x < w; x++) {
      let acc = input[x] * (r + 1);
      for (let y = 1; y <= r; y++) {
        acc += input[Math.min(h - 1, y) * w + x];
      }
      for (let y = 0; y < h; y++) {
        output[y * w + x] = acc * invWindow;
        const nextY = y + r + 1;
        const prevY = y - r;
        acc += input[(nextY < h ? nextY : h - 1) * w + x];
        acc -= input[(prevY >= 0 ? prevY : 0) * w + x];
      }
    }
  };

  // Two box passes = triangular/quadratic kernel (visually indistinguishable from Gaussian)
  boxH(src, tmp);
  boxV(tmp, dst);
  boxH(dst, tmp);
  boxV(tmp, dst);
}

/**
 * Solves a global 4-corner bilinear radiometric equalization field across all tiles in a cluster.
 * - For Level 2 overlapping tiles: samples the EXACT SAME physical terrain pixels inside each shared overlap!
 * - For Level 1 edge-to-edge tiles: samples narrow strips on either side of each touching seam.
 * Anchored to zero global mean so the Bordeaux Style Master color balance never drifts.
 */
function solveFourCornerRadiometry(
  tiles: LoadedClusterTile[],
  constraints: CornerConstraint[],
): Float32Array {
  const n = tiles.length;
  // Layout: offsets[(tileIdx * 4 + cornerIdx) * 3 + channel]
  const offsets = new Float32Array(n * 4 * 3);
  if (n <= 1 || constraints.length === 0) return offsets;

  // STAGE 1: Global per-tile scalar RGB offset solved with fast Successive Over-Relaxation (SOR)
  // Converges globally across 20x20+ (300-tile) mosaics to eliminate macroscopic checkerboard patchwork!
  const tileEdges: Array<
    Array<{ other: number; diffR: number; diffG: number; diffB: number; weight: number }>
  > = Array.from({ length: n }, () => []);
  for (const c of constraints) {
    tileEdges[c.tileA].push({
      other: c.tileB,
      diffR: c.diffR,
      diffG: c.diffG,
      diffB: c.diffB,
      weight: c.weight,
    });
    tileEdges[c.tileB].push({
      other: c.tileA,
      diffR: -c.diffR,
      diffG: -c.diffG,
      diffB: -c.diffB,
      weight: c.weight,
    });
  }

  const tileOff = new Float32Array(n * 3);
  const TILE_ANCHOR = 0.008;
  const OMEGA_TILE = 1.45;
  for (let iter = 0; iter < 180; iter++) {
    for (let t = 0; t < n; t++) {
      const edges = tileEdges[t];
      if (edges.length === 0) continue;
      let numR = 0;
      let numG = 0;
      let numB = 0;
      let den = TILE_ANCHOR;
      for (let e = 0; e < edges.length; e++) {
        const edge = edges[e];
        const ob = edge.other * 3;
        numR += edge.weight * (tileOff[ob] + edge.diffR);
        numG += edge.weight * (tileOff[ob + 1] + edge.diffG);
        numB += edge.weight * (tileOff[ob + 2] + edge.diffB);
        den += edge.weight;
      }
      const b = t * 3;
      tileOff[b] += OMEGA_TILE * (numR / den - tileOff[b]);
      tileOff[b + 1] += OMEGA_TILE * (numG / den - tileOff[b + 1]);
      tileOff[b + 2] += OMEGA_TILE * (numB / den - tileOff[b + 2]);
    }
    if (iter % 15 === 14) {
      let mR = 0;
      let mG = 0;
      let mB = 0;
      for (let t = 0; t < n; t++) {
        mR += tileOff[t * 3];
        mG += tileOff[t * 3 + 1];
        mB += tileOff[t * 3 + 2];
      }
      mR /= n;
      mG /= n;
      mB /= n;
      for (let t = 0; t < n; t++) {
        tileOff[t * 3] = Math.max(-26, Math.min(26, tileOff[t * 3] - mR));
        tileOff[t * 3 + 1] = Math.max(-26, Math.min(26, tileOff[t * 3 + 1] - mG));
        tileOff[t * 3 + 2] = Math.max(-26, Math.min(26, tileOff[t * 3 + 2] - mB));
      }
    }
  }

  // Initialize all 4 corners of each tile with the globally converged Stage-1 tile offset
  for (let t = 0; t < n; t++) {
    const r = tileOff[t * 3];
    const g = tileOff[t * 3 + 1];
    const b = tileOff[t * 3 + 2];
    for (let c = 0; c < 4; c++) {
      const idx = (t * 4 + c) * 3;
      offsets[idx] = r;
      offsets[idx + 1] = g;
      offsets[idx + 2] = b;
    }
  }

  // STAGE 2: Fine 4-corner bilinear tilt equalization via Gauss-Seidel SOR
  const nodeCount = n * 4;
  const nodeEdges: Array<
    Array<{ otherNode: number; diffR: number; diffG: number; diffB: number; weight: number }>
  > = Array.from({ length: nodeCount }, () => []);

  for (const c of constraints) {
    const nodeA = c.tileA * 4 + c.cornerA;
    const nodeB = c.tileB * 4 + c.cornerB;
    nodeEdges[nodeA].push({
      otherNode: nodeB,
      diffR: c.diffR,
      diffG: c.diffG,
      diffB: c.diffB,
      weight: c.weight,
    });
    nodeEdges[nodeB].push({
      otherNode: nodeA,
      diffR: -c.diffR,
      diffG: -c.diffG,
      diffB: -c.diffB,
      weight: c.weight,
    });
  }

  const internalNeighbors: ReadonlyArray<ReadonlyArray<number>> = [
    [1, 2],
    [0, 3],
    [0, 3],
    [1, 2],
  ];

  const SMOOTH_W = 0.14;
  const ANCHOR_W = 0.01;
  const OMEGA_CORNER = 1.32;

  for (let iter = 0; iter < 90; iter++) {
    for (let t = 0; t < n; t++) {
      for (let c = 0; c < 4; c++) {
        const node = t * 4 + c;
        const base = node * 3;
        let numR = 0;
        let numG = 0;
        let numB = 0;
        let den = ANCHOR_W;

        const edges = nodeEdges[node];
        for (let e = 0; e < edges.length; e++) {
          const edge = edges[e];
          const ob = edge.otherNode * 3;
          numR += edge.weight * (offsets[ob] + edge.diffR);
          numG += edge.weight * (offsets[ob + 1] + edge.diffG);
          numB += edge.weight * (offsets[ob + 2] + edge.diffB);
          den += edge.weight;
        }

        const intr = internalNeighbors[c];
        for (let k = 0; k < intr.length; k++) {
          const ib = (t * 4 + intr[k]) * 3;
          numR += SMOOTH_W * offsets[ib];
          numG += SMOOTH_W * offsets[ib + 1];
          numB += SMOOTH_W * offsets[ib + 2];
          den += SMOOTH_W;
        }

        offsets[base] += OMEGA_CORNER * (numR / den - offsets[base]);
        offsets[base + 1] += OMEGA_CORNER * (numG / den - offsets[base + 1]);
        offsets[base + 2] += OMEGA_CORNER * (numB / den - offsets[base + 2]);
      }
    }

    if (iter % 15 === 14) {
      let meanR = 0;
      let meanG = 0;
      let meanB = 0;
      for (let node = 0; node < nodeCount; node++) {
        const b = node * 3;
        meanR += offsets[b];
        meanG += offsets[b + 1];
        meanB += offsets[b + 2];
      }
      meanR /= nodeCount;
      meanG /= nodeCount;
      meanB /= nodeCount;

      for (let node = 0; node < nodeCount; node++) {
        const b = node * 3;
        offsets[b] = Math.max(-30, Math.min(30, offsets[b] - meanR));
        offsets[b + 1] = Math.max(-30, Math.min(30, offsets[b + 1] - meanG));
        offsets[b + 2] = Math.max(-30, Math.min(30, offsets[b + 2] - meanB));
      }
    }
  }

  return offsets;
}

/**
 * Applies a subtle low-frequency-only cross-seam bridge across touching 0%-overlap seams
 * while keeping crisp high-frequency Ligne Claire ink lines 100% untouched.
 */
function applyLowFreqTouchSeamPolish(
  outRgba: Uint8ClampedArray,
  width: number,
  height: number,
  seams: TouchingSeam[],
  halfBandPx = 5,
): void {
  if (seams.length === 0) return;

  for (const seam of seams) {
    if (seam.orientation === 'vertical') {
      const sx = Math.round(seam.posPx);
      if (sx <= halfBandPx || sx >= width - halfBandPx - 1) continue;
      const y0 = Math.max(0, Math.floor(seam.startPx));
      const y1 = Math.min(height, Math.ceil(seam.endPx));
      const len = y1 - y0;
      if (len < 8) continue;

      // Measure running local vertical-smoothed color step across the seam
      const rawStepR = new Float32Array(len);
      const rawStepG = new Float32Array(len);
      const rawStepB = new Float32Array(len);

      for (let i = 0; i < len; i++) {
        const y = y0 + i;
        let lR = 0;
        let lG = 0;
        let lB = 0;
        let rR = 0;
        let rG = 0;
        let rB = 0;
        let lCnt = 0;
        let rCnt = 0;
        for (let k = 1; k <= 4; k++) {
          const idxL = (y * width + (sx - k)) * 4;
          const idxR = (y * width + (sx + k - 1)) * 4;
          if (outRgba[idxL + 3] >= 200) {
            lR += outRgba[idxL];
            lG += outRgba[idxL + 1];
            lB += outRgba[idxL + 2];
            lCnt++;
          }
          if (outRgba[idxR + 3] >= 200) {
            rR += outRgba[idxR];
            rG += outRgba[idxR + 1];
            rB += outRgba[idxR + 2];
            rCnt++;
          }
        }
        if (lCnt > 0 && rCnt > 0) {
          rawStepR[i] = Math.max(-24, Math.min(24, rR / rCnt - lR / lCnt));
          rawStepG[i] = Math.max(-24, Math.min(24, rG / rCnt - lG / lCnt));
          rawStepB[i] = Math.max(-24, Math.min(24, rB / rCnt - lB / lCnt));
        }
      }

      // Smooth step vertically over ±10 px so individual roofs/trees don't bleed into neighbors
      const smoothR = new Float32Array(len);
      const smoothG = new Float32Array(len);
      const smoothB = new Float32Array(len);
      const win = 10;
      for (let i = 0; i < len; i++) {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let c = 0;
        const a = Math.max(0, i - win);
        const b = Math.min(len - 1, i + win);
        for (let j = a; j <= b; j++) {
          sr += rawStepR[j];
          sg += rawStepG[j];
          sb += rawStepB[j];
          c++;
        }
        smoothR[i] = sr / c;
        smoothG[i] = sg / c;
        smoothB[i] = sb / c;
      }

      for (let i = 0; i < len; i++) {
        const y = y0 + i;
        const dR = smoothR[i] * 0.5;
        const dG = smoothG[i] * 0.5;
        const dB = smoothB[i] * 0.5;
        for (let dx = -halfBandPx; dx < halfBandPx; dx++) {
          const x = sx + dx;
          const dist = dx < 0 ? -dx - 0.5 : dx + 0.5;
          const falloff = Math.max(0, 1 - dist / (halfBandPx + 0.5));
          const sign = dx < 0 ? 1 : -1;
          const idx = (y * width + x) * 4;
          if (outRgba[idx + 3] < 200) continue;
          const luma = 0.299 * outRgba[idx] + 0.587 * outRgba[idx + 1] + 0.114 * outRgba[idx + 2];
          const env = smoothstep(18, 56, luma) * smoothstep(254, 234, luma) * falloff * sign;
          outRgba[idx] = Math.max(0, Math.min(255, Math.round(outRgba[idx] + dR * env)));
          outRgba[idx + 1] = Math.max(0, Math.min(255, Math.round(outRgba[idx + 1] + dG * env)));
          outRgba[idx + 2] = Math.max(0, Math.min(255, Math.round(outRgba[idx + 2] + dB * env)));
        }
      }
    } else {
      const sy = Math.round(seam.posPx);
      if (sy <= halfBandPx || sy >= height - halfBandPx - 1) continue;
      const x0 = Math.max(0, Math.floor(seam.startPx));
      const x1 = Math.min(width, Math.ceil(seam.endPx));
      const len = x1 - x0;
      if (len < 8) continue;

      const rawStepR = new Float32Array(len);
      const rawStepG = new Float32Array(len);
      const rawStepB = new Float32Array(len);

      for (let i = 0; i < len; i++) {
        const x = x0 + i;
        let tR = 0;
        let tG = 0;
        let tB = 0;
        let bR = 0;
        let bG = 0;
        let bB = 0;
        let tCnt = 0;
        let bCnt = 0;
        for (let k = 1; k <= 4; k++) {
          const idxT = ((sy - k) * width + x) * 4;
          const idxB = ((sy + k - 1) * width + x) * 4;
          if (outRgba[idxT + 3] >= 200) {
            tR += outRgba[idxT];
            tG += outRgba[idxT + 1];
            tB += outRgba[idxT + 2];
            tCnt++;
          }
          if (outRgba[idxB + 3] >= 200) {
            bR += outRgba[idxB];
            bG += outRgba[idxB + 1];
            bB += outRgba[idxB + 2];
            bCnt++;
          }
        }
        if (tCnt > 0 && bCnt > 0) {
          rawStepR[i] = Math.max(-24, Math.min(24, bR / bCnt - tR / tCnt));
          rawStepG[i] = Math.max(-24, Math.min(24, bG / bCnt - tG / tCnt));
          rawStepB[i] = Math.max(-24, Math.min(24, bB / bCnt - tB / tCnt));
        }
      }

      const smoothR = new Float32Array(len);
      const smoothG = new Float32Array(len);
      const smoothB = new Float32Array(len);
      const win = 10;
      for (let i = 0; i < len; i++) {
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let c = 0;
        const a = Math.max(0, i - win);
        const b = Math.min(len - 1, i + win);
        for (let j = a; j <= b; j++) {
          sr += rawStepR[j];
          sg += rawStepG[j];
          sb += rawStepB[j];
          c++;
        }
        smoothR[i] = sr / c;
        smoothG[i] = sg / c;
        smoothB[i] = sb / c;
      }

      for (let i = 0; i < len; i++) {
        const x = x0 + i;
        const dR = smoothR[i] * 0.5;
        const dG = smoothG[i] * 0.5;
        const dB = smoothB[i] * 0.5;
        for (let dy = -halfBandPx; dy < halfBandPx; dy++) {
          const y = sy + dy;
          const dist = dy < 0 ? -dy - 0.5 : dy + 0.5;
          const falloff = Math.max(0, 1 - dist / (halfBandPx + 0.5));
          const sign = dy < 0 ? 1 : -1;
          const idx = (y * width + x) * 4;
          if (outRgba[idx + 3] < 200) continue;
          const luma = 0.299 * outRgba[idx] + 0.587 * outRgba[idx + 1] + 0.114 * outRgba[idx + 2];
          const env = smoothstep(18, 56, luma) * smoothstep(254, 234, luma) * falloff * sign;
          outRgba[idx] = Math.max(0, Math.min(255, Math.round(outRgba[idx] + dR * env)));
          outRgba[idx + 1] = Math.max(0, Math.min(255, Math.round(outRgba[idx + 1] + dG * env)));
          outRgba[idx + 2] = Math.max(0, Math.min(255, Math.round(outRgba[idx + 2] + dB * env)));
        }
      }
    }
  }
}

/**
 * Continuous Open-Ocean Unification Pass (zero API cost):
 * - Detects large coastal/Atlantic open-water zones while strictly preserving beaches, surf foam lace,
 *   and small inland pools/ponds (filtered out via spatial ocean density).
 * - Replaces discontinuous per-tile Gemini wave squares with a globally smooth normalized Atlantic bathymetry
 *   field (preserving real shallow-turquoise -> deep-cerulean coastal gradient) + continuous world-space
 *   Franco-Belgian Ligne Claire Atlantic swell bands & delicate sunlit wave glints.
 */
function unifyOpenOceanPass(
  outRgba: Uint8ClampedArray,
  width: number,
  height: number,
  pxPerM: number,
  originWorldXM: number,
  originWorldYM: number,
): void {
  const totalPx = width * height;
  if (totalPx < 1024) return;

  const rawOcean = new Float32Array(totalPx);
  let rawCount = 0;

  for (let p = 0; p < totalPx; p++) {
    const o = p * 4;
    if (outRgba[o + 3] < 200) continue;
    const r = outRgba[o];
    const g = outRgba[o + 1];
    const b = outRgba[o + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    // Atlantic water signature: clear blue dominance over red, avoids sand, green forest, grey asphalt & black ink
    if (b > 78 && luma > 40 && b - r > 18 && b >= g - 10 && (b - r) / (b + 1) > 0.15) {
      rawOcean[p] = 1;
      rawCount++;
    }
  }

  if (rawCount < 600) return;

  const tmp = new Float32Array(totalPx);
  const density = new Float32Array(totalPx);
  const densRadius = Math.max(10, Math.min(30, Math.round(22 * pxPerM)));
  separableBoxBlur(rawOcean, density, tmp, width, height, densRadius);

  // Keep only vast open-ocean water (rejects inland pools/ponds & erodes gently inward from beach surf lace)
  const coreMask = new Float32Array(totalPx);
  let coreCount = 0;
  for (let p = 0; p < totalPx; p++) {
    const m = smoothstep(0.56, 0.92, density[p]);
    coreMask[p] = m;
    if (m > 0.15) coreCount++;
  }
  if (coreCount < 450) return;

  const blendMask = new Float32Array(totalPx);
  const edgeRadius = Math.max(8, Math.min(22, Math.round(15 * pxPerM)));
  separableBoxBlur(coreMask, blendMask, tmp, width, height, edgeRadius);

  // Normalized wide-field bathymetry (averages across ~190 m of pure ocean without bleeding sand/land into sea)
  const wField = new Float32Array(totalPx);
  const wrField = new Float32Array(totalPx);
  const wgField = new Float32Array(totalPx);
  const wbField = new Float32Array(totalPx);

  for (let p = 0; p < totalPx; p++) {
    const w = rawOcean[p] * smoothstep(0.32, 0.78, density[p]);
    if (w <= 0) continue;
    const o = p * 4;
    wField[p] = w;
    wrField[p] = w * outRgba[o];
    wgField[p] = w * outRgba[o + 1];
    wbField[p] = w * outRgba[o + 2];
  }

  const bathRadius = Math.max(48, Math.min(170, Math.round(150 * pxPerM)));
  const blurW = new Float32Array(totalPx);
  const blurR = new Float32Array(totalPx);
  const blurG = new Float32Array(totalPx);
  const blurB = new Float32Array(totalPx);

  separableBoxBlur(wField, blurW, tmp, width, height, bathRadius);
  separableBoxBlur(wrField, blurR, tmp, width, height, bathRadius);
  separableBoxBlur(wgField, blurG, tmp, width, height, bathRadius);
  separableBoxBlur(wbField, blurB, tmp, width, height, bathRadius);

  const invPxPerM = 1 / Math.max(0.05, pxPerM);

  for (let y = 0; y < height; y++) {
    const wy = originWorldYM + y * invPxPerM;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const p = row + x;
      const alpha = blendMask[p];
      if (alpha <= 0.01) continue;
      const bw = blurW[p];
      if (bw < 0.02) continue;
      const o = p * 4;
      if (outRgba[o + 3] < 200) continue;

      const baseR = blurR[p] / bw;
      const baseG = blurG[p] / bw;
      const baseB = blurB[p] / bw;

      // Continuous world-space Ligne Claire Atlantic swell bands parallel to the Aquitaine shoreline
      const wx = originWorldXM + x * invPxPerM;
      const u = wx * 0.9 - wy * 0.43; // along-shore coordinate (m)
      const v = wx * 0.43 + wy * 0.9; // cross-shore coordinate (m)

      const swellBroad = Math.sin(
        v * 0.155 + Math.sin(u * 0.016) * 1.9 + Math.cos(u * 0.0065) * 1.4,
      );
      const swellMid = Math.sin(v * 0.34 - Math.sin(u * 0.029 + 1.1) * 1.5);
      const glintWave =
        Math.sin(v * 0.88 + Math.sin(u * 0.062 + v * 0.04) * 1.7) *
        Math.sin(u * 0.048 + Math.cos(v * 0.036) * 2.0);
      const glint = glintWave > 0.48 ? Math.pow((glintWave - 0.48) / 0.52, 2.4) * 24 : 0;

      const shade = swellBroad * 5.2 + swellMid * 2.4;
      const synR = Math.max(0, Math.min(255, baseR + shade * 0.62 + glint * 0.92));
      const synG = Math.max(0, Math.min(255, baseG + shade * 0.88 + glint * 0.97));
      const synB = Math.max(0, Math.min(255, baseB + shade * 1.0 + glint));

      // Preserve crisp white sailboat sails/wakes on open sea while seamlessly unifying blue ocean water
      const origR = outRgba[o];
      const origG = outRgba[o + 1];
      const origB = outRgba[o + 2];
      const isBrightSailOrWake = origR > 218 && origG > 218 && origB > 214 && rawOcean[p] < 0.08;
      const mix = isBrightSailOrWake ? 0.0 : Math.min(0.92, alpha * 0.94);
      outRgba[o] = Math.max(0, Math.min(255, Math.round(origR * (1 - mix) + synR * mix)));
      outRgba[o + 1] = Math.max(
        0,
        Math.min(255, Math.round(origG * (1 - mix) + synG * mix)),
      );
      outRgba[o + 2] = Math.max(
        0,
        Math.min(255, Math.round(origB * (1 - mix) + synB * mix)),
      );
    }
  }
}

/**
 * Builds seamlessly blended mosaic cluster images for any set of georeferenced tiles:
 * - Level 2 (Overlapping tiles, e.g. 208 m step / 48 m overlap):
 *     Exact overlap radiometric equalization + 3-band Burt-Adelson multi-scale Laplacian blending
 *     (wide cosine low-freq tone blend + smooth mid-freq swell/meadow blend + crisp midline high-freq ink switch)
 *     + optional continuous Open-Ocean Atlantic unification.
 * - Level 1 (Touching 256 m edge-to-edge tiles):
 *     Global 4-corner bilinear radiometric equalization + gentle low-frequency cross-seam polish.
 */
export async function buildSeamlessBlendedMosaic(
  tiles: SeamBlendTileInput[],
  view: MapOrientation,
  signal?: AbortSignal,
  options?: SeamBlendOptions,
): Promise<BlendedMosaicResult> {
  const unifyOcean = options?.unifyOcean !== false;
  const t0 = performance.now();
  if (tiles.length === 0) {
    return {
      clusters: [],
      hasAnyOverlap: false,
      maxOverlapM: 0,
      totalTilesBlended: 0,
      durationMs: 0,
    };
  }

  // Only cache mosaics of >= 2 server-backed tiles (skip transient data: URLs that aren't saved yet)
  const canUseDiskCache =
    !options?.bypassCache &&
    tiles.length >= 2 &&
    tiles.every((t) => typeof t.imageUrl === 'string' && !t.imageUrl.startsWith('data:'));
  const fingerprint = canUseDiskCache ? computeMosaicFingerprint(tiles, view, unifyOcean) : null;

  if (fingerprint) {
    const memHit = MEMORY_MOSAIC_CACHE.get(fingerprint);
    if (memHit && memHit.clusters.length > 0) {
      return {
        ...memHit,
        durationMs: 0,
        cached: true,
      };
    }
    try {
      const resp = await fetch(`/api/mosaic/cache/${encodeURIComponent(fingerprint)}`, { signal });
      if (resp.ok) {
        const data = (await resp.json()) as { hit?: boolean; result?: BlendedMosaicResult };
        if (data.hit && data.result && data.result.clusters.length > 0) {
          const hitResult: BlendedMosaicResult = {
            ...data.result,
            durationMs: Math.round(performance.now() - t0),
            cached: true,
          };
          putMemoryMosaicCache(fingerprint, hitResult);
          return hitResult;
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      // Fall through to compute fresh mosaic
    }
  }

  const originE = options?.referenceOrigin ? options.referenceOrigin.originE : tiles[0].centerE;
  const originN = options?.referenceOrigin ? options.referenceOrigin.originN : tiles[0].centerN;

  // Project all tiles to screen-space meters (matching AssembledMosaicViewer & PublicMapViewer exactly)
  const rawProjected: ProjectedTile[] = tiles.map((input) => {
    const spanM = input.spanM ?? TILE_PROJECTED_SPAN_M;
    const half = spanM / 2;
    const { sx, syDown } = projectLambertToScreenM(
      input.centerE - originE,
      input.centerN - originN,
      view,
    );
    return {
      input,
      sx,
      syDown,
      spanM,
      leftM: sx - half,
      topM: syDown - half,
      rightM: sx + half,
      bottomM: syDown + half,
    };
  });

  // Global layout origin (minX, minY) across all tiles (or aligned to parent referenceOrigin)
  let globalMinX = options?.referenceOrigin ? options.referenceOrigin.globalMinXM : Infinity;
  let globalMinY = options?.referenceOrigin ? options.referenceOrigin.globalMinYM : Infinity;
  if (!options?.referenceOrigin) {
    for (const p of rawProjected) {
      if (p.leftM < globalMinX) globalMinX = p.leftM;
      if (p.topM < globalMinY) globalMinY = p.topM;
    }
  }

  // Deduplicate tiles sitting at identical screen coordinates (prefer Gemini over 3D fallback)
  const deduped: ProjectedTile[] = [];
  for (const p of rawProjected) {
    const existingIdx = deduped.findIndex(
      (d) => Math.abs(d.sx - p.sx) < 4 && Math.abs(d.syDown - p.syDown) < 4,
    );
    if (existingIdx === -1) {
      deduped.push(p);
    } else if (p.input.isGemini && !deduped[existingIdx].input.isGemini) {
      deduped[existingIdx] = p;
    }
  }

  // Painter's order back-to-front
  deduped.sort((a, b) => {
    const dy = a.syDown - b.syDown;
    if (Math.abs(dy) > 1) return dy;
    return a.sx - b.sx;
  });

  // Group into connected clusters (tiles touching or overlapping within <= 8 m tolerance)
  const visited = new Uint8Array(deduped.length);
  const rawClusters: ProjectedTile[][] = [];
  for (let i = 0; i < deduped.length; i++) {
    if (visited[i]) continue;
    const queue = [i];
    visited[i] = 1;
    const cluster: ProjectedTile[] = [];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const a = deduped[cur];
      cluster.push(a);
      for (let j = 0; j < deduped.length; j++) {
        if (visited[j]) continue;
        const b = deduped[j];
        const gapX = Math.max(0, Math.max(a.leftM, b.leftM) - Math.min(a.rightM, b.rightM));
        const gapY = Math.max(0, Math.max(a.topM, b.topM) - Math.min(a.bottomM, b.bottomM));
        if (gapX <= 8 && gapY <= 8) {
          visited[j] = 1;
          queue.push(j);
        }
      }
    }
    rawClusters.push(cluster);
  }

  const blendedClusters: BlendedMosaicCluster[] = [];
  let hasAnyOverlap = false;
  let maxOverlapM = 0;
  let totalTilesBlended = 0;

  for (let cIdx = 0; cIdx < rawClusters.length; cIdx++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const cluster = rawClusters[cIdx];

    let cMinX = Infinity;
    let cMaxX = -Infinity;
    let cMinY = Infinity;
    let cMaxY = -Infinity;
    for (const p of cluster) {
      if (p.leftM < cMinX) cMinX = p.leftM;
      if (p.rightM > cMaxX) cMaxX = p.rightM;
      if (p.topM < cMinY) cMinY = p.topM;
      if (p.bottomM > cMaxY) cMaxY = p.bottomM;
    }

    const widthM = Math.max(TILE_PROJECTED_SPAN_M, cMaxX - cMinX);
    const heightM = Math.max(TILE_PROJECTED_SPAN_M, cMaxY - cMinY);

    // Single isolated tile: pass through cleanly without resampling overhead
    if (cluster.length === 1) {
      blendedClusters.push({
        id: `cluster_${cIdx}_${cluster[0].input.tileId}`,
        dataUrl: cluster[0].input.imageUrl,
        leftM: cMinX - globalMinX,
        topM: cMinY - globalMinY,
        widthM,
        heightM,
        pixelWidth: 512,
        pixelHeight: 512,
        tileCount: 1,
        hasOverlap: false,
        overlapM: 0,
        modeLabel: 'Dalle isolée',
      });
      totalTilesBlended += 1;
      continue;
    }

    // Choose optimal pixel density (defaults to 2 px/m -> 1 px/m overview capped at 4096 px, or up to 4.0 px/m = native 0.25 m/px HD!)
    const maxSpanM = Math.max(widthM, heightM);
    const maxCanvasCap = options?.maxCanvasPx ?? MAX_CLUSTER_CANVAS_PX;
    const targetPxPerM =
      options?.desiredPxPerM ??
      (cluster.length <= 16 ? 2.0 : cluster.length <= 64 ? 1.5 : 1.0);
    const pxPerM = Math.min(targetPxPerM, maxCanvasCap / maxSpanM);
    const canvasW = Math.max(128, Math.round(widthM * pxPerM));
    const canvasH = Math.max(128, Math.round(heightM * pxPerM));

    // Load all cluster tile images in safe throttled batches with retries (never drops tiles on 500+ tile mosaics!)
    const imgs = await loadImagesBatched(
      cluster.map((p) => p.input.imageUrl),
      16,
      signal,
    );
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const scratch = document.createElement('canvas');
    const scratchCtx = scratch.getContext('2d', { willReadFrequently: true });
    if (!scratchCtx) continue;

    const loadedTiles: LoadedClusterTile[] = [];
    for (let i = 0; i < cluster.length; i++) {
      const img = imgs[i];
      if (!img) continue;
      const p = cluster[i];
      const x0 = Math.max(0, Math.floor((p.leftM - cMinX) * pxPerM));
      const y0 = Math.max(0, Math.floor((p.topM - cMinY) * pxPerM));
      const x1 = Math.min(canvasW, Math.ceil((p.rightM - cMinX) * pxPerM));
      const y1 = Math.min(canvasH, Math.ceil((p.bottomM - cMinY) * pxPerM));
      const w = Math.max(16, x1 - x0);
      const h = Math.max(16, y1 - y0);

      if (scratch.width !== w || scratch.height !== h) {
        scratch.width = w;
        scratch.height = h;
      }
      scratchCtx.clearRect(0, 0, w, h);
      scratchCtx.drawImage(img, 0, 0, w, h);
      const rgba = new Uint8ClampedArray(scratchCtx.getImageData(0, 0, w, h).data);

      loadedTiles.push({ proj: p, x0, y0, w, h, rgba });
    }

    if (loadedTiles.length === 0) continue;

    // Step 1: Detect overlaps (Level 2) and edge-to-edge seams (Level 1) + extract radiometric constraints
    const constraints: CornerConstraint[] = [];
    const touchingSeams: TouchingSeam[] = [];
    const edgeOverlapPx = loadedTiles.map(() => ({ left: 0, right: 0, top: 0, bottom: 0 }));
    let clusterMaxOverlapPx = 0;
    let clusterMaxOverlapM = 0;
    let overlapPairCount = 0;

    for (let i = 0; i < loadedTiles.length; i++) {
      const a = loadedTiles[i];
      const ax1 = a.x0 + a.w;
      const ay1 = a.y0 + a.h;

      for (let j = i + 1; j < loadedTiles.length; j++) {
        const b = loadedTiles[j];
        const bx1 = b.x0 + b.w;
        const by1 = b.y0 + b.h;

        const ix0 = Math.max(a.x0, b.x0);
        const ix1 = Math.min(ax1, bx1);
        const iy0 = Math.max(a.y0, b.y0);
        const iy1 = Math.min(ay1, by1);
        const ovW = ix1 - ix0;
        const ovH = iy1 - iy0;

        // Case A: Physical overlap (Level 2 or mixed L1/L2 boundary)
        if (ovW >= 8 && ovH >= 8) {
          overlapPairCount++;
          const ovMinorPx = Math.min(ovW, ovH);
          const ovMinorM = ovMinorPx / pxPerM;
          if (ovMinorPx > clusterMaxOverlapPx) clusterMaxOverlapPx = ovMinorPx;
          if (ovMinorM > clusterMaxOverlapM) clusterMaxOverlapM = ovMinorM;

          // Record per-edge overlap depth for clean mixed 208m + 256m feathering (zero trim on non-overlapping edges!)
          if (ovH >= ovW * 0.7) {
            if (a.x0 < b.x0) {
              edgeOverlapPx[i].right = Math.max(edgeOverlapPx[i].right, ovW);
              edgeOverlapPx[j].left = Math.max(edgeOverlapPx[j].left, ovW);
            } else {
              edgeOverlapPx[i].left = Math.max(edgeOverlapPx[i].left, ovW);
              edgeOverlapPx[j].right = Math.max(edgeOverlapPx[j].right, ovW);
            }
          }
          if (ovW >= ovH * 0.7) {
            if (a.y0 < b.y0) {
              edgeOverlapPx[i].bottom = Math.max(edgeOverlapPx[i].bottom, ovH);
              edgeOverlapPx[j].top = Math.max(edgeOverlapPx[j].top, ovH);
            } else {
              edgeOverlapPx[i].top = Math.max(edgeOverlapPx[i].top, ovH);
              edgeOverlapPx[j].bottom = Math.max(edgeOverlapPx[j].bottom, ovH);
            }
          }

          const padX = Math.min(4, Math.floor(ovW * 0.14));
          const padY = Math.min(4, Math.floor(ovH * 0.14));

          if (ovH > ovW * 1.4) {
            // Side-by-side horizontal overlap strip (tall vertical rectangle)
            const aIsLeft = a.x0 < b.x0;
            const midY = Math.floor((iy0 + iy1) / 2);

            // Top half
            const aTop = sampleRegionMeanRGB(
              a.rgba,
              a.w,
              a.h,
              ix0 - a.x0 + padX,
              iy0 - a.y0 + padY,
              ix1 - a.x0 - padX,
              midY - a.y0,
            );
            const bTop = sampleRegionMeanRGB(
              b.rgba,
              b.w,
              b.h,
              ix0 - b.x0 + padX,
              iy0 - b.y0 + padY,
              ix1 - b.x0 - padX,
              midY - b.y0,
            );
            if (isRadiometricPairCompatible(aTop, bTop)) {
              constraints.push({
                tileA: i,
                cornerA: aIsLeft ? 1 : 0, // TR vs TL
                tileB: j,
                cornerB: aIsLeft ? 0 : 1,
                diffR: bTop[0] - aTop[0],
                diffG: bTop[1] - aTop[1],
                diffB: bTop[2] - aTop[2],
                weight: 1.15,
              });
            }

            // Bottom half
            const aBot = sampleRegionMeanRGB(
              a.rgba,
              a.w,
              a.h,
              ix0 - a.x0 + padX,
              midY - a.y0,
              ix1 - a.x0 - padX,
              iy1 - a.y0 - padY,
            );
            const bBot = sampleRegionMeanRGB(
              b.rgba,
              b.w,
              b.h,
              ix0 - b.x0 + padX,
              midY - b.y0,
              ix1 - b.x0 - padX,
              iy1 - b.y0 - padY,
            );
            if (isRadiometricPairCompatible(aBot, bBot)) {
              constraints.push({
                tileA: i,
                cornerA: aIsLeft ? 3 : 2, // BR vs BL
                tileB: j,
                cornerB: aIsLeft ? 2 : 3,
                diffR: bBot[0] - aBot[0],
                diffG: bBot[1] - aBot[1],
                diffB: bBot[2] - aBot[2],
                weight: 1.15,
              });
            }
          } else if (ovW > ovH * 1.4) {
            // Top-bottom vertical overlap strip (wide horizontal rectangle)
            const aIsTop = a.y0 < b.y0;
            const midX = Math.floor((ix0 + ix1) / 2);

            // Left half
            const aLeft = sampleRegionMeanRGB(
              a.rgba,
              a.w,
              a.h,
              ix0 - a.x0 + padX,
              iy0 - a.y0 + padY,
              midX - a.x0,
              iy1 - a.y0 - padY,
            );
            const bLeft = sampleRegionMeanRGB(
              b.rgba,
              b.w,
              b.h,
              ix0 - b.x0 + padX,
              iy0 - b.y0 + padY,
              midX - b.x0,
              iy1 - b.y0 - padY,
            );
            if (isRadiometricPairCompatible(aLeft, bLeft)) {
              constraints.push({
                tileA: i,
                cornerA: aIsTop ? 2 : 0, // BL vs TL
                tileB: j,
                cornerB: aIsTop ? 0 : 2,
                diffR: bLeft[0] - aLeft[0],
                diffG: bLeft[1] - aLeft[1],
                diffB: bLeft[2] - aLeft[2],
                weight: 1.15,
              });
            }

            // Right half
            const aRight = sampleRegionMeanRGB(
              a.rgba,
              a.w,
              a.h,
              midX - a.x0,
              iy0 - a.y0 + padY,
              ix1 - a.x0 - padX,
              iy1 - a.y0 - padY,
            );
            const bRight = sampleRegionMeanRGB(
              b.rgba,
              b.w,
              b.h,
              midX - b.x0,
              iy0 - b.y0 + padY,
              ix1 - b.x0 - padX,
              iy1 - b.y0 - padY,
            );
            if (isRadiometricPairCompatible(aRight, bRight)) {
              constraints.push({
                tileA: i,
                cornerA: aIsTop ? 3 : 1, // BR vs TR
                tileB: j,
                cornerB: aIsTop ? 1 : 3,
                diffR: bRight[0] - aRight[0],
                diffG: bRight[1] - aRight[1],
                diffB: bRight[2] - aRight[2],
                weight: 1.15,
              });
            }
          } else {
            // Diagonal corner overlap square (e.g. 48 m x 48 m corner)
            const aCorner = (a.y0 < b.y0 ? 2 : 0) + (a.x0 < b.x0 ? 1 : 0);
            const bCorner = (a.y0 < b.y0 ? 0 : 2) + (a.x0 < b.x0 ? 0 : 1);
            const aMean = sampleRegionMeanRGB(
              a.rgba,
              a.w,
              a.h,
              ix0 - a.x0 + padX,
              iy0 - a.y0 + padY,
              ix1 - a.x0 - padX,
              iy1 - a.y0 - padY,
            );
            const bMean = sampleRegionMeanRGB(
              b.rgba,
              b.w,
              b.h,
              ix0 - b.x0 + padX,
              iy0 - b.y0 + padY,
              ix1 - b.x0 - padX,
              iy1 - b.y0 - padY,
            );
            if (isRadiometricPairCompatible(aMean, bMean)) {
              constraints.push({
                tileA: i,
                cornerA: aCorner,
                tileB: j,
                cornerB: bCorner,
                diffR: bMean[0] - aMean[0],
                diffG: bMean[1] - aMean[1],
                diffB: bMean[2] - aMean[2],
                weight: 0.65,
              });
            }
          }
          continue;
        }

        // Case B: Touching edge-to-edge (Level 1 — existing 256 m tiles without overlap)
        const stripPx = Math.max(6, Math.min(18, Math.round(Math.min(a.w, b.w) * 0.05)));
        if (ovH >= Math.min(a.h, b.h) * 0.45 && (Math.abs(ax1 - b.x0) <= 3 || Math.abs(bx1 - a.x0) <= 3)) {
          const aIsLeft = a.x0 < b.x0;
          const seamX = aIsLeft ? ax1 : bx1;
          touchingSeams.push({
            orientation: 'vertical',
            posPx: seamX,
            startPx: iy0,
            endPx: iy1,
          });
          const midY = Math.floor((iy0 + iy1) / 2);

          const aTop = sampleRegionMeanRGB(
            a.rgba,
            a.w,
            a.h,
            aIsLeft ? a.w - stripPx : 0,
            iy0 - a.y0 + 2,
            aIsLeft ? a.w : stripPx,
            midY - a.y0,
          );
          const bTop = sampleRegionMeanRGB(
            b.rgba,
            b.w,
            b.h,
            aIsLeft ? 0 : b.w - stripPx,
            iy0 - b.y0 + 2,
            aIsLeft ? stripPx : b.w,
            midY - b.y0,
          );
          if (isRadiometricPairCompatible(aTop, bTop)) {
            constraints.push({
              tileA: i,
              cornerA: aIsLeft ? 1 : 0,
              tileB: j,
              cornerB: aIsLeft ? 0 : 1,
              diffR: bTop[0] - aTop[0],
              diffG: bTop[1] - aTop[1],
              diffB: bTop[2] - aTop[2],
              weight: 0.85,
            });
          }

          const aBot = sampleRegionMeanRGB(
            a.rgba,
            a.w,
            a.h,
            aIsLeft ? a.w - stripPx : 0,
            midY - a.y0,
            aIsLeft ? a.w : stripPx,
            iy1 - a.y0 - 2,
          );
          const bBot = sampleRegionMeanRGB(
            b.rgba,
            b.w,
            b.h,
            aIsLeft ? 0 : b.w - stripPx,
            midY - b.y0,
            aIsLeft ? stripPx : b.w,
            iy1 - b.y0 - 2,
          );
          if (isRadiometricPairCompatible(aBot, bBot)) {
            constraints.push({
              tileA: i,
              cornerA: aIsLeft ? 3 : 2,
              tileB: j,
              cornerB: aIsLeft ? 2 : 3,
              diffR: bBot[0] - aBot[0],
              diffG: bBot[1] - aBot[1],
              diffB: bBot[2] - aBot[2],
              weight: 0.85,
            });
          }
        } else if (
          ovW >= Math.min(a.w, b.w) * 0.45 &&
          (Math.abs(ay1 - b.y0) <= 3 || Math.abs(by1 - a.y0) <= 3)
        ) {
          const aIsTop = a.y0 < b.y0;
          const seamY = aIsTop ? ay1 : by1;
          touchingSeams.push({
            orientation: 'horizontal',
            posPx: seamY,
            startPx: ix0,
            endPx: ix1,
          });
          const midX = Math.floor((ix0 + ix1) / 2);

          const aLeft = sampleRegionMeanRGB(
            a.rgba,
            a.w,
            a.h,
            ix0 - a.x0 + 2,
            aIsTop ? a.h - stripPx : 0,
            midX - a.x0,
            aIsTop ? a.h : stripPx,
          );
          const bLeft = sampleRegionMeanRGB(
            b.rgba,
            b.w,
            b.h,
            ix0 - b.x0 + 2,
            aIsTop ? 0 : b.h - stripPx,
            midX - b.x0,
            aIsTop ? stripPx : b.h,
          );
          if (isRadiometricPairCompatible(aLeft, bLeft)) {
            constraints.push({
              tileA: i,
              cornerA: aIsTop ? 2 : 0,
              tileB: j,
              cornerB: aIsTop ? 0 : 2,
              diffR: bLeft[0] - aLeft[0],
              diffG: bLeft[1] - aLeft[1],
              diffB: bLeft[2] - aLeft[2],
              weight: 0.85,
            });
          }

          const aRight = sampleRegionMeanRGB(
            a.rgba,
            a.w,
            a.h,
            midX - a.x0,
            aIsTop ? a.h - stripPx : 0,
            ix1 - a.x0 - 2,
            aIsTop ? a.h : stripPx,
          );
          const bRight = sampleRegionMeanRGB(
            b.rgba,
            b.w,
            b.h,
            midX - b.x0,
            aIsTop ? 0 : b.h - stripPx,
            ix1 - b.x0 - 2,
            aIsTop ? stripPx : b.h,
          );
          if (isRadiometricPairCompatible(aRight, bRight)) {
            constraints.push({
              tileA: i,
              cornerA: aIsTop ? 3 : 1,
              tileB: j,
              cornerB: aIsTop ? 1 : 3,
              diffR: bRight[0] - aRight[0],
              diffG: bRight[1] - aRight[1],
              diffB: bRight[2] - aRight[2],
              weight: 0.85,
            });
          }
        }
      }
    }

    const clusterHasOverlap = overlapPairCount > 0 && clusterMaxOverlapPx >= 10;
    if (clusterHasOverlap) {
      hasAnyOverlap = true;
      if (clusterMaxOverlapM > maxOverlapM) maxOverlapM = clusterMaxOverlapM;
    }

    // Step 2: Solve global 4-corner bilinear radiometric equalization
    const cornerOffsets = solveFourCornerRadiometry(loadedTiles, constraints);

    // Step 3: Composite cluster onto canvas
    const outCanvas = document.createElement('canvas');
    outCanvas.width = canvasW;
    outCanvas.height = canvasH;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) continue;
    const outImg = outCtx.createImageData(canvasW, canvasH);
    const outData = outImg.data;

    if (clusterHasOverlap) {
      // LEVEL 2: True 3-band Burt-Adelson multi-scale Laplacian blending across shared overlaps
      // Low band (tone/lighting) -> wide smooth cosine ramp (r)
      // Mid band (swells, meadows, dune patches) -> smooth quadratic ramp (r^2)
      // Fine band (< 5 px Ligne Claire ink outlines & roofs) -> crisp midline switch (r^6, zero ghosting!)
      const totalPx = canvasW * canvasH;
      const accLowR = new Float32Array(totalPx);
      const accLowG = new Float32Array(totalPx);
      const accLowB = new Float32Array(totalPx);
      const accWLow = new Float32Array(totalPx);

      const accMidR = new Float32Array(totalPx);
      const accMidG = new Float32Array(totalPx);
      const accMidB = new Float32Array(totalPx);
      const accWMid = new Float32Array(totalPx);

      const accHighR = new Float32Array(totalPx);
      const accHighG = new Float32Array(totalPx);
      const accHighB = new Float32Array(totalPx);
      const accWHigh = new Float32Array(totalPx);

      const avgTilePx =
        loadedTiles.reduce((acc, item) => acc + Math.min(item.w, item.h), 0) /
        Math.max(1, loadedTiles.length);
      const featherPx = Math.max(
        12,
        Math.min(clusterMaxOverlapPx, Math.round(avgTilePx * 0.24), 128),
      );
      const trimPx = Math.max(1.5, featherPx * 0.08);
      const lowBlurRadius = Math.max(12, Math.min(46, Math.round(featherPx * 0.72)));
      const midBlurRadius = Math.max(3, Math.min(9, Math.round(featherPx * 0.16)));

      for (let i = 0; i < loadedTiles.length; i++) {
        const t = loadedTiles[i];
        const tw = t.w;
        const th = t.h;
        const count = tw * th;

        const baseTL = (i * 4 + 0) * 3;
        const baseTR = (i * 4 + 1) * 3;
        const baseBL = (i * 4 + 2) * 3;
        const baseBR = (i * 4 + 3) * 3;

        const chR = new Float32Array(count);
        const chG = new Float32Array(count);
        const chB = new Float32Array(count);

        // Apply ink-preserving 4-corner bilinear radiometric equalization
        for (let py = 0; py < th; py++) {
          const v = th > 1 ? py / (th - 1) : 0;
          const invV = 1 - v;
          const rowOff = py * tw;
          for (let px = 0; px < tw; px++) {
            const u = tw > 1 ? px / (tw - 1) : 0;
            const invU = 1 - u;

            const wTL = invU * invV;
            const wTR = u * invV;
            const wBL = invU * v;
            const wBR = u * v;

            const dR =
              cornerOffsets[baseTL] * wTL +
              cornerOffsets[baseTR] * wTR +
              cornerOffsets[baseBL] * wBL +
              cornerOffsets[baseBR] * wBR;
            const dG =
              cornerOffsets[baseTL + 1] * wTL +
              cornerOffsets[baseTR + 1] * wTR +
              cornerOffsets[baseBL + 1] * wBL +
              cornerOffsets[baseBR + 1] * wBR;
            const dB =
              cornerOffsets[baseTL + 2] * wTL +
              cornerOffsets[baseTR + 2] * wTR +
              cornerOffsets[baseBL + 2] * wBL +
              cornerOffsets[baseBR + 2] * wBR;

            const pIdx = rowOff + px;
            const rgbaIdx = pIdx * 4;
            const r = t.rgba[rgbaIdx];
            const g = t.rgba[rgbaIdx + 1];
            const b = t.rgba[rgbaIdx + 2];
            const luma = 0.299 * r + 0.587 * g + 0.114 * b;
            // Keep crisp 1px dark charcoal ink outlines & white surf highlights intact!
            const env = smoothstep(14, 56, luma) * smoothstep(254, 232, luma);

            chR[pIdx] = Math.max(0, Math.min(255, r + dR * env));
            chG[pIdx] = Math.max(0, Math.min(255, g + dG * env));
            chB[pIdx] = Math.max(0, Math.min(255, b + dB * env));
          }
        }

        // 3-band Laplacian split: Low L (large gradients) + Mid (midBlur - L) + Fine (I - midBlur)
        const midR = new Float32Array(count);
        const midG = new Float32Array(count);
        const midB = new Float32Array(count);
        const lowR = new Float32Array(count);
        const lowG = new Float32Array(count);
        const lowB = new Float32Array(count);
        const tmp = new Float32Array(count);

        separableBoxBlur(chR, midR, tmp, tw, th, midBlurRadius);
        separableBoxBlur(chG, midG, tmp, tw, th, midBlurRadius);
        separableBoxBlur(chB, midB, tmp, tw, th, midBlurRadius);

        separableBoxBlur(midR, lowR, tmp, tw, th, lowBlurRadius);
        separableBoxBlur(midG, lowG, tmp, tw, th, lowBlurRadius);
        separableBoxBlur(midB, lowB, tmp, tw, th, lowBlurRadius);

        // Precompute per-edge 1D feather ramps along X and Y:
        // - Edges with real overlap feather smoothly across their overlap strip
        // - Non-overlapping edges (touching 256 m tiles or outer border) stay weight 1.0 all the way to pixel 0 (ZERO edge gaps!)
        const ov = edgeOverlapPx[i];
        const fLeft = ov.left >= 8 ? Math.min(featherPx, ov.left) : 0;
        const fRight = ov.right >= 8 ? Math.min(featherPx, ov.right) : 0;
        const fTop = ov.top >= 8 ? Math.min(featherPx, ov.top) : 0;
        const fBottom = ov.bottom >= 8 ? Math.min(featherPx, ov.bottom) : 0;

        const rampX = new Float32Array(tw);
        const rampY = new Float32Array(th);
        for (let px = 0; px < tw; px++) {
          let rL = 1;
          if (fLeft > 0 && px < fLeft) {
            const tL = Math.min(trimPx, fLeft * 0.12);
            const norm = Math.max(0, Math.min(1, (px - tL) / Math.max(1, fLeft - tL)));
            rL = 0.5 - 0.5 * Math.cos(Math.PI * norm);
          }
          let rR = 1;
          const distR = tw - 1 - px;
          if (fRight > 0 && distR < fRight) {
            const tR = Math.min(trimPx, fRight * 0.12);
            const norm = Math.max(0, Math.min(1, (distR - tR) / Math.max(1, fRight - tR)));
            rR = 0.5 - 0.5 * Math.cos(Math.PI * norm);
          }
          rampX[px] = rL * rR;
        }
        for (let py = 0; py < th; py++) {
          let rT = 1;
          if (fTop > 0 && py < fTop) {
            const tT = Math.min(trimPx, fTop * 0.12);
            const norm = Math.max(0, Math.min(1, (py - tT) / Math.max(1, fTop - tT)));
            rT = 0.5 - 0.5 * Math.cos(Math.PI * norm);
          }
          let rB = 1;
          const distB = th - 1 - py;
          if (fBottom > 0 && distB < fBottom) {
            const tB = Math.min(trimPx, fBottom * 0.12);
            const norm = Math.max(0, Math.min(1, (distB - tB) / Math.max(1, fBottom - tB)));
            rB = 0.5 - 0.5 * Math.cos(Math.PI * norm);
          }
          rampY[py] = rT * rB;
        }

        for (let py = 0; py < th; py++) {
          const gy = t.y0 + py;
          if (gy < 0 || gy >= canvasH) continue;
          const ry = rampY[py];
          const srcRow = py * tw;
          const dstRow = gy * canvasW;
          for (let px = 0; px < tw; px++) {
            const gx = t.x0 + px;
            if (gx < 0 || gx >= canvasW) continue;
            const sIdx = srcRow + px;
            if (t.rgba[sIdx * 4 + 3] < 200) continue;

            const r2d = rampX[px] * ry;
            const r2 = r2d * r2d;
            // Low band: wide full-overlap blend
            const wLow = Math.max(0.0002, r2d);
            // Mid band: smooth quadratic blend eliminates square patches on meadows, dunes & sea
            const wMid = Math.max(0.00005, r2);
            // Fine band (< 5 px ink/roofs): sharp midline switch eliminates double-line ghosting
            const wHigh = Math.max(0.000001, r2 * r2 * r2);

            const dIdx = dstRow + gx;
            const lR = lowR[sIdx];
            const lG = lowG[sIdx];
            const lB = lowB[sIdx];
            const mR = midR[sIdx];
            const mG = midG[sIdx];
            const mB = midB[sIdx];

            accLowR[dIdx] += wLow * lR;
            accLowG[dIdx] += wLow * lG;
            accLowB[dIdx] += wLow * lB;
            accWLow[dIdx] += wLow;

            accMidR[dIdx] += wMid * (mR - lR);
            accMidG[dIdx] += wMid * (mG - lG);
            accMidB[dIdx] += wMid * (mB - lB);
            accWMid[dIdx] += wMid;

            accHighR[dIdx] += wHigh * (chR[sIdx] - mR);
            accHighG[dIdx] += wHigh * (chG[sIdx] - mG);
            accHighB[dIdx] += wHigh * (chB[sIdx] - mB);
            accWHigh[dIdx] += wHigh;
          }
        }
      }

      // Reconstruct final RGBA image from blended Low + Mid + Fine frequency bands
      for (let p = 0; p < totalPx; p++) {
        const wl = accWLow[p];
        if (wl <= 0) continue;
        const wm = accWMid[p] > 0 ? accWMid[p] : 1;
        const wh = accWHigh[p] > 0 ? accWHigh[p] : 1;
        const r = accLowR[p] / wl + accMidR[p] / wm + accHighR[p] / wh;
        const g = accLowG[p] / wl + accMidG[p] / wm + accHighG[p] / wh;
        const b = accLowB[p] / wl + accMidB[p] / wm + accHighB[p] / wh;
        const o = p * 4;
        outData[o] = Math.max(0, Math.min(255, Math.round(r)));
        outData[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
        outData[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
        outData[o + 3] = 255;
      }

      // Also polish any edge-to-edge 256 m touching seams inside mixed 208 m + 256 m clusters
      if (touchingSeams.length > 0) {
        applyLowFreqTouchSeamPolish(outData, canvasW, canvasH, touchingSeams, 5);
      }
    } else {
      // LEVEL 1 FALLBACK (for existing 0%-overlap tiles): 4-corner bilinear equalization + gentle seam polish
      for (let i = 0; i < loadedTiles.length; i++) {
        const t = loadedTiles[i];
        const tw = t.w;
        const th = t.h;
        const baseTL = (i * 4 + 0) * 3;
        const baseTR = (i * 4 + 1) * 3;
        const baseBL = (i * 4 + 2) * 3;
        const baseBR = (i * 4 + 3) * 3;

        for (let py = 0; py < th; py++) {
          const gy = t.y0 + py;
          if (gy < 0 || gy >= canvasH) continue;
          const v = th > 1 ? py / (th - 1) : 0;
          const invV = 1 - v;
          const srcRow = py * tw;
          const dstRow = gy * canvasW;
          for (let px = 0; px < tw; px++) {
            const gx = t.x0 + px;
            if (gx < 0 || gx >= canvasW) continue;
            const sIdx = (srcRow + px) * 4;
            if (t.rgba[sIdx + 3] < 200) continue;

            const u = tw > 1 ? px / (tw - 1) : 0;
            const invU = 1 - u;
            const wTL = invU * invV;
            const wTR = u * invV;
            const wBL = invU * v;
            const wBR = u * v;

            const dR =
              cornerOffsets[baseTL] * wTL +
              cornerOffsets[baseTR] * wTR +
              cornerOffsets[baseBL] * wBL +
              cornerOffsets[baseBR] * wBR;
            const dG =
              cornerOffsets[baseTL + 1] * wTL +
              cornerOffsets[baseTR + 1] * wTR +
              cornerOffsets[baseBL + 1] * wBL +
              cornerOffsets[baseBR + 1] * wBR;
            const dB =
              cornerOffsets[baseTL + 2] * wTL +
              cornerOffsets[baseTR + 2] * wTR +
              cornerOffsets[baseBL + 2] * wBL +
              cornerOffsets[baseBR + 2] * wBR;

            const r = t.rgba[sIdx];
            const g = t.rgba[sIdx + 1];
            const b = t.rgba[sIdx + 2];
            const luma = 0.299 * r + 0.587 * g + 0.114 * b;
            const env = smoothstep(14, 56, luma) * smoothstep(254, 232, luma);

            const o = (dstRow + gx) * 4;
            outData[o] = Math.max(0, Math.min(255, Math.round(r + dR * env)));
            outData[o + 1] = Math.max(0, Math.min(255, Math.round(g + dG * env)));
            outData[o + 2] = Math.max(0, Math.min(255, Math.round(b + dB * env)));
            outData[o + 3] = 255;
          }
        }
      }

      applyLowFreqTouchSeamPolish(outData, canvasW, canvasH, touchingSeams, 5);
    }

    // Bridge microscopic <= 6 px Lambert-93 rounding hairline cracks bounded on opposite sides (never alters real holes!)
    const maxSlitPx = 6;
    for (let y = 0; y < canvasH; y++) {
      const row = y * canvasW;
      let x = 0;
      while (x < canvasW) {
        if (outData[(row + x) * 4 + 3] >= 200) {
          x++;
          continue;
        }
        const xStart = x;
        while (x < canvasW && outData[(row + x) * 4 + 3] < 200 && x - xStart <= maxSlitPx + 1) {
          x++;
        }
        const gap = x - xStart;
        if (gap > 0 && gap <= maxSlitPx && xStart > 0 && x < canvasW && outData[(row + x) * 4 + 3] >= 200) {
          const lIdx = (row + xStart - 1) * 4;
          const rIdx = (row + x) * 4;
          for (let gx = xStart; gx < x; gx++) {
            const t = (gx - xStart + 1) / (gap + 1);
            const o = (row + gx) * 4;
            outData[o] = Math.round(outData[lIdx] * (1 - t) + outData[rIdx] * t);
            outData[o + 1] = Math.round(outData[lIdx + 1] * (1 - t) + outData[rIdx + 1] * t);
            outData[o + 2] = Math.round(outData[lIdx + 2] * (1 - t) + outData[rIdx + 2] * t);
            outData[o + 3] = 255;
          }
        }
      }
    }
    for (let x = 0; x < canvasW; x++) {
      let y = 0;
      while (y < canvasH) {
        if (outData[(y * canvasW + x) * 4 + 3] >= 200) {
          y++;
          continue;
        }
        const yStart = y;
        while (y < canvasH && outData[(y * canvasW + x) * 4 + 3] < 200 && y - yStart <= maxSlitPx + 1) {
          y++;
        }
        const gap = y - yStart;
        if (gap > 0 && gap <= maxSlitPx && yStart > 0 && y < canvasH && outData[(y * canvasW + x) * 4 + 3] >= 200) {
          const tIdx = ((yStart - 1) * canvasW + x) * 4;
          const bIdx = (y * canvasW + x) * 4;
          for (let gy = yStart; gy < y; gy++) {
            const t = (gy - yStart + 1) / (gap + 1);
            const o = (gy * canvasW + x) * 4;
            outData[o] = Math.round(outData[tIdx] * (1 - t) + outData[bIdx] * t);
            outData[o + 1] = Math.round(outData[tIdx + 1] * (1 - t) + outData[bIdx + 1] * t);
            outData[o + 2] = Math.round(outData[tIdx + 2] * (1 - t) + outData[bIdx + 2] * t);
            outData[o + 3] = 255;
          }
        }
      }
    }

    if (unifyOcean) {
      unifyOpenOceanPass(
        outData,
        canvasW,
        canvasH,
        pxPerM,
        cMinX - globalMinX,
        cMinY - globalMinY,
      );
    }

    outCtx.putImageData(outImg, 0, 0);
    // Always preserve full alpha transparency (PNG for small clusters, transparent WebP for huge clusters -> ZERO black boxes!)
    const dataUrl = canvasToTransparentDataUrl(outCanvas, canvasW * canvasH);

    blendedClusters.push({
      id: `cluster_${cIdx}_${loadedTiles.length}t`,
      dataUrl,
      leftM: cMinX - globalMinX,
      topM: cMinY - globalMinY,
      widthM,
      heightM,
      pixelWidth: canvasW,
      pixelHeight: canvasH,
      tileCount: loadedTiles.length,
      hasOverlap: clusterHasOverlap,
      overlapM: Math.round(clusterMaxOverlapM),
      modeLabel: clusterHasOverlap
        ? `Fusion multi-bandes · recouvrement ${Math.round(clusterMaxOverlapM)} m`
        : 'Égalisation radiométrique globale',
    });
    totalTilesBlended += loadedTiles.length;
  }

  const result: BlendedMosaicResult = {
    clusters: blendedClusters,
    hasAnyOverlap,
    maxOverlapM: Math.round(maxOverlapM),
    totalTilesBlended,
    durationMs: Math.round(performance.now() - t0),
    cached: false,
  };

  // Store in memory immediately AND persist to server database + disk cache when authenticated
  if (fingerprint && blendedClusters.length > 0 && !signal?.aborted) {
    putMemoryMosaicCache(fingerprint, { ...result, cached: true });
    void (async () => {
      try {
        const { auth } = await import('../lib/firebase');
        const token = auth.currentUser ? await auth.currentUser.getIdToken() : null;
        if (!token) return;
        await fetch(`/api/mosaic/cache/${encodeURIComponent(fingerprint)}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ ...result, view }),
        });
      } catch {
        // Non-fatal: mosaic remains cached in memory
      }
    })();
  }

  return result;
}

/**
 * Tier 1 Native-HD Viewport Detail Layer (up to 4.0 px/m = native 1024x1024 per 256 m tile = 0.25 m/px!):
 * Seamlessly blends ONLY the ~6-30 tiles currently visible in the zoomed-in viewport using the exact same
 * 3-band Burt-Adelson overlap feathering + hue-guarded radiometric equalization, aligned sub-pixel identically
 * onto the Tier 0 full-map overview. Eliminates all blur when zooming in to 100%-600%!
 */
export async function buildViewportHdMosaic(
  visibleTiles: SeamBlendTileInput[],
  view: MapOrientation,
  referenceOrigin: {
    originE: number;
    originN: number;
    globalMinXM: number;
    globalMinYM: number;
  },
  targetPxPerM: number,
  signal?: AbortSignal,
  options?: { unifyOcean?: boolean },
): Promise<BlendedMosaicResult | null> {
  if (visibleTiles.length === 0 || visibleTiles.length > 48) return null;
  const clampedPxPerM = Math.max(1.5, Math.min(4.0, Math.round(targetPxPerM * 4) / 4));
  const unifyOcean = options?.unifyOcean !== false;
  const cacheKey = `${view}|${clampedPxPerM}|${unifyOcean ? 1 : 0}|${visibleTiles
    .map((t) => `${t.tileId}:${t.imageUrl}`)
    .sort()
    .join(';')}`;

  const memHit = HD_VIEWPORT_CACHE.get(cacheKey);
  if (memHit) {
    HD_VIEWPORT_CACHE.delete(cacheKey);
    HD_VIEWPORT_CACHE.set(cacheKey, memHit);
    return memHit;
  }

  const res = await buildSeamlessBlendedMosaic(visibleTiles, view, signal, {
    unifyOcean,
    bypassCache: true,
    maxCanvasPx: 3072,
    desiredPxPerM: clampedPxPerM,
    referenceOrigin,
  });

  if (res.clusters.length > 0 && !signal?.aborted) {
    HD_VIEWPORT_CACHE.set(cacheKey, res);
    while (HD_VIEWPORT_CACHE.size > MAX_HD_VIEWPORT_ENTRIES) {
      const oldest = HD_VIEWPORT_CACHE.keys().next().value;
      if (oldest) HD_VIEWPORT_CACHE.delete(oldest);
      else break;
    }
  }
  return res;
}
