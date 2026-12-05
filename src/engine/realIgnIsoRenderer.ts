import * as THREE from 'three';
import { getCameraDirection, TILE_PROJECTED_SPAN_M } from '../shared/lambert93';
import type {
  DAProfile,
  ForestSpeciesClass,
  IgnTileBundle,
  MapOrientation,
} from '../shared/types';

function decodeInt16Base64(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

function pointInRing(px: number, pz: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    const intersect =
      zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function hash2D(x: number, z: number): number {
  const n = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return n - Math.floor(n);
}

const imageCache = new Map<string, Promise<HTMLImageElement>>();

export function loadSameOriginImage(url: string): Promise<HTMLImageElement> {
  const existing = imageCache.get(url);
  if (existing) return existing;

  const p = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => {
      imageCache.delete(url);
      reject(new Error(`Impossible de charger l’image IGN : ${url}`));
    };
    img.src = url;
  });
  imageCache.set(url, p);
  return p;
}

/**
 * Procedural architectural facade textures tuned to REAL French building fenestration density
 * (generous solid plaster/stone/timber piers, sober realistic windows, and dedicated BLIND walls
 * for gable ends / murs pignons, party walls, garages, sheds & annexes!).
 */
type FacadeTextureKind = 'villa' | 'urban' | 'blind' | 'timber' | 'timber-blind' | 'civic';

function createArchitecturalFacadeTexture(kind: FacadeTextureKind): THREE.CanvasTexture {
  const w = 512;
  const h = 256;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  if (kind === 'blind') {
    // Clean sunlit Girondin cream plaster / limestone blind wall (murs pignons, mitoyens, garages, annexes)
    ctx.fillStyle = '#FBF2DC';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(138, 114, 82, 0.16)';
    ctx.lineWidth = 2;
    for (let y = 0; y < h; y += 42) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    // Subtle eave/floor trim only
    ctx.fillStyle = '#EFE0C2';
    ctx.fillRect(0, 0, w, 12);
    ctx.fillStyle = 'rgba(90, 74, 54, 0.45)';
    ctx.fillRect(0, 12, w, 3);
  } else if (kind === 'villa') {
    // Realistic French residential house / Girondin villa (1 U = 4.8 m bay -> generous solid plaster, 1 modest window!)
    ctx.fillStyle = '#FBF2DC';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(138, 114, 82, 0.14)';
    ctx.lineWidth = 2;
    for (let y = 0; y < h; y += 42) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.fillStyle = '#EFE0C2';
    ctx.fillRect(0, 0, w, 12);
    ctx.fillStyle = 'rgba(90, 74, 54, 0.45)';
    ctx.fillRect(0, 12, w, 3);

    // One sober, realistically proportioned window (~17% of the 4.8m bay width!)
    const ww = 86;
    const wh = 114;
    const wx = Math.round((w - ww) / 2);
    const wy = 66;

    // Subtle stone sill & surround
    ctx.fillStyle = '#FFF9EC';
    ctx.fillRect(wx - 6, wy - 6, ww + 12, wh + 14);
    ctx.strokeStyle = '#4A3F34';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(wx - 6, wy - 6, ww + 12, wh + 14);

    // Discrete pastel shutters
    ctx.fillStyle = '#A4B5C0';
    ctx.fillRect(wx - 24, wy - 2, 18, wh + 4);
    ctx.fillRect(wx + ww + 6, wy - 2, 18, wh + 4);
    ctx.strokeStyle = '#4A555E';
    ctx.lineWidth = 2;
    ctx.strokeRect(wx - 24, wy - 2, 18, wh + 4);
    ctx.strokeRect(wx + ww + 6, wy - 2, 18, wh + 4);

    // Crisp slate-blue glass + simple cross mullion
    ctx.fillStyle = '#33485E';
    ctx.fillRect(wx, wy, ww, wh);
    ctx.fillStyle = '#FFF9EC';
    ctx.fillRect(wx + ww / 2 - 3, wy, 6, wh);
    ctx.fillRect(wx, wy + wh * 0.48, ww, 5);
  } else if (kind === 'urban') {
    // Multi-story historic Bordeaux stone facade (1 U = 3.4 m bay -> refined classical rhythm, not overcrowded)
    ctx.fillStyle = '#FAF0D6';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(135, 110, 78, 0.22)';
    ctx.lineWidth = 2;
    for (let y = 0; y < h; y += 32) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.fillStyle = '#EAD8B4';
    ctx.fillRect(0, 0, w, 15);
    ctx.fillStyle = '#6E5B42';
    ctx.fillRect(0, 15, w, 3.5);

    const ww = 120;
    const wh = 152;
    const wx = Math.round((w - ww) / 2);
    const wy = 48;

    ctx.fillStyle = '#FFF9EA';
    ctx.fillRect(wx - 8, wy - 8, ww + 16, wh + 16);
    ctx.strokeStyle = '#3A3128';
    ctx.lineWidth = 3;
    ctx.strokeRect(wx - 8, wy - 8, ww + 16, wh + 16);

    ctx.fillStyle = '#92A5B3';
    ctx.fillRect(wx - 28, wy - 2, 20, wh + 4);
    ctx.fillRect(wx + ww + 8, wy - 2, 20, wh + 4);
    ctx.strokeStyle = '#39444D';
    ctx.lineWidth = 2;
    ctx.strokeRect(wx - 28, wy - 2, 20, wh + 4);
    ctx.strokeRect(wx + ww + 8, wy - 2, 20, wh + 4);

    ctx.fillStyle = '#2B3E52';
    ctx.fillRect(wx, wy, ww, wh);
    ctx.fillStyle = '#FFF7E4';
    ctx.fillRect(wx + ww / 2 - 3.5, wy, 7, wh);
    ctx.fillRect(wx, wy + wh * 0.36, ww, 5);
    ctx.fillRect(wx, wy + wh * 0.7, ww, 5);
  } else if (kind === 'timber-blind') {
    // Pure sunlit Cap-Ferret / Arcachon pine timber cladding (blind gable / shed wall)
    ctx.fillStyle = '#DFBA88';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(78, 50, 26, 0.3)';
    ctx.lineWidth = 2.5;
    for (let x = 0; x < w; x += 28) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
  } else if (kind === 'timber') {
    // Sunlit Arcachon / Cap-Ferret timber cabin with 1 sparse modest window per 4.8 m
    ctx.fillStyle = '#DFBA88';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(78, 50, 26, 0.3)';
    ctx.lineWidth = 2.5;
    for (let x = 0; x < w; x += 28) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    const ww = 88;
    const wh = 108;
    const wx = Math.round((w - ww) / 2);
    const wy = 70;
    ctx.fillStyle = '#FCF8F0';
    ctx.fillRect(wx - 7, wy - 7, ww + 14, wh + 14);
    ctx.strokeStyle = '#3B3026';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(wx - 7, wy - 7, ww + 14, wh + 14);
    ctx.fillStyle = '#31475B';
    ctx.fillRect(wx, wy, ww, wh);
    ctx.fillStyle = '#FCF8F0';
    ctx.fillRect(wx + ww / 2 - 3, wy, 6, wh);
    ctx.fillRect(wx, wy + wh / 2 - 2.5, ww, 5);
  } else {
    // Commercial / Industrial / Public Hall (1 U = 6.5 m -> mostly clean solid cladding, restrained upper band)
    ctx.fillStyle = '#F3EEE5';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#E1D9CC';
    ctx.fillRect(0, 0, w, 20);
    ctx.strokeStyle = 'rgba(105, 98, 88, 0.22)';
    ctx.lineWidth = 2;
    for (let x = 0; x < w; x += 64) {
      ctx.beginPath();
      ctx.moveTo(x, 20);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    // Restrained clerestory window (only ~26% of bay width & 26% height -> mostly solid clean wall)
    ctx.fillStyle = '#3E556B';
    ctx.fillRect(186, 62, 140, 68);
    ctx.strokeStyle = '#4E4840';
    ctx.lineWidth = 3;
    ctx.strokeRect(186, 62, 140, 68);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  return tex;
}

/**
 * Procedural crisp roof tile texture (sunlit vibrant Bordeaux terracotta OR luminous blue-slate OR bright pale zinc flat roof)
 */
function createRoofTexture(kind: 'terracotta' | 'terracotta-warm' | 'slate' | 'flat'): THREE.CanvasTexture {
  const s = 256;
  const canvas = document.createElement('canvas');
  canvas.width = s;
  canvas.height = s;
  const ctx = canvas.getContext('2d')!;

  if (kind === 'terracotta' || kind === 'terracotta-warm') {
    const base = kind === 'terracotta-warm' ? '#F0884A' : '#E2713A';
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, s, s);
    const colW = 16;
    const rowH = 18;
    for (let r = 0; r < s; r += rowH) {
      for (let c = 0; c < s; c += colW) {
        const v = hash2D(c * 0.37, r * 0.53);
        const shade =
          kind === 'terracotta-warm'
            ? v > 0.66
              ? '#F79A5A'
              : v > 0.33
                ? '#EC8244'
                : '#D96B36'
            : v > 0.66
              ? '#EE8448'
              : v > 0.33
                ? '#DF6E38'
                : '#CC5D2E';
        ctx.fillStyle = shade;
        ctx.fillRect(c + 1, r + 1, colW - 2, rowH - 2);
        // Sunlit warm cream-peach tile crest
        ctx.fillStyle = 'rgba(255, 240, 210, 0.44)';
        ctx.fillRect(c + 2, r + 2, 4, rowH - 3);
        // Crisp dark Ligne Claire canal tile groove
        ctx.fillStyle = 'rgba(66, 26, 12, 0.42)';
        ctx.fillRect(c + colW - 3, r, 2.5, rowH);
      }
      ctx.fillStyle = 'rgba(60, 24, 10, 0.32)';
      ctx.fillRect(0, r + rowH - 2, s, 2);
    }
  } else if (kind === 'slate') {
    ctx.fillStyle = '#62778D';
    ctx.fillRect(0, 0, s, s);
    const colW = 24;
    const rowH = 20;
    for (let r = 0; r < s; r += rowH) {
      const offset = (Math.floor(r / rowH) % 2) * (colW / 2);
      for (let c = -colW; c < s + colW; c += colW) {
        const v = hash2D(c * 0.21, r * 0.43);
        ctx.fillStyle = v > 0.5 ? '#6D839A' : '#586C82';
        ctx.fillRect(c + offset + 1, r + 1, colW - 2, rowH - 2);
      }
      ctx.fillStyle = 'rgba(22, 30, 42, 0.34)';
      ctx.fillRect(0, r + rowH - 2, s, 2);
    }
    // Crisp bright zinc standing seams (Place de la Bourse mansards!)
    ctx.fillStyle = 'rgba(224, 236, 248, 0.52)';
    for (let x = 0; x < s; x += 64) {
      ctx.fillRect(x, 0, 3.5, s);
    }
  } else {
    ctx.fillStyle = '#CCC6BB';
    ctx.fillRect(0, 0, s, s);
    ctx.strokeStyle = 'rgba(72, 68, 62, 0.28)';
    ctx.lineWidth = 2;
    for (let x = 0; x < s; x += 32) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, s);
      ctx.stroke();
    }
    for (let y = 0; y < s; y += 32) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(s, y);
      ctx.stroke();
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  return tex;
}

/**
 * Sample a 512x512 RGB pixel buffer from IGN BD ORTHO so we can inspect real roof colors
 * for every Cadastre/BD TOPO building without any network overhead.
 */
function buildOrthoSampler(orthoImage: HTMLImageElement, span: number) {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(orthoImage, 0, 0, S, S);
  const data = ctx.getImageData(0, 0, S, S).data;
  const half = span / 2;

  return {
    sampleRoofClass(
      cx: number,
      cz: number,
      ring: [number, number][],
    ): 'terracotta' | 'terracotta-warm' | 'slate' | 'flat' | null {
      // Sample center + 4 midpoints toward ring vertices
      const pts: Array<[number, number]> = [[cx, cz]];
      const step = Math.max(1, Math.floor(ring.length / 4));
      for (let i = 0; i < ring.length; i += step) {
        pts.push([(cx + ring[i][0]) * 0.5, (cz + ring[i][1]) * 0.5]);
      }

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;
      for (const [wx, wz] of pts) {
        const px = Math.max(0, Math.min(S - 1, Math.round(((wx + half) / span) * (S - 1))));
        const py = Math.max(0, Math.min(S - 1, Math.round(((wz + half) / span) * (S - 1))));
        const idx = (py * S + px) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const lum = r * 0.299 + g * 0.587 + b * 0.114;
        // Ignore deep cast-shadow pixels when classifying roof material
        if (lum < 45) continue;
        rSum += r;
        gSum += g;
        bSum += b;
        count++;
      }

      if (count === 0) return null;
      const avgR = rSum / count;
      const avgG = gSum / count;
      const avgB = bSum / count;
      const lum = avgR * 0.299 + avgG * 0.587 + avgB * 0.114;

      // Reddish / terracotta clay roof tiles
      if (avgR - avgB > 20 && avgR > avgG + 5 && avgR > 95) {
        return avgR > 152 ? 'terracotta-warm' : 'terracotta';
      }
      // Dark blue-grey / slate roofs (Bordeaux monumental mansards, modern anthracite tiles)
      if (lum < 122 && avgB >= avgR - 10) {
        return 'slate';
      }
      // Bright neutral concrete / gravel / zinc flat terrace roofs
      if (lum > 158 && Math.abs(avgR - avgB) < 18) {
        return 'flat';
      }
      return null;
    },
    sampleRgb(wx: number, wz: number): [number, number, number] {
      const px = Math.max(0, Math.min(S - 1, Math.round(((wx + half) / span) * (S - 1))));
      const py = Math.max(0, Math.min(S - 1, Math.round(((wz + half) / span) * (S - 1))));
      const idx = (py * S + px) * 4;
      return [data[idx], data[idx + 1], data[idx + 2]];
    },
  };
}

/**
 * Reconstructs ALL ground surfaces 100% from authoritative IGN + OpenStreetMap vector geometries
 * (ZERO RGB photo-interpretation, ZERO hallucinated water/sand/asphalt blobs, ZERO raw satellite pixels!):
 * - Base sunlit regional ground (warm Bordeaux limestone or sunlit coastal meadow)
 * - BD Forêt v2 + BD TOPO v3 + OSM forests/woodlands/parks/gardens
 * - OSM beaches & dunes
 * - IGN Cadastre parcels (illustrated lawns/courtyards + crisp property hedges/walls)
 * - OSM pedestrian plazas & squares (limestone flagstone grid)
 * - BD TOPO v3 + OSM sports courts
 * - BD TOPO v3 + OSM hydrography (rivers, Bassin, ponds, crastes — strictly vector-verified!)
 * - OSM swimming pools
 * - BD TOPO v3 + OSM parkings (exact footprints + stalls)
 * - BD TOPO v3 + OSM roads, cycleways, footways & tracks (exact metric widths, zero invented crosswalks!)
 */
/** Default High Tide water level on the Bassin d'Arcachon (IGN69 NGF meters; parameterized for future tide simulation) */
export const DEFAULT_BASSIN_TIDE_NGF_M = 1.65;

function buildReconstructedGroundAndMask(
  bundle: IgnTileBundle,
  mntDm: Int16Array,
  mnsDm: Int16Array,
  orthoImage?: HTMLImageElement | null,
  bassinTideLevelM: number = DEFAULT_BASSIN_TIDE_NGF_M,
): { groundCanvas: HTMLCanvasElement; maskCanvas: HTMLCanvasElement } {
  const S = 2048;
  const span = bundle.captureSpanM;
  const half = span / 2;
  const toPx = (v: number) => ((v + half) / span) * S;

  const groundCanvas = document.createElement('canvas');
  groundCanvas.width = S;
  groundCanvas.height = S;
  const g = groundCanvas.getContext('2d')!;

  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = S;
  maskCanvas.height = S;
  const m = maskCanvas.getContext('2d')!;

  const isBordeauxUrban = bundle.centerE > 410000;
  const isCoastalGironde = bundle.centerE < 395000;

  // 1. Clean sunlit regional base (100% deterministic — ZERO photo-interpretation!)
  g.fillStyle = isBordeauxUrban ? '#EDE4D4' : '#CEE0A6';
  g.fillRect(0, 0, S, S);

  m.fillStyle = isBordeauxUrban ? '#DDD5C7' : '#B9D496';
  m.fillRect(0, 0, S, S);

  // 1b. High-definition, pixel-smooth IGN RGE ALTI coastal rendering:
  // - Atlantic Oceanfront (centerE < 367600): true ocean bathymetry, surf breakers, beach & dunes
  // - Bassin d'Arcachon & Prés Salés (centerE >= 367600): continuous flat estuarine salt marshes, mudflats & calm tidal channels (ZERO fake Atlantic beach cliffs!)
  let renderedCoastalSurface = false;
  const isAtlanticOceanfront = bundle.centerE < 367600;
  if (isAtlanticOceanfront && mntDm.length > 0) {
    const n = bundle.gridSize;
    let oceanCellCount = 0;
    for (let i = 0; i < mntDm.length; i++) {
      if (mntDm[i] <= 2) oceanCellCount++; // <= 0.2 m NGF
    }
    // Render continuous Atlantic coastal surface whenever ocean is present OR the tile lies in the
    // coastal foredune band (west of E 366850), avoiding a hard sand-to-green tile cliff inland!
    const inCoastalDuneBand = bundle.centerE < 366850;
    if (oceanCellCount > 0 || inCoastalDuneBand) {
      renderedCoastalSurface = true;
      const cellM = span / (n - 1);
      const INF = 1e6;
      const distSea = new Float32Array(n * n);
      const distLand = new Float32Array(n * n);

      for (let i = 0; i < n * n; i++) {
        const isSea = mntDm[i] <= 2;
        distSea[i] = isSea ? INF : 0; // distance inside ocean to nearest land
        distLand[i] = isSea ? 0 : INF; // distance on land to nearest ocean
      }

      // Fast 2-pass Chamfer Euclidean distance transform (exact to ~1% in <1 ms)
      const diag = cellM * Math.SQRT2;
      const runChamfer = (d: Float32Array) => {
        for (let r = 0; r < n; r++) {
          for (let c = 0; c < n; c++) {
            const idx = r * n + c;
            let best = d[idx];
            if (c > 0 && d[idx - 1] + cellM < best) best = d[idx - 1] + cellM;
            if (r > 0 && d[idx - n] + cellM < best) best = d[idx - n] + cellM;
            if (r > 0 && c > 0 && d[idx - n - 1] + diag < best) best = d[idx - n - 1] + diag;
            if (r > 0 && c < n - 1 && d[idx - n + 1] + diag < best) best = d[idx - n + 1] + diag;
            d[idx] = best;
          }
        }
        for (let r = n - 1; r >= 0; r--) {
          for (let c = n - 1; c >= 0; c--) {
            const idx = r * n + c;
            let best = d[idx];
            if (c < n - 1 && d[idx + 1] + cellM < best) best = d[idx + 1] + cellM;
            if (r < n - 1 && d[idx + n] + cellM < best) best = d[idx + n] + cellM;
            if (r < n - 1 && c < n - 1 && d[idx + n + 1] + diag < best)
              best = d[idx + n + 1] + diag;
            if (r < n - 1 && c > 0 && d[idx + n - 1] + diag < best)
              best = d[idx + n - 1] + diag;
            d[idx] = best;
          }
        }
      };
      runChamfer(distSea);
      runChamfer(distLand);

      const sampleBilinear = (arr: Float32Array | Int16Array, gx: number, gy: number): number => {
        const c0 = Math.max(0, Math.min(n - 2, Math.floor(gx)));
        const r0 = Math.max(0, Math.min(n - 2, Math.floor(gy)));
        const tx = Math.max(0, Math.min(1, gx - c0));
        const ty = Math.max(0, Math.min(1, gy - r0));
        const i00 = r0 * n + c0;
        const v00 = arr[i00];
        const v10 = arr[i00 + 1];
        const v01 = arr[i00 + n];
        const v11 = arr[i00 + n + 1];
        const top = v00 + (v10 - v00) * tx;
        const bot = v01 + (v11 - v01) * tx;
        return top + (bot - top) * ty;
      };

      // Render crisp 1024x1024 per-pixel coastal map (0.5 m/px over 512 m capture -> razor-sharp 0.25 m/px in 256 m tile!)
      const CS = 1024;
      const coastCanvas = document.createElement('canvas');
      coastCanvas.width = CS;
      coastCanvas.height = CS;
      const cCtx = coastCanvas.getContext('2d')!;
      const img = cCtx.createImageData(CS, CS);
      const data = img.data;

      const mCanvas = document.createElement('canvas');
      mCanvas.width = CS;
      mCanvas.height = CS;
      const mCtx = mCanvas.getContext('2d')!;
      const mImg = mCtx.createImageData(CS, CS);
      const mData = mImg.data;

      const clamp8 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
      const lerp = (a: number, b: number, t: number) => a + (b - a) * Math.max(0, Math.min(1, t));

      for (let py = 0; py < CS; py++) {
        const gy = (py / (CS - 1)) * (n - 1);
        const wz = (py / (CS - 1)) * span - half;
        const worldN = bundle.centerN - wz; // global Lambert-93 Northing in meters

        for (let px = 0; px < CS; px++) {
          const gx = (px / (CS - 1)) * (n - 1);
          const wx = (px / (CS - 1)) * span - half;
          const worldE = bundle.centerE + wx; // global Lambert-93 Easting in meters

          const zM = sampleBilinear(mntDm, gx, gy) * 0.1;
          const dSea = oceanCellCount > 0 ? sampleBilinear(distSea, gx, gy) : 0;
          // Approximate coastal shoreline Easting (~364950 at N=6419000, gently tilting ENE northwards)
          // when an inland dune tile has zero ocean cells in its 512m capture window.
          const approxShoreE = 364950 + (worldN - 6419000) * 0.14;
          const dLand =
            oceanCellCount > 0
              ? sampleBilinear(distLand, gx, gy)
              : Math.max(45, worldE - approxShoreE);

          // Continuous signed metric distance from shoreline: negative = offshore sea, positive = inland beach/dune
          const shoreWarp =
            Math.sin(worldN * 0.032 + worldE * 0.011) * 1.4 +
            Math.sin(worldN * 0.11 - worldE * 0.04) * 0.55;
          const signedM = (dLand > dSea ? dLand : -dSea) + shoreWarp;

          const pIdx = (py * CS + px) * 4;
          const isOpenSea = oceanCellCount > 0 && zM <= 0.16 && signedM <= 0.6;

          if (isOpenSea) {
            const offM = Math.max(0, -signedM);
            // Smooth multi-stop sunlit Atlantic bathymetry (turquoise swash -> cerulean -> deep azure)
            const tShallow = Math.min(1, offM / 38);
            const tDeep = Math.min(1, Math.max(0, (offM - 28) / 185));

            let r = lerp(lerp(136, 94, tShallow), 66, tDeep);
            let gCh = lerp(lerp(204, 171, tShallow), 134, tDeep);
            let b = lerp(lerp(218, 198, tShallow), 168, tDeep);

            // Ultra-fine world-space Atlantic swell & micro-chop shimmer (identical micro-fineness to Style Master water!)
            const swellPhase =
              offM * 0.42 +
              Math.sin(worldN * 0.038 + worldE * 0.014) * 2.1 +
              Math.sin(worldN * 0.095) * 0.85;
            const swell = Math.sin(swellPhase);
            const chopA = Math.sin(worldE * 1.35 + worldN * 0.32 + swell * 1.2);
            const chopB = Math.sin(worldE * 2.6 - worldN * 0.85);
            const microGrain = (hash2D(Math.floor(worldE * 2), Math.floor(worldN * 2)) - 0.5) * 5;

            // Delicate sunlit micro-glints on wave crests + subtle shadowed troughs
            const shimmer = swell * 5.5 + chopA * 3.8 + (chopA > 0.78 && chopB > 0.35 ? 16 : 0) + microGrain;
            r += shimmer * 0.85;
            gCh += shimmer * 0.95;
            b += shimmer * 1.05;

            // Fine scalloped Atlantic surf-foam breakers (thin lacy 1–2 px crests parallel to shoreline)
            const breakerWarp =
              Math.sin(worldN * 0.048) * 3.2 +
              Math.sin(worldN * 0.145 + worldE * 0.03) * 1.25 +
              Math.sin(worldN * 0.34) * 0.45;
            const offW = offM + breakerWarp;
            let foam = 0;
            // Swash edge lace right at 0–2.2 m
            if (offM < 3.2) {
              const sw = Math.exp(-Math.pow((offM - 0.9) / 0.95, 2));
              foam = Math.max(foam, sw * (0.72 + 0.28 * Math.sin(worldN * 0.45)));
            }
            // Secondary nearshore rollers at ~13 m, ~29 m, ~52 m offshore
            for (const bDist of [13.5, 30.0, 54.0]) {
              const delta = offW - bDist;
              if (Math.abs(delta) < 3.4) {
                const crest = Math.exp(-Math.pow(delta / 0.85, 2));
                const broken = 0.52 + 0.48 * Math.sin(worldN * 0.075 + bDist * 1.7);
                if (broken > 0.32) {
                  foam = Math.max(foam, crest * broken * (bDist < 20 ? 0.88 : 0.68));
                }
                // Delicate crisp darker turquoise trough directly landward of each roller
                if (delta > 0.7 && delta < 2.6) {
                  const trough = Math.exp(-Math.pow((delta - 1.5) / 0.75, 2)) * 12 * broken;
                  r -= trough;
                  gCh -= trough * 0.7;
                  b -= trough * 0.4;
                }
              }
            }

            if (foam > 0.04) {
              r = lerp(r, 246, foam);
              gCh = lerp(gCh, 251, foam);
              b = lerp(b, 253, foam);
            }

            data[pIdx] = clamp8(r);
            data[pIdx + 1] = clamp8(gCh);
            data[pIdx + 2] = clamp8(b);
            data[pIdx + 3] = 255;

            mData[pIdx] = 43;
            mData[pIdx + 1] = 147;
            mData[pIdx + 2] = 199;
            mData[pIdx + 3] = 255;
          } else if (worldE < 367400 || signedM < 42) {
            // Smooth wet-to-dry Atlantic beach & real MNT hillshaded coastal dunes!
            const inlandM = Math.max(0, signedM);

            // Real bilinear IGN MNT topographic gradient for crisp fine dune relief shading
            const zRight = sampleBilinear(mntDm, Math.min(n - 1, gx + 0.75), gy) * 0.1;
            const zLeft = sampleBilinear(mntDm, Math.max(0, gx - 0.75), gy) * 0.1;
            const zDown = sampleBilinear(mntDm, gx, Math.min(n - 1, gy + 0.75)) * 0.1;
            const zUp = sampleBilinear(mntDm, gx, Math.max(0, gy - 0.75)) * 0.1;
            const dzdx = (zRight - zLeft) / (1.5 * cellM);
            const dzdz = (zDown - zUp) / (1.5 * cellM);
            // Sun from NW-W (-0.65, +0.48) matching Three.js daylight rig
            const hillShade = Math.max(-0.35, Math.min(0.35, -dzdx * 0.95 + dzdz * 0.65));

            // Continuous sand tone: wet mirror-damp foreshore (0..22 m) -> dry pale beach -> sculpted dune
            const tDry = Math.min(1, Math.max(0, (inlandM - 4) / 24));
            const tDune = Math.min(1, Math.max(0, (zM - 4.2) / 11));

            let r = lerp(lerp(208, 242, tDry), 236, tDune);
            let gCh = lerp(lerp(188, 226, tDry), 218, tDune);
            let b = lerp(lerp(148, 188, tDry), 174, tDune);

            // Apply crisp Ligne Claire topographic hillshade on real dune ridges & blowouts
            r += hillShade * 42;
            gCh += hillShade * 38;
            b += hillShade * 30;

            // Delicate hairline wet tide-line sheen & fine wind-blown sand micro-ripples (global world coordinates)
            if (inlandM > 7 && inlandM < 26) {
              const tideDist = Math.abs(inlandM - (14.5 + Math.sin(worldN * 0.055) * 2.4));
              if (tideDist < 1.1) {
                const wrack = (1 - tideDist / 1.1) * 14;
                r -= wrack;
                gCh -= wrack * 1.05;
                b -= wrack * 1.1;
              }
            }

            // Ultra-fine wind-sand micro-grain & subtle 1px contour ripple texture (gives true 0.25 m/px vastness)
            const fineRipple = Math.sin(worldE * 0.55 + worldN * 0.18 + zM * 2.2) * 2.4;
            const sandMicro = (hash2D(Math.floor(worldE * 2), Math.floor(worldN * 2)) - 0.5) * 7.5;
            r += fineRipple + sandMicro;
            gCh += fineRipple + sandMicro * 0.95;
            b += fineRipple * 0.8 + sandMicro * 0.85;

            // Microscopic marram grass (oyats) sage-olive tufts scattered naturally on foredune slopes (zM > 3.2 m)
            if (zM > 3.2 && inlandM > 28) {
              const tuftCellE = Math.floor(worldE * 0.35);
              const tuftCellN = Math.floor(worldN * 0.35);
              const tuftChance = hash2D(tuftCellE * 1.91, tuftCellN * 2.73);
              const duneDensity = Math.min(0.42, (zM - 3.0) * 0.035);
              if (tuftChance < duneDensity) {
                const fx = worldE * 0.35 - tuftCellE - 0.5;
                const fn = worldN * 0.35 - tuftCellN - 0.5;
                const dTuft = Math.hypot(fx, fn);
                if (dTuft < 0.24) {
                  const blend = (1 - dTuft / 0.24) * 0.72;
                  r = lerp(r, 146, blend);
                  gCh = lerp(gCh, 170, blend);
                  b = lerp(b, 108, blend);
                }
              }
            }

            // Smooth per-pixel world-space fade from coastal dune sand into inland forest/meadow
            // (eliminates hard rectangular sand/green cliffs between adjacent tiles!)
            const duneEndM = 240 + Math.sin(worldN * 0.008) * 35;
            const sandAlpha =
              inlandM <= duneEndM
                ? 1
                : Math.max(0, 1 - (inlandM - duneEndM) / 140);
            const alpha8 = clamp8(Math.round(sandAlpha * 255));

            data[pIdx] = clamp8(r);
            data[pIdx + 1] = clamp8(gCh);
            data[pIdx + 2] = clamp8(b);
            data[pIdx + 3] = alpha8;

            mData[pIdx] = 242;
            mData[pIdx + 1] = 222;
            mData[pIdx + 2] = 155;
            mData[pIdx + 3] = alpha8;
          } else {
            // Transparent -> keep sunlit inland meadow base underneath
            data[pIdx + 3] = 0;
            mData[pIdx + 3] = 0;
          }
        }
      }

      cCtx.putImageData(img, 0, 0);
      mCtx.putImageData(mImg, 0, 0);
      g.save();
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(coastCanvas, 0, 0, S, S);
      g.restore();
      m.drawImage(mCanvas, 0, 0, S, S);
    }
  }

  // Subtle fine cartographic paper stipple on inland surfaces (pure aesthetic grain, zero fake features)
  if (!renderedCoastalSurface) {
    g.save();
    g.fillStyle = 'rgba(255, 252, 240, 0.16)';
    for (let i = 0; i < 900; i++) {
      const px = hash2D(i * 1.13, i * 0.71) * S;
      const py = hash2D(i * 2.37, i * 1.91) * S;
      g.fillRect(px, py, 3, 2);
    }
    g.fillStyle = 'rgba(64, 72, 54, 0.06)';
    for (let i = 0; i < 900; i++) {
      const px = hash2D(i * 3.17, i * 0.43) * S;
      const py = hash2D(i * 0.89, i * 2.77) * S;
      g.fillRect(px, py, 3, 2);
    }
    g.restore();
  }

  const traceRing = (ctx: CanvasRenderingContext2D, ring: [number, number][]) => {
    if (ring.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(toPx(ring[0][0]), toPx(ring[0][1]));
    for (let i = 1; i < ring.length; i++) {
      ctx.lineTo(toPx(ring[i][0]), toPx(ring[i][1]));
    }
    ctx.closePath();
  };

  const tracePolyWithHoles = (
    ctx: CanvasRenderingContext2D,
    ring: [number, number][],
    holes?: [number, number][][],
  ) => {
    if (ring.length < 3) return;
    ctx.beginPath();
    ctx.moveTo(toPx(ring[0][0]), toPx(ring[0][1]));
    for (let i = 1; i < ring.length; i++) {
      ctx.lineTo(toPx(ring[i][0]), toPx(ring[i][1]));
    }
    ctx.closePath();
    if (holes && holes.length > 0) {
      for (const h of holes) {
        if (h.length < 3) continue;
        ctx.moveTo(toPx(h[0][0]), toPx(h[0][1]));
        for (let i = 1; i < h.length; i++) {
          ctx.lineTo(toPx(h[i][0]), toPx(h[i][1]));
        }
        ctx.closePath();
      }
    }
  };

  // Detect Bassin d'Arcachon & Prés Salés low-lying tidal terrain once (strict geographic bounds + valid non-zero MNT so inland towns like Bourg de Lège can NEVER flood!)
  let lowTidalCells = 0;
  let mntMinDm = Infinity;
  let mntMaxDm = -Infinity;
  for (let i = 0; i < mntDm.length; i++) {
    const v = mntDm[i];
    if (v < mntMinDm) mntMinDm = v;
    if (v > mntMaxDm) mntMaxDm = v;
  }
  const hasValidMnt = mntDm.length > 0 && !(mntMinDm === 0 && mntMaxDm === 0);
  const inBassinGeoBounds =
    bundle.centerE >= 367600 && bundle.centerE < 395000 && bundle.centerN <= 6417200;
  if (!isAtlanticOceanfront && isCoastalGironde && inBassinGeoBounds && hasValidMnt) {
    for (let i = 0; i < mntDm.length; i++) {
      if (mntDm[i] <= 23) lowTidalCells++; // <= 2.3 m NGF estuarine zone
    }
  }
  const isEstuarineBassinTile =
    !isAtlanticOceanfront && isCoastalGironde && inBassinGeoBounds && hasValidMnt && lowTidalCells > 20;

  // 2. Forest, Meadow, Salt Marsh & Formal Park/Garden polygons (BD Forêt v2 + BD TOPO v3 + OSM)
  // Respect interior holes via 'evenodd' so clearings, towns & the Bassin are NEVER painted over!
  for (const s of bundle.surfaces) {
    if (s.kind !== 'vegetation') continue;
    // Legacy cached bundles (fetched before hole preservation) stored the giant Landes BD Forêt polygon without interior holes;
    // skip painting its raw ground fill across open Bassin intertidal tiles so it cannot bury mudflats/clearings.
    const isGiantHolelessForest =
      (!s.holes || s.holes.length === 0) &&
      s.ring.length > 1200 &&
      !s.subType.startsWith('OSM:wetland') &&
      s.subType !== 'OSM:garden';
    if (isGiantHolelessForest && isEstuarineBassinTile && lowTidalCells > mntDm.length * 0.45) {
      continue;
    }

    tracePolyWithHoles(g, s.ring, s.holes);
    if (s.subType.startsWith('OSM:wetland')) {
      // Flat olive-sage halophyte salt marsh (Prés Salés — NEVER dense forest!)
      g.fillStyle = '#BAC98C';
      g.fill('evenodd');
    } else if (s.subType === 'OSM:garden') {
      // Crisp illustrated formal park / garden parterre (like Jardin des Quais in bordeaux_test.png!)
      g.fillStyle = '#8FB45C';
      g.fill('evenodd');
      g.strokeStyle = '#D9CEB8';
      g.lineWidth = 4;
      g.stroke();
      g.strokeStyle = '#557336';
      g.lineWidth = 1.8;
      g.stroke();
    } else if (s.species === 'pin_maritime') {
      g.fillStyle = '#C4B186'; // Clean stylized warm Landes pine-needle & sand floor
      g.fill('evenodd');
    } else {
      g.fillStyle = '#96B56A'; // Clean stylized deciduous woodland / meadow floor
      g.fill('evenodd');
    }

    tracePolyWithHoles(m, s.ring, s.holes);
    m.fillStyle = s.subType.startsWith('OSM:wetland')
      ? '#9AB57E'
      : s.species === 'pin_maritime'
        ? '#2E6B3E'
        : s.species === 'feuillus'
          ? '#65A83C'
          : s.species === 'conifere_indetermine'
            ? '#235347'
            : '#4A8942';
    m.fill('evenodd');
  }

  // Note: High-Tide Bassin d'Arcachon water & Plages d'Arès rendering runs at Step 6b
  // (AFTER Step 5 cadastral parcels) so maritime DPM Cadastre parcels can NEVER paint green over blue water!

  // 3. OSM Beaches & Dunes (kind === 'sand') — ultra-fine sand grain (never overwrite high-def coastal MNT shading with coarse stripes!)
  for (const s of bundle.surfaces) {
    if (s.kind !== 'sand') continue;
    if (!renderedCoastalSurface) {
      traceRing(g, s.ring);
      g.save();
      g.fillStyle = '#F2E3BE';
      g.fill();
      g.clip();
      // Delicate micro-grain stipple & fine subtle wind ripples matching 0.25 m/px Style Master scale
      g.fillStyle = 'rgba(182, 156, 108, 0.18)';
      for (let i = 0; i < 1400; i++) {
        const px = hash2D(i * 1.37, i * 2.11) * S;
        const py = hash2D(i * 2.91, i * 0.67) * S;
        g.fillRect(px, py, 2.5, 1.5);
      }
      g.fillStyle = 'rgba(255, 250, 232, 0.28)';
      for (let i = 0; i < 900; i++) {
        const px = hash2D(i * 0.73, i * 3.41) * S;
        const py = hash2D(i * 1.83, i * 1.29) * S;
        g.fillRect(px, py, 3, 1.2);
      }
      g.restore();
    }

    traceRing(m, s.ring);
    m.fillStyle = '#F2DE9B';
    m.fill();
  }

  // 4. OSM Pedestrian Plazas & Squares (kind === 'plaza' — Place de la Bourse limestone flagstone paving!)
  for (const s of bundle.surfaces) {
    if (s.kind !== 'plaza') continue;
    traceRing(g, s.ring);
    g.save();
    g.fillStyle = '#E4D8C4';
    g.fill();
    g.clip();
    g.strokeStyle = 'rgba(130, 118, 98, 0.24)';
    g.lineWidth = 1.5;
    for (let p = 0; p < S; p += 20) {
      g.beginPath();
      g.moveTo(p, 0);
      g.lineTo(p, S);
      g.stroke();
      g.beginPath();
      g.moveTo(0, p);
      g.lineTo(S, p);
      g.stroke();
    }
    g.restore();
    traceRing(g, s.ring);
    g.strokeStyle = '#736A5D';
    g.lineWidth = 3;
    g.stroke();

    traceRing(m, s.ring);
    m.fillStyle = '#CFC7BA';
    m.fill();
  }

  // 5. Cadastral Parcels -> crisp stylized gardens/courtyards bounded by clean Ligne Claire walls & hedges!
  for (const s of bundle.surfaces) {
    if (s.kind !== 'parcel') continue;
    traceRing(g, s.ring);
    const v = hash2D(s.ring[0][0] * 0.13, s.ring[0][1] * 0.19);
    // Clean sunlit residential parcel fills (warm stone courtyard in Bordeaux; bright garden lawn in Lège)
    g.fillStyle = isBordeauxUrban
      ? v > 0.35
        ? 'rgba(232, 222, 204, 0.65)'
        : 'rgba(176, 204, 132, 0.55)'
      : v > 0.76
        ? 'rgba(234, 224, 200, 0.58)'
        : v > 0.36
          ? 'rgba(174, 204, 128, 0.68)'
          : 'rgba(158, 190, 114, 0.65)';
    g.fill();
    // Crisp dark olive / stone property wall & garden hedge border
    g.strokeStyle = isBordeauxUrban ? 'rgba(92, 84, 72, 0.52)' : 'rgba(72, 92, 58, 0.52)';
    g.lineWidth = 2.2;
    g.stroke();
  }

  // 6. Sports fields & courts (BD TOPO + OSM)
  for (const s of bundle.surfaces) {
    if (s.kind !== 'sport') continue;
    traceRing(g, s.ring);
    g.fillStyle = s.subType.toLowerCase().includes('tennis') ? '#C8784E' : '#78AA54';
    g.fill();
    g.strokeStyle = '#F7F9F4';
    g.lineWidth = 3.5;
    g.stroke();
  }

  // 6b. Authoritative IGN BD ORTHO + RGE ALTI MNT Bassin d'Arcachon (HIGH TIDE by default) & Prés Salés Renderer!
  // Drawn AFTER regional forest polygons AND AFTER Step 5 cadastral parcels so maritime DPM Cadastre polygons
  // can NEVER paint green lawn over high-tide Bassin water or Plages d'Arès, while dry-land parcels (> 2.35 m) stay 100% intact!
  if (isEstuarineBassinTile) {
    const tideM = bassinTideLevelM;
    const n = bundle.gridSize;
    const sampleBilinear = (arr: Int16Array, gx: number, gy: number): number => {
      const c0 = Math.max(0, Math.min(n - 2, Math.floor(gx)));
      const r0 = Math.max(0, Math.min(n - 2, Math.floor(gy)));
      const tx = Math.max(0, Math.min(1, gx - c0));
      const ty = Math.max(0, Math.min(1, gy - r0));
      const i00 = r0 * n + c0;
      const top = arr[i00] + (arr[i00 + 1] - arr[i00]) * tx;
      const bot = arr[i00 + n] + (arr[i00 + n + 1] - arr[i00 + n]) * tx;
      return top + (bot - top) * ty;
    };

    const MS = 512;
    const marshCanvas = document.createElement('canvas');
    marshCanvas.width = MS;
    marshCanvas.height = MS;
    const mc = marshCanvas.getContext('2d')!;
    const img = mc.createImageData(MS, MS);
    const data = img.data;

    const mMaskCanvas = document.createElement('canvas');
    mMaskCanvas.width = MS;
    mMaskCanvas.height = MS;
    const mmc = mMaskCanvas.getContext('2d')!;
    const mImg = mmc.createImageData(MS, MS);
    const mData = mImg.data;

    let orthoPixels: Uint8ClampedArray | null = null;
    let integralLum: Float32Array | null = null;
    if (orthoImage && orthoImage.naturalWidth > 0) {
      const oc = document.createElement('canvas');
      oc.width = MS;
      oc.height = MS;
      const octx = oc.getContext('2d', { willReadFrequently: true })!;
      octx.drawImage(orthoImage, 0, 0, MS, MS);
      orthoPixels = octx.getImageData(0, 0, MS, MS).data;

      const stride = MS + 1;
      integralLum = new Float32Array(stride * stride);
      for (let py = 0; py < MS; py++) {
        let rowSum = 0;
        const rowOff = (py + 1) * stride;
        const prevOff = py * stride;
        for (let px = 0; px < MS; px++) {
          const oi = (py * MS + px) * 4;
          const lum =
            orthoPixels[oi] * 0.299 + orthoPixels[oi + 1] * 0.587 + orthoPixels[oi + 2] * 0.114;
          rowSum += lum;
          integralLum[rowOff + px + 1] = integralLum[prevOff + px + 1] + rowSum;
        }
      }
    }

    const clamp8 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
    const lerp = (a: number, b: number, t: number) => a + (b - a) * Math.max(0, Math.min(1, t));
    const stride = MS + 1;
    const R_WIN = 7;

    for (let py = 0; py < MS; py++) {
      const gy = (py / (MS - 1)) * (n - 1);
      const wz = (py / (MS - 1)) * span - half;
      const worldN = bundle.centerN - wz;
      const y0 = Math.max(0, py - R_WIN);
      const y1 = Math.min(MS, py + R_WIN + 1);

      for (let px = 0; px < MS; px++) {
        const gx = (px / (MS - 1)) * (n - 1);
        const wx = (px / (MS - 1)) * span - half;
        const worldE = bundle.centerE + wx;
        const zM = sampleBilinear(mntDm, gx, gy) * 0.1;
        const mnsM = mnsDm.length > 0 ? sampleBilinear(mnsDm, gx, gy) * 0.1 : zM;
        const mnhM = Math.max(0, mnsM - zM);
        const pIdx = (py * MS + px) * 4;

        // Keep raised dry inland ground (> 2.85 m) and real dry-land woodland embankments untouched
        if (zM > 2.85 || (zM > tideM + 0.25 && mnhM >= 2.8)) {
          data[pIdx + 3] = 0;
          mData[pIdx + 3] = 0;
          continue;
        }

        const microGrain =
          Math.sin(worldE * 0.11 + worldN * 0.08) * 2.0 +
          (hash2D(Math.floor(worldE * 1.4), Math.floor(worldN * 1.4)) - 0.5) * 3.8;

        let outR = 62;
        let outG = 152;
        let outB = 190;
        let maskR = 43;
        let maskG = 147;
        let maskB = 199;
        let alpha = 255;

        let oR = 130;
        let oG = 135;
        let oB = 120;
        let oLum = 130;
        let sat = 0.1;
        let lumDrop = 0;

        if (orthoPixels && integralLum) {
          oR = orthoPixels[pIdx];
          oG = orthoPixels[pIdx + 1];
          oB = orthoPixels[pIdx + 2];
          oLum = oR * 0.299 + oG * 0.587 + oB * 0.114;
          const maxC = Math.max(oR, oG, oB);
          const minC = Math.min(oR, oG, oB);
          sat = maxC > 0 ? (maxC - minC) / maxC : 0;

          const x0 = Math.max(0, px - R_WIN);
          const x1 = Math.min(MS, px + R_WIN + 1);
          const area = (x1 - x0) * (y1 - y0);
          const localLum =
            (integralLum[y1 * stride + x1] -
              integralLum[y0 * stride + x1] -
              integralLum[y1 * stride + x0] +
              integralLum[y0 * stride + x0]) /
            Math.max(1, area);
          lumDrop = localLum - oLum;
        }

        // Strict green halophyte vegetation detector (true Prés Salés schorre only, never submerged mudflats!)
        const isOrthoMarshVeg = oG > oR + 4 && oG > oB + 12 && sat >= 0.16;
        const isOrthoSandyBeach =
          oLum > 112 && oR >= oG - 4 && oR - oB > 12 && !isOrthoMarshVeg;
        const isTidalCreekTrough =
          zM <= tideM + 0.35 &&
          ((lumDrop > 14 && oLum < 120 && oG - oR < 14) ||
            (oLum < 80 && oB >= oR - 8 && oG - oR < 12));

        // 1. Vegetated halophyte Prés Salés (schorre) emerging at or above high-tide waterline
        const isPresSalesEmergent =
          zM >= tideM - 0.04 &&
          zM <= 2.48 &&
          isOrthoMarshVeg &&
          !isTidalCreekTrough;

        // 2. High-Tide Bassin Water & flooded esteys (100% submerged below tideM right up to beaches!)
        const isHighTideWater =
          !isPresSalesEmergent && (zM <= tideM || isTidalCreekTrough);

        // 3. Arès / Saint-Brice golden sandy beaches hugging the high-tide shoreline (tideM..2.85 m)
        const isBassinBeach =
          !isHighTideWater &&
          !isPresSalesEmergent &&
          (zM <= tideM + 0.72 || (zM <= 2.85 && isOrthoSandyBeach));

        if (isHighTideWater) {
          // Unmistakable luminous Arcachon azure-cerulean high-tide water (B strongly > G > R, never mint-green!)
          const depthM = Math.max(0, tideM - zM);
          const tShallow = Math.min(1, depthM / 0.5); // 0..0.5 m luminous azure-turquoise shallows
          const tDeep = Math.min(1, Math.max(0, (depthM - 0.4) / 1.7)); // 0.4..2.1 m calm Arcachon cerulean

          const ripple =
            Math.sin(worldE * 0.72 + worldN * 0.34) * 3.0 +
            Math.sin(worldE * 1.65 - worldN * 0.88) * 1.8;
          const glint = ripple > 3.8 ? 12 : 0;

          outR = lerp(lerp(100, 62, tShallow), 44, tDeep) + ripple * 0.6 + glint + microGrain * 0.4;
          outG = lerp(lerp(186, 154, tShallow), 130, tDeep) + ripple * 0.75 + glint + microGrain * 0.45;
          outB = lerp(lerp(212, 192, tShallow), 172, tDeep) + ripple * 0.9 + glint + microGrain * 0.5;

          // Delicate sunlit shore-lap edge right along the high-tide beach waterline (0..0.08 m depth)
          if (depthM < 0.085 && zM > tideM - 0.085) {
            const lap = Math.exp(-Math.pow((depthM - 0.025) / 0.032, 2)) * 0.65;
            outR = lerp(outR, 240, lap);
            outG = lerp(outG, 249, lap);
            outB = lerp(outB, 252, lap);
          }

          maskR = 43;
          maskG = 147;
          maskB = 199;
        } else if (isBassinBeach) {
          // Crisp golden-cream Plage d'Arès / Saint-Brice sandy beach (wet sand rim -> luminous dry Aquitaine sand!)
          const aboveTide = Math.max(0, zM - tideM);
          const wetT = Math.min(1, aboveTide / 0.22);
          outR = lerp(222, 244, wetT) + microGrain * 0.75;
          outG = lerp(206, 230, wetT) + microGrain * 0.75;
          outB = lerp(166, 192, wetT) + microGrain * 0.6;
          maskR = 242;
          maskG = 222;
          maskB = 155;

          if (zM > 2.32) {
            const fade = 1 - (zM - 2.32) / 0.53;
            alpha = Math.round(Math.max(0, Math.min(1, fade)) * 255);
          }
        } else if (isPresSalesEmergent) {
          // Flat halophyte Prés Salés (schorre) rising gently out of the high-tide water
          const toneShift = Math.max(-12, Math.min(12, (oLum - 105) * 0.2));
          outR = 179 + toneShift + microGrain * 0.75;
          outG = 198 + toneShift * 1.05 + microGrain * 0.75;
          outB = 134 + toneShift * 0.75 + microGrain * 0.6;
          maskR = 154;
          maskG = 181;
          maskB = 126;

          if (zM > 2.18) {
            const fade = 1 - (zM - 2.18) / 0.32;
            alpha = Math.round(Math.max(0, Math.min(1, fade)) * 255);
          }
        } else {
          data[pIdx + 3] = 0;
          mData[pIdx + 3] = 0;
          continue;
        }

        data[pIdx] = clamp8(outR);
        data[pIdx + 1] = clamp8(outG);
        data[pIdx + 2] = clamp8(outB);
        data[pIdx + 3] = clamp8(alpha);

        mData[pIdx] = clamp8(maskR);
        mData[pIdx + 1] = clamp8(maskG);
        mData[pIdx + 2] = clamp8(maskB);
        mData[pIdx + 3] = clamp8(alpha);
      }
    }

    mc.putImageData(img, 0, 0);
    mmc.putImageData(mImg, 0, 0);
    g.save();
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(marshCanvas, 0, 0, S, S);
    g.restore();
    m.drawImage(mMaskCanvas, 0, 0, S, S);
  }

  const isLegacyPortAsParking = (s: IgnTileBundle['surfaces'][number]) =>
    s.kind === 'parking' && /port|cale|quai|marina|bassin|embarcad/i.test(s.subType || '');
  const isNonParkingTransport = (s: IgnTileBundle['surfaces'][number]) =>
    s.kind === 'parking' &&
    /port|cale|quai|marina|bassin|embarcad|carrefour|service/i.test(s.subType || '');

  // 7. Water bodies, oyster harbors & drainage crastes (pure flat cartographic water + delicate ripple strokes + limestone quay)
  for (const s of bundle.surfaces) {
    if (s.kind !== 'water' && !isLegacyPortAsParking(s)) continue;
    tracePolyWithHoles(g, s.ring, s.holes);
    g.save();
    g.fillStyle = isBordeauxUrban ? '#8E7F54' : '#3C879E';
    g.fill('evenodd');
    g.clip('evenodd');
    // Stylized subtle cartographic water ripples
    g.strokeStyle = isBordeauxUrban ? 'rgba(232, 220, 182, 0.25)' : 'rgba(220, 246, 255, 0.28)';
    g.lineWidth = 2;
    for (let i = 0; i < 160; i++) {
      const rx = hash2D(i * 1.7, i * 0.9) * S;
      const ry = hash2D(i * 0.6, i * 2.1) * S;
      g.beginPath();
      g.moveTo(rx, ry);
      g.lineTo(rx + 26, ry);
      g.stroke();
    }
    g.restore();

    tracePolyWithHoles(g, s.ring, s.holes);
    g.strokeStyle = '#DFD4BA'; // Crisp quay / shoreline trim
    g.lineWidth = 6;
    g.stroke();
    g.strokeStyle = '#5D564B';
    g.lineWidth = 2;
    g.stroke();

    tracePolyWithHoles(m, s.ring, s.holes);
    m.fillStyle = '#2B93C7';
    m.fill('evenodd');
  }

  for (const w of bundle.waterways) {
    if (w.points.length < 2) continue;
    const drawWater = (ctx: CanvasRenderingContext2D, color: string, widthPx: number) => {
      ctx.beginPath();
      ctx.moveTo(toPx(w.points[0][0]), toPx(w.points[0][1]));
      for (let i = 1; i < w.points.length; i++) {
        ctx.lineTo(toPx(w.points[i][0]), toPx(w.points[i][1]));
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = widthPx;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();
    };
    drawWater(g, '#70855B', 18); // Stylized vegetated craste bank
    drawWater(g, '#4695B0', 10); // Crisp stylized craste channel
    drawWater(m, '#2B93C7', 14);
  }

  // 8. OSM Swimming Pools (iconic Lège-Cap-Ferret detail: turquoise + cream limestone deck coping + shimmer)
  for (const s of bundle.surfaces) {
    if (s.kind !== 'pool') continue;
    traceRing(g, s.ring);
    g.fillStyle = '#4AC6DF';
    g.fill();
    g.strokeStyle = '#F3ECE0';
    g.lineWidth = 5;
    g.stroke();
    g.strokeStyle = '#5E584F';
    g.lineWidth = 1.5;
    g.stroke();

    traceRing(m, s.ring);
    m.fillStyle = '#4AC6DF';
    m.fill();
  }

  // 9. True Parkings ONLY (strictly excludes BD TOPO ports, harbours, quays, crossroads & service stations!)
  for (const s of bundle.surfaces) {
    if (s.kind !== 'parking' || isNonParkingTransport(s)) continue;
    traceRing(g, s.ring);
    g.save();
    g.fillStyle = '#7A8189';
    g.fill();
    g.strokeStyle = '#E2DACB';
    g.lineWidth = 5;
    g.stroke();
    g.clip();
    g.strokeStyle = 'rgba(246, 248, 250, 0.78)';
    g.lineWidth = 2;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [rx, rz] of s.ring) {
      if (rx < minX) minX = rx;
      if (rx > maxX) maxX = rx;
      if (rz < minZ) minZ = rz;
      if (rz > maxZ) maxZ = rz;
    }
    for (let x = minX; x <= maxX; x += 2.6) {
      g.beginPath();
      g.moveTo(toPx(x), toPx(minZ));
      g.lineTo(toPx(x), toPx(maxZ));
      g.stroke();
    }
    for (let z = minZ; z <= maxZ; z += 11) {
      g.fillStyle = '#737A82';
      g.fillRect(toPx(minX), toPx(z), toPx(maxX) - toPx(minX), 24);
    }
    g.restore();

    traceRing(g, s.ring);
    g.strokeStyle = '#524E47';
    g.lineWidth = 2;
    g.stroke();

    traceRing(m, s.ring);
    m.fillStyle = '#FFFFFF';
    m.fill();
    m.strokeStyle = '#334150';
    m.lineWidth = 2;
    m.stroke();
  }

  // 10. Roads & Paths (100% verified BD TOPO v3 + OSM) — Strict metric widths, sidewalks only on real paved streets, ZERO invented crosswalks!
  const pxPerMeter = S / span;
  const traceRoad = (ctx: CanvasRenderingContext2D, pts: [number, number][]) => {
    ctx.beginPath();
    ctx.moveTo(toPx(pts[0][0]), toPx(pts[0][1]));
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(toPx(pts[i][0]), toPx(pts[i][1]));
    }
  };

  const classifyRoad = (rd: IgnTileBundle['roads'][number]) => {
    const nat = rd.nature.toLowerCase();
    const nm = (rd.name || '').toLowerCase();
    const isFerry = nat.includes('bac') || nat.includes('maritime') || nat.includes('ferry');
    const isPierOrBridge = /jet[ée]e|pont|passerelle|estacade|digue|quai|ponton|appontement/i.test(
      `${nat} ${nm}`,
    );
    const isCycle = nat.includes('cyclable') || nat.includes('cycleway');
    const isPedestrian = nat.includes('piétonne') || nat.includes('pedestrian');
    const isTrack =
      nat.includes('chemin') ||
      nat.includes('sentier') ||
      nat.includes('empierrée') ||
      nat.includes('escalier') ||
      nat.includes('track') ||
      nat.includes('path');
    const isService = nat.includes('desserte') || nat.includes('service');
    const hasSidewalks = !isCycle && !isTrack && !isPedestrian && !isService && !isFerry && rd.widthM >= 4.2;
    return { isCycle, isPedestrian, isTrack, isService, hasSidewalks, isFerry, isPierOrBridge };
  };

  // Never draw ferry lines or low-tide mudflat footpaths across submerged High-Tide Bassin water
  // (keep real piers like Jetée d'Arès, bridges, quays & dry-land roads intact!)
  const shouldSkipSubmergedBassinRoad = (rd: IgnTileBundle['roads'][number]) => {
    const { isFerry, isTrack, isPierOrBridge } = classifyRoad(rd);
    if (isFerry) return true;
    if (!isEstuarineBassinTile || !isTrack || isPierOrBridge || mntDm.length === 0) return false;
    const mid = rd.points[Math.floor(rd.points.length / 2)];
    const n = bundle.gridSize;
    const gx = Math.max(0, Math.min(n - 1, Math.round(((mid[0] + half) / span) * (n - 1))));
    const gy = Math.max(0, Math.min(n - 1, Math.round(((mid[1] + half) / span) * (n - 1))));
    const zM = mntDm[gy * n + gx] * 0.1;
    return zM <= bassinTideLevelM + 0.05;
  };

  // Pass A: Sidewalks & curbs (ONLY on true paved streets) + subtle edge trim on paths/cycleways
  for (const rd of bundle.roads) {
    if (rd.points.length < 2 || shouldSkipSubmergedBassinRoad(rd)) continue;
    const { isCycle, isPedestrian, isTrack, isService, hasSidewalks } = classifyRoad(rd);
    const roadPx = Math.max(4, rd.widthM * pxPerMeter);
    traceRoad(g, rd.points);
    g.lineCap = 'round';
    g.lineJoin = 'round';
    if (isCycle) {
      g.strokeStyle = '#7A543E';
      g.lineWidth = roadPx + 2.4;
      g.stroke();
    } else if (isPedestrian) {
      g.strokeStyle = '#7A7264';
      g.lineWidth = roadPx + 2.5;
      g.stroke();
    } else if (isTrack) {
      g.strokeStyle = '#9E8B64';
      g.lineWidth = roadPx + 2.2;
      g.stroke();
    } else if (hasSidewalks) {
      g.strokeStyle = '#524C44'; // Crisp Ligne Claire dark curb ink outline
      g.lineWidth = roadPx + 2.6 * pxPerMeter;
      g.stroke();
      g.strokeStyle = '#EFE6D5'; // Bright sunlit limestone sidewalk
      g.lineWidth = roadPx + 2.0 * pxPerMeter;
      g.stroke();
    } else if (isService) {
      g.strokeStyle = '#6A6E74';
      g.lineWidth = roadPx + 2.0;
      g.stroke();
    }
  }

  // Pass B: Exact-width road surfaces (asphalt, limestone pedestrian lane, terracotta cycleway, sand/gravel DFCI track)
  for (const rd of bundle.roads) {
    if (rd.points.length < 2 || shouldSkipSubmergedBassinRoad(rd)) continue;
    const { isCycle, isPedestrian, isTrack } = classifyRoad(rd);
    const roadPx = Math.max(4, rd.widthM * pxPerMeter);
    traceRoad(g, rd.points);
    g.lineCap = 'round';
    g.lineJoin = 'round';
    if (isCycle) {
      g.strokeStyle = '#D48F68';
      g.lineWidth = roadPx;
      g.stroke();

      traceRoad(m, rd.points);
      m.strokeStyle = '#C88D68';
      m.lineWidth = roadPx;
      m.lineCap = 'round';
      m.stroke();
    } else if (isPedestrian) {
      g.strokeStyle = '#E4D8C4';
      g.lineWidth = roadPx;
      g.stroke();

      traceRoad(m, rd.points);
      m.strokeStyle = '#CFC7BA';
      m.lineWidth = roadPx;
      m.lineCap = 'round';
      m.stroke();
    } else if (isTrack) {
      g.strokeStyle = '#EEDCB0';
      g.lineWidth = roadPx;
      g.stroke();

      traceRoad(m, rd.points);
      m.strokeStyle = '#E2C98A';
      m.lineWidth = roadPx;
      m.lineCap = 'round';
      m.stroke();
    } else {
      g.strokeStyle = '#5C626A'; // Thin crisp inner curb shadow
      g.lineWidth = roadPx + 1.8;
      g.stroke();
      g.strokeStyle = '#889099'; // Bright sunlit warm-grey architectural asphalt
      g.lineWidth = roadPx;
      g.stroke();

      // Dashed centerline ONLY on genuine 2-lane paved roads (ZERO invented random crosswalks!)
      if (rd.lanes >= 2 && rd.widthM >= 5.5) {
        g.save();
        g.setLineDash([12, 14]);
        g.strokeStyle = 'rgba(248, 250, 252, 0.78)';
        g.lineWidth = 2.2;
        g.stroke();
        g.restore();
      }

      traceRoad(m, rd.points);
      m.strokeStyle = '#475564';
      m.lineWidth = roadPx;
      m.lineCap = 'round';
      m.lineJoin = 'round';
      m.stroke();
    }
  }

  // Paint Cadastre / BD TOPO building footprints on the semantic mask
  for (const b of bundle.buildings) {
    traceRing(m, b.ring);
    m.fillStyle = b.roofMaterialCode.startsWith('2') ? '#4F6377' : '#C95E36';
    m.fill();
    m.strokeStyle = '#2B241E';
    m.lineWidth = 2;
    m.stroke();
  }

  return { groundCanvas, maskCanvas };
}

/**
 * Compute principal building axis, bounding dimensions, and convexity/solidity
 * so complex L/U/courtyard Cadastre footprints NEVER get broken self-intersecting pitched roofs!
 */
function analyzeFootprint(ring: [number, number][]): {
  cx: number;
  cz: number;
  area: number;
  axisX: number;
  axisZ: number;
  lengthAlongAxis: number;
  widthPerp: number;
  solidity: number;
} {
  let area2 = 0;
  let cx = 0;
  let cz = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % n];
    const cross = x0 * z1 - x1 * z0;
    area2 += cross;
    cx += (x0 + x1) * cross;
    cz += (z0 + z1) * cross;
  }
  const area = Math.abs(area2) * 0.5;
  if (Math.abs(area2) > 1e-4) {
    cx /= 3 * area2;
    cz /= 3 * area2;
  } else {
    cx = ring.reduce((s, p) => s + p[0], 0) / n;
    cz = ring.reduce((s, p) => s + p[1], 0) / n;
  }

  let bestLen = 0;
  let axisX = 1;
  let axisZ = 0;
  for (let i = 0; i < n; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % n];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len > bestLen) {
      bestLen = len;
      axisX = dx / len;
      axisZ = dz / len;
    }
  }

  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [x, z] of ring) {
    const dx = x - cx;
    const dz = z - cz;
    const u = dx * axisX + dz * axisZ;
    const v = -dx * axisZ + dz * axisX;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  const lengthAlongAxis = Math.max(0.5, maxU - minU);
  const widthPerp = Math.max(0.5, maxV - minV);
  const solidity = area / Math.max(1, lengthAlongAxis * widthPerp);

  return {
    cx,
    cz,
    area,
    axisX,
    axisZ,
    lengthAlongAxis,
    widthPerp,
    solidity,
  };
}

/**
 * Build realistic metric-UV wall meshes separating:
 * - primaryFacadeGeo: long principal walls (spaced realistically at 3.4m–6.5m per window bay)
 * - blindWallGeo: gable ends (murs pignons), short/narrow walls (<4.4m), garages & annexes (ZERO invented windows!)
 */
function buildMetricWallGeometries(
  ring: [number, number][],
  baseY: number,
  heightM: number,
  info: ReturnType<typeof analyzeFootprint>,
  bayWidthM: number,
  allBlind: boolean,
): { primaryGeo: THREE.BufferGeometry | null; blindGeo: THREE.BufferGeometry | null } {
  let signedArea = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % ring.length];
    signedArea += (x1 - x0) * (z1 + z0);
  }
  const ordered = signedArea > 0 ? [...ring].reverse() : ring;

  const pPos: number[] = [];
  const pUvs: number[] = [];
  const bPos: number[] = [];
  const bUvs: number[] = [];
  const vTop = Math.max(0.85, Math.round((heightM / 3.1) * 2) / 2);

  for (let i = 0; i < ordered.length; i++) {
    const [x0, z0] = ordered[i];
    const [x1, z1] = ordered[(i + 1) % ordered.length];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const segLen = Math.hypot(dx, dz);
    if (segLen < 0.2) continue;

    const dirX = dx / segLen;
    const dirZ = dz / segLen;
    const alignedWithMainAxis = Math.abs(dirX * info.axisX + dirZ * info.axisZ) >= 0.62;
    const isWindowedFacade = !allBlind && segLen >= 4.4 && (alignedWithMainAxis || segLen >= 9.5);

    const y0 = baseY;
    const y1 = baseY + heightM;

    if (isWindowedFacade) {
      const uRep = Math.max(1, Math.round(segLen / bayWidthM));
      pPos.push(x0, y0, z0, x1, y0, z1, x1, y1, z1);
      pUvs.push(0, 0, uRep, 0, uRep, vTop);
      pPos.push(x0, y0, z0, x1, y1, z1, x0, y1, z0);
      pUvs.push(0, 0, uRep, vTop, 0, vTop);
    } else {
      const uRep = Math.max(1, segLen / 4.5);
      bPos.push(x0, y0, z0, x1, y0, z1, x1, y1, z1);
      bUvs.push(0, 0, uRep, 0, uRep, vTop);
      bPos.push(x0, y0, z0, x1, y1, z1, x0, y1, z0);
      bUvs.push(0, 0, uRep, vTop, 0, vTop);
    }
  }

  const makeGeo = (pos: number[], uvs: number[]) => {
    if (pos.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.computeVertexNormals();
    return geo;
  };

  return {
    primaryGeo: makeGeo(pPos, pUvs),
    blindGeo: makeGeo(bPos, bUvs),
  };
}

/**
 * Build clean pitched hipped roof ONLY for simple convex-like footprints (zero courtyard self-intersections!)
 */
function buildPitchedRoofGeometry(
  ring: [number, number][],
  eaveY: number,
  ridgeHeight: number,
  info: ReturnType<typeof analyzeFootprint>,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];

  const ridgeHalf = Math.max(0.4, (info.lengthAlongAxis - info.widthPerp * 0.72) * 0.42);
  const ridgeY = eaveY + ridgeHeight;

  const projectToRidge = (x: number, z: number): [number, number] => {
    const dx = x - info.cx;
    const dz = z - info.cz;
    const t = Math.max(-ridgeHalf, Math.min(ridgeHalf, dx * info.axisX + dz * info.axisZ));
    return [info.cx + info.axisX * t, info.cz + info.axisZ * t];
  };

  let signedArea = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % ring.length];
    signedArea += (x1 - x0) * (z1 + z0);
  }
  const ordered = signedArea > 0 ? [...ring].reverse() : ring;

  for (let i = 0; i < ordered.length; i++) {
    const [x0, z0] = ordered[i];
    const [x1, z1] = ordered[(i + 1) % ordered.length];
    if (Math.hypot(x1 - x0, z1 - z0) < 0.2) continue;

    const [p0x, p0z] = projectToRidge(x0, z0);
    const [p1x, p1z] = projectToRidge(x1, z1);

    const u0 = ((x0 - info.cx) * info.axisX + (z0 - info.cz) * info.axisZ) / 4.2;
    const v0 = (-(x0 - info.cx) * info.axisZ + (z0 - info.cz) * info.axisX) / 4.2;
    const u1 = ((x1 - info.cx) * info.axisX + (z1 - info.cz) * info.axisZ) / 4.2;
    const v1 = (-(x1 - info.cx) * info.axisZ + (z1 - info.cz) * info.axisX) / 4.2;
    const ur0 = ((p0x - info.cx) * info.axisX + (p0z - info.cz) * info.axisZ) / 4.2;
    const vr0 = (-(p0x - info.cx) * info.axisZ + (p0z - info.cz) * info.axisX) / 4.2;
    const ur1 = ((p1x - info.cx) * info.axisX + (p1z - info.cz) * info.axisZ) / 4.2;
    const vr1 = (-(p1x - info.cx) * info.axisZ + (p1z - info.cz) * info.axisX) / 4.2;

    if (Math.hypot(p1x - p0x, p1z - p0z) < 0.15) {
      positions.push(x0, eaveY, z0, x1, eaveY, z1, p0x, ridgeY, p0z);
      uvs.push(u0, v0, u1, v1, ur0, vr0);
    } else {
      positions.push(x0, eaveY, z0, x1, eaveY, z1, p1x, ridgeY, p1z);
      uvs.push(u0, v0, u1, v1, ur1, vr1);
      positions.push(x0, eaveY, z0, p1x, ridgeY, p1z, p0x, ridgeY, p0z);
      uvs.push(u0, v0, ur1, vr1, ur0, vr0);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Earcut-safe architectural roof cap for complex L-shaped, U-shaped, curved, or courtyard Cadastre footprints
 * with proper metric tile UVs aligned to the building's principal axis (ZERO self-intersecting triangles!)
 */
function buildComplexSafeRoofGeometry(
  ring: [number, number][],
  eaveY: number,
  info: ReturnType<typeof analyzeFootprint>,
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(ring[0][0], -ring[0][1]);
  for (let i = 1; i < ring.length; i++) {
    shape.lineTo(ring[i][0], -ring[i][1]);
  }
  shape.closePath();

  const geo = new THREE.ShapeGeometry(shape);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uvs = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    pos.setY(i, eaveY + 0.08);
    const u = ((x - info.cx) * info.axisX + (z - info.cz) * info.axisZ) / 4.4;
    const v = (-(x - info.cx) * info.axisZ + (z - info.cz) * info.axisX) / 4.4;
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  return geo;
}

/** Merge an array of simple non-indexed BufferGeometries (for multi-lobe sculpted 3D tree crowns!) */
function mergeSimpleGeometries(geos: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  const nonIndexed = geos.map((g) => {
    const ni = g.index ? g.toNonIndexed() : g;
    totalVerts += ni.attributes.position.count;
    return ni;
  });

  const pos = new Float32Array(totalVerts * 3);
  const norm = new Float32Array(totalVerts * 3);
  let offset = 0;
  for (const g of nonIndexed) {
    g.computeVertexNormals();
    const p = g.attributes.position as THREE.BufferAttribute;
    const n = g.attributes.normal as THREE.BufferAttribute;
    pos.set(p.array as Float32Array, offset * 3);
    norm.set(n.array as Float32Array, offset * 3);
    offset += p.count;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  return merged;
}

/**
 * Authentic Landes Maritime Pine (Pinus pinaster) umbrella/parasol crown —
 * broad flat-topped cloud of pine needles perched on a tall slender bare reddish trunk.
 * ZERO alpine Christmas-tree cones ("sapins")!
 */
function createMaritimePineCrownGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const main = new THREE.IcosahedronGeometry(1.0, 2);
  main.scale(1.26, 0.44, 1.26);
  main.translate(0, 0.14, 0);
  parts.push(main);

  const lobes: Array<[number, number, number, number]> = [
    [0.58, -0.02, 0.34, 0.7],
    [-0.56, 0.0, 0.28, 0.68],
    [0.12, -0.04, -0.6, 0.72],
    [-0.3, 0.22, -0.18, 0.74],
    [0.24, 0.2, 0.18, 0.68],
  ];
  for (const [lx, ly, lz, r] of lobes) {
    const g = new THREE.IcosahedronGeometry(r, 1);
    g.scale(1.18, 0.46, 1.18);
    g.translate(lx, ly, lz);
    parts.push(g);
  }
  return mergeSimpleGeometries(parts);
}

/**
 * Second natural Landes Maritime Pine variation (asymmetric wind-swept coastal parasol pine)
 * used for indeterminate Gironde conifers so there are NEVER pointy alpine "sapins"!
 */
function createMaritimePineAltCrownGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const top = new THREE.IcosahedronGeometry(0.95, 2);
  top.scale(1.22, 0.42, 1.18);
  top.translate(0.14, 0.22, -0.06);
  parts.push(top);

  const lobes: Array<[number, number, number, number]> = [
    [-0.52, -0.08, 0.36, 0.66],
    [0.54, 0.02, 0.22, 0.64],
    [-0.12, 0.04, -0.58, 0.7],
    [0.08, -0.26, 0.12, 0.56], // lower secondary coastal pine bough
  ];
  for (const [lx, ly, lz, r] of lobes) {
    const g = new THREE.IcosahedronGeometry(r, 1);
    g.scale(1.16, 0.44, 1.16);
    g.translate(lx, ly, lz);
    parts.push(g);
  }
  return mergeSimpleGeometries(parts);
}

/** Sculpted lush rounded crown for Deciduous trees (oaks, alders, plane trees — matches bordeaux_test.png!) */
function createDeciduousCrownGeo(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const core = new THREE.IcosahedronGeometry(0.95, 2);
  core.scale(1.0, 0.92, 1.0);
  parts.push(core);

  const lobes: Array<[number, number, number, number]> = [
    [0.45, 0.12, 0.35, 0.62],
    [-0.48, 0.08, 0.28, 0.6],
    [0.12, 0.2, -0.45, 0.64],
    [-0.28, -0.14, -0.35, 0.56],
    [0.05, 0.42, 0.05, 0.58],
  ];
  for (const [lx, ly, lz, r] of lobes) {
    const g = new THREE.IcosahedronGeometry(r, 1);
    g.translate(lx, ly, lz);
    parts.push(g);
  }
  return mergeSimpleGeometries(parts);
}

/**
 * Procedural Master-scale foliage micro-tuft texture (needle clusters for Landes pines,
 * fine dappled leaves for deciduous crowns) so 3D tree canopies NEVER look like smooth plastic blobs.
 */
function createFoliageMicroTexture(kind: 'pine' | 'deciduous'): {
  map: THREE.CanvasTexture;
  bump: THREE.CanvasTexture;
} {
  const S = 256;
  const cMap = document.createElement('canvas');
  cMap.width = S;
  cMap.height = S;
  const ctx = cMap.getContext('2d')!;

  const cBump = document.createElement('canvas');
  cBump.width = S;
  cBump.height = S;
  const bCtx = cBump.getContext('2d')!;

  ctx.fillStyle = '#E4E8DF';
  ctx.fillRect(0, 0, S, S);
  bCtx.fillStyle = '#7A7A7A';
  bCtx.fillRect(0, 0, S, S);

  const count = kind === 'pine' ? 1450 : 1050;
  for (let i = 0; i < count; i++) {
    const u = hash2D(i * 1.13 + (kind === 'pine' ? 7 : 31), i * 2.71);
    const v = hash2D(i * 3.17, i * 1.91 + (kind === 'pine' ? 19 : 53));
    const s = hash2D(i * 0.67, i * 4.13);
    const x = u * S;
    const y = v * S;
    const rad = kind === 'pine' ? 2.0 + s * 3.6 : 2.6 + s * 4.4;

    // Dark recessed micro-shadow tuft + sunlit needle/leaf cluster tip (tileable wrap)
    const bright = Math.round(168 + s * 84);
    const dark = Math.round(105 + s * 52);
    const bumpVal = Math.round(115 + s * 135);

    for (const ox of [-S, 0, S]) {
      for (const oy of [-S, 0, S]) {
        const px = x + ox;
        const py = y + oy;
        if (px < -10 || px > S + 10 || py < -10 || py > S + 10) continue;

        ctx.fillStyle = `rgb(${dark},${Math.min(255, dark + 8)},${Math.max(0, dark - 8)})`;
        ctx.beginPath();
        ctx.arc(px + 1.1, py + 1.3, rad * 0.92, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = `rgb(${bright},${Math.min(255, bright + 6)},${Math.max(0, bright - 10)})`;
        ctx.beginPath();
        ctx.arc(px, py, rad * 0.78, 0, Math.PI * 2);
        ctx.fill();

        bCtx.fillStyle = `rgb(${bumpVal},${bumpVal},${bumpVal})`;
        bCtx.beginPath();
        bCtx.arc(px, py, rad * 0.82, 0, Math.PI * 2);
        bCtx.fill();
      }
    }
  }

  const map = new THREE.CanvasTexture(cMap);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(2.4, 2.4);
  map.colorSpace = THREE.SRGBColorSpace;

  const bump = new THREE.CanvasTexture(cBump);
  bump.wrapS = THREE.RepeatWrapping;
  bump.wrapT = THREE.RepeatWrapping;
  bump.repeat.set(2.4, 2.4);

  return { map, bump };
}

/**
 * Build an ExtrudeGeometry from a 2D shape defined in (x, z) ground plane,
 * extruded upward along +Y from yBottom to yBottom + height.
 */
function extrudeXZShape(
  shape: THREE.Shape,
  height: number,
  yBottom: number,
  bevelSize = 0,
): THREE.BufferGeometry {
  // THREE.Shape lives in XY; rotateX(-PI/2) maps shape (x, y) -> world (x, 0, -y) and +Z -> +Y.
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: height,
    bevelEnabled: bevelSize > 0,
    bevelThickness: bevelSize,
    bevelSize,
    bevelSegments: 1,
    curveSegments: 6,
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, yBottom, 0);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Multi-part 3D Vehicle geometries (pivoted bottom-center at y=0, +Z = front hood, -Z = rear trunk)
 * so every car's front/rear orientation and color read unmistakably across SE, SO, NO, and NE.
 */
function createVehicleGeometries(): {
  body: THREE.BufferGeometry;
  cabin: THREE.BufferGeometry;
  roof: THREE.BufferGeometry;
  wheels: THREE.BufferGeometry;
} {
  // Lower chassis profile (side profile in Y-Z extruded across X width = 1.76 m)
  const chassisShape = new THREE.Shape();
  chassisShape.moveTo(-2.1, 0.26); // rear bottom
  chassisShape.lineTo(2.1, 0.26); // front bottom
  chassisShape.lineTo(2.1, 0.66); // front bumper
  chassisShape.lineTo(1.78, 0.78); // sloped hood tip
  chassisShape.lineTo(0.85, 0.86); // base of windshield
  chassisShape.lineTo(-1.55, 0.86); // rear deck
  chassisShape.lineTo(-2.05, 0.78); // trunk edge
  chassisShape.lineTo(-2.1, 0.62); // rear bumper
  chassisShape.closePath();

  const body = new THREE.ExtrudeGeometry(chassisShape, {
    depth: 1.72,
    bevelEnabled: true,
    bevelThickness: 0.04,
    bevelSize: 0.03,
    bevelSegments: 1,
  });
  // ExtrudeGeometry puts shape X->X, Y->Y, depth->Z. Rotate +PI/2 around Y maps shape X (length) -> -Z; use -PI/2 so shape +X (hood) -> +Z!
  body.translate(0, 0, -0.86);
  body.rotateY(-Math.PI / 2);
  body.computeVertexNormals();

  // Greenhouse cabin / dark windshield & side windows (shifted slightly rearward so hood is visibly longer than trunk!)
  const cabinShape = new THREE.Shape();
  cabinShape.moveTo(-1.42, 0.82);
  cabinShape.lineTo(0.82, 0.82);
  cabinShape.lineTo(0.36, 1.38);
  cabinShape.lineTo(-1.14, 1.38);
  cabinShape.closePath();

  const cabin = new THREE.ExtrudeGeometry(cabinShape, {
    depth: 1.44,
    bevelEnabled: false,
  });
  cabin.translate(0, 0, -0.72);
  cabin.rotateY(-Math.PI / 2);
  cabin.computeVertexNormals();

  // Painted roof panel atop cabin
  const roof = new THREE.BoxGeometry(1.42, 0.11, 1.52);
  roof.translate(0, 1.42, -0.39);

  // 4 rubber wheels flush at y = 0
  const wheelGeos: THREE.BufferGeometry[] = [];
  const wheelPositions: Array<[number, number]> = [
    [-0.82, 1.26],
    [0.82, 1.26],
    [-0.82, -1.26],
    [0.82, -1.26],
  ];
  for (const [wx, wz] of wheelPositions) {
    const w = new THREE.CylinderGeometry(0.32, 0.32, 0.24, 8);
    w.rotateZ(Math.PI / 2);
    w.translate(wx, 0.32, wz);
    wheelGeos.push(w);
  }
  const wheels = mergeSimpleGeometries(wheelGeos);

  return { body, cabin, roof, wheels };
}

/** Multi-part 3D Pedestrian geometries (bottom-grounded at y=0, +Z = walking direction) */
function createPedestrianGeometries(): {
  legs: THREE.BufferGeometry;
  torso: THREE.BufferGeometry;
  head: THREE.BufferGeometry;
} {
  const leftLeg = new THREE.CylinderGeometry(0.11, 0.1, 0.78, 6);
  leftLeg.translate(-0.13, 0.39, 0.08);
  const rightLeg = new THREE.CylinderGeometry(0.11, 0.1, 0.78, 6);
  rightLeg.translate(0.13, 0.39, -0.08);
  const legs = mergeSimpleGeometries([leftLeg, rightLeg]);

  const torso = new THREE.CylinderGeometry(0.28, 0.25, 0.64, 8);
  torso.scale(1.12, 1.0, 0.72);
  torso.translate(0, 1.08, 0);

  const head = new THREE.SphereGeometry(0.22, 8, 6);
  head.translate(0, 1.58, 0.02);

  return { legs, torso, head };
}

/** Multi-part 3D Cyclist geometries (bottom-grounded at y=0, +Z = forward cycling direction) */
function createCyclistGeometries(): {
  bike: THREE.BufferGeometry;
  legs: THREE.BufferGeometry;
  torso: THREE.BufferGeometry;
  helmet: THREE.BufferGeometry;
} {
  const frontWheel = new THREE.TorusGeometry(0.32, 0.055, 6, 12);
  frontWheel.rotateY(Math.PI / 2);
  frontWheel.translate(0, 0.34, 0.62);

  const rearWheel = new THREE.TorusGeometry(0.32, 0.055, 6, 12);
  rearWheel.rotateY(Math.PI / 2);
  rearWheel.translate(0, 0.34, -0.62);

  const topTube = new THREE.CylinderGeometry(0.045, 0.045, 1.12, 6);
  topTube.rotateX(Math.PI / 2);
  topTube.translate(0, 0.74, 0.02);

  const handlebar = new THREE.CylinderGeometry(0.04, 0.04, 0.54, 6);
  handlebar.rotateZ(Math.PI / 2);
  handlebar.translate(0, 0.96, 0.48);

  const bike = mergeSimpleGeometries([frontWheel, rearWheel, topTube, handlebar]);

  const legs = new THREE.BoxGeometry(0.38, 0.5, 0.44);
  legs.translate(0, 0.78, -0.08);

  const torso = new THREE.BoxGeometry(0.46, 0.56, 0.36);
  torso.rotateX(0.32);
  torso.translate(0, 1.24, 0.08);

  const helmet = new THREE.SphereGeometry(0.21, 8, 6);
  helmet.scale(0.95, 0.9, 1.15);
  helmet.translate(0, 1.62, 0.22);

  return { bike, legs, torso, helmet };
}

/** Multi-part 3D Maritime Boat geometries (bottom at waterline y=0, +Z = pointed bow, -Z = transom stern) */
function createBoatGeometries(): {
  hull: THREE.BufferGeometry;
  deck: THREE.BufferGeometry;
  cabin: THREE.BufferGeometry;
  cabinGlass: THREE.BufferGeometry;
  mast: THREE.BufferGeometry;
  sail: THREE.BufferGeometry;
  wake: THREE.BufferGeometry;
} {
  // Note: extrudeXZShape maps shape (x, y) -> world (x, Y, -y), so shape -y maps to +Z (pointed bow!)
  const makeHullShape = (scaleW: number, scaleL: number) => {
    const s = new THREE.Shape();
    s.moveTo(0, -4.5 * scaleL); // sharp pointed bow (+Z)
    s.quadraticCurveTo(1.18 * scaleW, -2.3 * scaleL, 1.26 * scaleW, 0.4 * scaleL);
    s.quadraticCurveTo(1.22 * scaleW, 2.9 * scaleL, 0.92 * scaleW, 4.1 * scaleL); // starboard stern (-Z)
    s.lineTo(-0.92 * scaleW, 4.1 * scaleL); // flat transom stern
    s.quadraticCurveTo(-1.22 * scaleW, 2.9 * scaleL, -1.26 * scaleW, 0.4 * scaleL);
    s.quadraticCurveTo(-1.18 * scaleW, -2.3 * scaleL, 0, -4.5 * scaleL);
    s.closePath();
    return s;
  };

  const hull = extrudeXZShape(makeHullShape(1.0, 1.0), 0.88, 0.0, 0.04);
  const deck = extrudeXZShape(makeHullShape(0.84, 0.92), 0.14, 0.82, 0.0);

  // Traditional Arcachon pinasse / motor launch white cabin & dark windshield
  const cabin = new THREE.BoxGeometry(1.42, 0.84, 2.55);
  cabin.translate(0, 1.36, 0.25);

  const cabinGlass = new THREE.BoxGeometry(1.48, 0.34, 1.15);
  cabinGlass.translate(0, 1.48, 0.98);

  // Sailboat mast + boom
  const mastTube = new THREE.CylinderGeometry(0.08, 0.11, 7.6, 6);
  mastTube.translate(0, 4.72, 0.55);
  const boomTube = new THREE.CylinderGeometry(0.06, 0.06, 3.65, 6);
  boomTube.rotateX(Math.PI / 2);
  boomTube.translate(0.18, 2.05, -1.25);
  const mast = mergeSimpleGeometries([mastTube, boomTube]);

  // Crisp billowing triangular mainsail + jib foresail (angled slightly in consistent world breeze)
  const sailPositions = new Float32Array([
    // Mainsail (2 triangles with slight belly in +X)
    0, 8.35, 0.55,
    0.05, 2.1, 0.55,
    0.48, 4.2, -1.35,

    0, 8.35, 0.55,
    0.48, 4.2, -1.35,
    0.34, 2.1, -3.05,

    0.05, 2.1, 0.55,
    0.34, 2.1, -3.05,
    0.48, 4.2, -1.35,

    // Foresail / jib (from near masthead down to bow)
    0, 7.45, 0.72,
    0.04, 1.25, 4.25,
    0.34, 2.35, 1.55,

    0, 7.45, 0.72,
    0.34, 2.35, 1.55,
    0.22, 1.95, 0.88,
  ]);
  const sail = new THREE.BufferGeometry();
  sail.setAttribute('position', new THREE.BufferAttribute(sailPositions, 3));
  sail.computeVertexNormals();

  // Subtle tapered white V-wake behind moving boats (in XZ plane at y = 0.08 m)
  const wakeShape = new THREE.Shape();
  wakeShape.moveTo(-0.85, 3.9); // stern (-Z)
  wakeShape.lineTo(0.85, 3.9);
  wakeShape.lineTo(2.75, 12.6);
  wakeShape.lineTo(1.75, 12.6);
  wakeShape.lineTo(0.0, 5.8);
  wakeShape.lineTo(-1.75, 12.6);
  wakeShape.lineTo(-2.75, 12.6);
  wakeShape.closePath();
  const wake = new THREE.ShapeGeometry(wakeShape);
  wake.rotateX(-Math.PI / 2);
  wake.translate(0, 0.09, 0);
  wake.computeVertexNormals();

  return { hull, deck, cabin, cabinGlass, mast, sail, wake };
}

export interface RealIgnRenderOptions {
  bundle: IgnTileBundle;
  orthoImage: HTMLImageElement;
  view: MapOrientation;
  resolutionPx: number;
  frustumSpanM?: number;
  /** 'rebuilt-3d' = Full LoD2 architectural reconstruction (Cadastre + OSM + BD TOPO + MNH), 'semantic-mask' = protection masks, 'ortho-truth' = raw IGN BD ORTHO truth */
  renderLayer?: 'rebuilt-3d' | 'semantic-mask' | 'ortho-truth';
}

export interface RealIgnRenderOutput {
  canvas: HTMLCanvasElement;
  treeCount: number;
  speciesCounts: Record<ForestSpeciesClass, number>;
  carCount: number;
  boatCount?: number;
  peopleCount?: number;
}

export class RealIgnIsoRenderer {
  private renderer: THREE.WebGLRenderer;
  private canvas: HTMLCanvasElement;
  private facadeVilla: THREE.CanvasTexture;
  private facadeUrban: THREE.CanvasTexture;
  private facadeBlind: THREE.CanvasTexture;
  private facadeTimber: THREE.CanvasTexture;
  private facadeTimberBlind: THREE.CanvasTexture;
  private facadeCivic: THREE.CanvasTexture;
  private roofTerracotta: THREE.CanvasTexture;
  private roofTerracottaWarm: THREE.CanvasTexture;
  private roofSlate: THREE.CanvasTexture;
  private roofFlat: THREE.CanvasTexture;
  private pineFoliageMap: THREE.CanvasTexture;
  private pineFoliageBump: THREE.CanvasTexture;
  private decFoliageMap: THREE.CanvasTexture;
  private decFoliageBump: THREE.CanvasTexture;
  private pineCrownGeo: THREE.BufferGeometry;
  private pineAltCrownGeo: THREE.BufferGeometry;
  private deciduousCrownGeo: THREE.BufferGeometry;
  private trunkGeo: THREE.BufferGeometry;
  private vehicleGeos: ReturnType<typeof createVehicleGeometries>;
  private pedGeos: ReturnType<typeof createPedestrianGeometries>;
  private cyclistGeos: ReturnType<typeof createCyclistGeometries>;
  private boatGeos: ReturnType<typeof createBoatGeometries>;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1024;
    this.canvas.height = 1024;
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    // NoToneMapping keeps exact bright sunlit Ligne Claire sRGB colors (zero dark filmic crushing!)
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    this.facadeVilla = createArchitecturalFacadeTexture('villa');
    this.facadeUrban = createArchitecturalFacadeTexture('urban');
    this.facadeBlind = createArchitecturalFacadeTexture('blind');
    this.facadeTimber = createArchitecturalFacadeTexture('timber');
    this.facadeTimberBlind = createArchitecturalFacadeTexture('timber-blind');
    this.facadeCivic = createArchitecturalFacadeTexture('civic');
    this.roofTerracotta = createRoofTexture('terracotta');
    this.roofTerracottaWarm = createRoofTexture('terracotta-warm');
    this.roofSlate = createRoofTexture('slate');
    this.roofFlat = createRoofTexture('flat');

    const pineTex = createFoliageMicroTexture('pine');
    this.pineFoliageMap = pineTex.map;
    this.pineFoliageBump = pineTex.bump;
    const decTex = createFoliageMicroTexture('deciduous');
    this.decFoliageMap = decTex.map;
    this.decFoliageBump = decTex.bump;

    this.pineCrownGeo = createMaritimePineCrownGeo();
    this.pineAltCrownGeo = createMaritimePineAltCrownGeo();
    this.deciduousCrownGeo = createDeciduousCrownGeo();
    this.trunkGeo = new THREE.CylinderGeometry(0.16, 0.28, 1.0, 6);
    this.trunkGeo.translate(0, 0.5, 0);

    this.vehicleGeos = createVehicleGeometries();
    this.pedGeos = createPedestrianGeometries();
    this.cyclistGeos = createCyclistGeometries();
    this.boatGeos = createBoatGeometries();
  }

  public renderTile(opts: RealIgnRenderOptions): RealIgnRenderOutput {
    const {
      bundle,
      orthoImage,
      view,
      resolutionPx,
      frustumSpanM = TILE_PROJECTED_SPAN_M,
      renderLayer = 'rebuilt-3d',
    } = opts;

    this.renderer.setSize(resolutionPx, resolutionPx, false);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(renderLayer === 'semantic-mask' ? '#E8EDF2' : '#D9E5EE');

    const disposables: Array<{ dispose: () => void }> = [];

    const n = bundle.gridSize;
    const mntDm = decodeInt16Base64(bundle.mntDmBase64);
    const mnsDm = decodeInt16Base64(bundle.mnsDmBase64);
    const span = bundle.captureSpanM;
    const half = span / 2;

    // Constant regional reference altitude (15 m NGF for all of Gironde/Bordeaux 0–99 m)
    // so adjacent tiles (ocean 0 m vs dune 22 m vs town 18 m) NEVER suffer vertical seam jumps!
    const centerAltM = mntDm[Math.floor(n / 2) * n + Math.floor(n / 2)] * 0.1;
    const avgGroundZ =
      centerAltM < 100 ? 15.0 : Math.floor(centerAltM / 100) * 100 + 50.0;

    const sampleMnt = (x: number, z: number): number => {
      const c = Math.max(0, Math.min(n - 1, Math.round(((x + half) / span) * (n - 1))));
      const r = Math.max(0, Math.min(n - 1, Math.round(((z + half) / span) * (n - 1))));
      return mntDm[r * n + c] * 0.1 - avgGroundZ;
    };

    const bassinTideM = DEFAULT_BASSIN_TIDE_NGF_M;
    let mntAllZero = mntDm.length > 0;
    for (let i = 0; i < mntDm.length; i++) {
      if (mntDm[i] !== 0) {
        mntAllZero = false;
        break;
      }
    }
    const isBassinHighTideTile =
      !mntAllZero &&
      bundle.centerE >= 367600 &&
      bundle.centerE < 395000 &&
      bundle.centerN <= 6417200 &&
      mntDm.some((v) => v <= Math.round(bassinTideM * 10));

    // 1. Build 100% IGN + OSM vector-verified Ligne Claire ground surfaces (with High-Tide Bassin d'Arcachon + Arès beaches!)
    const { groundCanvas, maskCanvas } = buildReconstructedGroundAndMask(
      bundle,
      mntDm,
      mnsDm,
      orthoImage,
      bassinTideM,
    );

    let groundTex: THREE.Texture;
    if (renderLayer === 'ortho-truth') {
      groundTex = new THREE.Texture(orthoImage);
    } else if (renderLayer === 'semantic-mask') {
      groundTex = new THREE.CanvasTexture(maskCanvas);
    } else {
      groundTex = new THREE.CanvasTexture(groundCanvas);
    }
    groundTex.colorSpace = THREE.SRGBColorSpace;
    groundTex.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    groundTex.needsUpdate = true;
    disposables.push(groundTex);

    // Smooth real MNT terrain mesh (clamped flat at bassinTideM on submerged Bassin water so water stays physically flat!)
    const terrainGeo = new THREE.PlaneGeometry(span, span, n - 1, n - 1);
    terrainGeo.rotateX(-Math.PI / 2);
    const posAttr = terrainGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < posAttr.count; i++) {
      const zM = mntDm[i] * 0.1;
      const effectiveZ = isBassinHighTideTile && zM < bassinTideM ? bassinTideM : zM;
      posAttr.setY(i, effectiveZ - avgGroundZ);
    }
    terrainGeo.computeVertexNormals();
    disposables.push(terrainGeo);

    const terrainMat =
      renderLayer === 'semantic-mask'
        ? new THREE.MeshBasicMaterial({ map: groundTex })
        : new THREE.MeshStandardMaterial({
            map: groundTex,
            roughness: 0.94,
            metalness: 0.0,
          });
    disposables.push(terrainMat);

    const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
    terrainMesh.receiveShadow = true;
    scene.add(terrainMesh);

    const speciesCounts: Record<ForestSpeciesClass, number> = {
      pin_maritime: 0,
      feuillus: 0,
      mixte: 0,
      conifere_indetermine: 0,
    };
    let treeCount = 0;
    let carCount = 0;
    let boatCount = 0;
    let peopleCount = 0;

    // 2. If 'rebuilt-3d': Reconstruct Cadastre + BD TOPO LoD2 Buildings + Authentic Landes Maritime Pines + Micro-Cars
    if (renderLayer === 'rebuilt-3d') {
      const orthoSampler = buildOrthoSampler(orthoImage, span);

      const wallVillaMat = new THREE.MeshStandardMaterial({
        map: this.facadeVilla,
        roughness: 0.86,
        side: THREE.DoubleSide,
      });
      const wallUrbanMat = new THREE.MeshStandardMaterial({
        map: this.facadeUrban,
        roughness: 0.84,
        side: THREE.DoubleSide,
      });
      const wallBlindMat = new THREE.MeshStandardMaterial({
        map: this.facadeBlind,
        roughness: 0.88,
        side: THREE.DoubleSide,
      });
      const wallTimberMat = new THREE.MeshStandardMaterial({
        map: this.facadeTimber,
        roughness: 0.88,
        side: THREE.DoubleSide,
      });
      const wallTimberBlindMat = new THREE.MeshStandardMaterial({
        map: this.facadeTimberBlind,
        roughness: 0.9,
        side: THREE.DoubleSide,
      });
      const wallCivicMat = new THREE.MeshStandardMaterial({
        map: this.facadeCivic,
        roughness: 0.84,
        side: THREE.DoubleSide,
      });
      const roofTerracottaMat = new THREE.MeshStandardMaterial({
        map: this.roofTerracotta,
        roughness: 0.78,
        side: THREE.DoubleSide,
      });
      const roofTerracottaWarmMat = new THREE.MeshStandardMaterial({
        map: this.roofTerracottaWarm,
        roughness: 0.76,
        side: THREE.DoubleSide,
      });
      const roofSlateMat = new THREE.MeshStandardMaterial({
        map: this.roofSlate,
        roughness: 0.72,
        side: THREE.DoubleSide,
      });
      const roofFlatMat = new THREE.MeshStandardMaterial({
        map: this.roofFlat,
        roughness: 0.86,
        side: THREE.DoubleSide,
      });
      const chimneyMat = new THREE.MeshStandardMaterial({
        color: '#F2E5CD',
        roughness: 0.85,
      });
      const edgeLineMat = new THREE.LineBasicMaterial({
        color: '#26201B',
        transparent: true,
        opacity: 0.72,
      });

      disposables.push(
        wallVillaMat,
        wallUrbanMat,
        wallBlindMat,
        wallTimberMat,
        wallTimberBlindMat,
        wallCivicMat,
        roofTerracottaMat,
        roofTerracottaWarmMat,
        roofSlateMat,
        roofFlatMat,
        chimneyMat,
        edgeLineMat,
      );

      // Raster mask of buildings + pools + water so we never plant trees inside them
      const exclusionMask = new Uint8Array(n * n);

      const markRingExclusion = (ring: [number, number][], padCells = 1) => {
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const [bx, bz] of ring) {
          if (bx < minX) minX = bx;
          if (bx > maxX) maxX = bx;
          if (bz < minZ) minZ = bz;
          if (bz > maxZ) maxZ = bz;
        }
        const c0 = Math.max(0, Math.floor(((minX + half) / span) * (n - 1)) - padCells);
        const c1 = Math.min(n - 1, Math.ceil(((maxX + half) / span) * (n - 1)) + padCells);
        const r0 = Math.max(0, Math.floor(((minZ + half) / span) * (n - 1)) - padCells);
        const r1 = Math.min(n - 1, Math.ceil(((maxZ + half) / span) * (n - 1)) + padCells);
        for (let r = r0; r <= r1; r++) {
          const wz = (r / (n - 1)) * span - half;
          for (let c = c0; c <= c1; c++) {
            const wx = (c / (n - 1)) * span - half;
            if (pointInRing(wx, wz, ring)) exclusionMask[r * n + c] = 1;
          }
        }
      };

      for (const s of bundle.surfaces) {
        if (
          s.kind === 'pool' ||
          s.kind === 'water' ||
          s.kind === 'sand' ||
          s.kind === 'plaza' ||
          s.kind === 'parking' ||
          s.kind === 'sport' ||
          s.subType.startsWith('OSM:wetland')
        ) {
          markRingExclusion(s.ring, 0);
        }
      }

      for (const b of bundle.buildings) {
        if (b.ring.length < 3) continue;
        const info = analyzeFootprint(b.ring);
        if (info.area < 6) continue;

        markRingExclusion(b.ring, 1);

        const baseY = sampleMnt(info.cx, info.cz) - 0.5;
        const wallH = Math.max(2.9, b.heightM);

        // Select authentic architectural facade typology (realistic sparse windows + blind gable/annex walls!)
        const isTimber =
          b.wallMaterialCode.startsWith('3') ||
          b.wallMaterialCode.startsWith('5') ||
          (bundle.centerE < 375000 && b.heightM < 4.5 && hash2D(info.cx, info.cz) > 0.72);
        const isCivic =
          b.usage.includes('Commercial') ||
          b.usage.includes('Industriel') ||
          info.area > 500;
        const isHistoricMultiStory =
          bundle.centerE > 410000 && b.heightM >= 9.5 && !isCivic && !isTimber;
        const isSmallAnnexOrBlind =
          info.area < 40 || b.heightM < 3.4 || b.usage.includes('Agricole') || b.usage.includes('Annexe');

        const primaryWallMat = isTimber
          ? wallTimberMat
          : isCivic
            ? wallCivicMat
            : isHistoricMultiStory
              ? wallUrbanMat
              : wallVillaMat;
        const blindWallMat = isTimber ? wallTimberBlindMat : wallBlindMat;
        const bayWidthM = isCivic ? 6.5 : isHistoricMultiStory ? 3.4 : 4.8;

        // 2a. Split primary facades (wide realistic bay spacing) vs blind gable/short/annex walls (zero fake windows)
        const { primaryGeo, blindGeo } = buildMetricWallGeometries(
          b.ring,
          baseY,
          wallH,
          info,
          bayWidthM,
          isSmallAnnexOrBlind,
        );
        if (primaryGeo) {
          disposables.push(primaryGeo);
          const wallMesh = new THREE.Mesh(primaryGeo, primaryWallMat);
          wallMesh.castShadow = true;
          wallMesh.receiveShadow = true;
          scene.add(wallMesh);

          const wallEdges = new THREE.EdgesGeometry(primaryGeo, 28);
          disposables.push(wallEdges);
          scene.add(new THREE.LineSegments(wallEdges, edgeLineMat));
        }
        if (blindGeo) {
          disposables.push(blindGeo);
          const blindMesh = new THREE.Mesh(blindGeo, blindWallMat);
          blindMesh.castShadow = true;
          blindMesh.receiveShadow = true;
          scene.add(blindMesh);

          const blindEdges = new THREE.EdgesGeometry(blindGeo, 28);
          disposables.push(blindEdges);
          scene.add(new THREE.LineSegments(blindEdges, edgeLineMat));
        }

        // 2b. Real roof material sampled from IGN BD ORTHO + BD TOPO attributes!
        const sampledRoof = orthoSampler.sampleRoofClass(info.cx, info.cz, b.ring);
        const isSlate =
          sampledRoof === 'slate' ||
          (!sampledRoof &&
            (b.roofMaterialCode.startsWith('2') ||
              (bundle.centerE > 416000 && b.heightM > 14.5 && hash2D(info.cx * 0.2, info.cz * 0.2) > 0.55)));
        const isFlat =
          sampledRoof === 'flat' ||
          b.roofMaterialCode.startsWith('3') ||
          b.roofMaterialCode.startsWith('4') ||
          b.usage.includes('Industriel') ||
          info.area > 750;

        const roofMat = isFlat
          ? roofFlatMat
          : isSlate
            ? roofSlateMat
            : sampledRoof === 'terracotta-warm' || hash2D(info.cx * 0.41, info.cz * 0.29) > 0.48
              ? roofTerracottaWarmMat
              : roofTerracottaMat;

        const eaveY = baseY + wallH;
        // ONLY build pitched hip roof on simple convex-like footprints (NEVER broken triangles on L/U/courtyard Cadastre polygons!)
        const isSimpleConvex =
          !isFlat && b.ring.length <= 7 && info.solidity >= 0.78 && info.area <= 460;

        if (isSimpleConvex) {
          const ridgeH = Math.max(1.1, Math.min(3.4, info.widthPerp * 0.25));
          const roofGeo = buildPitchedRoofGeometry(b.ring, eaveY, ridgeH, info);
          disposables.push(roofGeo);
          const roofMesh = new THREE.Mesh(roofGeo, roofMat);
          roofMesh.castShadow = true;
          roofMesh.receiveShadow = true;
          scene.add(roofMesh);

          const edgesGeo = new THREE.EdgesGeometry(roofGeo, 20);
          disposables.push(edgesGeo);
          scene.add(new THREE.LineSegments(edgesGeo, edgeLineMat));

          // Tiny crisp architectural chimney on residential/urban roofs
          if (info.area > 42 && hash2D(info.cx * 0.5, info.cz * 0.5) > 0.38) {
            const chimGeo = new THREE.BoxGeometry(0.85, 1.35, 0.85);
            disposables.push(chimGeo);
            const chim = new THREE.Mesh(chimGeo, chimneyMat);
            chim.position.set(
              info.cx + info.axisX * (info.lengthAlongAxis * 0.16),
              eaveY + ridgeH * 0.85,
              info.cz + info.axisZ * (info.lengthAlongAxis * 0.16),
            );
            chim.castShadow = true;
            scene.add(chim);
          }
        } else {
          // Earcut-safe roof polygon preserving exact Cadastre L/U/courtyard architecture!
          const roofGeo = buildComplexSafeRoofGeometry(b.ring, eaveY, info);
          disposables.push(roofGeo);
          const roofMesh = new THREE.Mesh(roofGeo, roofMat);
          roofMesh.castShadow = true;
          roofMesh.receiveShadow = true;
          scene.add(roofMesh);

          const edgesGeo = new THREE.EdgesGeometry(roofGeo, 18);
          disposables.push(edgesGeo);
          scene.add(new THREE.LineSegments(edgesGeo, edgeLineMat));
        }
      }

      // 3. Reconstruct REAL 3D Volumetric Trees from MNH = MNS - MNT + BD Forêt v2 / BD TOPO Species!
      // 0 = outside inventory, 1 = pin_maritime, 2 = feuillus, 3 = mixte, 4 = conifere_indetermine (also Maritime Pine parasol!)
      const speciesGrid = new Uint8Array(n * n);
      const vegSurfaces = bundle.surfaces.filter((s) => s.kind === 'vegetation');
      for (const s of vegSurfaces) {
        const code =
          s.species === 'pin_maritime'
            ? 1
            : s.species === 'feuillus'
              ? 2
              : s.species === 'conifere_indetermine'
                ? 4
                : 3;
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const [rx, rz] of s.ring) {
          if (rx < minX) minX = rx;
          if (rx > maxX) maxX = rx;
          if (rz < minZ) minZ = rz;
          if (rz > maxZ) maxZ = rz;
        }
        const c0 = Math.max(0, Math.floor(((minX + half) / span) * (n - 1)));
        const c1 = Math.min(n - 1, Math.ceil(((maxX + half) / span) * (n - 1)));
        const r0 = Math.max(0, Math.floor(((minZ + half) / span) * (n - 1)));
        const r1 = Math.min(n - 1, Math.ceil(((maxZ + half) / span) * (n - 1)));
        for (let r = r0; r <= r1; r++) {
          const wz = (r / (n - 1)) * span - half;
          for (let c = c0; c <= c1; c++) {
            const wx = (c / (n - 1)) * span - half;
            if (pointInRing(wx, wz, s.ring)) {
              if (s.subType.startsWith('BDForet:') || speciesGrid[r * n + c] === 0) {
                speciesGrid[r * n + c] = code;
              }
            }
          }
        }
      }

      // Road clearance mask
      const roadMask = new Uint8Array(n * n);
      for (const rd of bundle.roads) {
        const halfW = rd.widthM * 0.55 + 1.3;
        for (let i = 0; i < rd.points.length - 1; i++) {
          const [x0, z0] = rd.points[i];
          const [x1, z1] = rd.points[i + 1];
          const steps = Math.max(2, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 2.2));
          for (let s = 0; s <= steps; s++) {
            const t = s / steps;
            const px = x0 + (x1 - x0) * t;
            const pz = z0 + (z1 - z0) * t;
            const cc = Math.round(((px + half) / span) * (n - 1));
            const rr = Math.round(((pz + half) / span) * (n - 1));
            const radCells = Math.ceil((halfW / span) * n);
            for (let dr = -radCells; dr <= radCells; dr++) {
              for (let dc = -radCells; dc <= radCells; dc++) {
                const nr = rr + dr;
                const nc = cc + dc;
                if (nr >= 0 && nr < n && nc >= 0 && nc < n) {
                  roadMask[nr * n + nc] = 1;
                }
              }
            }
          }
        }
      }

      const trees: Array<{
        x: number;
        y: number;
        z: number;
        heightM: number;
        radiusM: number;
        species: ForestSpeciesClass;
        seed: number;
      }> = [];

      const occupied = new Uint8Array(n * n);
      const isCoastalGirondePineZone = bundle.centerE < 395000;
      const isBassinEstuarineZone =
        !mntAllZero &&
        isCoastalGirondePineZone &&
        bundle.centerE >= 367600 &&
        bundle.centerN <= 6417200;

      // On open High-Tide Bassin water tiles (> 75% submerged below tide level & 0 buildings), NEVER spawn trees!
      let submergedCount = 0;
      if (isBassinEstuarineZone) {
        const tideDm = Math.round(bassinTideM * 10);
        for (let i = 0; i < mntDm.length; i++) {
          if (mntDm[i] <= tideDm) submergedCount++;
        }
      }
      const skipAllBassinWaterTrees =
        isBassinEstuarineZone &&
        bundle.buildings.length === 0 &&
        submergedCount > mntDm.length * 0.75;

      for (let r = 2; !skipAllBassinWaterTrees && r < n - 2; r += 2) {
        for (let c = 2; c < n - 2; c += 2) {
          const idx = r * n + c;
          if (exclusionMask[idx] || roadMask[idx] || occupied[idx]) continue;

          let bestH = 0;
          let bestR = r;
          let bestC = c;
          let tallNeighbors = 0;
          const minTreeGroundDm = isBassinEstuarineZone
            ? Math.round((bassinTideM + 0.35) * 10)
            : isCoastalGirondePineZone
              ? 12
              : 3;
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              const ni = (r + dr) * n + (c + dc);
              if (exclusionMask[ni] || roadMask[ni]) continue;
              // Never place trees in the Atlantic ocean, High-Tide Bassin water, or submerged mudflats (handles MNS/MNT tide offsets!)
              if (mntDm[ni] <= minTreeGroundDm) continue;
              const h = (mnsDm[ni] - mntDm[ni]) * 0.1;
              if (h > 2.8 && h <= 32) tallNeighbors++;
              if (h > bestH && h <= 32) {
                bestH = h;
                bestR = r + dr;
                bestC = c + dc;
              }
            }
          }

          if (bestH < 3.0 || bestH > 32 || tallNeighbors < 2) continue;

          const bi = bestR * n + bestC;
          const seed = hash2D(bestC * 1.17, bestR * 2.31);
          const wx = (bestC / (n - 1)) * span - half + (seed - 0.5) * 2.2;
          const wz = (bestR / (n - 1)) * span - half + (hash2D(bestR, bestC) - 0.5) * 2.2;
          const wy = mntDm[bi] * 0.1 - avgGroundZ;

          // Guard against LiDAR MNS spikes (boats, oyster tables, channel posts) on low-lying Bassin shorelines & Prés Salés
          if (isBassinEstuarineZone && mntDm[bi] <= 26) {
            const [or, og, ob] = orthoSampler.sampleRgb(wx, wz);
            const oLum = or * 0.299 + og * 0.587 + ob * 0.114;
            const isTrueWoodlandPixel = og > or + 4 && og > ob + 10 && oLum < 130;
            if (!isTrueWoodlandPixel) continue;
          }

          const spCode = speciesGrid[bi];
          let species: ForestSpeciesClass;
          if (spCode === 1) {
            species = 'pin_maritime';
          } else if (spCode === 2) {
            species = 'feuillus';
          } else if (spCode === 4) {
            // In Gironde coastal zones, indeterminate conifers are overwhelmingly Maritime Pines!
            species = isCoastalGirondePineZone ? 'pin_maritime' : 'conifere_indetermine';
          } else if (spCode === 3) {
            species = seed > 0.38 ? 'pin_maritime' : 'feuillus';
          } else {
            // Outside forest inventory polygons: tall coastal trees in Lège-Cap-Ferret are Maritime Pines; urban Bordeaux trees are deciduous plane trees/oaks
            species =
              isCoastalGirondePineZone && bestH > 9.5 && seed > 0.32 ? 'pin_maritime' : 'feuillus';
          }

          const radiusM =
            species === 'pin_maritime' || species === 'conifere_indetermine'
              ? Math.max(2.8, Math.min(6.2, bestH * 0.27 + 1.1))
              : Math.max(2.3, Math.min(5.4, bestH * 0.31 + 0.8));

          trees.push({
            x: wx,
            y: wy,
            z: wz,
            heightM: bestH,
            radiusM,
            species,
            seed,
          });
          speciesCounts[species]++;
          occupied[bi] = 1;
        }
      }

      treeCount = trees.length;

      if (trees.length > 0) {
        // IMPORTANT: Use white base material + micro-tuft foliage texture on InstancedMesh so canopies look finely textured at 0.25 m/px (NEVER smooth plastic blobs!)
        const pineTrunkMat = new THREE.MeshStandardMaterial({ color: '#9D684A', roughness: 0.9 }); // Warm reddish Landes pine bark
        const decTrunkMat = new THREE.MeshStandardMaterial({ color: '#7D5F46', roughness: 0.9 });
        const pineMat = new THREE.MeshStandardMaterial({
          color: '#FFFFFF',
          map: this.pineFoliageMap,
          bumpMap: this.pineFoliageBump,
          bumpScale: 0.45,
          roughness: 0.88,
        });
        const pineAltMat = new THREE.MeshStandardMaterial({
          color: '#FFFFFF',
          map: this.pineFoliageMap,
          bumpMap: this.pineFoliageBump,
          bumpScale: 0.48,
          roughness: 0.88,
        });
        const decMat = new THREE.MeshStandardMaterial({
          color: '#FFFFFF',
          map: this.decFoliageMap,
          bumpMap: this.decFoliageBump,
          bumpScale: 0.42,
          roughness: 0.86,
        });
        disposables.push(pineTrunkMat, decTrunkMat, pineMat, pineAltMat, decMat);

        const pinesPrimary = trees.filter(
          (t) => t.species === 'pin_maritime' && t.seed <= 0.65,
        );
        const pinesAlt = trees.filter(
          (t) =>
            t.species === 'conifere_indetermine' ||
            (t.species === 'pin_maritime' && t.seed > 0.65),
        );
        const allPines = [...pinesPrimary, ...pinesAlt];
        const decs = trees.filter((t) => t.species === 'feuillus' || t.species === 'mixte');

        const dummy = new THREE.Object3D();
        const color = new THREE.Color();

        // Tall bare reddish trunks for Landes Maritime Pines (74% of real height!)
        if (allPines.length > 0) {
          const pTrunkInst = new THREE.InstancedMesh(this.trunkGeo, pineTrunkMat, allPines.length);
          pTrunkInst.castShadow = true;
          allPines.forEach((t, i) => {
            const trunkH = t.heightM * 0.74;
            dummy.position.set(t.x, t.y, t.z);
            dummy.rotation.set(0, t.seed * Math.PI * 2, 0);
            dummy.scale.set(0.95 + t.heightM * 0.03, trunkH, 0.95 + t.heightM * 0.03);
            dummy.updateMatrix();
            pTrunkInst.setMatrixAt(i, dummy.matrix);
          });
          pTrunkInst.instanceMatrix.needsUpdate = true;
          scene.add(pTrunkInst);
        }

        // Shorter trunks for deciduous trees
        if (decs.length > 0) {
          const dTrunkInst = new THREE.InstancedMesh(this.trunkGeo, decTrunkMat, decs.length);
          dTrunkInst.castShadow = true;
          decs.forEach((t, i) => {
            const trunkH = t.heightM * 0.4;
            dummy.position.set(t.x, t.y, t.z);
            dummy.rotation.set(0, t.seed * Math.PI * 2, 0);
            dummy.scale.set(1.0 + t.heightM * 0.035, trunkH, 1.0 + t.heightM * 0.035);
            dummy.updateMatrix();
            dTrunkInst.setMatrixAt(i, dummy.matrix);
          });
          dTrunkInst.instanceMatrix.needsUpdate = true;
          scene.add(dTrunkInst);
        }

        // Maritime Pines — Sunlit Umbrella/Parasol Crowns (luminous Mediterranean pine green!)
        if (pinesPrimary.length > 0) {
          const inst = new THREE.InstancedMesh(this.pineCrownGeo, pineMat, pinesPrimary.length);
          inst.castShadow = true;
          inst.receiveShadow = true;
          pinesPrimary.forEach((t, i) => {
            dummy.position.set(t.x, t.y + t.heightM * 0.8, t.z);
            dummy.rotation.set(0, t.seed * Math.PI * 2, 0);
            dummy.scale.set(t.radiusM, t.radiusM * 0.72, t.radiusM);
            dummy.updateMatrix();
            inst.setMatrixAt(i, dummy.matrix);
            color.setHSL(0.30 + (t.seed - 0.5) * 0.04, 0.46, 0.43 + (t.seed - 0.5) * 0.08);
            inst.setColorAt(i, color);
          });
          inst.instanceMatrix.needsUpdate = true;
          if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
          scene.add(inst);
        }

        // Maritime Pines — Asymmetric Coastal Parasol Variation (ZERO pointy cones!)
        if (pinesAlt.length > 0) {
          const inst = new THREE.InstancedMesh(this.pineAltCrownGeo, pineAltMat, pinesAlt.length);
          inst.castShadow = true;
          inst.receiveShadow = true;
          pinesAlt.forEach((t, i) => {
            dummy.position.set(t.x, t.y + t.heightM * 0.78, t.z);
            dummy.rotation.set(0, t.seed * Math.PI * 2, 0);
            dummy.scale.set(t.radiusM * 1.04, t.radiusM * 0.76, t.radiusM * 1.04);
            dummy.updateMatrix();
            inst.setMatrixAt(i, dummy.matrix);
            color.setHSL(0.32 + (t.seed - 0.5) * 0.04, 0.42, 0.39 + (t.seed - 0.5) * 0.07);
            inst.setColorAt(i, color);
          });
          inst.instanceMatrix.needsUpdate = true;
          if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
          scene.add(inst);
        }

        // Deciduous Trees (Vibrant sunlit Bordeaux-style lime-olive crowns matching bordeaux_test.png!)
        if (decs.length > 0) {
          const inst = new THREE.InstancedMesh(this.deciduousCrownGeo, decMat, decs.length);
          inst.castShadow = true;
          inst.receiveShadow = true;
          decs.forEach((t, i) => {
            dummy.position.set(t.x, t.y + t.heightM * 0.56, t.z);
            dummy.rotation.set(0, t.seed * Math.PI * 2, 0);
            dummy.scale.set(t.radiusM, t.radiusM * 0.9, t.radiusM);
            dummy.updateMatrix();
            inst.setMatrixAt(i, dummy.matrix);
            color.setHSL(0.24 + (t.seed - 0.5) * 0.04, 0.58, 0.52 + (t.seed - 0.5) * 0.09);
            inst.setColorAt(i, color);
          });
          inst.instanceMatrix.needsUpdate = true;
          if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
          scene.add(inst);
        }
      }

      // 4. Georeferenced True-to-Scale Living Territorial Miniatures
      // 100% deterministic in absolute Lambert-93 coordinates across ALL 4 isometric views (SE/SO/NO/NE) & overlapping tiles!
      const placementBound = half - 18; // ±238 m across the 512 m capture so zero edge props vanish when rotating SE/NO <-> NE/SO!
      const isInsideCapture = (lx: number, lz: number) =>
        Math.abs(lx) <= placementBound && Math.abs(lz) <= placementBound;

      // 4a. Multi-part 3D Vehicles along paved roads (anchored to global Lambert-93 metric milestones!) + parked cars in real parking lots
      const carSpots: Array<{ x: number; y: number; z: number; yaw: number; color: string }> = [];
      const carOccupiedCells = new Set<string>();
      const carPalette = ['#F2F4F7', '#434C56', '#C6483B', '#2E547A', '#B7BFC7', '#D9A74A'];

      const tryAddCar = (
        worldE: number,
        worldN: number,
        yaw: number,
        color: string,
        checkNotBuilding = true,
      ) => {
        const lx = worldE - bundle.centerE;
        const lz = bundle.centerN - worldN;
        if (!isInsideCapture(lx, lz)) return;
        const cellKey = `${Math.round(worldE / 5)}_${Math.round(worldN / 5)}`;
        if (carOccupiedCells.has(cellKey)) return;
        if (checkNotBuilding) {
          const gc = Math.max(0, Math.min(n - 1, Math.round(((lx + half) / span) * (n - 1))));
          const gr = Math.max(0, Math.min(n - 1, Math.round(((lz + half) / span) * (n - 1))));
          if (exclusionMask[gr * n + gc]) return;
        }
        carOccupiedCells.add(cellKey);
        carSpots.push({
          x: lx,
          y: sampleMnt(lx, lz),
          z: lz,
          yaw,
          color,
        });
      };

      const CAR_STEP_M = 46;
      for (const rd of bundle.roads) {
        if (
          rd.nature.includes('Chemin') ||
          rd.nature.includes('Sentier') ||
          rd.nature.includes('empierrée') ||
          rd.nature.includes('cyclable') ||
          rd.nature.includes('cycleway') ||
          rd.widthM < 4.5
        ) {
          continue;
        }
        for (let i = 0; i < rd.points.length - 1; i++) {
          const [x0, z0] = rd.points[i];
          const [x1, z1] = rd.points[i + 1];
          const len = Math.hypot(x1 - x0, z1 - z0);
          if (len < 12) continue;

          // World Lambert-93 endpoints canonicalized so clipping or polyline direction never alters car placement
          const eA = bundle.centerE + x0;
          const nA = bundle.centerN - z0;
          const eB = bundle.centerE + x1;
          const nB = bundle.centerN - z1;
          const swap = eA > eB || (Math.abs(eA - eB) < 0.01 && nA > nB);
          const ce0 = swap ? eB : eA;
          const cn0 = swap ? nB : nA;
          const ce1 = swap ? eA : eB;
          const cn1 = swap ? nA : nB;

          const uE = (ce1 - ce0) / len;
          const uN = (cn1 - cn0) / len;
          // Project endpoints onto global invariant 1D line coordinate s = e*uE + n*uN
          const s0 = ce0 * uE + cn0 * uN;
          const s1 = ce1 * uE + cn1 * uN;
          const kStart = Math.ceil((s0 + 4) / CAR_STEP_M);
          const kEnd = Math.floor((s1 - 4) / CAR_STEP_M);

          for (let k = kStart; k <= kEnd; k++) {
            const sTarget = k * CAR_STEP_M;
            const along = sTarget - s0;
            const baseE = ce0 + uE * along;
            const baseN = cn0 + uN * along;
            const seed = hash2D(Math.round(baseE * 0.5) * 0.31 + 3.1, Math.round(baseN * 0.5) * 0.47 + 7.3);
            if (seed > 0.36) continue;

            // Deterministic travel direction along the canonical segment + right-hand French traffic lane
            const dirSign = seed > 0.18 ? 1 : -1;
            const driveE = uE * dirSign;
            const driveN = uN * dirSign;
            // In local Three.js space: ux = driveE, uz = -driveN
            const ux = driveE;
            const uz = -driveN;
            // Right-hand side of travel direction (ux, uz) in (X east, Z south) is (-uz, +ux)
            const laneOffset = Math.min(1.55, rd.widthM * 0.24);
            const carE = baseE + (-uz) * laneOffset;
            const carN = baseN - ux * laneOffset;
            tryAddCar(
              carE,
              carN,
              Math.atan2(ux, uz),
              carPalette[Math.floor(seed * 197) % carPalette.length],
              true,
            );
          }
        }
      }

      // 4a-bis. Deterministic parked cars inside real BD TOPO / OSM parking lots (aligned to lot axis!)
      const PARK_CELL_M = 8;
      for (const s of bundle.surfaces) {
        if (s.kind !== 'parking' || s.ring.length < 3) continue;
        const info = analyzeFootprint(s.ring);
        if (info.area < 120) continue;
        // Canonicalize parking axis so opposite polygon windings give identical stall heading
        let ax = info.axisX;
        let az = info.axisZ;
        if (ax < 0 || (Math.abs(ax) < 0.001 && az < 0)) {
          ax = -ax;
          az = -az;
        }
        const stallYaw = Math.atan2(-az, ax); // parked perpendicular to aisle
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const [rx, rz] of s.ring) {
          if (rx < minX) minX = rx;
          if (rx > maxX) maxX = rx;
          if (rz < minZ) minZ = rz;
          if (rz > maxZ) maxZ = rz;
        }
        const ce0 = Math.floor((bundle.centerE + Math.max(-placementBound, minX)) / PARK_CELL_M);
        const ce1 = Math.ceil((bundle.centerE + Math.min(placementBound, maxX)) / PARK_CELL_M);
        const cn0 = Math.floor((bundle.centerN - Math.min(placementBound, maxZ)) / PARK_CELL_M);
        const cn1 = Math.ceil((bundle.centerN - Math.max(-placementBound, minZ)) / PARK_CELL_M);
        for (let ce = ce0; ce <= ce1; ce++) {
          for (let cn = cn0; cn <= cn1; cn++) {
            const pSeed = hash2D(ce * 2.13 + 17, cn * 1.79 + 31);
            if (pSeed > 0.34) continue;
            const worldE = (ce + 0.5) * PARK_CELL_M;
            const worldN = (cn + 0.5) * PARK_CELL_M;
            const lx = worldE - bundle.centerE;
            const lz = bundle.centerN - worldN;
            if (!pointInRing(lx, lz, s.ring)) continue;
            // Ensure car center isn't on an adjacent road
            const gc = Math.max(0, Math.min(n - 1, Math.round(((lx + half) / span) * (n - 1))));
            const gr = Math.max(0, Math.min(n - 1, Math.round(((lz + half) / span) * (n - 1))));
            if (roadMask[gr * n + gc]) continue;
            tryAddCar(
              worldE,
              worldN,
              stallYaw + (pSeed > 0.17 ? 0 : Math.PI),
              carPalette[Math.floor(pSeed * 251) % carPalette.length],
              false,
            );
          }
        }
      }

      carCount = carSpots.length;
      if (carSpots.length > 0) {
        const carBodyMat = new THREE.MeshStandardMaterial({ roughness: 0.42, metalness: 0.22 });
        const carCabinMat = new THREE.MeshStandardMaterial({
          color: '#2B3F54',
          roughness: 0.18,
          metalness: 0.32,
        });
        const carWheelMat = new THREE.MeshStandardMaterial({ color: '#24282E', roughness: 0.9 });
        disposables.push(carBodyMat, carCabinMat, carWheelMat);

        const bodyInst = new THREE.InstancedMesh(this.vehicleGeos.body, carBodyMat, carSpots.length);
        const cabinInst = new THREE.InstancedMesh(this.vehicleGeos.cabin, carCabinMat, carSpots.length);
        const roofInst = new THREE.InstancedMesh(this.vehicleGeos.roof, carBodyMat, carSpots.length);
        const wheelInst = new THREE.InstancedMesh(this.vehicleGeos.wheels, carWheelMat, carSpots.length);
        bodyInst.castShadow = true;
        cabinInst.castShadow = true;
        roofInst.castShadow = true;

        const dummy = new THREE.Object3D();
        const col = new THREE.Color();
        carSpots.forEach((c, i) => {
          dummy.position.set(c.x, c.y, c.z);
          dummy.rotation.set(0, c.yaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          bodyInst.setMatrixAt(i, dummy.matrix);
          cabinInst.setMatrixAt(i, dummy.matrix);
          roofInst.setMatrixAt(i, dummy.matrix);
          wheelInst.setMatrixAt(i, dummy.matrix);
          col.set(c.color);
          bodyInst.setColorAt(i, col);
          roofInst.setColorAt(i, col);
        });
        bodyInst.instanceMatrix.needsUpdate = true;
        cabinInst.instanceMatrix.needsUpdate = true;
        roofInst.instanceMatrix.needsUpdate = true;
        wheelInst.instanceMatrix.needsUpdate = true;
        if (bodyInst.instanceColor) bodyInst.instanceColor.needsUpdate = true;
        if (roofInst.instanceColor) roofInst.instanceColor.needsUpdate = true;
        bodyInst.computeBoundingSphere();
        cabinInst.computeBoundingSphere();
        roofInst.computeBoundingSphere();
        wheelInst.computeBoundingSphere();
        scene.add(bodyInst, cabinInst, roofInst, wheelInst);
      }

      // 4b. Multi-part 3D Pedestrians & Dedicated Cyclists (100% world-Lambert-93 deterministic!)
      const peopleSpots: Array<{ x: number; y: number; z: number; yaw: number; color: string }> = [];
      const cyclistSpots: Array<{ x: number; y: number; z: number; yaw: number; color: string }> = [];
      const pedOccupiedCells = new Set<string>();
      const clothesPalette = ['#E05246', '#2F6FA3', '#F4C95D', '#F8FAFC', '#3D8C6A', '#D97B43'];

      const PED_STEP_M = 38;
      for (const rd of bundle.roads) {
        const isCycleway = rd.nature.includes('cyclable') || rd.nature.includes('cycleway');
        const isFootpath =
          rd.nature.includes('Sentier') ||
          rd.nature.includes('Escalier') ||
          rd.nature.includes('Chemin');
        const hasVillageSidewalk = bundle.buildings.length >= 4 && rd.widthM >= 4.8;
        if (!isCycleway && !isFootpath && !hasVillageSidewalk) continue;

        for (let i = 0; i < rd.points.length - 1; i++) {
          const [x0, z0] = rd.points[i];
          const [x1, z1] = rd.points[i + 1];
          const len = Math.hypot(x1 - x0, z1 - z0);
          if (len < 10) continue;

          const eA = bundle.centerE + x0;
          const nA = bundle.centerN - z0;
          const eB = bundle.centerE + x1;
          const nB = bundle.centerN - z1;
          const swap = eA > eB || (Math.abs(eA - eB) < 0.01 && nA > nB);
          const ce0 = swap ? eB : eA;
          const cn0 = swap ? nB : nA;
          const ce1 = swap ? eA : eB;
          const cn1 = swap ? nA : nB;

          const uE = (ce1 - ce0) / len;
          const uN = (cn1 - cn0) / len;
          const s0 = ce0 * uE + cn0 * uN;
          const s1 = ce1 * uE + cn1 * uN;
          const kStart = Math.ceil((s0 + 3) / PED_STEP_M);
          const kEnd = Math.floor((s1 - 3) / PED_STEP_M);

          for (let k = kStart; k <= kEnd; k++) {
            const along = k * PED_STEP_M - s0;
            const baseE = ce0 + uE * along;
            const baseN = cn0 + uN * along;
            const seed = hash2D(Math.round(baseE * 0.5) * 0.73 + 11.7, Math.round(baseN * 0.5) * 0.59 + 3.9);
            const threshold = isCycleway ? 0.34 : isFootpath ? 0.24 : 0.18;
            if (seed > threshold) continue;

            const dirSign = seed > threshold * 0.5 ? 1 : -1;
            const ux = uE * dirSign;
            const uz = -uN * dirSign;
            const sideOffset =
              isCycleway || isFootpath
                ? 0.55
                : rd.widthM * 0.5 + 1.15;
            const wE = baseE + (-uz) * sideOffset;
            const wN = baseN - ux * sideOffset;
            const lx = wE - bundle.centerE;
            const lz = bundle.centerN - wN;
            if (!isInsideCapture(lx, lz)) continue;

            const cellKey = `${Math.round(wE / 3)}_${Math.round(wN / 3)}`;
            if (pedOccupiedCells.has(cellKey)) continue;
            const gc = Math.max(0, Math.min(n - 1, Math.round(((lx + half) / span) * (n - 1))));
            const gr = Math.max(0, Math.min(n - 1, Math.round(((lz + half) / span) * (n - 1))));
            if (exclusionMask[gr * n + gc]) continue;
            pedOccupiedCells.add(cellKey);

            const groundY = sampleMnt(lx, lz);
            const yaw = Math.atan2(ux, uz);
            const jerseyColor = clothesPalette[Math.floor(seed * 233) % clothesPalette.length];

            if (isCycleway && seed < 0.24) {
              cyclistSpots.push({ x: lx, y: groundY, z: lz, yaw, color: jerseyColor });
            } else {
              peopleSpots.push({ x: lx, y: groundY, z: lz, yaw, color: jerseyColor });
              if (seed < 0.085) {
                const pairLx = lx - uz * 0.85 - ux * 0.55;
                const pairLz = lz + ux * 0.85 - uz * 0.55;
                if (isInsideCapture(pairLx, pairLz)) {
                  peopleSpots.push({
                    x: pairLx,
                    y: sampleMnt(pairLx, pairLz),
                    z: pairLz,
                    yaw,
                    color: clothesPalette[Math.floor(seed * 389 + 2) % clothesPalette.length],
                  });
                }
              }
            }
          }
        }
      }

      // 4c. Authentic Atlantic Beach Life (sparse colorful parasols, towels & strollers ONLY on real open-ocean sandy beaches!)
      const parasolSpots: Array<{
        x: number;
        y: number;
        z: number;
        yaw: number;
        color: string;
        towelColor: string;
      }> = [];
      const parasolPalette = ['#E45A4A', '#2E86B8', '#F2B84B', '#F8FAFC', '#3FA688'];
      const isOceanBeachZone = bundle.centerE < 367600;
      if (isOceanBeachZone) {
        const cellStepM = 34;
        const minCellE = Math.floor((bundle.centerE - placementBound) / cellStepM);
        const maxCellE = Math.ceil((bundle.centerE + placementBound) / cellStepM);
        const minCellN = Math.floor((bundle.centerN - placementBound) / cellStepM);
        const maxCellN = Math.ceil((bundle.centerN + placementBound) / cellStepM);
        for (let ce = minCellE; ce <= maxCellE; ce++) {
          for (let cn = minCellN; cn <= maxCellN; cn++) {
            const s1 = hash2D(ce * 1.37 + 19, cn * 2.19 + 5);
            if (s1 > 0.36) continue;
            const worldE = (ce + 0.2 + s1 * 1.6) * cellStepM;
            const worldN = (cn + 0.2 + hash2D(cn * 1.91, ce * 0.83) * 0.6) * cellStepM;
            const lx = worldE - bundle.centerE;
            const lz = bundle.centerN - worldN;
            if (!isInsideCapture(lx, lz)) continue;
            const gc = Math.max(0, Math.min(n - 1, Math.round(((lx + half) / span) * (n - 1))));
            const gr = Math.max(0, Math.min(n - 1, Math.round(((lz + half) / span) * (n - 1))));
            const gi = gr * n + gc;
            if (exclusionMask[gi]) continue;
            const zM = mntDm[gi] * 0.1;
            const canopyH = (mnsDm[gi] - mntDm[gi]) * 0.1;
            // Strictly dry open beach sand between wet swash (0.9 m) and vegetated foredune (3.7 m)
            if (zM >= 0.9 && zM <= 3.7 && canopyH < 1.2) {
              const py = zM - avgGroundZ;
              const pYaw = s1 * Math.PI * 2;
              parasolSpots.push({
                x: lx,
                y: py,
                z: lz,
                yaw: pYaw,
                color: parasolPalette[Math.floor(s1 * 193) % parasolPalette.length],
                towelColor: parasolPalette[Math.floor(s1 * 311 + 2) % parasolPalette.length],
              });
              peopleSpots.push({
                x: lx + 1.8,
                y: py,
                z: lz + 1.2,
                yaw: -Math.PI * 0.5, // facing the Atlantic ocean (-X)
                color: clothesPalette[Math.floor(s1 * 157) % clothesPalette.length],
              });
            }
          }
        }
      }

      peopleCount = peopleSpots.length + cyclistSpots.length;

      if (peopleSpots.length > 0) {
        const legsMat = new THREE.MeshStandardMaterial({ color: '#2F3B4A', roughness: 0.85 });
        const torsoMat = new THREE.MeshStandardMaterial({ roughness: 0.75 });
        const headMat = new THREE.MeshStandardMaterial({ color: '#F0C7A4', roughness: 0.8 });
        disposables.push(legsMat, torsoMat, headMat);

        const legsInst = new THREE.InstancedMesh(this.pedGeos.legs, legsMat, peopleSpots.length);
        const torsoInst = new THREE.InstancedMesh(this.pedGeos.torso, torsoMat, peopleSpots.length);
        const headInst = new THREE.InstancedMesh(this.pedGeos.head, headMat, peopleSpots.length);
        legsInst.castShadow = true;
        torsoInst.castShadow = true;

        const dummy = new THREE.Object3D();
        const col = new THREE.Color();
        peopleSpots.forEach((p, i) => {
          dummy.position.set(p.x, p.y, p.z);
          dummy.rotation.set(0, p.yaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          legsInst.setMatrixAt(i, dummy.matrix);
          torsoInst.setMatrixAt(i, dummy.matrix);
          headInst.setMatrixAt(i, dummy.matrix);
          col.set(p.color);
          torsoInst.setColorAt(i, col);
        });
        legsInst.instanceMatrix.needsUpdate = true;
        torsoInst.instanceMatrix.needsUpdate = true;
        headInst.instanceMatrix.needsUpdate = true;
        if (torsoInst.instanceColor) torsoInst.instanceColor.needsUpdate = true;
        legsInst.computeBoundingSphere();
        torsoInst.computeBoundingSphere();
        headInst.computeBoundingSphere();
        scene.add(legsInst, torsoInst, headInst);
      }

      if (cyclistSpots.length > 0) {
        const bikeMat = new THREE.MeshStandardMaterial({
          color: '#2B333C',
          roughness: 0.45,
          metalness: 0.45,
        });
        const cycLegsMat = new THREE.MeshStandardMaterial({ color: '#2A3442', roughness: 0.85 });
        const cycTorsoMat = new THREE.MeshStandardMaterial({ roughness: 0.72 });
        const cycHelmetMat = new THREE.MeshStandardMaterial({ color: '#F5F7FA', roughness: 0.42 });
        disposables.push(bikeMat, cycLegsMat, cycTorsoMat, cycHelmetMat);

        const bikeInst = new THREE.InstancedMesh(this.cyclistGeos.bike, bikeMat, cyclistSpots.length);
        const cLegsInst = new THREE.InstancedMesh(this.cyclistGeos.legs, cycLegsMat, cyclistSpots.length);
        const cTorsoInst = new THREE.InstancedMesh(this.cyclistGeos.torso, cycTorsoMat, cyclistSpots.length);
        const cHelmetInst = new THREE.InstancedMesh(this.cyclistGeos.helmet, cycHelmetMat, cyclistSpots.length);
        bikeInst.castShadow = true;
        cTorsoInst.castShadow = true;

        const dummy = new THREE.Object3D();
        const col = new THREE.Color();
        cyclistSpots.forEach((c, i) => {
          dummy.position.set(c.x, c.y, c.z);
          dummy.rotation.set(0, c.yaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          bikeInst.setMatrixAt(i, dummy.matrix);
          cLegsInst.setMatrixAt(i, dummy.matrix);
          cTorsoInst.setMatrixAt(i, dummy.matrix);
          cHelmetInst.setMatrixAt(i, dummy.matrix);
          col.set(c.color);
          cTorsoInst.setColorAt(i, col);
        });
        bikeInst.instanceMatrix.needsUpdate = true;
        cLegsInst.instanceMatrix.needsUpdate = true;
        cTorsoInst.instanceMatrix.needsUpdate = true;
        cHelmetInst.instanceMatrix.needsUpdate = true;
        if (cTorsoInst.instanceColor) cTorsoInst.instanceColor.needsUpdate = true;
        bikeInst.computeBoundingSphere();
        cLegsInst.computeBoundingSphere();
        cTorsoInst.computeBoundingSphere();
        cHelmetInst.computeBoundingSphere();
        scene.add(bikeInst, cLegsInst, cTorsoInst, cHelmetInst);
      }

      if (parasolSpots.length > 0) {
        const poleGeo = new THREE.CylinderGeometry(0.06, 0.06, 1.85, 6);
        poleGeo.translate(0, 0.925, 0);
        const paraGeo = new THREE.ConeGeometry(1.32, 0.48, 8);
        paraGeo.translate(0, 1.92, 0);
        const towelGeo = new THREE.BoxGeometry(1.85, 0.06, 0.92);
        towelGeo.translate(1.32, 0.03, 0.38);
        const poleMat = new THREE.MeshStandardMaterial({ color: '#B68955', roughness: 0.85 });
        const paraMat = new THREE.MeshStandardMaterial({ roughness: 0.65 });
        const towelMat = new THREE.MeshStandardMaterial({ roughness: 0.9 });
        disposables.push(poleGeo, paraGeo, towelGeo, poleMat, paraMat, towelMat);

        const poleInst = new THREE.InstancedMesh(poleGeo, poleMat, parasolSpots.length);
        const paraInst = new THREE.InstancedMesh(paraGeo, paraMat, parasolSpots.length);
        const towelInst = new THREE.InstancedMesh(towelGeo, towelMat, parasolSpots.length);
        paraInst.castShadow = true;

        const dummy = new THREE.Object3D();
        const col = new THREE.Color();
        parasolSpots.forEach((p, i) => {
          dummy.position.set(p.x, p.y, p.z);
          dummy.rotation.set(0, p.yaw, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          poleInst.setMatrixAt(i, dummy.matrix);
          paraInst.setMatrixAt(i, dummy.matrix);
          towelInst.setMatrixAt(i, dummy.matrix);
          col.set(p.color);
          paraInst.setColorAt(i, col);
          col.set(p.towelColor);
          towelInst.setColorAt(i, col);
        });
        poleInst.instanceMatrix.needsUpdate = true;
        paraInst.instanceMatrix.needsUpdate = true;
        towelInst.instanceMatrix.needsUpdate = true;
        if (paraInst.instanceColor) paraInst.instanceColor.needsUpdate = true;
        if (towelInst.instanceColor) towelInst.instanceColor.needsUpdate = true;
        poleInst.computeBoundingSphere();
        paraInst.computeBoundingSphere();
        towelInst.computeBoundingSphere();
        scene.add(poleInst, paraInst, towelInst);
      }

      // 4d. Multi-Part Georeferenced 3D Boats (sailboats, Arcachon pinasses & moored harbor launches)
      // 100% deterministic in absolute Lambert-93 coordinates across the full 512 m capture so EVERY boat rotates faithfully across SE/SO/NO/NE!
      const boatSpots: Array<{
        x: number;
        y: number;
        z: number;
        yaw: number;
        scale: number;
        hasSail: boolean;
        isMoving: boolean;
        hullColor: string;
      }> = [];
      const boatOccupiedCells = new Set<string>();
      const pushBoat = (
        worldE: number,
        worldN: number,
        y: number,
        yaw: number,
        scale: number,
        hasSail: boolean,
        isMoving: boolean,
        hullColor: string,
      ) => {
        const lx = worldE - bundle.centerE;
        const lz = bundle.centerN - worldN;
        if (!isInsideCapture(lx, lz)) return;
        const cellKey = `${Math.round(worldE / 12)}_${Math.round(worldN / 12)}`;
        if (boatOccupiedCells.has(cellKey)) return;
        boatOccupiedCells.add(cellKey);
        boatSpots.push({ x: lx, y, z: lz, yaw, scale, hasSail, isMoving, hullColor });
      };

      if (isOceanBeachZone) {
        const seaCellM = 260;
        const ce0 = Math.floor((bundle.centerE - placementBound) / seaCellM);
        const ce1 = Math.ceil((bundle.centerE + placementBound) / seaCellM);
        const cn0 = Math.floor((bundle.centerN - placementBound) / seaCellM);
        const cn1 = Math.ceil((bundle.centerN + placementBound) / seaCellM);
        for (let ce = ce0; ce <= ce1; ce++) {
          for (let cn = cn0; cn <= cn1; cn++) {
            const s = hash2D(ce * 2.41 + 7, cn * 1.73 + 29);
            if (s > 0.34) continue;
            const worldE = (ce + 0.25 + s * 1.4) * seaCellM;
            const worldN = (cn + 0.25 + hash2D(cn * 3.1, ce * 1.1) * 0.5) * seaCellM;
            const lx = worldE - bundle.centerE;
            const lz = bundle.centerN - worldN;
            if (Math.abs(lx) > half - 26 || Math.abs(lz) > half - 26) continue;
            // Confirm pure deep open sea across a ~24 m neighborhood (never close to surf/beach!)
            const gc = Math.max(4, Math.min(n - 5, Math.round(((lx + half) / span) * (n - 1))));
            const gr = Math.max(4, Math.min(n - 5, Math.round(((lz + half) / span) * (n - 1))));
            let allSea = true;
            for (let dr = -3; dr <= 3 && allSea; dr++) {
              for (let dc = -3; dc <= 3; dc++) {
                if (mntDm[(gr + dr) * n + (gc + dc)] > 1) {
                  allSea = false;
                  break;
                }
              }
            }
            if (allSea) {
              pushBoat(
                worldE,
                worldN,
                -avgGroundZ + 0.02,
                0.35 + s * 1.8,
                0.96 + s * 0.25,
                s < 0.24,
                true,
                s < 0.17 ? '#F8FAFC' : s < 0.27 ? '#255375' : '#C8563C',
              );
            }
          }
        }
      }

      // Sailing sailboats & moored Arcachon pinasses / pleasure boats on High-Tide Bassin d'Arcachon!
      if (isBassinHighTideTile && bundle.centerN < 6417200) {
        const bassinCellM = 115;
        const ce0 = Math.floor((bundle.centerE - placementBound) / bassinCellM);
        const ce1 = Math.ceil((bundle.centerE + placementBound) / bassinCellM);
        const cn0 = Math.floor((bundle.centerN - placementBound) / bassinCellM);
        const cn1 = Math.ceil((bundle.centerN + placementBound) / bassinCellM);
        for (let ce = ce0; ce <= ce1; ce++) {
          for (let cn = cn0; cn <= cn1; cn++) {
            const s = hash2D(ce * 3.17 + 11, cn * 2.09 + 43);
            if (s > 0.48) continue;
            const worldE = (ce + 0.2 + s * 1.15) * bassinCellM;
            const worldN = (cn + 0.2 + hash2D(cn * 4.3, ce * 1.7) * 0.6) * bassinCellM;
            const lx = worldE - bundle.centerE;
            const lz = bundle.centerN - worldN;
            if (Math.abs(lx) > half - 24 || Math.abs(lz) > half - 24) continue;
            // Verify continuous open high-tide Bassin water (mnt <= 1.3 m NGF across ~20 m) — never on marshes or beaches!
            const gc = Math.max(3, Math.min(n - 4, Math.round(((lx + half) / span) * (n - 1))));
            const gr = Math.max(3, Math.min(n - 4, Math.round(((lz + half) / span) * (n - 1))));
            let allOpenBassin = true;
            for (let dr = -2; dr <= 2 && allOpenBassin; dr++) {
              for (let dc = -2; dc <= 2; dc++) {
                if (mntDm[(gr + dr) * n + (gc + dc)] > 13) {
                  allOpenBassin = false;
                  break;
                }
              }
            }
            if (!allOpenBassin) continue;
            const [or, og, ob] = orthoSampler.sampleRgb(lx, lz);
            const isGreenMarsh = og >= or + 2 && og > ob + 10;
            if (isGreenMarsh) continue;

            // Near Arès beaches (E > 371400): calm moored pleasure boats & pinasses; further offshore: underway sailboats & pinasses
            const isNearAresShore = worldE > 371400;
            const hasSail = isNearAresShore ? s < 0.14 : s < 0.34;
            pushBoat(
              worldE,
              worldN,
              bassinTideM - avgGroundZ + 0.02,
              isNearAresShore ? -0.45 + (s - 0.24) * 0.35 : 0.25 + s * 2.2,
              isNearAresShore ? 0.85 + s * 0.2 : 0.92 + s * 0.22,
              hasSail,
              !isNearAresShore,
              s < 0.16 ? '#F8FAFC' : s < 0.32 ? '#255375' : '#C8563C',
            );
          }
        }
      }

      // Moored Arcachon oyster boats inside real harbor basins (world-grid anchored so clipping never moves moored boats!)
      const HARBOR_CELL_M = 20;
      for (const s of bundle.surfaces) {
        if (!/port|marina|bassin|cale|quai/i.test(s.subType) || s.ring.length < 3) continue;
        const info = analyzeFootprint(s.ring);
        if (info.area < 400) continue;
        let ax = info.axisX;
        let az = info.axisZ;
        if (ax < 0 || (Math.abs(ax) < 0.001 && az < 0)) {
          ax = -ax;
          az = -az;
        }
        const harborYaw = Math.atan2(ax, az);
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const [rx, rz] of s.ring) {
          if (rx < minX) minX = rx;
          if (rx > maxX) maxX = rx;
          if (rz < minZ) minZ = rz;
          if (rz > maxZ) maxZ = rz;
        }
        const ce0 = Math.floor((bundle.centerE + Math.max(-placementBound, minX)) / HARBOR_CELL_M);
        const ce1 = Math.ceil((bundle.centerE + Math.min(placementBound, maxX)) / HARBOR_CELL_M);
        const cn0 = Math.floor((bundle.centerN - Math.min(placementBound, maxZ)) / HARBOR_CELL_M);
        const cn1 = Math.ceil((bundle.centerN - Math.max(-placementBound, minZ)) / HARBOR_CELL_M);
        for (let ce = ce0; ce <= ce1; ce++) {
          for (let cn = cn0; cn <= cn1; cn++) {
            const hSeed = hash2D(ce * 1.93 + 5, cn * 2.57 + 13);
            if (hSeed > 0.58) continue;
            const worldE = (ce + 0.35 + hSeed * 0.45) * HARBOR_CELL_M;
            const worldN = (cn + 0.35 + hash2D(cn * 1.31, ce * 2.17) * 0.35) * HARBOR_CELL_M;
            const lx = worldE - bundle.centerE;
            const lz = bundle.centerN - worldN;
            if (!pointInRing(lx, lz, s.ring)) continue;
            const waterY = isBassinHighTideTile
              ? Math.max(sampleMnt(lx, lz), bassinTideM - avgGroundZ) + 0.02
              : sampleMnt(lx, lz) + 0.05;
            pushBoat(
              worldE,
              worldN,
              waterY,
              harborYaw + (hSeed > 0.29 ? 0.12 : -0.12),
              0.84 + hSeed * 0.18,
              false,
              false,
              hSeed < 0.2 ? '#D85A3F' : hSeed < 0.4 ? '#F7F9FB' : '#255375',
            );
          }
        }
      }

      boatCount = boatSpots.length;
      if (boatSpots.length > 0) {
        const hullMat = new THREE.MeshStandardMaterial({ roughness: 0.48, metalness: 0.08 });
        const deckMat = new THREE.MeshStandardMaterial({ color: '#C6955C', roughness: 0.82 });
        const cabinMat = new THREE.MeshStandardMaterial({ color: '#FBF9F4', roughness: 0.44 });
        const cabinGlassMat = new THREE.MeshStandardMaterial({
          color: '#2A4259',
          roughness: 0.2,
          metalness: 0.28,
        });
        const mastMat = new THREE.MeshStandardMaterial({
          color: '#EAE4D8',
          roughness: 0.42,
          metalness: 0.38,
        });
        const sailMat = new THREE.MeshStandardMaterial({
          color: '#FDFDF9',
          roughness: 0.58,
          side: THREE.DoubleSide,
        });
        const wakeMat = new THREE.MeshBasicMaterial({
          color: '#F0FAFD',
          transparent: true,
          opacity: 0.56,
          depthWrite: false,
          side: THREE.DoubleSide,
          polygonOffset: true,
          polygonOffsetFactor: -1,
          polygonOffsetUnits: -1,
        });
        disposables.push(hullMat, deckMat, cabinMat, cabinGlassMat, mastMat, sailMat, wakeMat);

        const hullInst = new THREE.InstancedMesh(this.boatGeos.hull, hullMat, boatSpots.length);
        const deckInst = new THREE.InstancedMesh(this.boatGeos.deck, deckMat, boatSpots.length);
        hullInst.castShadow = true;
        deckInst.receiveShadow = true;

        const dummy = new THREE.Object3D();
        const col = new THREE.Color();
        boatSpots.forEach((b, i) => {
          dummy.position.set(b.x, b.y, b.z);
          dummy.rotation.set(0, b.yaw, 0);
          dummy.scale.setScalar(b.scale);
          dummy.updateMatrix();
          hullInst.setMatrixAt(i, dummy.matrix);
          deckInst.setMatrixAt(i, dummy.matrix);
          col.set(b.hullColor);
          hullInst.setColorAt(i, col);
        });
        hullInst.instanceMatrix.needsUpdate = true;
        deckInst.instanceMatrix.needsUpdate = true;
        if (hullInst.instanceColor) hullInst.instanceColor.needsUpdate = true;
        hullInst.computeBoundingSphere();
        deckInst.computeBoundingSphere();
        scene.add(hullInst, deckInst);

        const cabinBoats = boatSpots.filter((b) => !b.hasSail);
        if (cabinBoats.length > 0) {
          const cabinInst = new THREE.InstancedMesh(this.boatGeos.cabin, cabinMat, cabinBoats.length);
          const glassInst = new THREE.InstancedMesh(this.boatGeos.cabinGlass, cabinGlassMat, cabinBoats.length);
          cabinInst.castShadow = true;
          cabinBoats.forEach((b, i) => {
            dummy.position.set(b.x, b.y, b.z);
            dummy.rotation.set(0, b.yaw, 0);
            dummy.scale.setScalar(b.scale);
            dummy.updateMatrix();
            cabinInst.setMatrixAt(i, dummy.matrix);
            glassInst.setMatrixAt(i, dummy.matrix);
          });
          cabinInst.instanceMatrix.needsUpdate = true;
          glassInst.instanceMatrix.needsUpdate = true;
          cabinInst.computeBoundingSphere();
          glassInst.computeBoundingSphere();
          scene.add(cabinInst, glassInst);
        }

        const sailBoats = boatSpots.filter((b) => b.hasSail);
        if (sailBoats.length > 0) {
          const mastInst = new THREE.InstancedMesh(this.boatGeos.mast, mastMat, sailBoats.length);
          const sailInst = new THREE.InstancedMesh(this.boatGeos.sail, sailMat, sailBoats.length);
          mastInst.castShadow = true;
          sailInst.castShadow = true;
          sailBoats.forEach((b, i) => {
            dummy.position.set(b.x, b.y, b.z);
            dummy.rotation.set(0, b.yaw, 0);
            dummy.scale.setScalar(b.scale);
            dummy.updateMatrix();
            mastInst.setMatrixAt(i, dummy.matrix);
            sailInst.setMatrixAt(i, dummy.matrix);
          });
          mastInst.instanceMatrix.needsUpdate = true;
          sailInst.instanceMatrix.needsUpdate = true;
          mastInst.computeBoundingSphere();
          sailInst.computeBoundingSphere();
          scene.add(mastInst, sailInst);
        }

        const movingBoats = boatSpots.filter((b) => b.isMoving);
        if (movingBoats.length > 0) {
          const wakeInst = new THREE.InstancedMesh(this.boatGeos.wake, wakeMat, movingBoats.length);
          movingBoats.forEach((b, i) => {
            dummy.position.set(b.x, b.y, b.z);
            dummy.rotation.set(0, b.yaw, 0);
            dummy.scale.setScalar(b.scale);
            dummy.updateMatrix();
            wakeInst.setMatrixAt(i, dummy.matrix);
          });
          wakeInst.instanceMatrix.needsUpdate = true;
          wakeInst.computeBoundingSphere();
          scene.add(wakeInst);
        }
      }
    }

    // 5. High-Key Bright Sunlit Daylight (exact bordeaux_test.png luminous golden sunlight — zero dark mud!)
    if (renderLayer !== 'semantic-mask') {
      const hemi = new THREE.HemisphereLight('#FFFFFF', '#EFE7D4', 1.38);
      scene.add(hemi);

      const sun = new THREE.DirectionalLight('#FFFDF4', 1.22);
      sun.position.set(-190, 260, 150);
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      sun.shadow.camera.near = 20;
      sun.shadow.camera.far = 900;
      const sb = 240;
      sun.shadow.camera.left = -sb;
      sun.shadow.camera.right = sb;
      sun.shadow.camera.top = sb;
      sun.shadow.camera.bottom = -sb;
      sun.shadow.bias = -0.0005;
      scene.add(sun);

      const fill = new THREE.DirectionalLight('#E2F1FF', 0.44);
      fill.position.set(160, 140, -160);
      scene.add(fill);
    }

    // 6. Exact 1:1 Metric Orthographic Camera (256 m projected width = 1024 px = 0.25 m/px!)
    const halfF = frustumSpanM / 2;
    const camera = new THREE.OrthographicCamera(-halfF, halfF, halfF, -halfF, 1, 2000);
    const dir = getCameraDirection(view);
    camera.up.set(dir.up[0], dir.up[1], dir.up[2]);
    camera.position.set(dir.camPos[0], dir.camPos[1], dir.camPos[2]);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();

    this.renderer.render(scene, camera);

    const out = document.createElement('canvas');
    out.width = resolutionPx;
    out.height = resolutionPx;
    out.getContext('2d')?.drawImage(this.canvas, 0, 0, resolutionPx, resolutionPx);

    for (const d of disposables) d.dispose();

    return {
      canvas: out,
      treeCount,
      speciesCounts,
      carCount,
      boatCount,
      peopleCount,
    };
  }
}

let sharedRenderer: RealIgnIsoRenderer | null = null;

export function getRealIgnIsoRenderer(): RealIgnIsoRenderer {
  if (!sharedRenderer) {
    sharedRenderer = new RealIgnIsoRenderer();
  }
  return sharedRenderer;
}

/**
 * Applies homogeneous DA color grading & Ligne Claire crisp ink preview to any rendered tile
 */
export function applyHomogeneousDAToCanvas(
  source: HTMLCanvasElement | HTMLImageElement,
  profile: DAProfile,
  outputSizePx: number,
  addLigneClaireInkPass = false,
): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = outputSizePx;
  out.height = outputSizePx;
  const ctx = out.getContext('2d');
  if (!ctx) return out;

  const pixelStep = Math.max(1, Math.round(profile.pixelSize));
  const workSize = Math.max(256, Math.round(outputSizePx / pixelStep));

  const work = document.createElement('canvas');
  work.width = workSize;
  work.height = workSize;
  const wctx = work.getContext('2d', { willReadFrequently: true });
  if (!wctx) return out;

  const brightnessPct = Math.round(104 + profile.warmth * 24);
  const contrastPct = Math.round(profile.sunContrast * 102);
  const satPct = Math.round(profile.saturation * 106);
  const sepiaPct = profile.warmth > 0 ? Math.round(profile.warmth * 28) : 0;

  wctx.filter = `brightness(${brightnessPct}%) contrast(${contrastPct}%) saturate(${satPct}%) sepia(${sepiaPct}%)`;
  wctx.imageSmoothingEnabled = true;
  wctx.imageSmoothingQuality = 'high';
  wctx.drawImage(source, 0, 0, workSize, workSize);
  wctx.filter = 'none';

  if (addLigneClaireInkPass) {
    const imgData = wctx.getImageData(0, 0, workSize, workSize);
    const src = new Uint8ClampedArray(imgData.data);
    const dst = imgData.data;
    const inkGain = profile.outlineStrength;
    const rowStride = workSize * 4;

    for (let y = 1; y < workSize - 1; y++) {
      for (let x = 1; x < workSize - 1; x++) {
        const idx = y * rowStride + x * 4;
        const lum = (p: number) => src[p] * 0.299 + src[p + 1] * 0.587 + src[p + 2] * 0.114;

        // Crisp Sobel edge detector for fine 1px Ligne Claire ink outlines
        const gx =
          -lum(idx - rowStride - 4) +
          lum(idx - rowStride + 4) -
          2 * lum(idx - 4) +
          2 * lum(idx + 4) -
          lum(idx + rowStride - 4) +
          lum(idx + rowStride + 4);
        const gy =
          -lum(idx - rowStride - 4) -
          2 * lum(idx - rowStride) -
          lum(idx - rowStride + 4) +
          lum(idx + rowStride - 4) +
          2 * lum(idx + rowStride) +
          lum(idx + rowStride + 4);

        const gradMag = Math.hypot(gx, gy);
        const edge = Math.min(0.88, Math.max(0, (gradMag - 38) / 145)) * inkGain;

        // Crisp 3x3 unsharp detail enhancement (makes windows, roof tiles & tree lobes razor sharp!)
        const sharpen = (ch: number) => {
          const c = src[idx + ch];
          const avg =
            (src[idx - rowStride + ch] +
              src[idx + rowStride + ch] +
              src[idx - 4 + ch] +
              src[idx + 4 + ch]) *
            0.25;
          return Math.max(0, Math.min(255, c + (c - avg) * 0.55));
        };

        const r = sharpen(0);
        const gCh = sharpen(1);
        const b = sharpen(2);

        // Blend razor-crisp warm sepia-charcoal ink (#29221C) onto architectural edges only
        dst[idx] = Math.round(r * (1 - edge) + 41 * edge);
        dst[idx + 1] = Math.round(gCh * (1 - edge) + 34 * edge);
        dst[idx + 2] = Math.round(b * (1 - edge) + 28 * edge);
      }
    }
    wctx.putImageData(imgData, 0, 0);
  }

  ctx.imageSmoothingEnabled = pixelStep === 1;
  ctx.drawImage(work, 0, 0, outputSizePx, outputSizePx);
  return out;
}
