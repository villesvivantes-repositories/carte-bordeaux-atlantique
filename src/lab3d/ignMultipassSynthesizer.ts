import type { MapOrientation } from '../shared/types';
import type { MultipassOrientationBitmaps } from './multipassZipLoader';
import { solveArchitecturalRoof } from './architecturalRoofSolver';
import { mergeAndDetectPools } from './poolDetector';

export interface VectorLayerPackClient {
  buildings: Array<{
    ring: Array<[number, number]>;
    heightM: number;
    roofType: 'terracotta' | 'slate' | 'flat';
    wallMat?: 'pierre' | 'brique' | 'bois' | 'enduit' | 'beton';
    era?: 'ancien' | 'entre_deux_guerres' | 'moderne' | 'contemporain';
    floors?: number;
    usage?: 'residentiel' | 'collectif' | 'tertiaire' | 'industriel';
    joinery?: 'bois' | 'alu' | 'pvc';
    yearBuilt?: number;
    bdnbMatched?: boolean;
  }>;
  forestZones: Array<{
    ring: Array<[number, number]>;
    species: 'pin_maritime' | 'feuillus' | 'mixte';
  }>;
  waterPolygons: Array<{
    ring: Array<[number, number]>;
    kind: 'bassin' | 'marsh' | 'pond';
  }>;
  waterways: Array<{
    points: Array<[number, number]>;
    kind: string;
  }>;
  roads: Array<{
    points: Array<[number, number]>;
    kind: 'primary' | 'secondary' | 'street' | 'forest_track' | 'cycle_path' | 'stream';
  }>;
  parcels?: Array<{
    ring: Array<[number, number]>;
  }>;
  walls?: Array<{
    points: Array<[number, number]>;
    kind: 'mur' | 'cloture' | 'soutenement';
    heightM: number;
  }>;
  pools?: Array<{
    ring: Array<[number, number]>;
    source?: 'ign' | 'osm';
  }>;
  oysterParks?: Array<{
    ring: Array<[number, number]>;
    parcelId?: string;
  }>;
}

export interface DecodedBathyPack {
  size: number;
  minZ: number;
  maxZ: number;
  hasBathy: boolean;
  /** Real topo-bathymetric elevation in meters above Zéro Hydrographique (ZH / PBMA) */
  zZh: Float32Array;
}

export function decodeShomBathyPack(buf: ArrayBuffer): DecodedBathyPack | null {
  if (!buf || buf.byteLength < 16) return null;
  const dv = new DataView(buf);
  const minZ = dv.getFloat32(0, true);
  const maxZ = dv.getFloat32(4, true);
  const size = Math.round(dv.getFloat32(8, true));
  const hasBathy = dv.getFloat32(12, true) > 0.5;
  if (!hasBathy || size < 16 || buf.byteLength < 16 + size * size * 2) {
    return null;
  }
  const count = size * size;
  const u16 = new Uint16Array(buf, 16, count);
  const zZh = new Float32Array(count);
  const range = Math.max(0.5, maxZ - minZ);
  for (let i = 0; i < count; i++) {
    zZh[i] = minZ + (u16[i] / 65535) * range;
  }
  return { size, minZ, maxZ, hasBathy: true, zZh };
}

export interface DecodedDsmPack {
  size: number;
  spanM: number;
  minMnt: number;
  maxMnt: number;
  minMns: number;
  maxMns: number;
  mnt: Float32Array;
  mns: Float32Array;
  centerE?: number;
  centerN?: number;
}

export function decodeIgnDsmPack(buf: ArrayBuffer): DecodedDsmPack {
  const dv = new DataView(buf);
  const minMns = dv.getFloat32(0, true);
  const maxMns = dv.getFloat32(4, true);
  const minMnt = dv.getFloat32(8, true);
  const maxMnt = dv.getFloat32(12, true);
  const size = Math.round(dv.getFloat32(16, true));
  const spanM = dv.getFloat32(20, true);
  const count = size * size;
  const mnsU16 = new Uint16Array(buf, 32, count);
  const mntU16 = new Uint16Array(buf, 32 + count * 2, count);
  const mns = new Float32Array(count);
  const mnt = new Float32Array(count);
  const mnsR = Math.max(0.5, maxMns - minMns);
  const mntR = Math.max(0.5, maxMnt - minMnt);
  for (let i = 0; i < count; i++) {
    mns[i] = minMns + (mnsU16[i] / 65535) * mnsR;
    mnt[i] = minMnt + (mntU16[i] / 65535) * mntR;
  }
  return { size, spanM, minMnt, maxMnt, minMns, maxMns, mnt, mns };
}

export function sampleGrid(grid: Float32Array, size: number, spanM: number, x: number, z: number): number {
  const half = spanM * 0.5;
  const u = Math.max(0, Math.min(1, (x + half) / spanM)) * (size - 1);
  const v = Math.max(0, Math.min(1, (z + half) / spanM)) * (size - 1);
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const x1 = Math.min(size - 1, x0 + 1);
  const y1 = Math.min(size - 1, y0 + 1);
  const tx = u - x0;
  const ty = v - y0;
  return (
    (grid[y0 * size + x0] * (1 - tx) + grid[y0 * size + x1] * tx) * (1 - ty) +
    (grid[y1 * size + x0] * (1 - tx) + grid[y1 * size + x1] * tx) * ty
  );
}

/**
 * Fast separable 2-pass Gaussian-like MNT terrain smoother (~2 ms for 256x256):
 * Eliminates raw LiDAR micro-steps and square faceted shading tiles while keeping real topographic relief intact.
 */
export function buildSmoothMntGrid(mnt: Float32Array, srcSize: number, outSize = 256): Float32Array {
  const bufA = new Float32Array(outSize * outSize);
  const bufB = new Float32Array(outSize * outSize);
  const scale = (srcSize - 1) / (outSize - 1);
  for (let y = 0; y < outSize; y++) {
    const sy = y * scale;
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcSize - 1, y0 + 1);
    const ty = sy - y0;
    const rowOut = y * outSize;
    const r0 = y0 * srcSize;
    const r1 = y1 * srcSize;
    for (let x = 0; x < outSize; x++) {
      const sx = x * scale;
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcSize - 1, x0 + 1);
      const tx = sx - x0;
      bufA[rowOut + x] =
        (mnt[r0 + x0] * (1 - tx) + mnt[r0 + x1] * tx) * (1 - ty) +
        (mnt[r1 + x0] * (1 - tx) + mnt[r1 + x1] * tx) * ty;
    }
  }
  const rad = 3;
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < outSize; y++) {
      const row = y * outSize;
      for (let x = 0; x < outSize; x++) {
        let sum = 0;
        const xMin = Math.max(0, x - rad);
        const xMax = Math.min(outSize - 1, x + rad);
        for (let k = xMin; k <= xMax; k++) sum += bufA[row + k];
        bufB[row + x] = sum / (xMax - xMin + 1);
      }
    }
    for (let y = 0; y < outSize; y++) {
      const yMin = Math.max(0, y - rad);
      const yMax = Math.min(outSize - 1, y + rad);
      const row = y * outSize;
      const invCnt = 1 / (yMax - yMin + 1);
      for (let x = 0; x < outSize; x++) {
        let sum = 0;
        for (let k = yMin; k <= yMax; k++) sum += bufB[k * outSize + x];
        bufA[row + x] = sum * invCnt;
      }
    }
  }
  return bufA;
}

const ORIENT_AZ_DEG: Record<MapOrientation, number> = {
  SE: 45,
  NE: 135,
  SO: -45,
  NO: -135,
  PLAN: 0,
};

function encodeNormalRgb(nx: number, ny: number, nz: number): string {
  const l = Math.hypot(nx, ny, nz) || 1;
  const r = Math.round(((nx / l) * 0.5 + 0.5) * 255);
  const g = Math.round(((ny / l) * 0.5 + 0.5) * 255);
  const b = Math.round(((nz / l) * 0.5 + 0.5) * 255);
  return `rgb(${r},${g},${b})`;
}

/** Ensure ring has positive signed area in (x, z) so (dz, -dx) is ALWAYS outward normal! */
export function normalizeCcwRing(ring: Array<[number, number]>): Array<[number, number]> {
  let area2 = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area2 += ring[i][0] * ring[j][1] - ring[j][0] * ring[i][1];
  }
  return area2 < 0 ? [...ring].reverse() : ring;
}

/** Compute principal long-axis orientation & OBB extents for realistic ridge/hipped roofs */
export function computePrincipalAxis(ring: Array<[number, number]>) {
  let bestLen2 = 0;
  let ux = 1;
  let uz = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const dx = ring[j][0] - ring[i][0];
    const dz = ring[j][1] - ring[i][1];
    const l2 = dx * dx + dz * dz;
    if (l2 > bestLen2) {
      bestLen2 = l2;
      const l = Math.sqrt(l2) || 1;
      ux = dx / l;
      uz = dz / l;
    }
  }
  const vx = -uz;
  const vz = ux;
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (const [x, z] of ring) {
    const u = x * ux + z * uz;
    const v = x * vx + z * vz;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  return {
    ux,
    uz,
    vx,
    vz,
    uMin,
    uMax,
    vMin,
    vMax,
    lenU: uMax - uMin,
    lenV: vMax - vMin,
    uMid: (uMin + uMax) * 0.5,
    vMid: (vMin + vMax) * 0.5,
  };
}

export function polygonArea(ring: Array<[number, number]>): number {
  let a2 = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a2 += ring[i][0] * ring[j][1] - ring[j][0] * ring[i][1];
  }
  return Math.abs(a2) * 0.5;
}

export function pointInRing(px: number, pz: number, ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const zi = ring[i][1];
    const xj = ring[j][0];
    const zj = ring[j][1];
    const intersect = zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Exact metric mitered polygon offset for any CCW ring (rectangles, L-shapes, U-shapes, civic halls):
 * - deltaM > 0: uniform outward roof overhang (débord de toiture)
 * - deltaM < 0: uniform inward parapet wall thickness (acrotère)
 */
export function offsetPolygonCcw(ring: Array<[number, number]>, deltaM: number): Array<[number, number]> {
  const n = ring.length;
  if (n < 3 || Math.abs(deltaM) < 0.01) return ring;
  const normals: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const dx = ring[j][0] - ring[i][0];
    const dz = ring[j][1] - ring[i][1];
    const l = Math.hypot(dx, dz) || 1;
    // Outward normal for CCW ring in (x, z)
    normals.push([dz / l, -dx / l]);
  }
  const out: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const nPrev = normals[(i - 1 + n) % n];
    const nCurr = normals[i];
    const bx = nPrev[0] + nCurr[0];
    const bz = nPrev[1] + nCurr[1];
    const bLen2 = bx * bx + bz * bz;
    if (bLen2 < 1e-4) {
      out.push([ring[i][0] + nCurr[0] * deltaM, ring[i][1] + nCurr[1] * deltaM]);
    } else {
      const denom = bx * nCurr[0] + bz * nCurr[1];
      const miter = Math.min(2.1, 1.0 / Math.max(0.38, denom));
      out.push([ring[i][0] + bx * miter * deltaM, ring[i][1] + bz * miter * deltaM]);
    }
  }
  return out;
}

/**
 * High-Resolution Matt DesLauriers Painterly Ground Synthesis from Native IGN BD ORTHO (up to 2048x2048 = 12.5 cm/px!):
 * - ZERO blurry 512px downsampling and ZERO coarse posterization blobs!
 * - Preserves razor-sharp real garden paths, driveways, flowerbeds, stone terraces & pools
 * - Lifts dark baked aerial shadows cleanly into warm sunlit botanical/mineral tones
 * - Synthesizes crisp scale-matched tactile micro-brushwork (directional lawn blades, limestone gravel stipple, brushed earth)
 */
export function buildPainterlyOrthoCanvas(orthoImg: HTMLImageElement, targetSz: number): HTMLCanvasElement {
  const sz = Math.max(512, Math.min(2048, targetSz));
  const c = document.createElement('canvas');
  c.width = sz;
  c.height = sz;
  const ctx = c.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // Draw at FULL crisp native resolution (NO blur filter!)
  ctx.drawImage(orthoImg, 0, 0, sz, sz);

  const imgData = ctx.getImageData(0, 0, sz, sz);
  const src = new Uint8ClampedArray(imgData.data);
  const d = imgData.data;

  // Fast 256-entry trig LUT for ~40ms 2048x2048 processing
  const sinLut = new Float32Array(256);
  for (let k = 0; k < 256; k++) sinLut[k] = Math.sin((k / 256) * Math.PI * 2);

  const rowStride = sz * 4;
  for (let y = 0; y < sz; y++) {
    const rowOff = y * rowStride;
    const yUp = y > 0 ? (y - 1) * rowStride : rowOff;
    const yDn = y < sz - 1 ? (y + 1) * rowStride : rowOff;

    for (let x = 0; x < sz; x++) {
      const i = rowOff + x * 4;
      const iL = x > 0 ? i - 4 : i;
      const iR = x < sz - 1 ? i + 4 : i;
      const iU = yUp + x * 4;
      const iD = yDn + x * 4;

      // Subtle edge-preserving crisp unsharp contrast (keeps garden paths, beds & borders sharp at miniature scale!)
      const avgR = (src[iL] + src[iR] + src[iU] + src[iD]) * 0.25;
      const avgG = (src[iL + 1] + src[iR + 1] + src[iU + 1] + src[iD + 1]) * 0.25;
      const avgB = (src[iL + 2] + src[iR + 2] + src[iU + 2] + src[iD + 2]) * 0.25;

      let r = src[i] + (src[i] - avgR) * 0.38;
      let g = src[i + 1] + (src[i + 1] - avgG) * 0.38;
      let b = src[i + 2] + (src[i + 2] - avgB) * 0.38;

      const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;

      // 1) Smoothly lift harsh dark aerial shadows (baked tree/building shadows in raw photo) into luminous sunlit ground
      if (luma < 0.34) {
        const lift = Math.min(1, (0.34 - luma) / 0.30);
        const liftW = lift * lift * 0.72;
        r = r * (1 - liftW) + 128 * liftW;
        g = g * (1 - liftW) + 150 * liftW;
        b = b * (1 - liftW) + 88 * liftW;
      }

      // Fast deterministic crisp micro-grain hash [0..1]
      const h1 = ((((x * 374761393) ^ (y * 668265263)) * 1274126177) >>> 24) / 255 - 0.5;
      const h2 = (((((x >> 1) * 1597334677) ^ ((y >> 1) * 3812015801)) * 668265263) >>> 24) / 255 - 0.5;

      // 2) Material-aware editorial gouache harmonization + scale-matched fine tactile brushwork!
      const isPoolBlue = b > r + 24 && b > g - 6 && luma > 0.28;
      let texDeltaR = 0;
      let texDeltaG = 0;
      let texDeltaB = 0;

      if (isPoolBlue) {
        // Vivid crisp Mediterranean swimming pools & coastal water
        r = r * 0.70 + 54 * 0.30;
        g = g * 0.74 + 162 * 0.26;
        b = b * 0.78 + 184 * 0.22;
        const rip = sinLut[(x * 3 + y * 9) & 255] * 4.5;
        texDeltaR = rip * 0.6;
        texDeltaG = rip;
        texDeltaB = rip * 1.1;
      } else if (g >= r - 4 && g >= b + 4) {
        // Lawns, gardens, meadows -> luminous botanical gouache + fine directional painted grass-blade strokes!
        r = r * 0.76 + 132 * 0.24;
        g = g * 0.76 + 166 * 0.24;
        b = b * 0.74 + 78 * 0.26;
        // Long diagonal Matt-DesLauriers grass strokes + fine 1px blade stipple
        const stroke =
          sinLut[(x * 2 + y * 5) & 255] * 3.8 +
          sinLut[(x * 5 - y * 2) & 255] * 2.4;
        const blades = h1 * 12.0 + h2 * 7.5;
        texDeltaR = stroke * 0.8 + blades * 0.75;
        texDeltaG = stroke * 1.05 + blades * 1.05;
        texDeltaB = stroke * 0.45 + blades * 0.45;
      } else if (r > b + 16) {
        // Warm earth, ochre fields, sandy Landes paths -> sunlit terracotta-sand + fine brushed furrow texture!
        r = r * 0.78 + 206 * 0.22;
        g = g * 0.78 + 180 * 0.22;
        b = b * 0.78 + 128 * 0.22;
        const furrow = sinLut[(x * 4 + y * 1) & 255] * 4.2;
        const sandGrain = h1 * 11.0 + h2 * 6.0;
        texDeltaR = furrow + sandGrain;
        texDeltaG = furrow * 0.9 + sandGrain * 0.9;
        texDeltaB = furrow * 0.65 + sandGrain * 0.75;
      } else {
        // Gravel courtyards, limestone drives, terraces -> warm cream stone + crisp fine gravel/mineral pebble stipple!
        r = r * 0.76 + 216 * 0.24;
        g = g * 0.76 + 206 * 0.24;
        b = b * 0.76 + 186 * 0.24;
        const pebble = h1 * 14.5 + h2 * 6.5;
        texDeltaR = pebble;
        texDeltaG = pebble * 0.96;
        texDeltaB = pebble * 0.90;
      }

      d[i] = Math.max(22, Math.min(248, Math.round(r + texDeltaR)));
      d[i + 1] = Math.max(26, Math.min(248, Math.round(g + texDeltaG)));
      d[i + 2] = Math.max(22, Math.min(244, Math.round(b + texDeltaB)));
    }
  }
  ctx.putImageData(imgData, 0, 0);
  return c;
}

interface CoastalEnvField {
  gridN: number;
  /** 1 = open Atlantic ocean / tidal sea / Bassin water / intertidal foreshore */
  oceanMask: Uint8Array;
  /** 1 = bare coastal beach / open dune sand (never spawns bushes) */
  beachMask: Uint8Array;
  /** 1 = official DDTM 33 Cadastre Ostréicole oyster concession polygon */
  oysterMask: Uint8Array;
  /** Distance seaward from shoreline in meters (0 on land, up to 260 m offshore) */
  shoreDistM: Float32Array;
  /** Real fused SHOM Litto3D + HOMONIM + IGN LiDAR HD elevation in meters above ZH (null outside Arcachon) */
  bathyZh: Float32Array | null;
  /** True if this tile actually contains stylized coastal ocean / Bassin tidal water */
  hasOcean: boolean;
  /** Downsampled RGB orthophoto at gridN × gridN for vegetation color verification */
  orthoRgba: Uint8ClampedArray | null;
}

/**
 * Real IGN LiDAR HD MNT + SHOM Litto3D/HOMONIM + BD TOPO + DDTM33 Cadastre Ostréicole + BD ORTHO® coastal classifier:
 * - Detects open Atlantic Ocean & Bassin d'Arcachon tidal foreshore cleanly
 * - Integrates real topo-bathymetric elevation Z_ZH (meters above Zéro Hydrographique) and official oyster parks
 * - Detects bare sandy beaches & open coastal dunes so LiDAR wave/sandbar height diffs NEVER spawn bushes
 */
function buildCoastalEnvironmentField(
  dsm: DecodedDsmPack,
  vectors: VectorLayerPackClient,
  orthoImg?: HTMLImageElement | null,
  gridN = 256,
  bathy?: DecodedBathyPack | null,
): CoastalEnvField {
  const total = gridN * gridN;
  const oceanMask = new Uint8Array(total);
  const beachMask = new Uint8Array(total);
  const oysterMask = new Uint8Array(total);
  const shoreDistM = new Float32Array(total);
  const spanM = dsm.spanM;
  const halfM = spanM * 0.5;
  const cellM = spanM / gridN;

  // 1. Sample orthophoto onto gridN × gridN
  let orthoRgba: Uint8ClampedArray | null = null;
  if (orthoImg && orthoImg.naturalWidth > 32 && orthoImg.naturalHeight > 32) {
    const oc = document.createElement('canvas');
    oc.width = gridN;
    oc.height = gridN;
    const octx = oc.getContext('2d');
    if (octx) {
      octx.drawImage(orthoImg, 0, 0, gridN, gridN);
      orthoRgba = octx.getImageData(0, 0, gridN, gridN).data;
    }
  }

  // 2. Rasterize vector hints (R = official water, G = buildings/roads/forests that are definitively land)
  const vc = document.createElement('canvas');
  vc.width = gridN;
  vc.height = gridN;
  const vctx = vc.getContext('2d')!;
  vctx.fillStyle = '#000';
  vctx.fillRect(0, 0, gridN, gridN);
  const toG = (x: number, z: number): [number, number] => [
    ((x + halfM) / spanM) * gridN,
    ((z + halfM) / spanM) * gridN,
  ];

  // Land vector features first (G channel)
  vctx.fillStyle = 'rgb(0,255,0)';
  vctx.strokeStyle = 'rgb(0,255,0)';
  for (const fz of vectors.forestZones) {
    if (fz.ring.length < 3) continue;
    vctx.beginPath();
    fz.ring.forEach(([x, z], i) => {
      const [gx, gy] = toG(x, z);
      if (i === 0) vctx.moveTo(gx, gy);
      else vctx.lineTo(gx, gy);
    });
    vctx.closePath();
    vctx.fill();
  }
  for (const b of vectors.buildings) {
    if (b.ring.length < 3) continue;
    vctx.beginPath();
    b.ring.forEach(([x, z], i) => {
      const [gx, gy] = toG(x, z);
      if (i === 0) vctx.moveTo(gx, gy);
      else vctx.lineTo(gx, gy);
    });
    vctx.closePath();
    vctx.fill();
  }
  vctx.lineWidth = Math.max(1.5, (5 / spanM) * gridN);
  for (const r of vectors.roads) {
    if (r.points.length < 2) continue;
    vctx.beginPath();
    r.points.forEach(([x, z], i) => {
      const [gx, gy] = toG(x, z);
      if (i === 0) vctx.moveTo(gx, gy);
      else vctx.lineTo(gx, gy);
    });
    vctx.stroke();
  }

  // Official water polygons (R channel — overrides forest/marsh edges cleanly)
  vctx.fillStyle = 'rgb(255,0,0)';
  for (const wp of vectors.waterPolygons) {
    if (wp.ring.length < 3 || wp.kind === 'marsh') continue;
    vctx.beginPath();
    wp.ring.forEach(([x, z], i) => {
      const [gx, gy] = toG(x, z);
      if (i === 0) vctx.moveTo(gx, gy);
      else vctx.lineTo(gx, gy);
    });
    vctx.closePath();
    vctx.fill();
  }

  // Official DDTM 33 Cadastre Ostréicole polygons (B channel -> real parcs à huîtres!)
  if (vectors.oysterParks && vectors.oysterParks.length > 0) {
    vctx.save();
    vctx.globalCompositeOperation = 'lighter';
    vctx.fillStyle = 'rgb(0,0,255)';
    for (const op of vectors.oysterParks) {
      if (op.ring.length < 3) continue;
      vctx.beginPath();
      op.ring.forEach(([x, z], i) => {
        const [gx, gy] = toG(x, z);
        if (i === 0) vctx.moveTo(gx, gy);
        else vctx.lineTo(gx, gy);
      });
      vctx.closePath();
      vctx.fill();
    }
    vctx.restore();
  }

  const vecData = vctx.getImageData(0, 0, gridN, gridN).data;

  // 2b. Sample fused SHOM Litto3D + HOMONIM bathymetry onto gridN × gridN (meters above ZH)
  let bathyZh: Float32Array | null = null;
  if (bathy && bathy.hasBathy) {
    bathyZh = new Float32Array(total);
    for (let iz = 0; iz < gridN; iz++) {
      const wz = -halfM + (iz + 0.5) * cellM;
      const row = iz * gridN;
      for (let ix = 0; ix < gridN; ix++) {
        const wx = -halfM + (ix + 0.5) * cellM;
        bathyZh[row + ix] = sampleGrid(bathy.zZh, bathy.size, spanM, wx, wz);
      }
    }
  }

  // 3. Pre-sample MNT grid at gridN × gridN and apply a 5×5 smooth pass to remove IGN ocean TIN facet spikes
  const mntG = new Float32Array(total);
  for (let iz = 0; iz < gridN; iz++) {
    const wz = -halfM + (iz + 0.5) * cellM;
    const row = iz * gridN;
    for (let ix = 0; ix < gridN; ix++) {
      const wx = -halfM + (ix + 0.5) * cellM;
      mntG[row + ix] = sampleGrid(dsm.mnt, dsm.size, spanM, wx, wz);
    }
  }
  const mntSmooth = new Float32Array(total);
  for (let iz = 0; iz < gridN; iz++) {
    const row = iz * gridN;
    for (let ix = 0; ix < gridN; ix++) {
      let sum = 0;
      let cnt = 0;
      const z0 = Math.max(0, iz - 2);
      const z1 = Math.min(gridN - 1, iz + 2);
      const x0 = Math.max(0, ix - 2);
      const x1 = Math.min(gridN - 1, ix + 2);
      for (let zz = z0; zz <= z1; zz++) {
        const rr = zz * gridN;
        for (let xx = x0; xx <= x1; xx++) {
          sum += mntG[rr + xx];
          cnt++;
        }
      }
      mntSmooth[row + ix] = sum / Math.max(1, cnt);
    }
  }

  // 4. Classify confirmed water seeds, bare sandy beaches, and flood-fillable open Atlantic TIN zones
  const isVecWaterArr = new Uint8Array(total);
  const isVecLandArr = new Uint8Array(total);
  const floodableSea = new Uint8Array(total);
  const queue = new Int32Array(total);
  let qHead = 0;
  let qTail = 0;
  let bareSandCount = 0;
  let vecLandCount = 0;

  for (let iz = 0; iz < gridN; iz++) {
    const row = iz * gridN;
    for (let ix = 0; ix < gridN; ix++) {
      const idx = row + ix;
      const mnt = mntSmooth[idx];
      const vi = idx * 4;
      const isVecWater = vecData[vi] > 128;
      const isVecLand = vecData[vi + 1] > 128;
      const isOysterPark = vecData[vi + 2] > 128;
      if (isVecWater) isVecWaterArr[idx] = 1;
      if (isVecLand) {
        isVecLandArr[idx] = 1;
        vecLandCount++;
      }
      const zZh = bathyZh ? bathyZh[idx] : NaN;
      if (isOysterPark && !isVecLand) {
        oysterMask[idx] = 1;
      }

      let r = 120;
      let g = 130;
      let b = 110;
      if (orthoRgba) {
        r = orthoRgba[vi];
        g = orthoRgba[vi + 1];
        b = orthoRgba[vi + 2];
      }
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC - minC;

      // Golden / pale Atlantic beach & bare dune sand
      const isBareSand =
        orthoRgba !== null &&
        r > 124 &&
        g > 104 &&
        b > 72 &&
        r - b >= 14 &&
        r >= g + 2 &&
        g >= b + 5;

      // White breaking surf foam right at sea level
      const isSurfFoam =
        orthoRgba !== null && mnt <= 2.6 && luma > 174 && sat < 30 && !isVecLand;

      // Vivid inland green grass / meadow / sunlit pine canopy (must sit above sea level so emerald ocean shoals never read as grass)
      const isBrightMeadow =
        orthoRgba !== null && mnt > 1.8 && g > r + 14 && g > b + 16 && luma > 84;

      if (isBareSand && !isVecWater) {
        beachMask[idx] = 1;
        bareSandCount++;
      }

      // Real SHOM Litto3D/HOMONIM intertidal & channel extent: any non-land pixel below High Water (+4.35 m ZH)
      // and physically below +3.2 m IGN69 (strictly preventing ocean/tidal water on top of coastal dunes!)
      const isRealIntertidal =
        bathyZh !== null &&
        !isVecLand &&
        !isBrightMeadow &&
        mnt <= 3.2 &&
        (isOysterPark || zZh <= 4.25);

      if (isVecWater || isRealIntertidal) {
        oceanMask[idx] = 1;
        queue[qTail++] = idx;
      } else if (!isVecLand && !isBareSand && !isBrightMeadow) {
        // Confirmed flat sea level (Atlantic or Bassin tidal water)
        const flatSea = mnt <= 1.05;
        // Open seawater / surf foam that may sit on coarse IGN ocean TIN triangles up to ~4.2 m
        const looksSeaOrSurf =
          mnt <= 4.2 &&
          (isSurfFoam ||
            orthoRgba === null ||
            (r < 152 && g < 162 && (b >= r - 18 || (b >= 42 && g - r < 24))));
        if (looksSeaOrSurf) {
          floodableSea[idx] = 1;
        }
        if (flatSea) {
          oceanMask[idx] = 1;
          queue[qTail++] = idx;
        }
      }
    }
  }

  // On pure offshore ocean tiles (no buildings/roads/forests and almost no sand) where IGN TIN sits at 1-4 m, seed perimeter
  if (
    vecLandCount < total * 0.004 &&
    bareSandCount < total * 0.02 &&
    dsm.minMnt <= 2.5 &&
    qTail < total * 0.5
  ) {
    for (let i = 0; i < total; i++) {
      if (!oceanMask[i] && floodableSea[i] && mntSmooth[i] <= 3.8) {
        oceanMask[i] = 1;
        queue[qTail++] = i;
      }
    }
  }

  // BFS flood-fill from confirmed sea-level & BD TOPO water into connected IGN ocean TIN facets (eliminates jagged ocean triangles!)
  while (qHead < qTail) {
    const cur = queue[qHead++];
    const cx = cur % gridN;
    const cz = (cur - cx) / gridN;
    if (cx > 0) {
      const nb = cur - 1;
      if (!oceanMask[nb] && floodableSea[nb]) {
        oceanMask[nb] = 1;
        queue[qTail++] = nb;
      }
    }
    if (cx < gridN - 1) {
      const nb = cur + 1;
      if (!oceanMask[nb] && floodableSea[nb]) {
        oceanMask[nb] = 1;
        queue[qTail++] = nb;
      }
    }
    if (cz > 0) {
      const nb = cur - gridN;
      if (!oceanMask[nb] && floodableSea[nb]) {
        oceanMask[nb] = 1;
        queue[qTail++] = nb;
      }
    }
    if (cz < gridN - 1) {
      const nb = cur + gridN;
      if (!oceanMask[nb] && floodableSea[nb]) {
        oceanMask[nb] = 1;
        queue[qTail++] = nb;
      }
    }
  }

  let oceanPxCount = 0;
  for (let i = 0; i < total; i++) {
    if (oceanMask[i]) oceanPxCount++;
  }

  // Treat as stylized ocean/bassin tile even when only a small lake/shore corner crosses the tile border
  const hasVecWaterPoly = vectors.waterPolygons.some((w) => w.kind !== 'marsh');
  const hasOcean =
    oceanPxCount >= Math.round(total * 0.0015) || (hasVecWaterPoly && oceanPxCount >= 12);
  if (!hasOcean) {
    oceanMask.fill(0);
  } else {
    // Remove false interior "micro-islands" (oyster tables, mudflat dots, LiDAR water spikes) that caused noisy bulls-eye rings!
    const visited = new Uint8Array(total);
    const compBuf = new Int32Array(total);
    for (let i = 0; i < total; i++) {
      if (oceanMask[i] || visited[i]) continue;
      let head = 0;
      let tail = 0;
      visited[i] = 1;
      compBuf[tail++] = i;
      let hasLandVec = false;
      let maxH = -999;
      while (head < tail) {
        const cur = compBuf[head++];
        if (isVecLandArr[cur]) hasLandVec = true;
        if (mntSmooth[cur] > maxH) maxH = mntSmooth[cur];
        const cx = cur % gridN;
        const cz = (cur - cx) / gridN;
        if (cx > 0 && !oceanMask[cur - 1] && !visited[cur - 1]) {
          visited[cur - 1] = 1;
          compBuf[tail++] = cur - 1;
        }
        if (cx < gridN - 1 && !oceanMask[cur + 1] && !visited[cur + 1]) {
          visited[cur + 1] = 1;
          compBuf[tail++] = cur + 1;
        }
        if (cz > 0 && !oceanMask[cur - gridN] && !visited[cur - gridN]) {
          visited[cur - gridN] = 1;
          compBuf[tail++] = cur - gridN;
        }
        if (cz < gridN - 1 && !oceanMask[cur + gridN] && !visited[cur + gridN]) {
          visited[cur + gridN] = 1;
          compBuf[tail++] = cur + gridN;
        }
      }
      // Absorb small low-lying specks (< 320 cells ~ 1280 m²) with no real buildings/roads/forests cleanly into smooth water
      if (!hasLandVec && tail < 320 && maxH < 4.0) {
        for (let k = 0; k < tail; k++) oceanMask[compBuf[k]] = 1;
      }
    }

    // Also clear tiny isolated inland non-vector puddles (< 48 cells)
    visited.fill(0);
    for (let i = 0; i < total; i++) {
      if (!oceanMask[i] || visited[i]) continue;
      let head = 0;
      let tail = 0;
      visited[i] = 1;
      compBuf[tail++] = i;
      let touchesVecWater = false;
      while (head < tail) {
        const cur = compBuf[head++];
        if (isVecWaterArr[cur]) touchesVecWater = true;
        const cx = cur % gridN;
        const cz = (cur - cx) / gridN;
        if (cx > 0 && oceanMask[cur - 1] && !visited[cur - 1]) {
          visited[cur - 1] = 1;
          compBuf[tail++] = cur - 1;
        }
        if (cx < gridN - 1 && oceanMask[cur + 1] && !visited[cur + 1]) {
          visited[cur + 1] = 1;
          compBuf[tail++] = cur + 1;
        }
        if (cz > 0 && oceanMask[cur - gridN] && !visited[cur - gridN]) {
          visited[cur - gridN] = 1;
          compBuf[tail++] = cur - gridN;
        }
        if (cz < gridN - 1 && oceanMask[cur + gridN] && !visited[cur + gridN]) {
          visited[cur + gridN] = 1;
          compBuf[tail++] = cur + gridN;
        }
      }
      if (!touchesVecWater && tail < 48) {
        for (let k = 0; k < tail; k++) oceanMask[compBuf[k]] = 0;
      }
    }

    // 3-pass 5×5 majority smooth for clean, calm, simplified editorial shorelines (zero jagged pixels!)
    const tmp = new Uint8Array(total);
    for (let pass = 0; pass < 3; pass++) {
      for (let iz = 0; iz < gridN; iz++) {
        const z0 = Math.max(0, iz - 2);
        const z1 = Math.min(gridN - 1, iz + 2);
        const row = iz * gridN;
        for (let ix = 0; ix < gridN; ix++) {
          const x0 = Math.max(0, ix - 2);
          const x1 = Math.min(gridN - 1, ix + 2);
          let cnt = 0;
          let tot = 0;
          for (let zz = z0; zz <= z1; zz++) {
            const rr = zz * gridN;
            for (let xx = x0; xx <= x1; xx++) {
              cnt += oceanMask[rr + xx];
              tot++;
            }
          }
          tmp[row + ix] = cnt * 2 >= tot ? 1 : 0;
        }
      }
      oceanMask.set(tmp);
    }

    // Fast 2-pass Chamfer Euclidean distance transform for narrow, clean shoreline gradient (0..32 m)
    const MAX_D = 36;
    const diagM = cellM * 1.4142;
    for (let i = 0; i < total; i++) {
      shoreDistM[i] = oceanMask[i] ? MAX_D : 0;
    }
    for (let iz = 1; iz < gridN; iz++) {
      const row = iz * gridN;
      for (let ix = 1; ix < gridN - 1; ix++) {
        const idx = row + ix;
        if (!oceanMask[idx]) continue;
        let d = shoreDistM[idx];
        const dL = shoreDistM[idx - 1] + cellM;
        const dU = shoreDistM[idx - gridN] + cellM;
        const dUL = shoreDistM[idx - gridN - 1] + diagM;
        const dUR = shoreDistM[idx - gridN + 1] + diagM;
        if (dL < d) d = dL;
        if (dU < d) d = dU;
        if (dUL < d) d = dUL;
        if (dUR < d) d = dUR;
        shoreDistM[idx] = d;
      }
    }
    for (let iz = gridN - 2; iz >= 0; iz--) {
      const row = iz * gridN;
      for (let ix = gridN - 2; ix >= 1; ix--) {
        const idx = row + ix;
        if (!oceanMask[idx]) continue;
        let d = shoreDistM[idx];
        const dR = shoreDistM[idx + 1] + cellM;
        const dD = shoreDistM[idx + gridN] + cellM;
        const dDR = shoreDistM[idx + gridN + 1] + diagM;
        const dDL = shoreDistM[idx + gridN - 1] + diagM;
        if (dR < d) d = dR;
        if (dD < d) d = dD;
        if (dDR < d) d = dDR;
        if (dDL < d) d = dDL;
        shoreDistM[idx] = d;
      }
    }

    // Expand beach exclusion slightly along the foreshore (within ~22 m landward of ocean at low MNT)
    const beachDist = new Float32Array(total);
    for (let i = 0; i < total; i++) beachDist[i] = oceanMask[i] ? 0 : 80;
    for (let iz = 1; iz < gridN; iz++) {
      const row = iz * gridN;
      for (let ix = 1; ix < gridN; ix++) {
        const idx = row + ix;
        if (oceanMask[idx]) continue;
        const d = Math.min(beachDist[idx], beachDist[idx - 1] + cellM, beachDist[idx - gridN] + cellM);
        beachDist[idx] = d;
      }
    }
    for (let iz = gridN - 2; iz >= 0; iz--) {
      const row = iz * gridN;
      for (let ix = gridN - 2; ix >= 0; ix--) {
        const idx = row + ix;
        if (oceanMask[idx]) continue;
        const d = Math.min(beachDist[idx], beachDist[idx + 1] + cellM, beachDist[idx + gridN] + cellM);
        beachDist[idx] = d;
        if (d <= 24 && mntSmooth[idx] <= 4.8) beachMask[idx] = 1;
      }
    }
  }

  return { gridN, oceanMask, beachMask, oysterMask, shoreDistM, bathyZh, hasOcean, orthoRgba };
}

/**
 * Generates clean, simplified, calm Ligne Claire cartographic Atlantic Ocean & Bassin canvases
 * with real SHOM Litto3D/HOMONIM topo-bathymetric elevation Z_ZH & official DDTM33 oyster parks
 * encoded directly into heightAo.b for 60 FPS GPU tidal flooding & mudflat/oyster-park uncovering!
 *
 * heightAo.b encoding (inverted so high shore sits near 0 and never produces false dark fringes on land):
 * - 0        : Dry land / roofs
 * - 20 .. 78 : Open coastal water & intertidal foreshore (20 = +4.6 m ZH high beach .. 78 = -0.4 m ZH deep channel)
 * - 84 .. 114: Official DDTM 33 oyster parks (84 = +4.0 m ZH .. 114 = -0.2 m ZH)
 * - 128      : Building walls
 * - 255      : Tree canopies & hedges
 */
function buildStylizedOceanCanvases(
  env: CoastalEnvField,
  dsm: DecodedDsmPack,
  smoothMnt?: Float32Array,
  minMntRef = 0,
  reliefScale = 1,
  maxElevSpan = 40,
  shadowTerrainMul = 1,
): { albCanvas: HTMLCanvasElement; haoCanvas: HTMLCanvasElement; nrmCanvas: HTMLCanvasElement } {
  const n = env.gridN;
  const albCanvas = document.createElement('canvas');
  const haoCanvas = document.createElement('canvas');
  const nrmCanvas = document.createElement('canvas');
  albCanvas.width = haoCanvas.width = nrmCanvas.width = n;
  albCanvas.height = haoCanvas.height = nrmCanvas.height = n;
  const aCtx = albCanvas.getContext('2d')!;
  const hCtx = haoCanvas.getContext('2d')!;
  const nCtx = nrmCanvas.getContext('2d')!;
  const aImg = aCtx.createImageData(n, n);
  const hImg = hCtx.createImageData(n, n);
  const nImg = nCtx.createImageData(n, n);
  const aD = aImg.data;
  const hD = hImg.data;
  const nD = nImg.data;

  void dsm.spanM;
  const bathyZh = env.bathyZh;

  for (let i = 0; i < n * n; i++) {
    if (!env.oceanMask[i]) continue;
    const sd = env.shoreDistM[i];
    const isOyster = env.oysterMask[i] === 1;

    // Determine physical topo-bathymetric elevation zZh (meters above Zéro Hydrographique)
    let zZh: number;
    if (bathyZh) {
      zZh = bathyZh[i];
    } else {
      // Outside Arcachon bathymetry envelope: smooth fallback sloping from +3.4 m at shoreline to -0.4 m offshore
      const shoreFactor = Math.max(0, Math.min(1, 1 - sd / 34.0));
      zZh = -0.4 + shoreFactor * shoreFactor * 3.8;
    }

    // Calm cerulean base water color (#4f95b8) with silky upper-foreshore alpha feather into dry upper beach
    const r = 79;
    const g = 149;
    const b = 184;
    let alpha = 255;
    if (bathyZh) {
      if (zZh > 3.95) {
        const f = Math.max(0, Math.min(1, (4.45 - zZh) / 0.5));
        alpha = Math.round(f * f * (3 - 2 * f) * 255);
      }
    } else if (sd < 5.0) {
      const f = sd / 5.0;
      alpha = Math.round(f * f * (3 - 2 * f) * 255);
    }

    const p = i * 4;
    aD[p] = r;
    aD[p + 1] = g;
    aD[p + 2] = b;
    aD[p + 3] = alpha;

    // Encode actual local surface elevation + exact Z_ZH bathymetry (inverted so high shore is close to 20, deep is 78!)
    const ym = smoothMnt ? Math.max(0, smoothMnt[i] - minMntRef) * reliefScale : 0;
    const hByte = Math.max(2, Math.min(255, Math.round(((ym * shadowTerrainMul) / maxElevSpan) * 255)));

    let depthB: number;
    if (isOyster) {
      const tNorm = Math.max(0, Math.min(1, (4.0 - zZh) / 4.2));
      depthB = 84 + Math.round(tNorm * 30); // [84..114]: 84 = +4.0m ZH, 114 = -0.2m ZH
    } else {
      const tNorm = Math.max(0, Math.min(1, (4.6 - zZh) / 5.0));
      depthB = 20 + Math.round(tNorm * 58); // [20..78]: 20 = +4.6m ZH, 78 = -0.4m ZH deep channel
    }

    hD[p] = hByte;
    hD[p + 1] = 250;
    hD[p + 2] = depthB;
    hD[p + 3] = alpha > 24 ? 255 : 0;

    // Flat calm water normal (+Y upward)
    nD[p] = 128;
    nD[p + 1] = 255;
    nD[p + 2] = 128;
    nD[p + 3] = alpha;
  }

  aCtx.putImageData(aImg, 0, 0);
  hCtx.putImageData(hImg, 0, 0);
  nCtx.putImageData(nImg, 0, 0);
  return { albCanvas, haoCanvas, nrmCanvas };
}

/**
 * High-precision 2048x2048 Bordeaux Ligne Claire Architectural & LiDAR-Coherent G-Buffer Synthesizer:
 * - Official IGN LiDAR HD MNT/MNS + BD TOPO v3 + BD Forêt v2 + Cadastre parcels + live CSTB BDNB Open Data + IGN BD ORTHO!
 * - Matt DesLauriers painterly gouache ground derived from real IGN orthophotos underneath crisp vector infrastructure
 * - BDNB-driven architectural facades: authentic wall materials, construction eras, real floor counts & joinery
 * - True 1:1 building scale + nested-building cleanup + exact front-to-back building depth sorting
 * - True IGN LiDAR HD CHM (mns - mnt) canopy reconstruction with natural hand-painted Pin maritime & Feuillus crowns
 */
export function synthesizeIgnVectorMultipass(params: {
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  orientation: MapOrientation;
  reliefScale: number;
  canvasSize?: number;
  orthoImg?: HTMLImageElement | null;
  bathy?: DecodedBathyPack | null;
  globalMinMnt?: number;
  globalMaxElevSpan?: number;
  seamlessPadM?: number;
}): MultipassOrientationBitmaps {
  const { dsm, vectors, orientation, reliefScale, orthoImg, bathy } = params;
  const px = params.canvasSize ?? 2048;
  const spanM = dsm.spanM;
  const halfM = spanM * 0.5;
  const minMntRef = params.globalMinMnt ?? dsm.minMnt;
  const clipPadM = params.seamlessPadM ?? 0;
  // Terrain relief uses reliefScale; buildings & trees use true 1:1 physical metric heights!
  const maxElevSpan =
    params.globalMaxElevSpan ?? Math.max(28, (dsm.maxMns - minMntRef) * 1.15 + 6);

  const isPlan = orientation === 'PLAN';
  const az = ((ORIENT_AZ_DEG[orientation] ?? 45) * Math.PI) / 180;
  const sinA = Math.sin(az);
  const cosA = Math.cos(az);
  const sinIso = isPlan ? 1.0 : Math.sin((35.264 * Math.PI) / 180);
  const cosIso = isPlan ? 0.0 : Math.cos((35.264 * Math.PI) / 180);

  // Camera right R = (cosA, 0, -sinA), camera forward F = (-sinA, 0, -cosA) (points INTO screen)
  const rx = isPlan ? 1 : cosA;
  const rz = isPlan ? 0 : -sinA;
  const fx = isPlan ? 0 : -sinA;
  const fz = isPlan ? -1 : -cosA;

  const scale = isPlan ? (px * 0.94) / spanM : (px * 0.95) / (spanM * 1.4142);
  const centerPx = px * 0.5;

  const proj = (x: number, y: number, z: number): [number, number] => {
    const sx = (x * rx + z * rz) * scale + centerPx;
    const depthFwd = x * fx + z * fz;
    const sy = -depthFwd * sinIso * scale - y * cosIso * scale + centerPx;
    return [sx, sy];
  };

  const depthOf = (x: number, z: number) => x * fx + z * fz;
  const smoothN = 256;
  const smoothMnt = buildSmoothMntGrid(dsm.mnt, dsm.size, smoothN);
  const sampleMntY = (x: number, z: number) => {
    const smoothH = sampleGrid(smoothMnt, smoothN, spanM, x, z);
    if (clipPadM <= 0) {
      return Math.max(0, smoothH - minMntRef) * reliefScale;
    }
    // Blend to exact raw IGN RGEALTI elevation near tile borders so neighboring tiles lock at identical altitude!
    const distFromEdge = halfM - Math.max(Math.abs(x), Math.abs(z));
    const borderT = distFromEdge < 14 ? Math.max(0, Math.min(1, 1 - distFromEdge / 14)) : 0;
    const rawH = borderT > 0 ? sampleGrid(dsm.mnt, dsm.size, spanM, x, z) : smoothH;
    const h = smoothH * (1 - borderT) + rawH * borderT;
    return Math.max(0, h - minMntRef) * reliefScale;
  };
  // In multi-tile mosaics, damp macro MNT slope in heightAo.r so distant hills/dunes never cast tile-wide shadows
  // that clip sharply at tile borders, while keeping buildings & trees at 100% true 1:1 height above local ground!
  const shadowTerrainMul = clipPadM > 0 ? 0.25 : 1.0;
  const encodeShadowHByte = (groundY: number, aboveGroundM: number, minByte = 2) =>
    Math.max(
      minByte,
      Math.min(255, Math.round(((groundY * shadowTerrainMul + aboveGroundM) / maxElevSpan) * 255)),
    );

  const mkCanvas = () => {
    const c = document.createElement('canvas');
    c.width = px;
    c.height = px;
    return c;
  };

  const albedoCanvas = mkCanvas();
  const normalCanvas = mkCanvas();
  const heightAoCanvas = mkCanvas();

  const aCtx = albedoCanvas.getContext('2d')!;
  const nCtx = normalCanvas.getContext('2d')!;
  const hCtx = heightAoCanvas.getContext('2d')!;

  const INK = '#241e1b';
  const INK_SOFT = 'rgba(36, 30, 27, 0.52)';
  const INK_HAIR = Math.max(0.65, Math.min(1.15, px / 2200));

  const hash = (a: number, b: number) => {
    const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };

  aCtx.fillStyle = '#000000';
  aCtx.fillRect(0, 0, px, px);
  nCtx.fillStyle = 'rgb(128,255,128)';
  nCtx.fillRect(0, 0, px, px);
  // Outside tile diamond: AO = 0 (clean exact empty-pixel mask for zero-seam multi-tile compositing!)
  hCtx.fillStyle = 'rgb(0,0,0)';
  hCtx.fillRect(0, 0, px, px);

  // Follow the real 3D MNT profile along all 4 sides (16 segments/side) so hills & dunes align seamlessly across tiles!
  const clipDiamond = (ctx: CanvasRenderingContext2D, padOverride = clipPadM) => {
    const edge = halfM + padOverride;
    const segs = clipPadM > 0 ? 16 : 1;
    ctx.beginPath();
    let started = false;
    const addPt = (cx: number, cz: number) => {
      const [sx, sy] = proj(cx, sampleMntY(cx, cz), cz);
      if (!started) {
        ctx.moveTo(sx, sy);
        started = true;
      } else {
        ctx.lineTo(sx, sy);
      }
    };
    for (let i = 0; i < segs; i++) addPt(-edge + (2 * edge * i) / segs, -edge);
    for (let i = 0; i < segs; i++) addPt(edge, -edge + (2 * edge * i) / segs);
    for (let i = 0; i < segs; i++) addPt(edge - (2 * edge * i) / segs, edge);
    for (let i = 0; i < segs; i++) addPt(-edge, edge - (2 * edge * i) / segs);
    ctx.closePath();
  };

  // Subdivided 3D-aligned triangle mesh projector with EXACT 1:1 world-to-UV registration inside [-halfM..+halfM]!
  // Any outer padding strip (+padM) edge-clamps the outermost 0.5 px of `src` so orthophotos & vectors NEVER stretch or shift!
  const projectTexturedMesh = (
    dst: CanvasRenderingContext2D,
    src: HTMLCanvasElement,
    padM: number,
    clipPadForPass: number,
    subdiv: number,
    alpha = 1.0,
  ) => {
    const sw = src.width;
    const sh = src.height;
    const N = subdiv;
    const hasPad = padM > 0.05;
    const worldCoords: number[] = [];
    const uCoords: number[] = [];
    const vCoords: number[] = [];

    if (hasPad) {
      worldCoords.push(-halfM - padM);
      uCoords.push(0);
      vCoords.push(0);
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        worldCoords.push(-halfM + spanM * t);
        uCoords.push(0.5 + (sw - 1.0) * t);
        vCoords.push(0.5 + (sh - 1.0) * t);
      }
      worldCoords.push(halfM + padM);
      uCoords.push(sw);
      vCoords.push(sh);
    } else {
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        worldCoords.push(-halfM + spanM * t);
        uCoords.push(sw * t);
        vCoords.push(sh * t);
      }
    }

    const M = worldCoords.length - 1;
    const gridPts: Array<Array<[number, number]>> = new Array(M + 1);
    for (let iz = 0; iz <= M; iz++) {
      const rowPts: Array<[number, number]> = new Array(M + 1);
      const wz = worldCoords[iz];
      for (let ix = 0; ix <= M; ix++) {
        const wx = worldCoords[ix];
        rowPts[ix] = proj(wx, sampleMntY(wx, wz), wz);
      }
      gridPts[iz] = rowPts;
    }

    dst.save();
    clipDiamond(dst, clipPadForPass);
    dst.clip();
    dst.imageSmoothingEnabled = true;
    dst.imageSmoothingQuality = 'high';
    dst.globalAlpha = alpha;

    const expandTri = (
      pA: [number, number],
      pB: [number, number],
      pC: [number, number],
      padPx: number,
    ) => {
      const mx = (pA[0] + pB[0] + pC[0]) / 3;
      const my = (pA[1] + pB[1] + pC[1]) / 3;
      const push = (p: [number, number]): [number, number] => {
        const dx = p[0] - mx;
        const dy = p[1] - my;
        const len = Math.hypot(dx, dy) || 1;
        return [p[0] + (dx / len) * padPx, p[1] + (dy / len) * padPx];
      };
      const qA = push(pA);
      const qB = push(pB);
      const qC = push(pC);
      dst.beginPath();
      dst.moveTo(qA[0], qA[1]);
      dst.lineTo(qB[0], qB[1]);
      dst.lineTo(qC[0], qC[1]);
      dst.closePath();
    };

    for (let iz = 0; iz < M; iz++) {
      const v0 = vCoords[iz];
      const v1 = vCoords[iz + 1];
      const dv = v1 - v0;
      if (dv < 1e-4) continue;
      const r0 = gridPts[iz];
      const r1 = gridPts[iz + 1];
      for (let ix = 0; ix < M; ix++) {
        const u0 = uCoords[ix];
        const u1 = uCoords[ix + 1];
        const du = u1 - u0;
        if (du < 1e-4) continue;
        const p00 = r0[ix];
        const p10 = r0[ix + 1];
        const p01 = r1[ix];
        const p11 = r1[ix + 1];

        // Triangle 1: (p00, p10, p01)
        dst.save();
        expandTri(p00, p10, p01, 0.75);
        dst.clip();
        const a1 = (p10[0] - p00[0]) / du;
        const b1 = (p10[1] - p00[1]) / du;
        const c1 = (p01[0] - p00[0]) / dv;
        const d1 = (p01[1] - p00[1]) / dv;
        dst.setTransform(a1, b1, c1, d1, p00[0] - a1 * u0 - c1 * v0, p00[1] - b1 * u0 - d1 * v0);
        dst.drawImage(src, 0, 0);
        dst.restore();

        // Triangle 2: (p11, p01, p10)
        dst.save();
        expandTri(p11, p01, p10, 0.75);
        dst.clip();
        const a2 = (p11[0] - p01[0]) / du;
        const b2 = (p11[1] - p01[1]) / du;
        const c2 = (p11[0] - p10[0]) / dv;
        const d2 = (p11[1] - p10[1]) / dv;
        dst.setTransform(a2, b2, c2, d2, p11[0] - a2 * u1 - c2 * v1, p11[1] - b2 * u1 - d2 * v1);
        dst.drawImage(src, 0, 0);
        dst.restore();
      }
    }
    dst.restore();
  };

  // For multi-tile mode, albedo/normal extend +2.0 m BEYOND the tight heightAo mask clip so bilinear filtering NEVER touches #000!
  const terrainMaskPadM = clipPadM > 0 ? Math.max(1.4, clipPadM) : 0;
  const terrainColorPadM = clipPadM > 0 ? terrainMaskPadM + 2.0 : 0;
  const terrainSubdiv = isPlan ? 1 : clipPadM > 0 ? 12 : 1;

  // 1. SILKY SMOOTH CONTINUOUS MNT TERRAIN BASE (256x256 Gaussian-smoothed height & normal textures — ZERO square tiles!)
  const drawTerrainSmooth = () => {
    const tAlb = document.createElement('canvas');
    const tNrm = document.createElement('canvas');
    const tHao = document.createElement('canvas');
    tAlb.width = tNrm.width = tHao.width = smoothN;
    tAlb.height = tNrm.height = tHao.height = smoothN;
    const taCtx = tAlb.getContext('2d')!;
    const tnCtx = tNrm.getContext('2d')!;
    const thCtx = tHao.getContext('2d')!;

    const aImg = taCtx.createImageData(smoothN, smoothN);
    const nImg = tnCtx.createImageData(smoothN, smoothN);
    const hImg = thCtx.createImageData(smoothN, smoothN);
    const aD = aImg.data;
    const nD = nImg.data;
    const hD = hImg.data;

    // Shared elevation tonal range across tiles so adjacent tiles never shift base green shade
    const elevRange = clipPadM > 0 ? Math.max(24, maxElevSpan) : Math.max(6, (dsm.maxMnt - dsm.minMnt) * reliefScale);
    const cellM = spanM / (smoothN - 1);
    const normalGain = 1.45; // Sculptural smooth relief without harsh contrast

    for (let iz = 0; iz < smoothN; iz++) {
      const zUp = Math.max(0, iz - 2);
      const zDn = Math.min(smoothN - 1, iz + 2);
      const dzM = Math.max(cellM, (zDn - zUp) * cellM);
      const row = iz * smoothN;
      for (let ix = 0; ix < smoothN; ix++) {
        const xL = Math.max(0, ix - 2);
        const xR = Math.min(smoothN - 1, ix + 2);
        const dxM = Math.max(cellM, (xR - xL) * cellM);

        const ym = Math.max(0, smoothMnt[row + ix] - minMntRef) * reliefScale;
        const hL = smoothMnt[row + xL] * reliefScale;
        const hR = smoothMnt[row + xR] * reliefScale;
        const hU = smoothMnt[zUp * smoothN + ix] * reliefScale;
        const hDn = smoothMnt[zDn * smoothN + ix] * reliefScale;

        const nxRaw = -((hR - hL) / dxM) * normalGain;
        const nzRaw = -((hDn - hU) / dzM) * normalGain;
        const nLen = Math.hypot(nxRaw, 1.0, nzRaw) || 1;

        const elevT = Math.min(1, ym / elevRange);
        const p = (row + ix) * 4;
        aD[p] = Math.round(134 + elevT * 24);
        aD[p + 1] = Math.round(166 + elevT * 18);
        aD[p + 2] = Math.round(78 + elevT * 14);
        aD[p + 3] = 255;

        nD[p] = Math.round(((nxRaw / nLen) * 0.5 + 0.5) * 255);
        nD[p + 1] = Math.round(((1.0 / nLen) * 0.5 + 0.5) * 255);
        nD[p + 2] = Math.round(((nzRaw / nLen) * 0.5 + 0.5) * 255);
        nD[p + 3] = 255;

        const hByte = encodeShadowHByte(ym, 0, 2);
        hD[p] = hByte;
        hD[p + 1] = 244;
        hD[p + 2] = 0;
        hD[p + 3] = 255;
      }
    }

    taCtx.putImageData(aImg, 0, 0);
    tnCtx.putImageData(nImg, 0, 0);
    thCtx.putImageData(hImg, 0, 0);

    projectTexturedMesh(aCtx, tAlb, terrainColorPadM, terrainColorPadM, terrainSubdiv, 1.0);
    projectTexturedMesh(nCtx, tNrm, terrainColorPadM, terrainColorPadM, terrainSubdiv, 1.0);
    projectTexturedMesh(hCtx, tHao, terrainColorPadM, terrainMaskPadM, terrainSubdiv, 1.0);
  };

  drawTerrainSmooth();

  // 1b. CRISP FULL-RESOLUTION MATT DESLAURIERS PAINTERLY IGN BD ORTHO GROUND PROJECTION
  // Projects up to 2048x2048 (12.5 cm/px!) tactile painted aerial ground directly onto the 3D-aligned isometric terrain!
  const hasOrtho = Boolean(orthoImg && orthoImg.naturalWidth > 32 && orthoImg.naturalHeight > 32);
  const coastalEnv = buildCoastalEnvironmentField(dsm, vectors, orthoImg, smoothN, bathy);
  if (hasOrtho && orthoImg) {
    const orthoTargetSz =
      px >= 2048 ? Math.min(2048, Math.max(1024, orthoImg.naturalWidth)) : Math.min(1024, orthoImg.naturalWidth);
    const paintedOrtho = buildPainterlyOrthoCanvas(orthoImg, orthoTargetSz);
    projectTexturedMesh(aCtx, paintedOrtho, terrainColorPadM, terrainColorPadM, terrainSubdiv, 0.96);
  }

  const traceGroundRing = (ctx: CanvasRenderingContext2D, ring: Array<[number, number]>) => {
    ctx.beginPath();
    for (let i = 0; i < ring.length; i++) {
      const [x, z] = ring[i];
      const [sx, sy] = proj(x, sampleMntY(x, z), z);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
  };

  const traceGroundLine = (ctx: CanvasRenderingContext2D, pts: Array<[number, number]>) => {
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const [x, z] = pts[i];
      const [sx, sy] = proj(x, sampleMntY(x, z), z);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
  };

  // Full DSM-resolution exclusion + species lookup mask (exact match to dsm.size!)
  const maskN = dsm.size;
  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = maskN;
  maskCanvas.height = maskN;
  const mCtx = maskCanvas.getContext('2d')!;
  mCtx.fillStyle = '#000';
  mCtx.fillRect(0, 0, maskN, maskN);
  const toM = (x: number, z: number): [number, number] => [
    ((x + halfM) / spanM) * maskN,
    ((z + halfM) / spanM) * maskN,
  ];
  const maskPxPerM = maskN / spanM;

  aCtx.save();
  nCtx.save();
  hCtx.save();
  clipDiamond(aCtx, terrainColorPadM);
  aCtx.clip();
  clipDiamond(nCtx, terrainColorPadM);
  nCtx.clip();
  clipDiamond(hCtx, terrainMaskPadM);
  hCtx.clip();

  // 2. IGN CADASTRE PARCELS (subtle editorial gouache glazes & crisp garden walls preserving painterly ortho texture!)
  if (vectors.parcels && vectors.parcels.length > 0 && spanM <= 1600) {
    const bCenters = vectors.buildings.map((b) => {
      let cx = 0;
      let cz = 0;
      const n = Math.max(1, b.ring.length - 1);
      for (let i = 0; i < n; i++) {
        cx += b.ring[i][0];
        cz += b.ring[i][1];
      }
      return [cx / n, cz / n] as [number, number];
    });

    const gardenTones = ['#82ad42', '#7aa43d', '#8db64a', '#769f3a'];
    const fieldEarthTones = ['#d2ac73', '#c8a067', '#dab67f', '#be975f'];
    const courtTones = ['#e2d5c0', '#d8cab4', '#e8dcc8', '#d2c3ac'];

    for (const p of vectors.parcels) {
      if (p.ring.length < 4) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [x, z] of p.ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const areaApprox = (maxX - minX) * (maxZ - minZ);
      if (areaApprox > 24000) continue;

      const pcx = (minX + maxX) * 0.5;
      const pcz = (minZ + maxZ) * 0.5;
      const s = hash(pcx * 0.17, pcz * 0.23);

      let hasBldg = false;
      for (let k = 0; k < bCenters.length; k++) {
        const [bx, bz] = bCenters[k];
        if (bx >= minX && bx <= maxX && bz >= minZ && bz <= maxZ) {
          hasBldg = true;
          break;
        }
      }

      traceGroundRing(aCtx, p.ring);
      const isEarthField = !hasBldg && areaApprox > 1200 && s > 0.56;
      if (hasBldg && areaApprox < 1100) {
        aCtx.fillStyle = courtTones[Math.floor(s * courtTones.length)];
      } else if (hasBldg) {
        aCtx.fillStyle = s > 0.62 ? courtTones[Math.floor(s * courtTones.length)] : gardenTones[Math.floor(s * gardenTones.length)];
      } else if (isEarthField) {
        aCtx.fillStyle = fieldEarthTones[Math.floor(s * fieldEarthTones.length)];
      } else {
        aCtx.fillStyle = gardenTones[Math.floor(s * gardenTones.length)];
      }
      // When painterly IGN ortho is loaded, apply only a light translucent glaze so real gardens/fields/pools shine through!
      aCtx.save();
      aCtx.globalAlpha = hasOrtho ? (hasBldg && areaApprox < 1100 ? 0.22 : 0.14) : 1.0;
      aCtx.fill();
      aCtx.restore();

      // Subtle cultivated furrow texture on large open agricultural parcels
      if (isEarthField && areaApprox > 1800 && spanM <= 600) {
        aCtx.save();
        traceGroundRing(aCtx, p.ring);
        aCtx.clip();
        const obbF = computePrincipalAxis(p.ring.slice(0, p.ring.length - 1));
        aCtx.strokeStyle = 'rgba(138, 102, 56, 0.20)';
        aCtx.lineWidth = Math.max(0.55, scale * 0.35);
        for (let v = obbF.vMin; v <= obbF.vMax; v += 2.8) {
          const pA = proj(obbF.ux * obbF.uMin + obbF.vx * v, sampleMntY(pcx, pcz), obbF.uz * obbF.uMin + obbF.vz * v);
          const pB = proj(obbF.ux * obbF.uMax + obbF.vx * v, sampleMntY(pcx, pcz), obbF.uz * obbF.uMax + obbF.vz * v);
          aCtx.beginPath();
          aCtx.moveTo(pA[0], pA[1]);
          aCtx.lineTo(pB[0], pB[1]);
          aCtx.stroke();
        }
        aCtx.restore();
      }

      aCtx.strokeStyle = hasBldg ? 'rgba(64, 54, 46, 0.44)' : 'rgba(56, 70, 38, 0.34)';
      aCtx.lineWidth = INK_HAIR;
      if (clipPadM > 0) {
        const bLim = halfM - 1.5;
        aCtx.beginPath();
        for (let i = 0; i < p.ring.length - 1; i++) {
          const [x0, z0] = p.ring[i];
          const [x1, z1] = p.ring[i + 1];
          const onEdgeX = (Math.abs(x0) >= bLim && Math.abs(x1) >= bLim && Math.sign(x0) === Math.sign(x1));
          const onEdgeZ = (Math.abs(z0) >= bLim && Math.abs(z1) >= bLim && Math.sign(z0) === Math.sign(z1));
          if (onEdgeX || onEdgeZ) continue;
          const [sx0, sy0] = proj(x0, sampleMntY(x0, z0), z0);
          const [sx1, sy1] = proj(x1, sampleMntY(x1, z1), z1);
          aCtx.moveTo(sx0, sy0);
          aCtx.lineTo(sx1, sy1);
        }
        aCtx.stroke();
      } else {
        aCtx.stroke();
      }
    }
  }

  // 3. BD FORÊT v2: subtle woodland floor glaze + species encoding
  for (const fz of vectors.forestZones) {
    if (fz.ring.length < 3) continue;
    aCtx.save();
    aCtx.globalAlpha = hasOrtho ? 0.14 : 1.0;
    aCtx.fillStyle =
      fz.species === 'pin_maritime'
        ? '#5b783c'
        : fz.species === 'feuillus'
          ? '#65883e'
          : '#60803d';
    traceGroundRing(aCtx, fz.ring);
    aCtx.fill();
    aCtx.restore();

    mCtx.fillStyle =
      fz.species === 'pin_maritime'
        ? 'rgb(0,0,85)'
        : fz.species === 'feuillus'
          ? 'rgb(0,0,170)'
          : 'rgb(0,0,250)';
    mCtx.beginPath();
    fz.ring.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.closePath();
    mCtx.fill();
  }

  // 4. STYLIZED ATLANTIC OCEAN & COASTAL BATHYMETRY OVERLAY (encoded with water mask B=44 for live shader, tides & boats!)
  if (coastalEnv.hasOcean) {
    const oceanPasses = buildStylizedOceanCanvases(
      coastalEnv,
      dsm,
      smoothMnt,
      minMntRef,
      reliefScale,
      maxElevSpan,
      shadowTerrainMul,
    );
    projectTexturedMesh(aCtx, oceanPasses.albCanvas, terrainColorPadM, terrainColorPadM, terrainSubdiv, 1.0);
    projectTexturedMesh(nCtx, oceanPasses.nrmCanvas, terrainColorPadM, terrainColorPadM, terrainSubdiv, 1.0);
    projectTexturedMesh(hCtx, oceanPasses.haoCanvas, terrainColorPadM, terrainMaskPadM, terrainSubdiv, 1.0);
  }

  // 4b. WATER SURFACES & WATERWAYS (official IGN BD TOPO lakes, Bassin, crastes — NEVER stroke WFS tile-border clip edges!)
  for (const wp of vectors.waterPolygons) {
    if (wp.ring.length < 3) continue;
    traceGroundRing(aCtx, wp.ring);
    if (wp.kind === 'marsh') {
      aCtx.fillStyle = '#829972';
      aCtx.fill();
    } else {
      // Exact same calm Atlantic/Bassin cerulean (#4f95b8) so Bassin & Ocean fuse invisibly across tiles!
      aCtx.fillStyle = '#4f95b8';
      aCtx.fill();
      // Only stroke small enclosed inland ponds that lie strictly inside the tile (never clipped WFS bbox borders!)
      if (wp.kind === 'pond') {
        const insideAll = wp.ring.every(
          ([x, z]) => Math.abs(x) < halfM - 3 && Math.abs(z) < halfM - 3,
        );
        if (insideAll) {
          aCtx.strokeStyle = 'rgba(212, 195, 163, 0.78)';
          aCtx.lineWidth = Math.max(1.2, scale * 1.1);
          aCtx.stroke();
          aCtx.strokeStyle = 'rgba(30, 56, 64, 0.55)';
          aCtx.lineWidth = INK_HAIR;
          aCtx.stroke();
        }
      }

      // Sample real water-surface ground altitude (eliminates fake 10-15 m cliff & giant cast shadows across lakes!)
      let wcx = 0;
      let wcz = 0;
      for (let i = 0; i < wp.ring.length; i++) {
        wcx += wp.ring[i][0];
        wcz += wp.ring[i][1];
      }
      wcx /= wp.ring.length;
      wcz /= wp.ring.length;
      const waterHByte = encodeShadowHByte(sampleMntY(wcx, wcz), 0, 2);

      traceGroundRing(nCtx, wp.ring);
      nCtx.fillStyle = 'rgb(128,255,128)';
      nCtx.fill();
      // Preserve real SHOM Litto3D bathymetry on tidal ocean/Bassin polygons; lock freshwater ponds to deep permanent water (78)
      if (!coastalEnv.hasOcean || wp.kind === 'pond') {
        traceGroundRing(hCtx, wp.ring);
        hCtx.fillStyle = `rgb(${waterHByte},250,78)`;
        hCtx.fill();
      }
    }

    mCtx.fillStyle = 'rgb(255,0,0)';
    mCtx.beginPath();
    wp.ring.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.closePath();
    mCtx.fill();
  }

  aCtx.lineCap = 'round';
  aCtx.lineJoin = 'round';
  for (const w of vectors.waterways) {
    if (w.points.length < 2) continue;
    const wWater = Math.max(2.0, scale * 3.4);
    traceGroundLine(aCtx, w.points);
    aCtx.strokeStyle = '#ccb996';
    aCtx.lineWidth = wWater + Math.max(2.0, scale * 1.8);
    aCtx.stroke();
    aCtx.strokeStyle = '#244b54';
    aCtx.lineWidth = wWater + 1.2;
    aCtx.stroke();
    aCtx.strokeStyle = '#4e96a3';
    aCtx.lineWidth = wWater;
    aCtx.stroke();
    aCtx.strokeStyle = 'rgba(186, 224, 232, 0.34)';
    aCtx.lineWidth = Math.max(0.7, wWater * 0.25);
    aCtx.stroke();

    const midPt = w.points[Math.floor(w.points.length * 0.5)];
    const wwHByte = encodeShadowHByte(sampleMntY(midPt[0], midPt[1]), 0, 2);
    traceGroundLine(hCtx, w.points);
    hCtx.strokeStyle = `rgb(${wwHByte},215,0)`;
    hCtx.lineWidth = Math.max(1.5, wWater);
    hCtx.stroke();

    mCtx.strokeStyle = 'rgb(255,0,0)';
    mCtx.lineWidth = Math.max(2.5, maskPxPerM * 4.0);
    mCtx.beginPath();
    w.points.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.stroke();
  }

  // 4b. SWIMMING POOLS (IGN BD TOPO + OpenStreetMap + IGN BD ORTHO® / LiDAR detected backyard pools!)
  // Realistic travertine coping (margelle), recessed tiled inner basin walls, turquoise depth gradient,
  // underwater ceramic mosaic grid, sunlit caustics, submerged Roman entry steps & chrome ladder!
  const resolvedPoolsIso = mergeAndDetectPools({ dsm, vectors, orthoImg: orthoImg ?? null });
  for (let pi = 0; pi < resolvedPoolsIso.length; pi++) {
    const pool = resolvedPoolsIso[pi];
    const pn = pool.ring.length;
    if (pn < 3) continue;

    const poolY = sampleMntY(pool.cx, pool.cz);
    const copingTopY = poolY + 0.12;
    const waterY = poolY - 0.14;
    const copingW = Math.min(0.55, Math.max(0.32, Math.min(pool.obb.lenU, pool.obb.lenV) * 0.11));
    const outerCoping = offsetPolygonCcw(pool.ring, copingW);

    const outerPts = outerCoping.map(([x, z]) => proj(x, copingTopY, z));
    const rimPts = pool.ring.map(([x, z]) => proj(x, copingTopY, z));
    const waterPts = pool.ring.map(([x, z]) => proj(x, waterY, z));

    const tracePts = (ctx: CanvasRenderingContext2D, pts: Array<[number, number]>) => {
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        if (i === 0) ctx.moveTo(pts[i][0], pts[i][1]);
        else ctx.lineTo(pts[i][0], pts[i][1]);
      }
      ctx.closePath();
    };

    // 1) Soft grounding shadow & warm travertine limestone coping deck (margelle)
    aCtx.save();
    tracePts(aCtx, outerPts);
    aCtx.shadowColor = 'rgba(28, 34, 38, 0.24)';
    aCtx.shadowBlur = Math.max(1.5, scale * 0.45);
    aCtx.shadowOffsetX = Math.max(0.8, scale * 0.15);
    aCtx.shadowOffsetY = Math.max(1.0, scale * 0.22);
    aCtx.fillStyle = '#f2eadb';
    aCtx.fill();
    aCtx.restore();

    // Subtle limestone coping slab joints
    aCtx.save();
    tracePts(aCtx, outerPts);
    aCtx.strokeStyle = 'rgba(132, 118, 98, 0.55)';
    aCtx.lineWidth = Math.max(0.6, INK_HAIR * 0.85);
    aCtx.stroke();
    aCtx.clip();
    aCtx.strokeStyle = 'rgba(176, 162, 140, 0.42)';
    aCtx.lineWidth = Math.max(0.5, scale * 0.06);
    for (let i = 0; i < pn; i++) {
      const j = (i + 1) % pn;
      const eLen = Math.hypot(pool.ring[j][0] - pool.ring[i][0], pool.ring[j][1] - pool.ring[i][1]);
      const steps = Math.max(2, Math.floor(eLen / 0.85));
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        const ix = pool.ring[i][0] + (pool.ring[j][0] - pool.ring[i][0]) * t;
        const iz = pool.ring[i][1] + (pool.ring[j][1] - pool.ring[i][1]) * t;
        const ox = outerCoping[i][0] + (outerCoping[j][0] - outerCoping[i][0]) * t;
        const oz = outerCoping[i][1] + (outerCoping[j][1] - outerCoping[i][1]) * t;
        const pIn = proj(ix, copingTopY, iz);
        const pOut = proj(ox, copingTopY, oz);
        aCtx.beginPath();
        aCtx.moveTo(pIn[0], pIn[1]);
        aCtx.lineTo(pOut[0], pOut[1]);
        aCtx.stroke();
      }
    }
    aCtx.restore();

    // 2) Clipped interior recessed basin: tiled inner walls + deep-to-shallow turquoise water + caustics + steps
    aCtx.save();
    tracePts(aCtx, rimPts);
    aCtx.clip();

    // Luminous Mediterranean turquoise depth gradient
    const pDeep = proj(
      pool.cx - pool.obb.ux * pool.obb.lenU * 0.48,
      waterY,
      pool.cz - pool.obb.uz * pool.obb.lenU * 0.48,
    );
    const pShallow = proj(
      pool.cx + pool.obb.ux * pool.obb.lenU * 0.48,
      waterY,
      pool.cz + pool.obb.uz * pool.obb.lenU * 0.48,
    );
    const waterGrad = aCtx.createLinearGradient(pDeep[0], pDeep[1], pShallow[0], pShallow[1]);
    waterGrad.addColorStop(0, '#1f8fae');
    waterGrad.addColorStop(0.42, '#34b9d6');
    waterGrad.addColorStop(0.82, '#5ad6e7');
    waterGrad.addColorStop(1, '#7de7f1');
    aCtx.fillStyle = waterGrad;
    aCtx.fill();

    // Submerged ceramic mosaic tile grid aligned to pool principal axes
    if (scale * Math.min(pool.obb.lenU, pool.obb.lenV) >= 12) {
      aCtx.strokeStyle = 'rgba(220, 250, 255, 0.16)';
      aCtx.lineWidth = Math.max(0.45, scale * 0.055);
      const tileStep = Math.max(0.65, Math.min(1.1, pool.obb.lenV / 5));
      for (let u = pool.obb.uMin; u <= pool.obb.uMax; u += tileStep) {
        const a = proj(
          pool.obb.ux * u + pool.obb.vx * pool.obb.vMin,
          waterY,
          pool.obb.uz * u + pool.obb.vz * pool.obb.vMin,
        );
        const b = proj(
          pool.obb.ux * u + pool.obb.vx * pool.obb.vMax,
          waterY,
          pool.obb.uz * u + pool.obb.vz * pool.obb.vMax,
        );
        aCtx.beginPath();
        aCtx.moveTo(a[0], a[1]);
        aCtx.lineTo(b[0], b[1]);
        aCtx.stroke();
      }
      for (let v = pool.obb.vMin; v <= pool.obb.vMax; v += tileStep) {
        const a = proj(
          pool.obb.ux * pool.obb.uMin + pool.obb.vx * v,
          waterY,
          pool.obb.uz * pool.obb.uMin + pool.obb.vz * v,
        );
        const b = proj(
          pool.obb.ux * pool.obb.uMax + pool.obb.vx * v,
          waterY,
          pool.obb.uz * pool.obb.uMax + pool.obb.vz * v,
        );
        aCtx.beginPath();
        aCtx.moveTo(a[0], a[1]);
        aCtx.lineTo(b[0], b[1]);
        aCtx.stroke();
      }
    }

    // Submerged Roman entry steps (escalier immergé) on rectangular pools
    if (pool.isRectangular && pool.obb.lenU >= 4.2) {
      const stepW = Math.min(1.35, pool.obb.lenU * 0.22);
      const stepCols = ['rgba(178, 245, 252, 0.72)', 'rgba(136, 232, 244, 0.56)', 'rgba(98, 214, 232, 0.42)'];
      for (let s = 0; s < 3; s++) {
        const u0 = pool.obb.uMax - stepW * ((s + 1) / 3);
        const u1 = pool.obb.uMax - stepW * (s / 3);
        const sPts: Array<[number, number]> = [
          proj(pool.obb.ux * u0 + pool.obb.vx * pool.obb.vMin, waterY, pool.obb.uz * u0 + pool.obb.vz * pool.obb.vMin),
          proj(pool.obb.ux * u1 + pool.obb.vx * pool.obb.vMin, waterY, pool.obb.uz * u1 + pool.obb.vz * pool.obb.vMin),
          proj(pool.obb.ux * u1 + pool.obb.vx * pool.obb.vMax, waterY, pool.obb.uz * u1 + pool.obb.vz * pool.obb.vMax),
          proj(pool.obb.ux * u0 + pool.obb.vx * pool.obb.vMax, waterY, pool.obb.uz * u0 + pool.obb.vz * pool.obb.vMax),
        ];
        tracePts(aCtx, sPts);
        aCtx.fillStyle = stepCols[s];
        aCtx.fill();
        aCtx.strokeStyle = 'rgba(235, 253, 255, 0.55)';
        aCtx.lineWidth = Math.max(0.5, scale * 0.06);
        aCtx.beginPath();
        aCtx.moveTo(sPts[0][0], sPts[0][1]);
        aCtx.lineTo(sPts[3][0], sPts[3][1]);
        aCtx.stroke();
      }
    }

    // Organic sunlit underwater caustics & delicate diagonal surface sun glints
    const causticCount = Math.min(28, Math.max(6, Math.round(pool.area * 0.35)));
    aCtx.strokeStyle = 'rgba(225, 253, 255, 0.34)';
    aCtx.lineWidth = Math.max(0.55, scale * 0.08);
    for (let c = 0; c < causticCount; c++) {
      const h1 = hash(pi * 17.3 + c * 3.1, pool.cx * 0.7 + c);
      const h2 = hash(pi * 11.9 + c * 5.7, pool.cz * 0.7 - c);
      const u = pool.obb.uMin + h1 * pool.obb.lenU;
      const v = pool.obb.vMin + h2 * pool.obb.lenV;
      const [cx2, cy2] = proj(pool.obb.ux * u + pool.obb.vx * v, waterY, pool.obb.uz * u + pool.obb.vz * v);
      const rx = Math.max(1.2, scale * (0.28 + h1 * 0.38));
      const ry = rx * 0.55;
      aCtx.beginPath();
      aCtx.ellipse(cx2, cy2, rx, ry, (h2 - 0.5) * 1.4, 0, Math.PI * 1.5);
      aCtx.stroke();
    }

    // Crisp sun-specular surface shimmer streaks
    aCtx.strokeStyle = 'rgba(255, 255, 255, 0.52)';
    aCtx.lineWidth = Math.max(0.65, scale * 0.09);
    const glintCount = Math.min(9, Math.max(3, Math.round(pool.obb.lenU * 0.6)));
    for (let g = 0; g < glintCount; g++) {
      const t1 = hash(pi * 23.1 + g * 4.3, 1.7);
      const t2 = hash(pi * 13.7 + g * 6.1, 2.9);
      const u = pool.obb.uMin + (0.15 + t1 * 0.7) * pool.obb.lenU;
      const v = pool.obb.vMin + (0.15 + t2 * 0.7) * pool.obb.lenV;
      const gA = proj(pool.obb.ux * (u - 0.45) + pool.obb.vx * (v - 0.15), waterY, pool.obb.uz * (u - 0.45) + pool.obb.vz * (v - 0.15));
      const gB = proj(pool.obb.ux * (u + 0.45) + pool.obb.vx * (v + 0.15), waterY, pool.obb.uz * (u + 0.45) + pool.obb.vz * (v + 0.15));
      aCtx.beginPath();
      aCtx.moveTo(gA[0], gA[1]);
      aCtx.lineTo(gB[0], gB[1]);
      aCtx.stroke();
    }

    // Visible recessed inner basin walls (between coping rim and water surface)
    for (let i = 0; i < pn; i++) {
      const j = (i + 1) % pn;
      const r0 = rimPts[i];
      const r1 = rimPts[j];
      const w0 = waterPts[i];
      const w1 = waterPts[j];
      const dx = pool.ring[j][0] - pool.ring[i][0];
      const dz = pool.ring[j][1] - pool.ring[i][1];
      const el = Math.hypot(dx, dz) || 1;
      // Inward normal of CCW ring: (-dz/el, dx/el)
      const inNx = -dz / el;
      const inNz = dx / el;
      // Draw wall strip when facing toward camera (fx, fz points away from camera -> dot < 0 faces camera)
      if (inNx * fx + inNz * fz < 0.08) {
        aCtx.beginPath();
        aCtx.moveTo(r0[0], r0[1]);
        aCtx.lineTo(r1[0], r1[1]);
        aCtx.lineTo(w1[0], w1[1]);
        aCtx.lineTo(w0[0], w0[1]);
        aCtx.closePath();
        const litInner = inNx * 0.65 + inNz * 0.55;
        aCtx.fillStyle = litInner > 0 ? '#9be0ec' : '#4a98b0';
        aCtx.fill();
      }
    }

    // Soft coping lip shadow on water edge
    tracePts(aCtx, rimPts);
    aCtx.strokeStyle = 'rgba(18, 72, 92, 0.45)';
    aCtx.lineWidth = Math.max(0.8, scale * 0.14);
    aCtx.stroke();
    aCtx.restore();

    // Crisp rim outline + tiny stainless steel ladder rail on deep end
    tracePts(aCtx, rimPts);
    aCtx.strokeStyle = 'rgba(54, 72, 82, 0.52)';
    aCtx.lineWidth = Math.max(0.55, INK_HAIR * 0.78);
    aCtx.stroke();

    if (pool.isRectangular && scale >= 2.2) {
      const uLad = pool.obb.uMin + 0.12;
      const vLad = pool.obb.vMid;
      for (const dv of [-0.24, 0.24]) {
        const lTop = proj(
          pool.obb.ux * (uLad - 0.18) + pool.obb.vx * (vLad + dv),
          copingTopY + 0.48,
          pool.obb.uz * (uLad - 0.18) + pool.obb.vz * (vLad + dv),
        );
        const lRim = proj(
          pool.obb.ux * (uLad - 0.18) + pool.obb.vx * (vLad + dv),
          copingTopY,
          pool.obb.uz * (uLad - 0.18) + pool.obb.vz * (vLad + dv),
        );
        const lWat = proj(
          pool.obb.ux * (uLad + 0.12) + pool.obb.vx * (vLad + dv),
          waterY,
          pool.obb.uz * (uLad + 0.12) + pool.obb.vz * (vLad + dv),
        );
        aCtx.strokeStyle = '#e8eff5';
        aCtx.lineWidth = Math.max(0.75, scale * 0.08);
        aCtx.beginPath();
        aCtx.moveTo(lRim[0], lRim[1]);
        aCtx.lineTo(lTop[0], lTop[1]);
        aCtx.lineTo(lWat[0], lWat[1]);
        aCtx.stroke();
      }
    }

    // Flat upward normal + clean terrain height so cast shadows from houses/trees fall naturally across the pool!
    tracePts(nCtx, outerPts);
    nCtx.fillStyle = 'rgb(128,255,128)';
    nCtx.fill();
    tracePts(hCtx, outerPts);
    const poolHByte = encodeShadowHByte(poolY, 0.08, 1);
    hCtx.fillStyle = `rgb(${poolHByte},248,0)`;
    hCtx.fill();

    // Exclude pool area from tree/bush placement
    mCtx.fillStyle = 'rgb(255,0,0)';
    mCtx.beginPath();
    outerCoping.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.closePath();
    mCtx.fill();
  }

  // 5. SEAMLESS MULTI-PASS ROADS, SIDEWALKS, CYCLE PATHS & FOREST TRACKS
  // High-contrast cool slate asphalt vs bright warm limestone sidewalks vs terracotta cycle paths vs sandy tracks!
  const roadSpec = (kind: VectorLayerPackClient['roads'][number]['kind']) => {
    switch (kind) {
      case 'primary':
        return { wM: 7.0, sidewalkM: 2.3, col: '#69727e', curb: '#262b32', exclM: 9.8, paved: true };
      case 'secondary':
        return { wM: 5.4, sidewalkM: 1.9, col: '#77808c', curb: '#2f353d', exclM: 7.8, paved: true };
      case 'street':
        return { wM: 4.1, sidewalkM: 1.5, col: '#868f9b', curb: '#3b424b', exclM: 5.8, paved: true };
      case 'cycle_path':
        return { wM: 2.4, sidewalkM: 0, col: '#d29c6a', curb: '#6b492e', exclM: 3.3, paved: false };
      default:
        return { wM: 2.8, sidewalkM: 0, col: '#dfc79b', curb: '#7d6748', exclM: 3.6, paved: false };
    }
  };

  const validRoads = vectors.roads.filter((r) => r.points.length >= 2);

  for (const r of validRoads) {
    const sp = roadSpec(r.kind);
    if (!sp.paved) continue;
    const wPx = Math.max(2.2, scale * sp.wM);
    const swPx = wPx + Math.max(2.6, scale * sp.sidewalkM * 2);
    traceGroundLine(aCtx, r.points);
    aCtx.strokeStyle = '#5c5349';
    aCtx.lineWidth = swPx + Math.max(1.4, INK_HAIR * 1.9);
    aCtx.stroke();
  }
  for (const r of validRoads) {
    const sp = roadSpec(r.kind);
    if (!sp.paved) continue;
    const wPx = Math.max(2.2, scale * sp.wM);
    const swPx = wPx + Math.max(2.6, scale * sp.sidewalkM * 2);
    traceGroundLine(aCtx, r.points);
    aCtx.strokeStyle = '#efe6d5';
    aCtx.lineWidth = swPx;
    aCtx.stroke();

    // Subtle limestone paving-slab expansion joints along sidewalks at close zoom
    if (spanM <= 600 && swPx >= 8) {
      aCtx.save();
      traceGroundLine(aCtx, r.points);
      aCtx.strokeStyle = 'rgba(136, 124, 108, 0.24)';
      aCtx.lineWidth = swPx - 1.0;
      aCtx.setLineDash([Math.max(0.7, scale * 0.08), Math.max(4.5, scale * 2.2)]);
      aCtx.stroke();
      aCtx.restore();
    }
  }
  for (const r of validRoads) {
    const sp = roadSpec(r.kind);
    const wPx = Math.max(1.8, scale * sp.wM);
    traceGroundLine(aCtx, r.points);
    aCtx.strokeStyle = sp.curb;
    aCtx.lineWidth = wPx + Math.max(1.5, INK_HAIR * 2.1);
    aCtx.stroke();
  }

  const roadZOrder: Array<VectorLayerPackClient['roads'][number]['kind']> = [
    'forest_track',
    'cycle_path',
    'street',
    'secondary',
    'primary',
  ];
  for (const kind of roadZOrder) {
    for (const r of validRoads) {
      if (r.kind !== kind) continue;
      const sp = roadSpec(r.kind);
      const wPx = Math.max(1.6, scale * sp.wM);
      traceGroundLine(aCtx, r.points);
      aCtx.strokeStyle = sp.col;
      aCtx.lineWidth = wPx;
      aCtx.stroke();

      mCtx.strokeStyle = 'rgb(0,255,0)';
      mCtx.lineWidth = Math.max(2.0, maskPxPerM * sp.exclM);
      mCtx.lineCap = 'round';
      mCtx.lineJoin = 'round';
      mCtx.beginPath();
      r.points.forEach(([x, z], i) => {
        const [mx, my] = toM(x, z);
        if (i === 0) mCtx.moveTo(mx, my);
        else mCtx.lineTo(mx, my);
      });
      mCtx.stroke();
    }
  }

  const carPalette = ['#e9e2d4', '#4d5c6e', '#9c4b3f', '#6b7565', '#c8b288', '#3c434d'];
  for (const r of validRoads) {
    if (r.kind !== 'primary' && r.kind !== 'secondary') continue;
    const sp = roadSpec(r.kind);
    const wPx = Math.max(2.4, scale * sp.wM);

    if (wPx >= 4.5) {
      aCtx.save();
      traceGroundLine(aCtx, r.points);
      aCtx.strokeStyle = 'rgba(244, 238, 226, 0.72)';
      aCtx.lineWidth = Math.max(0.6, Math.min(1.25, wPx * 0.08));
      const dashLen = Math.max(3.5, scale * 3.0);
      aCtx.setLineDash([dashLen, dashLen * 1.15]);
      aCtx.stroke();
      aCtx.restore();
    }

    if (spanM <= 1200) {
      for (let i = 0; i < r.points.length - 1; i++) {
        const [x0, z0] = r.points[i];
        const [x1, z1] = r.points[i + 1];
        const segLen = Math.hypot(x1 - x0, z1 - z0);
        if (segLen < 12) continue;
        const ux = (x1 - x0) / segLen;
        const uz = (z1 - z0) / segLen;
        const vx = -uz;
        const vz = ux;

        if (i === 0 && segLen > 18 && r.kind === 'primary') {
          const cx = x0 + ux * 4.5;
          const cz = z0 + uz * 4.5;
          const cy = sampleMntY(cx, cz);
          const halfW = sp.wM * 0.44;
          aCtx.strokeStyle = 'rgba(246, 241, 232, 0.88)';
          aCtx.lineWidth = Math.max(0.9, scale * 0.45);
          for (let s = -halfW + 0.5; s <= halfW - 0.5; s += 1.0) {
            const pA = proj(cx + vx * s - ux * 1.3, cy, cz + vz * s - uz * 1.3);
            const pB = proj(cx + vx * s + ux * 1.3, cy, cz + vz * s + uz * 1.3);
            aCtx.beginPath();
            aCtx.moveTo(pA[0], pA[1]);
            aCtx.lineTo(pB[0], pB[1]);
            aCtx.stroke();
          }
        }

        const nCars = Math.floor(segLen / 38);
        for (let c = 0; c < nCars; c++) {
          const seed = hash(x0 + c * 17.3, z0 + i * 9.1);
          if (seed < 0.35) continue;
          const t = (c + 0.35 + seed * 0.3) / Math.max(1, nCars);
          const laneSign = seed > 0.68 ? 1 : -1;
          const mx = x0 + (x1 - x0) * t + vx * laneSign * (sp.wM * 0.24);
          const mz = z0 + (z1 - z0) * t + vz * laneSign * (sp.wM * 0.24);
          const my = sampleMntY(mx, mz);
          const halfL = 1.85;
          const halfW = 0.82;
          const carH = 1.25;

          const basePts: Array<[number, number]> = [
            proj(mx - ux * halfL - vx * halfW, my, mz - uz * halfL - vz * halfW),
            proj(mx + ux * halfL - vx * halfW, my, mz + uz * halfL - vz * halfW),
            proj(mx + ux * halfL + vx * halfW, my, mz + uz * halfL + vz * halfW),
            proj(mx - ux * halfL + vx * halfW, my, mz - uz * halfL + vz * halfW),
          ];
          const roofPts: Array<[number, number]> = [
            proj(mx - ux * (halfL * 0.72) - vx * (halfW * 0.82), my + carH, mz - uz * (halfL * 0.72) - vz * (halfW * 0.82)),
            proj(mx + ux * (halfL * 0.72) - vx * (halfW * 0.82), my + carH, mz + uz * (halfL * 0.72) - vz * (halfW * 0.82)),
            proj(mx + ux * (halfL * 0.72) + vx * (halfW * 0.82), my + carH, mz + uz * (halfL * 0.72) + vz * (halfW * 0.82)),
            proj(mx - ux * (halfL * 0.72) + vx * (halfW * 0.82), my + carH, mz - uz * (halfL * 0.72) + vz * (halfW * 0.82)),
          ];

          aCtx.fillStyle = 'rgba(42, 40, 56, 0.36)';
          aCtx.beginPath();
          basePts.forEach(([sx, sy], k) => (k === 0 ? aCtx.moveTo(sx + 1.4, sy + 1.2) : aCtx.lineTo(sx + 1.4, sy + 1.2)));
          aCtx.closePath();
          aCtx.fill();

          const col = carPalette[Math.floor(seed * carPalette.length)];
          aCtx.fillStyle = col;
          aCtx.strokeStyle = INK;
          aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.75);
          aCtx.beginPath();
          basePts.forEach(([sx, sy], k) => (k === 0 ? aCtx.moveTo(sx, sy) : aCtx.lineTo(sx, sy)));
          aCtx.closePath();
          aCtx.fill();
          aCtx.stroke();

          aCtx.fillStyle = '#3d4a5a';
          aCtx.beginPath();
          roofPts.forEach(([sx, sy], k) => (k === 0 ? aCtx.moveTo(sx, sy) : aCtx.lineTo(sx, sy)));
          aCtx.closePath();
          aCtx.fill();
          aCtx.stroke();
        }
      }
    }
  }

  // Mark buildings in exclusion mask with +1.3 m buffer so roof overhangs NEVER spawn false LiDAR trees glued to walls!
  mCtx.fillStyle = 'rgb(0,255,0)';
  mCtx.strokeStyle = 'rgb(0,255,0)';
  mCtx.lineWidth = Math.max(2.0, maskPxPerM * 2.6);
  mCtx.lineJoin = 'round';
  for (const b of vectors.buildings) {
    if (b.ring.length < 3) continue;
    mCtx.beginPath();
    b.ring.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.closePath();
    mCtx.fill();
    mCtx.stroke();
  }
  const maskData = mCtx.getImageData(0, 0, maskN, maskN).data;

  // 6. TRUE LIDAR HD CANOPY RECONSTRUCTION (CHM = mns - mnt -> Local Maxima + 8-Ray Crown Radii + Hedges!)
  // Strictly filters out ocean waves, tidal surf, and bare sandy beach dunes so NO phantom bushes ever appear on beaches/sea!
  const cellM = spanM / maskN;
  const chmRaw = new Float32Array(maskN * maskN);
  const envN = coastalEnv.gridN;
  for (let iz = 0; iz < maskN; iz++) {
    const ez = Math.min(envN - 1, Math.floor((iz / maskN) * envN));
    const eRow = ez * envN;
    const row = iz * maskN;
    for (let ix = 0; ix < maskN; ix++) {
      const i = row + ix;
      const mi = i * 4;
      if (maskData[mi] > 40 || maskData[mi + 1] > 40) {
        chmRaw[i] = 0;
        continue;
      }
      const ex = Math.min(envN - 1, Math.floor((ix / maskN) * envN));
      const eIdx = eRow + ex;
      if (coastalEnv.oceanMask[eIdx] || coastalEnv.beachMask[eIdx]) {
        chmRaw[i] = 0;
        continue;
      }
      const d = dsm.mns[i] - dsm.mnt[i];
      if (d <= 1.3) {
        chmRaw[i] = 0;
        continue;
      }
      // Outside official BD Forêt, verify low CHM bumps (< 5.2 m) aren't bright sand, white foam, or bare mineral ground
      const spByte = maskData[mi + 2];
      if (spByte <= 40 && d < 5.2 && coastalEnv.orthoRgba) {
        const oi = eIdx * 4;
        const r = coastalEnv.orthoRgba[oi];
        const g = coastalEnv.orthoRgba[oi + 1];
        const b = coastalEnv.orthoRgba[oi + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        const looksLikeSandOrFoam =
          (r > 122 && r >= g + 2 && r - b >= 12) || (luma > 168 && sat < 26);
        if (looksLikeSandOrFoam) {
          chmRaw[i] = 0;
          continue;
        }
      }
      chmRaw[i] = Math.min(28, d);
    }
  }

  // Light 3x3 smoothing to eliminate single-pulse LiDAR spikes while preserving exact crown shapes
  const chm = new Float32Array(maskN * maskN);
  for (let iz = 1; iz < maskN - 1; iz++) {
    const row = iz * maskN;
    for (let ix = 1; ix < maskN - 1; ix++) {
      const idx = row + ix;
      if (chmRaw[idx] <= 0.1) continue;
      chm[idx] =
        (chmRaw[idx] * 4 +
          chmRaw[idx - 1] +
          chmRaw[idx + 1] +
          chmRaw[idx - maskN] +
          chmRaw[idx + maskN]) /
        8;
    }
  }

  type TreeSpecies = 'pin_maritime' | 'feuillus' | 'haie';
  type DrawItem =
    | {
        kind: 'tree';
        depth: number;
        x: number;
        y: number;
        z: number;
        h: number;
        species: TreeSpecies;
        /** True 8-direction LiDAR crown radii in meters (E, SE, S, SW, W, NW, N, NE) */
        crownR8: number[];
        meanR: number;
        seed: number;
      }
    | {
        kind: 'bldg';
        depth: number;
        ring: Array<[number, number]>;
        cx: number;
        cz: number;
        baseY: number;
        wallH: number;
        ridgeH: number;
        roofType: 'terracotta' | 'slate' | 'flat';
        wallMat?: 'pierre' | 'brique' | 'bois' | 'enduit' | 'beton';
        era?: 'ancien' | 'entre_deux_guerres' | 'moderne' | 'contemporain';
        floors?: number;
        usage?: 'residentiel' | 'collectif' | 'tertiaire' | 'industriel';
        joinery?: 'bois' | 'alu' | 'pvc';
        seed: number;
      }
    | {
        kind: 'wall';
        depth: number;
        x0: number;
        z0: number;
        x1: number;
        z1: number;
        y0: number;
        y1: number;
        heightM: number;
        wallKind: 'mur' | 'cloture' | 'soutenement';
        seed: number;
      };

  const items: DrawItem[] = [];

  // Coverage bitmap so understory/hedges fill ONLY genuine uncovered LiDAR vegetation!
  const covered = new Uint8Array(maskN * maskN);
  const dirs8: Array<[number, number]> = [
    [1, 0],
    [0.7071, 0.7071],
    [0, 1],
    [-0.7071, 0.7071],
    [-1, 0],
    [-0.7071, -0.7071],
    [0, -1],
    [0.7071, -0.7071],
  ];

  // Collect local maxima candidates (window radius ~ 2.0 m; use step=1 on coarse 256-cell grids so trees aren't skipped!)
  const peakWinCells = Math.max(1, Math.min(4, Math.round(2.0 / Math.max(0.45, cellM))));
  const peakStep = cellM >= 1.45 ? 1 : 2;
  const peaks: Array<{ ix: number; iz: number; h: number }> = [];
  for (let iz = peakWinCells; iz < maskN - peakWinCells; iz += peakStep) {
    for (let ix = peakWinCells; ix < maskN - peakWinCells; ix += peakStep) {
      const h = chm[iz * maskN + ix];
      if (h < 3.4) continue;
      let isMax = true;
      for (let dz = -peakWinCells; dz <= peakWinCells && isMax; dz++) {
        const rOff = (iz + dz) * maskN;
        for (let dx = -peakWinCells; dx <= peakWinCells; dx++) {
          if (dx === 0 && dz === 0) continue;
          if (chm[rOff + ix + dx] > h + 0.05) {
            isMax = false;
            break;
          }
        }
      }
      if (isMax) peaks.push({ ix, iz, h });
    }
  }
  // Process tallest dominant canopy trees first so their crowns claim territory cleanly!
  peaks.sort((a, b) => b.h - a.h);

  const maxTrees = spanM <= 600 ? 3400 : spanM <= 1600 ? 4000 : 4600;
  let treeCount = 0;

  for (const pk of peaks) {
    if (treeCount >= maxTrees) break;
    const pIdx = pk.iz * maskN + pk.ix;
    if (covered[pIdx]) continue;

    const wx = -halfM + (pk.ix + 0.5) * cellM;
    const wz = -halfM + (pk.iz + 0.5) * cellM;
    const spByte = maskData[pIdx * 4 + 2];

    const isDenseCityCore = vectors.buildings.length >= 135 && spanM <= 320;
    const groveNoise =
      Math.sin(wx * 0.038 + 0.7) * Math.cos(wz * 0.034 - 0.5) +
      (hash(Math.floor(wx / 18), Math.floor(wz / 18)) - 0.5) * 0.85;

    let species: TreeSpecies;
    if (pk.h < 3.2) {
      species = 'haie';
    } else if (spByte > 200) {
      // BD Forêt: mixte (conifères + feuillus en bosquets cohérents, tous âges)
      species = (pk.h >= 6.2 && groveNoise > -0.22) || (pk.h >= 3.6 && groveNoise > 0.25) ? 'pin_maritime' : 'feuillus';
    } else if (spByte > 130) {
      // BD Forêt: feuillus
      species = pk.h >= 3.6 ? 'feuillus' : 'haie';
    } else if (spByte > 40) {
      // BD Forêt: pin maritime (Landes / Bassin — jeunes gaulis coniques dès 3.2 m!)
      species = 'pin_maritime';
    } else if (isDenseCityCore) {
      // Historic urban squares/avenues (e.g. Bordeaux Place de la Bourse): broadleaf plane trees (platanes)
      species = pk.h >= 3.6 ? 'feuillus' : 'haie';
    } else {
      // Coastal Gironde residential villages outside BD Forêt: realistic multi-age mix of maritime pines & broadleaf oaks!
      if (pk.h < 3.6) {
        species = 'haie';
      } else {
        species =
          pk.h >= 7.8
            ? groveNoise > -0.22
              ? 'pin_maritime'
              : 'feuillus'
            : groveNoise > 0.22
              ? 'pin_maritime'
              : 'feuillus';
      }
    }

    // Measure TRUE 8-direction crown radius directly from IGN LiDAR HD CHM!
    const minRM = species === 'haie' ? 1.4 : Math.max(2.0, pk.h * 0.19);
    const maxRM =
      species === 'pin_maritime'
        ? Math.min(7.5, Math.max(3.4, pk.h * 0.36))
        : species === 'feuillus'
          ? Math.min(8.2, Math.max(3.2, pk.h * 0.52))
          : Math.min(3.8, Math.max(1.8, pk.h * 0.65));
    const maxSteps = Math.max(3, Math.ceil(maxRM / cellM));
    const crownR8: number[] = [];
    let sumR = 0;

    for (let d = 0; d < 8; d++) {
      const [dx, dz] = dirs8[d];
      let prevH = pk.h;
      let rFound = minRM;
      for (let s = 1; s <= maxSteps; s++) {
        const sx = Math.round(pk.ix + dx * s);
        const sz = Math.round(pk.iz + dz * s);
        if (sx <= 1 || sx >= maskN - 2 || sz <= 1 || sz >= maskN - 2) break;
        const sh = chm[sz * maskN + sx];
        // Stop at canopy edge (<40% of peak or <1.5m) OR valley into neighboring taller crown!
        if (sh < Math.max(1.5, pk.h * 0.40)) break;
        if (s > 2 && sh > prevH + 0.85) break;
        rFound = s * cellM;
        prevH = sh;
      }
      const clampedR = Math.max(minRM, Math.min(maxRM, rFound));
      crownR8.push(clampedR);
      sumR += clampedR;
    }
    const meanR = sumR / 8;

    // Mark core footprint as covered (0.72 * meanR so adjacent forest canopies naturally interlock!)
    const coverCells = Math.max(1, Math.round((meanR * 0.72) / cellM));
    const coverR2 = coverCells * coverCells;
    for (let dz = -coverCells; dz <= coverCells; dz++) {
      const cz = pk.iz + dz;
      if (cz < 0 || cz >= maskN) continue;
      for (let dx = -coverCells; dx <= coverCells; dx++) {
        if (dx * dx + dz * dz > coverR2) continue;
        const cx = pk.ix + dx;
        if (cx >= 0 && cx < maskN) covered[cz * maskN + cx] = 1;
      }
    }

    const gy = sampleMntY(wx, wz);
    items.push({
      kind: 'tree',
      depth: depthOf(wx, wz),
      x: wx,
      y: gy,
      z: wz,
      h: pk.h, // True 1:1 LiDAR canopy height in meters!
      species,
      crownR8,
      meanR,
      seed: hash(wx * 1.7, wz * 2.3),
    });
    treeCount++;
  }

  // Pass B — Complete uncovered real IGN LiDAR-HD canopy & understory (1.6 m+) strictly following BD Forêt v2 species
  // (No North-to-South row cutoff: respects exact LiDAR-HD clearings, parcels & dense stands across the full tile!)
  const hedgeStepCells = Math.max(2, Math.round(Math.max(3.2, spanM / 84) / cellM));
  const passBCands: Array<{ ix: number; iz: number; h: number }> = [];
  for (let iz = hedgeStepCells; iz < maskN - hedgeStepCells; iz += hedgeStepCells) {
    for (let ix = hedgeStepCells; ix < maskN - hedgeStepCells; ix += hedgeStepCells) {
      const idx = iz * maskN + ix;
      if (covered[idx]) continue;
      const h = chm[idx];
      if (h < 1.6) continue;
      passBCands.push({ ix, iz, h });
    }
  }
  const maxUnderstory = spanM <= 600 ? 2600 : 3000;
  const keepRatio = passBCands.length > maxUnderstory ? maxUnderstory / passBCands.length : 1.0;

  for (const cand of passBCands) {
    const wx = -halfM + (cand.ix + 0.5) * cellM;
    const wz = -halfM + (cand.iz + 0.5) * cellM;
    if (keepRatio < 1.0 && hash(wx * 3.17 + 11.3, wz * 4.73 - 7.1) > keepRatio) continue;
    const idx = cand.iz * maskN + cand.ix;
    const h = cand.h;
    const rBase = Math.max(1.5, Math.min(3.8, h * 0.62));
    const crownR8 = dirs8.map((_, d) => rBase * (0.78 + 0.42 * hash(wx + d * 3.1, wz + d * 5.7)));
    const gy = sampleMntY(wx, wz);
    const spByte = maskData[idx * 4 + 2];
    const groveN =
      Math.sin(wx * 0.038 + 0.7) * Math.cos(wz * 0.034 - 0.5) +
      (hash(Math.floor(wx / 18), Math.floor(wz / 18)) - 0.5) * 0.85;
    const isDenseCity = vectors.buildings.length >= 135 && spanM <= 320;
    const sp: TreeSpecies =
      h < 3.0
        ? 'haie'
        : spByte > 200
          ? groveN > 0.0
            ? 'pin_maritime'
            : 'feuillus'
          : spByte > 130
            ? 'feuillus'
            : spByte > 40
              ? 'pin_maritime'
              : h > 5.2 && !isDenseCity && groveN > 0.08
                ? 'pin_maritime'
                : h >= 3.6
                  ? 'feuillus'
                  : 'haie';

    items.push({
      kind: 'tree',
      depth: depthOf(wx, wz),
      x: wx,
      y: gy,
      z: wz,
      h,
      species: sp,
      crownR8,
      meanR: rBase,
      seed: hash(wx * 2.1, wz * 1.3),
    });
    treeCount++;
  }

  // Add all BD TOPO + BDNB buildings at TRUE 1:1 architectural heights,
  // cleaning nested/duplicate IGN sub-polygons so NO mini-house EVER sits absurdly on a large roof!
  type BldgDraft = Extract<DrawItem, { kind: 'bldg' }> & {
    area: number;
    minD: number;
    maxD: number;
    minSX: number;
    maxSX: number;
    parentIdx: number;
    skip: boolean;
  };
  const bldgDrafts: BldgDraft[] = [];

  for (const b of vectors.buildings) {
    const nPts = b.ring.length - 1;
    if (nPts < 3) continue;
    const ccwRing = normalizeCcwRing(b.ring.slice(0, nPts));
    let cx = 0;
    let cz = 0;
    let minD = Infinity;
    let maxD = -Infinity;
    let minSX = Infinity;
    let maxSX = -Infinity;
    for (let i = 0; i < nPts; i++) {
      const x = ccwRing[i][0];
      const z = ccwRing[i][1];
      cx += x;
      cz += z;
      const d = depthOf(x, z);
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
      const sx = (x * rx + z * rz) * scale + centerPx;
      if (sx < minSX) minSX = sx;
      if (sx > maxSX) maxSX = sx;
    }
    cx /= nPts;
    cz /= nPts;
    const area = polygonArea(ccwRing);
    if (area < 4.0) continue;

    const mnt = sampleGrid(dsm.mnt, dsm.size, spanM, cx, cz);
    const mns = sampleGrid(dsm.mns, dsm.size, spanM, cx, cz);
    const baseY = Math.max(0, mnt - dsm.minMnt) * reliefScale;
    const lidarH = Math.max(0, mns - mnt);
    const wallH = Math.max(3.0, b.heightM);
    const ridgeH =
      b.roofType === 'flat'
        ? 0.42
        : Math.max(1.6, Math.min(4.4, lidarH > b.heightM + 0.6 ? lidarH - b.heightM : 2.3));

    bldgDrafts.push({
      kind: 'bldg',
      depth: depthOf(cx, cz),
      ring: ccwRing,
      cx,
      cz,
      baseY,
      wallH,
      ridgeH,
      roofType: b.roofType,
      wallMat: b.wallMat,
      era: b.era,
      floors: b.floors,
      usage: b.usage,
      joinery: b.joinery,
      seed: hash(cx * 0.21, cz * 0.37),
      area,
      minD,
      maxD,
      minSX,
      maxSX,
      parentIdx: -1,
      skip: false,
    });
  }

  // Detect nested/embedded IGN BD TOPO sub-polygons (e.g., stairwell, lanterneau or annex inside/embedded in a large hall roof)
  for (let i = 0; i < bldgDrafts.length; i++) {
    const a = bldgDrafts[i];
    for (let j = 0; j < bldgDrafts.length; j++) {
      if (i === j) continue;
      const b = bldgDrafts[j];
      if (b.area < a.area * 2.0) continue;
      if (a.maxSX < b.minSX - 2 || b.maxSX < a.minSX - 2) continue;
      let insideCount = pointInRing(a.cx, a.cz, b.ring) ? 2 : 0;
      for (let k = 0; k < a.ring.length; k++) {
        if (pointInRing(a.ring[k][0], a.ring[k][1], b.ring)) insideCount++;
      }
      if (insideCount >= Math.max(2, Math.ceil(a.ring.length * 0.5))) {
        if (a.wallH <= b.wallH + 1.2) {
          // Embedded lower/equal duplicate sub-part -> discard cleanly!
          a.skip = true;
        } else {
          // Legitimate taller rooftop volume (lanterneau / technical penthouse) -> seat cleanly on flat roof, NO orange house!
          a.parentIdx = j;
          a.roofType = 'flat';
          a.baseY = b.baseY + b.wallH;
          a.wallH = Math.max(1.8, Math.min(4.2, a.wallH - b.wallH));
          a.ridgeH = 0.32;
          a.floors = 1;
          a.depth = b.depth - 0.08;
        }
        break;
      }
    }
  }

  // Resolve exact Painter's depth for buildings whose 2D footprints overlap in screen space
  // (prevents small rear annexes from drawing over large flat civic halls!)
  const activeBldgs = bldgDrafts.filter((b) => !b.skip);
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < activeBldgs.length; i++) {
      const a = activeBldgs[i];
      for (let j = i + 1; j < activeBldgs.length; j++) {
        const b = activeBldgs[j];
        if (a.maxSX < b.minSX - 2 || b.maxSX < a.minSX - 2) continue;
        // Skip penthouse pairs (already locked to parent.depth - 0.08)
        if (a.parentIdx >= 0 || b.parentIdx >= 0) continue;
        // If A's entire footprint is strictly behind B's front-most corner, ensure A draws BEFORE B (A.depth > B.depth)
        const aBehindB = a.minD > b.minD + 1.2 && a.maxD > b.maxD + 1.2;
        const bBehindA = b.minD > a.minD + 1.2 && b.maxD > a.maxD + 1.2;
        if (aBehindB && a.depth <= b.depth) {
          a.depth = b.depth + 0.15;
        } else if (bBehindA && b.depth <= a.depth) {
          b.depth = a.depth + 0.15;
        }
      }
    }
  }

  for (const b of activeBldgs) {
    items.push(b);
  }

  // 7. REAL 3D EXTRUDED WALLS & FENCES (IGN BD TOPO construction_lineaire + Built Cadastre Garden Enclosures!)
  const isBlockedForWall = (wx: number, wz: number, allowHighChm: boolean): boolean => {
    const [mx, my] = toM(wx, wz);
    const ix = Math.round(mx);
    const iy = Math.round(my);
    if (ix < 1 || ix >= maskN - 1 || iy < 1 || iy >= maskN - 1) return true;
    const idx = iy * maskN + ix;
    const mi = idx * 4;
    // Excluded by road, sidewalk, building footprint (+buffer) or water
    if (maskData[mi] > 40 || maskData[mi + 1] > 40) return true;
    // Skip parcel fence where a dense living LiDAR hedge/tree already stands
    if (!allowHighChm && chm[idx] > 2.3) return true;
    return false;
  };

  const pushWallPolyline = (
    pts: Array<[number, number]>,
    wallKind: 'mur' | 'cloture' | 'soutenement',
    heightM: number,
    seed: number,
    clipByMask: boolean,
  ) => {
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, az] = pts[i];
      const [bx, bz] = pts[i + 1];
      const segLen = Math.hypot(bx - ax, bz - az);
      if (segLen < 1.2) continue;
      const subN = Math.max(1, Math.min(8, Math.ceil(segLen / 5.5)));
      for (let s = 0; s < subN; s++) {
        const t0 = s / subN;
        const t1 = (s + 1) / subN;
        const x0 = ax + (bx - ax) * t0;
        const z0 = az + (bz - az) * t0;
        const x1 = ax + (bx - ax) * t1;
        const z1 = az + (bz - az) * t1;
        const mx = (x0 + x1) * 0.5;
        const mz = (z0 + z1) * 0.5;
        if (clipByMask && (isBlockedForWall(mx, mz, false) || isBlockedForWall(x0, z0, false) || isBlockedForWall(x1, z1, false))) {
          continue;
        }
        items.push({
          kind: 'wall',
          depth: depthOf(mx, mz),
          x0,
          z0,
          x1,
          z1,
          y0: sampleMntY(x0, z0),
          y1: sampleMntY(x1, z1),
          heightM,
          wallKind,
          seed,
        });
      }
    }
  };

  // 7a. Official IGN BD TOPO v3 surveyed walls, retaining walls & fences
  if (vectors.walls && vectors.walls.length > 0) {
    for (const w of vectors.walls) {
      if (w.points.length < 2) continue;
      pushWallPolyline(w.points, w.kind, w.heightM, hash(w.points[0][0] * 0.31, w.points[0][1] * 0.19), false);
    }
  }

  // 7b. Built French residential parcel garden walls (murets) & timber fences (clôtures) along Cadastre limits
  if (vectors.parcels && vectors.parcels.length > 0 && spanM <= 600) {
    const bCentersWall = activeBldgs.map((b) => [b.cx, b.cz] as [number, number]);
    const seenEdgeKeys = new Set<string>();
    const edgeKey = (x0: number, z0: number, x1: number, z1: number) => {
      const a = `${Math.round(x0 * 0.5)},${Math.round(z0 * 0.5)}`;
      const b = `${Math.round(x1 * 0.5)},${Math.round(z1 * 0.5)}`;
      return a < b ? `${a}|${b}` : `${b}|${a}`;
    };

    for (const p of vectors.parcels) {
      if (p.ring.length < 4) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [x, z] of p.ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const areaApprox = (maxX - minX) * (maxZ - minZ);
      if (areaApprox < 90 || areaApprox > 3400) continue;

      let hasBldg = false;
      for (let k = 0; k < bCentersWall.length; k++) {
        const [bx, bz] = bCentersWall[k];
        if (bx >= minX && bx <= maxX && bz >= minZ && bz <= maxZ) {
          hasBldg = true;
          break;
        }
      }
      if (!hasBldg) continue;

      const pSeed = hash((minX + maxX) * 0.19, (minZ + maxZ) * 0.27);
      const wallKind: 'mur' | 'cloture' = pSeed > 0.38 ? 'mur' : 'cloture';
      const heightM = wallKind === 'mur' ? 1.35 + (pSeed * 0.35) : 1.45;

      for (let i = 0; i < p.ring.length - 1; i++) {
        const pA = p.ring[i];
        const pB = p.ring[i + 1];
        const key = edgeKey(pA[0], pA[1], pB[0], pB[1]);
        if (seenEdgeKeys.has(key)) continue;
        seenEdgeKeys.add(key);
        pushWallPolyline([pA, pB], wallKind, heightM, pSeed, true);
      }
    }
  }

  // Painter's back-to-front sort (larger depth = farther from camera = drawn first!)
  items.sort((a, b) => b.depth - a.depth);

  // Curated BDNB-aware Villes Vivantes / Bordeaux Ligne Claire architectural palettes
  const stoneTones = ['#f5e8cf', '#f0dfc0', '#f7ecd6', '#ebd7b5'];
  const brickTones = ['#edd2b8', '#e5c6a8', '#f2dac2'];
  const woodTones = ['#cfa982', '#c39c75', '#d6b28d'];
  const renderTones = ['#f4ece0', '#eee4d6', '#e8ddd0', '#f7f1e6'];
  const roofTerraTones = ['#d96c40', '#cf5f36', '#e07a4e', '#c75933', '#d4744c', '#be6342', '#cc7b58'];
  const roofSlateTones = ['#5b687a', '#657386', '#515e70'];
  const shutterPalette = ['#687d65', '#5e7388', '#a88154', '#7a6c5e', '#4d6574'];

  // Helper: Fine Architectural Diorama Botanical Canopy (Age-Differentiated Pin Maritime & Feuillus — ZERO smooth plastic balls!)
  const drawBotanicalTree = (it: Extract<DrawItem, { kind: 'tree' }>) => {
    const [bx, by] = proj(it.x, it.y, it.z);
    const [tx, ty] = proj(it.x, it.y + it.h, it.z);
    const hPx = Math.max(3, by - ty);
    const meanRPx = Math.max(2.4, it.meanR * scale);

    type CanopyTuft = {
      x: number;
      y: number;
      rx: number;
      ry: number;
      col: string;
      hByte: number;
      aoByte: number;
      zOrd: number;
      style: 'pine_needle' | 'leaf_scallop';
      seed: number;
      boughCx: number;
      boughCy: number;
      boughR: number;
      isSunlitTop: boolean;
      twigUnder?: { x0: number; y0: number; x1: number; y1: number; w: number; col: string };
    };

    const traceTuftPath = (ctx: CanvasRenderingContext2D, t: CanopyTuft) => {
      ctx.beginPath();
      if (t.style === 'pine_needle') {
        // Feathery irregular radiating maritime-pine needle spray (NOT a regular gear or flat oval!)
        const pts = 18;
        for (let s = 0; s < pts; s++) {
          const a = (s / pts) * Math.PI * 2 + t.seed;
          const nJ = hash(t.seed * 7.1 + s, Math.floor(t.x));
          const mul = s % 2 === 0 ? 1.04 + nJ * 0.16 : 0.78 + nJ * 0.12;
          const pxS = t.x + Math.cos(a) * t.rx * mul;
          const pyS = t.y + Math.sin(a) * t.ry * mul;
          if (s === 0) ctx.moveTo(pxS, pyS);
          else ctx.lineTo(pxS, pyS);
        }
        ctx.closePath();
      } else {
        // Organic scalloped broadleaf cluster (fine architectural miniature flocking silhouette!)
        const lobes = 12;
        for (let s = 0; s < lobes; s++) {
          const a = (s / lobes) * Math.PI * 2 + t.seed;
          const nJ = hash(t.seed * 5.3 + s * 1.7, Math.floor(t.y));
          const mul = s % 2 === 0 ? 0.96 + nJ * 0.16 : 0.80 + nJ * 0.12;
          const pxS = t.x + Math.cos(a) * t.rx * mul;
          const pyS = t.y + Math.sin(a) * t.ry * mul;
          if (s === 0) ctx.moveTo(pxS, pyS);
          else ctx.lineTo(pxS, pyS);
        }
        ctx.closePath();
      }
    };

    const paintDioramaCanopy = (
      tufts: CanopyTuft[],
      crownCx: number,
      crownCy: number,
      crownRadPx: number,
      leafHiCol: string,
      fineDabCol: string,
    ) => {
      tufts.sort((a, b) => a.zOrd - b.zOrd);

      // 1) ALBEDO: Layered micro-tuft clusters + occasional glimpsed inner twigs + fine sunlit foliage stippling
      for (const t of tufts) {
        if (t.twigUnder && !isPlan) {
          aCtx.strokeStyle = t.twigUnder.col;
          aCtx.lineWidth = t.twigUnder.w;
          aCtx.beginPath();
          aCtx.moveTo(t.twigUnder.x0, t.twigUnder.y0);
          aCtx.lineTo(t.twigUnder.x1, t.twigUnder.y1);
          aCtx.stroke();
        }
        traceTuftPath(aCtx, t);
        aCtx.fillStyle = t.col;
        aCtx.fill();

        // Crisp fine sunlit leaf/needle highlights on upper-left crest of sunlit tufts
        if (t.isSunlitTop && t.rx >= 2.2) {
          aCtx.fillStyle = leafHiCol;
          aCtx.beginPath();
          aCtx.ellipse(t.x - t.rx * 0.24, t.y - t.ry * 0.24, t.rx * 0.46, t.ry * 0.36, -0.32, 0, Math.PI * 2);
          aCtx.fill();

          if (t.rx >= 3.4) {
            aCtx.fillStyle = fineDabCol;
            for (let k = 0; k < 3; k++) {
              const ka = t.seed * 3.1 + k * 1.45 - 2.4;
              const dxD = Math.cos(ka) * t.rx * (0.28 + 0.18 * (k % 2));
              const dyD = Math.sin(ka) * t.ry * 0.30 - t.ry * 0.16;
              aCtx.beginPath();
              aCtx.ellipse(t.x + dxD, t.y + dyD, Math.max(0.85, t.rx * 0.18), Math.max(0.7, t.ry * 0.16), ka * 0.5, 0, Math.PI * 2);
              aCtx.fill();
            }
          }
        }
      }

      // 2) NORMAL PASS: Blended per-bough + global sculptural dome normal (gives crisp 3D volume to EACH sub-crown!)
      for (const t of tufts) {
        const nCx = t.boughCx * 0.62 + crownCx * 0.38;
        const nCy = t.boughCy * 0.62 + crownCy * 0.38;
        const nRad = Math.max(2.2, t.boughR * 0.72 + crownRadPx * 0.28);
        const gNorm = nCtx.createRadialGradient(
          nCx - nRad * 0.34,
          nCy - nRad * 0.36,
          Math.max(0.8, nRad * 0.08),
          nCx + nRad * 0.18,
          nCy + nRad * 0.20,
          Math.max(2.6, nRad * 1.32),
        );
        gNorm.addColorStop(0.0, 'rgb(156,252,130)');
        gNorm.addColorStop(0.52, 'rgb(126,226,144)');
        gNorm.addColorStop(1.0, 'rgb(94,186,164)');
        nCtx.fillStyle = gNorm;
        traceTuftPath(nCtx, t);
        nCtx.fill();
      }

      // 3) HEIGHT / INTERNAL-CREVICE-AO / SURFACE-MASK PASS
      for (const t of tufts) {
        traceTuftPath(hCtx, t);
        hCtx.fillStyle = `rgb(${t.hByte},${t.aoByte},255)`;
        hCtx.fill();
      }
    };

    // Helper: Expand one structural bough into a fine organic bouquet of 4-7 sculpted micro-tufts!
    const pushBoughBouquet = (
      out: CanopyTuft[],
      wx: number,
      wy: number,
      wz: number,
      boughRxPx: number,
      boughAspect: number,
      style: 'pine_needle' | 'leaf_scallop',
      palette: { hi: string; mid: string; shade: string; deep: string },
      crownCx: number,
      crownCy: number,
      crownRadPx: number,
      tuftCount: number,
      seedBase: number,
      heightBoostBias: number,
      twigUnder?: CanopyTuft['twigUnder'],
    ) => {
      const [bcx, bcy] = proj(wx, wy, wz);
      const bDepth = depthOf(wx, wz);
      const localGroundY = clipPadM > 0 ? sampleMntY(wx, wz) : 0;
      const shadowWy = clipPadM > 0 ? wy - localGroundY * (1 - shadowTerrainMul) : wy;
      const baseHByte = Math.max(6, Math.min(255, Math.round((shadowWy / maxElevSpan) * 255)));

      // Shadowed underside bed tuft (gives real depth & dark internal foliage pockets!)
      out.push({
        x: bcx + boughRxPx * 0.14,
        y: bcy + boughRxPx * boughAspect * 0.24,
        rx: boughRxPx * 0.72,
        ry: boughRxPx * boughAspect * 0.68,
        col: palette.deep,
        hByte: Math.max(6, baseHByte - 2),
        aoByte: 192,
        zOrd: wy * 30 - bDepth - 12,
        style,
        seed: seedBase + 0.17,
        boughCx: bcx,
        boughCy: bcy,
        boughR: boughRxPx,
        isSunlitTop: false,
        twigUnder,
      });

      for (let k = 0; k < tuftCount; k++) {
        const ka = (k / tuftCount) * Math.PI * 2 + seedBase * 2.3;
        const n1 = hash(seedBase * 13.7 + k, Math.floor(wx));
        const n2 = hash(seedBase * 19.3 + k, Math.floor(wz));
        const offFrac = k === tuftCount - 1 ? 0.16 : 0.34 + n1 * 0.36;
        const txP = bcx + Math.cos(ka) * boughRxPx * offFrac;
        const tyP = bcy + Math.sin(ka) * boughRxPx * boughAspect * offFrac - (k === tuftCount - 1 ? boughRxPx * boughAspect * 0.18 : 0);
        const subRx = Math.max(1.8, boughRxPx * (0.42 + n2 * 0.24));
        const subRy = subRx * boughAspect * (0.90 + n1 * 0.18);

        const globalSun = (-(txP - crownCx) * 0.56 - (tyP - crownCy) * 0.80) / Math.max(4, crownRadPx);
        const localSun = (-(txP - bcx) * 0.50 - (tyP - bcy) * 0.78) / Math.max(2.5, boughRxPx);
        const sunScore = globalSun * 0.58 + localSun * 0.42 + heightBoostBias;

        const col =
          sunScore > 0.36
            ? palette.hi
            : sunScore > 0.04
              ? palette.mid
              : sunScore > -0.30
                ? palette.shade
                : palette.deep;

        const aoByte = Math.max(185, Math.min(248, Math.round(218 + sunScore * 28)));
        const hByte = Math.max(6, Math.min(255, Math.round(((shadowWy + Math.max(0, sunScore) * 0.8) / maxElevSpan) * 255)));

        out.push({
          x: txP,
          y: tyP,
          rx: subRx,
          ry: subRy,
          col,
          hByte,
          aoByte,
          zOrd: wy * 30 - bDepth + (tyP - bcy) * 0.12 + (k === tuftCount - 1 ? 6 : 0),
          style,
          seed: seedBase + k * 3.7,
          boughCx: bcx,
          boughCy: bcy,
          boughR: boughRxPx,
          isSunlitTop: sunScore > 0.34,
        });
      }
    };

    // Subtle soft ground contact shadow under real LiDAR crown
    const shadowScale = it.species === 'pin_maritime' && it.h < 7.8 ? 0.62 : 0.78;
    aCtx.fillStyle = 'rgba(24, 40, 20, 0.20)';
    aCtx.beginPath();
    for (let d = 0; d < 8; d++) {
      const [dx, dz] = dirs8[d];
      const [gx, gy] = proj(it.x + dx * it.crownR8[d] * shadowScale, it.y, it.z + dz * it.crownR8[d] * shadowScale);
      if (d === 0) aCtx.moveTo(gx, gy);
      else aCtx.lineTo(gx, gy);
    }
    aCtx.closePath();
    aCtx.fill();

    if (it.species === 'pin_maritime') {
      // =========================================================================
      // PIN MARITIME (Pinus pinaster) — 3 MORPHOLOGIES DISTINCTES SELON L'ÂGE !
      // 1) Jeune / Gaulis (< 7.8 m) : port conique élancé à verticilles bas + flèche
      // 2) Moyen / Perchis (7.8–13.5 m) : port ovoïde irrégulier, fût dégagé à mi-hauteur
      // 3) Adulte / Vieux pin (>= 13.5 m) : haut fût nu sinueux + charpentières + parasol tabulaire
      // =========================================================================
      const pineTufts: CanopyTuft[] = [];

      if (it.h < 7.8) {
        // STAGE 1 — JEUNE PIN MARITIME (port conique / pyramidal élancé!)
        const youngPalette = { hi: '#649252', mid: '#477442', shade: '#2c5233', deep: '#1b3724' };
        if (!isPlan && hPx > 4) {
          const trunkW = Math.max(0.95, Math.min(2.2, scale * 0.20));
          const [sx, sy] = proj(it.x, it.y + it.h * 0.32, it.z);
          aCtx.strokeStyle = '#6f452d';
          aCtx.lineWidth = trunkW;
          aCtx.beginPath();
          aCtx.moveTo(bx, by);
          aCtx.lineTo(sx, sy);
          aCtx.stroke();
        }

        const [ccx, ccy] = proj(it.x, it.y + it.h * 0.56, it.z);
        const coneR = Math.min(meanRPx * 0.78, hPx * 0.42);
        const whorls = [
          { yFrac: 0.28, rFrac: 0.74, count: 6, bias: -0.30 },
          { yFrac: 0.48, rFrac: 0.56, count: 5, bias: -0.10 },
          { yFrac: 0.67, rFrac: 0.38, count: 5, bias: 0.14 },
          { yFrac: 0.83, rFrac: 0.22, count: 4, bias: 0.32 },
        ];
        for (let wi = 0; wi < whorls.length; wi++) {
          const wh = whorls[wi];
          const wy = it.y + it.h * wh.yFrac;
          for (let b = 0; b < wh.count; b++) {
            const ang = (b / wh.count) * Math.PI * 2 + it.seed * 6.28 + wi * 0.62;
            const dIdx = Math.floor((((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 4)) % 8;
            const rLim = Math.min(it.crownR8[dIdx], it.h * 0.34);
            const wxL = it.x + Math.cos(ang) * rLim * wh.rFrac;
            const wzL = it.z + Math.sin(ang) * rLim * wh.rFrac;
            const bRx = Math.max(2.0, (rLim * scale * (0.40 - wi * 0.05)));
            pushBoughBouquet(
              pineTufts,
              wxL,
              wy,
              wzL,
              bRx,
              0.62,
              'pine_needle',
              youngPalette,
              ccx,
              ccy,
              coneR,
              4,
              it.seed * 13 + wi * 7 + b,
              wh.bias,
            );
          }
        }
        // Pointed apical leader spire (flèche conique du jeune pin!)
        const spireHByte = encodeShadowHByte(it.y, it.h, 8);
        pineTufts.push({
          x: tx,
          y: ty + Math.max(1.2, coneR * 0.14),
          rx: Math.max(1.7, coneR * 0.24),
          ry: Math.max(2.4, coneR * 0.34),
          col: youngPalette.hi,
          hByte: spireHByte,
          aoByte: 246,
          zOrd: (it.y + it.h) * 30 + 50,
          style: 'pine_needle',
          seed: it.seed * 29,
          boughCx: tx,
          boughCy: ty,
          boughR: Math.max(2.4, coneR * 0.35),
          isSunlitTop: true,
        });
        paintDioramaCanopy(pineTufts, ccx, ccy, coneR, 'rgba(146, 186, 110, 0.42)', 'rgba(182, 214, 134, 0.36)');
      } else if (it.h < 13.5) {
        // STAGE 2 — PIN MARITIME MOYEN / PERCHIS (port ovoïde / ogival irrégulier, fût dégagé sur 48%)
        const midPalette = { hi: '#568150', mid: '#3b6440', shade: '#274931', deep: '#193223' };
        const bendX = (it.seed - 0.5) * 0.42;
        const bendZ = (hash(it.seed, 9.1) - 0.5) * 0.28;
        const splitY = it.y + it.h * 0.48;
        const [sx, sy] = proj(it.x + bendX, splitY, it.z + bendZ);

        if (!isPlan && hPx > 5) {
          const trunkW = Math.max(1.2, Math.min(3.4, scale * (0.24 + it.h * 0.011)));
          aCtx.strokeStyle = '#7c4a2e';
          aCtx.lineWidth = trunkW;
          aCtx.beginPath();
          aCtx.moveTo(bx, by);
          aCtx.quadraticCurveTo((bx + sx) * 0.5 + bendX * scale * 0.3, (by + sy) * 0.5, sx, sy);
          aCtx.stroke();

          aCtx.strokeStyle = '#472617';
          aCtx.lineWidth = Math.max(0.55, trunkW * 0.34);
          aCtx.beginPath();
          aCtx.moveTo(bx + trunkW * 0.24, by);
          aCtx.lineTo(sx + trunkW * 0.18, sy);
          aCtx.stroke();
        }

        const [ccx, ccy] = proj(it.x + bendX, it.y + it.h * 0.72, it.z + bendZ);
        const tiers = [
          { yFrac: 0.54, rFrac: 0.62, count: 5, aspect: 0.58, bias: -0.24 },
          { yFrac: 0.72, rFrac: 0.70, count: 6, aspect: 0.56, bias: 0.04 },
          { yFrac: 0.88, rFrac: 0.44, count: 5, aspect: 0.58, bias: 0.28 },
        ];
        for (let ti = 0; ti < tiers.length; ti++) {
          const tr = tiers[ti];
          const wy = it.y + it.h * tr.yFrac;
          for (let b = 0; b < tr.count; b++) {
            const ang = (b / tr.count) * Math.PI * 2 + it.seed * 5.7 + ti * 0.78;
            const dIdx = Math.floor((((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 4)) % 8;
            const rM = it.crownR8[dIdx] * (0.82 + 0.28 * hash(it.seed + b, ti));
            const wxL = it.x + bendX + Math.cos(ang) * rM * tr.rFrac;
            const wzL = it.z + bendZ + Math.sin(ang) * rM * tr.rFrac;
            const bRx = Math.max(2.4, rM * scale * 0.42);
            const [pxB, pyB] = proj(wxL, wy, wzL);
            const twig =
              ti <= 1
                ? { x0: sx, y0: sy, x1: pxB, y1: pyB + bRx * 0.15, w: Math.max(0.6, scale * 0.11), col: '#5a3521' }
                : undefined;
            pushBoughBouquet(
              pineTufts,
              wxL,
              wy,
              wzL,
              bRx,
              tr.aspect,
              'pine_needle',
              midPalette,
              ccx,
              ccy,
              meanRPx * 0.95,
              5,
              it.seed * 17 + ti * 11 + b,
              tr.bias,
              twig,
            );
          }
        }
        // Softly rounded irregular crown cap
        pushBoughBouquet(
          pineTufts,
          it.x + bendX,
          it.y + it.h * 0.96,
          it.z + bendZ,
          Math.max(2.6, meanRPx * 0.42),
          0.56,
          'pine_needle',
          midPalette,
          ccx,
          ccy,
          meanRPx * 0.95,
          4,
          it.seed * 31,
          0.40,
        );
        paintDioramaCanopy(pineTufts, ccx, ccy, meanRPx * 0.98, 'rgba(130, 170, 108, 0.40)', 'rgba(162, 198, 126, 0.32)');
      } else {
        // STAGE 3 — PIN MARITIME ADULTE / VIEUX PIN (>= 13.5 m) :
        // Haut fût nu élancé et légèrement sinueux + charpentières fourchues + parasol tabulaire en plateaux d'aiguilles !
        const adultPalette = { hi: '#5a8352', mid: '#3f6743', shade: '#2a4d34', deep: '#183123' };
        const leanAng = it.seed * Math.PI * 2;
        const leanDist = 0.55 + hash(it.seed, 4.2) * 0.85;
        const bendX = Math.cos(leanAng) * leanDist;
        const bendZ = Math.sin(leanAng) * leanDist * 0.65;
        const splitY = it.y + it.h * 0.68;
        const [sx, sy] = proj(it.x + bendX, splitY, it.z + bendZ);
        const [midTx, midTy] = proj(it.x + bendX * 0.68, it.y + it.h * 0.36, it.z + bendZ * 0.45);

        if (!isPlan && hPx > 5) {
          const trunkW = Math.max(1.5, Math.min(4.8, scale * (0.28 + it.h * 0.014)));
          // Warm scaly cinnamon-red bark (sunlit edge)
          aCtx.strokeStyle = '#8b5333';
          aCtx.lineWidth = trunkW;
          aCtx.lineCap = 'round';
          aCtx.beginPath();
          aCtx.moveTo(bx, by);
          aCtx.quadraticCurveTo(midTx, midTy, sx, sy);
          aCtx.stroke();

          // Deep purplish-umber bark shadow side
          aCtx.strokeStyle = '#432215';
          aCtx.lineWidth = Math.max(0.65, trunkW * 0.38);
          aCtx.beginPath();
          aCtx.moveTo(bx + trunkW * 0.26, by);
          aCtx.quadraticCurveTo(midTx + trunkW * 0.24, midTy, sx + trunkW * 0.20, sy);
          aCtx.stroke();
        }

        const [ccx, ccy] = proj(it.x + bendX, it.y + it.h * 0.88, it.z + bendZ);
        const nPlates = 7;
        for (let b = 0; b < nPlates; b++) {
          const ang = (b / nPlates) * Math.PI * 2 + it.seed * 6.28;
          const dIdx = Math.floor((((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 4)) % 8;
          const rM = it.crownR8[dIdx] * (0.86 + 0.24 * hash(it.seed + b, 3.1));
          const plateY = it.y + it.h * (0.80 + (b % 3) * 0.055);
          const wxL = it.x + bendX + Math.cos(ang) * rM * 0.64;
          const wzL = it.z + bendZ + Math.sin(ang) * rM * 0.64;
          const [pxB, pyB] = proj(wxL, plateY, wzL);
          const bRx = Math.max(2.8, rM * scale * 0.45);
          const limbTwig = {
            x0: sx,
            y0: sy,
            x1: pxB,
            y1: pyB + bRx * 0.10,
            w: Math.max(0.75, Math.min(2.2, scale * 0.14)),
            col: '#5b3622',
          };
          // Distinct flat tabular horizontal needle-plate (ry/rx = 0.40!)
          pushBoughBouquet(
            pineTufts,
            wxL,
            plateY,
            wzL,
            bRx,
            0.40,
            'pine_needle',
            adultPalette,
            ccx,
            ccy,
            meanRPx * 1.08,
            5,
            it.seed * 23 + b * 4.1,
            (b % 3) * 0.14 - 0.12,
            limbTwig,
          );
        }

        // Upper central parasol crown plates (flat-topped airy pine crest!)
        for (let c = 0; c < 3; c++) {
          const ca = c * 2.1 + it.seed * 5.0;
          const wxC = it.x + bendX + Math.cos(ca) * it.meanR * 0.24;
          const wzC = it.z + bendZ + Math.sin(ca) * it.meanR * 0.24;
          pushBoughBouquet(
            pineTufts,
            wxC,
            it.y + it.h * (0.93 + c * 0.025),
            wzC,
            Math.max(2.8, meanRPx * 0.44),
            0.38,
            'pine_needle',
            adultPalette,
            ccx,
            ccy,
            meanRPx * 1.08,
            5,
            it.seed * 41 + c * 7,
            0.34,
          );
        }
        paintDioramaCanopy(pineTufts, ccx, ccy, meanRPx * 1.12, 'rgba(130, 168, 108, 0.40)', 'rgba(164, 196, 128, 0.34)');
      }
    } else if (it.species === 'feuillus') {
      // =========================================================================
      // FEUILLUS (Chêne pédonculé / Tauzin / Aulne / Platane) — 3 MORPHOLOGIES SELON L'ÂGE !
      // 1) Jeune / Baliveau (< 8.5 m) : port ovoïde élancé vertical, feuillage léger
      // 2) Mature (8.5–14.5 m) : couronne étalée en 6 bouquets charpentiers + creux d'ombre
      // 3) Vieux chêne remarquable (>= 14.5 m) : tronc noueux + grand dôme tourmenté multi-étages
      // =========================================================================
      const oakPalettes = [
        { hi: '#82ae45', mid: '#5f8e34', shade: '#3c6728', deep: '#22421d' },
        { hi: '#76a446', mid: '#528235', shade: '#345e28', deep: '#1e3c1d' },
        { hi: '#8bb24a', mid: '#689336', shade: '#456d2a', deep: '#28471f' },
      ];
      const pal = oakPalettes[Math.floor(it.seed * oakPalettes.length) % oakPalettes.length];
      const oakTufts: CanopyTuft[] = [];

      if (it.h < 8.5) {
        // STAGE 1 — JEUNE FEUILLU / BALIVEAU (port élancé ovoïde vertical, plus haut que large!)
        if (!isPlan && hPx > 4) {
          const trunkW = Math.max(0.9, Math.min(2.2, scale * 0.22));
          const [sx, sy] = proj(it.x, it.y + it.h * 0.34, it.z);
          aCtx.strokeStyle = '#605245';
          aCtx.lineWidth = trunkW;
          aCtx.beginPath();
          aCtx.moveTo(bx, by);
          aCtx.lineTo(sx, sy);
          aCtx.stroke();
        }
        const [ccx, ccy] = proj(it.x, it.y + it.h * 0.62, it.z);
        const slimR = Math.min(meanRPx * 0.82, hPx * 0.46);
        const tiers = [
          { yFrac: 0.44, rFrac: 0.46, count: 4, bias: -0.22 },
          { yFrac: 0.66, rFrac: 0.50, count: 5, bias: 0.06 },
          { yFrac: 0.86, rFrac: 0.30, count: 4, bias: 0.32 },
        ];
        for (let ti = 0; ti < tiers.length; ti++) {
          const tr = tiers[ti];
          const wy = it.y + it.h * tr.yFrac;
          for (let b = 0; b < tr.count; b++) {
            const ang = (b / tr.count) * Math.PI * 2 + it.seed * 6.0 + ti * 0.9;
            const dIdx = Math.floor((((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 4)) % 8;
            const rM = Math.min(it.crownR8[dIdx], it.h * 0.40);
            const wxL = it.x + Math.cos(ang) * rM * tr.rFrac;
            const wzL = it.z + Math.sin(ang) * rM * tr.rFrac;
            pushBoughBouquet(
              oakTufts,
              wxL,
              wy,
              wzL,
              Math.max(2.1, rM * scale * 0.42),
              0.88,
              'leaf_scallop',
              pal,
              ccx,
              ccy,
              slimR,
              4,
              it.seed * 19 + ti * 9 + b,
              tr.bias,
            );
          }
        }
        paintDioramaCanopy(oakTufts, ccx, ccy, slimR, 'rgba(176, 210, 102, 0.44)', 'rgba(208, 232, 134, 0.38)');
      } else if (it.h < 14.5) {
        // STAGE 2 — FEUILLU MATURE (couronne étalée structurée en bouquets charpentiers + creux d'ombre!)
        const [sx, sy] = proj(it.x, it.y + it.h * 0.34, it.z);
        if (!isPlan && hPx > 5) {
          const trunkW = Math.max(1.3, Math.min(3.8, scale * (0.28 + it.h * 0.012)));
          aCtx.strokeStyle = '#57483c';
          aCtx.lineWidth = trunkW;
          aCtx.beginPath();
          aCtx.moveTo(bx, by);
          aCtx.lineTo(sx, sy);
          aCtx.stroke();
        }

        const [ccx, ccy] = proj(it.x, it.y + it.h * 0.62, it.z);
        // Deep shadowed woodland core (provides organic crevice depth between separated oak boughs!)
        const coreHByte = encodeShadowHByte(it.y, it.h * 0.60, 8);
        oakTufts.push({
          x: ccx,
          y: ccy + meanRPx * 0.08,
          rx: meanRPx * 0.66,
          ry: meanRPx * 0.56,
          col: pal.deep,
          hByte: coreHByte,
          aoByte: 184,
          zOrd: (it.y + it.h * 0.35) * 30 - depthOf(it.x, it.z) - 30,
          style: 'leaf_scallop',
          seed: it.seed * 7,
          boughCx: ccx,
          boughCy: ccy,
          boughR: meanRPx,
          isSunlitTop: false,
        });

        const nLower = 6;
        for (let b = 0; b < nLower; b++) {
          const ang = (b / nLower) * Math.PI * 2 + it.seed * 6.28;
          const dIdx = Math.floor((((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 4)) % 8;
          const rM = it.crownR8[dIdx] * (0.86 + 0.24 * hash(it.seed + b, 1.3));
          const wy = it.y + it.h * (0.46 + (b % 2) * 0.14);
          const wxL = it.x + Math.cos(ang) * rM * 0.60;
          const wzL = it.z + Math.sin(ang) * rM * 0.60;
          const [pxB, pyB] = proj(wxL, wy, wzL);
          const boughTwig = {
            x0: sx,
            y0: sy,
            x1: pxB,
            y1: pyB + meanRPx * 0.12,
            w: Math.max(0.7, scale * 0.13),
            col: '#4a3c32',
          };
          pushBoughBouquet(
            oakTufts,
            wxL,
            wy,
            wzL,
            Math.max(2.6, rM * scale * 0.44),
            0.80,
            'leaf_scallop',
            pal,
            ccx,
            ccy,
            meanRPx * 1.04,
            6,
            it.seed * 21 + b * 5,
            (b % 2) * 0.12 - 0.18,
            boughTwig,
          );
        }

        // Upper sculptural sunlit crown bouquets (3 asymmetric billowing boughs!)
        for (let u = 0; u < 3; u++) {
          const ang = u * 2.09 + it.seed * 4.5;
          const wxU = it.x + Math.cos(ang) * it.meanR * 0.28;
          const wzU = it.z + Math.sin(ang) * it.meanR * 0.28;
          pushBoughBouquet(
            oakTufts,
            wxU,
            it.y + it.h * (0.78 + u * 0.05),
            wzU,
            Math.max(2.8, meanRPx * 0.44),
            0.78,
            'leaf_scallop',
            pal,
            ccx,
            ccy,
            meanRPx * 1.04,
            6,
            it.seed * 37 + u * 8,
            0.30,
          );
        }
        paintDioramaCanopy(oakTufts, ccx, ccy, meanRPx * 1.06, 'rgba(182, 214, 108, 0.44)', 'rgba(214, 236, 138, 0.36)');
      } else {
        // STAGE 3 — GRAND CHÊNE / VIEUX FEUILLU REMARQUABLE (>= 14.5 m) :
        // Tronc massif noueux + 3 étages de grands bouquets tourmentés & creux d'ombre profonds !
        const [sx, sy] = proj(it.x, it.y + it.h * 0.34, it.z);
        if (!isPlan && hPx > 5) {
          const trunkW = Math.max(1.8, Math.min(5.2, scale * (0.34 + it.h * 0.015)));
          aCtx.strokeStyle = '#4e4035';
          aCtx.lineWidth = trunkW;
          aCtx.lineCap = 'round';
          aCtx.beginPath();
          aCtx.moveTo(bx, by);
          aCtx.lineTo(sx, sy);
          aCtx.stroke();
        }

        const [ccx, ccy] = proj(it.x, it.y + it.h * 0.62, it.z);
        const coreHByte = encodeShadowHByte(it.y, it.h * 0.58, 8);
        oakTufts.push({
          x: ccx,
          y: ccy + meanRPx * 0.08,
          rx: meanRPx * 0.74,
          ry: meanRPx * 0.60,
          col: '#1b381c',
          hByte: coreHByte,
          aoByte: 178,
          zOrd: (it.y + it.h * 0.30) * 30 - depthOf(it.x, it.z) - 40,
          style: 'leaf_scallop',
          seed: it.seed * 9,
          boughCx: ccx,
          boughCy: ccy,
          boughR: meanRPx * 1.1,
          isSunlitTop: false,
        });

        const tiers = [
          { yFrac: 0.44, rFrac: 0.68, count: 7, bScale: 0.42, bias: -0.24 },
          { yFrac: 0.68, rFrac: 0.52, count: 6, bScale: 0.42, bias: 0.06 },
          { yFrac: 0.88, rFrac: 0.28, count: 4, bScale: 0.40, bias: 0.34 },
        ];
        for (let ti = 0; ti < tiers.length; ti++) {
          const tr = tiers[ti];
          const wy = it.y + it.h * tr.yFrac;
          for (let b = 0; b < tr.count; b++) {
            const ang = (b / tr.count) * Math.PI * 2 + it.seed * 6.28 + ti * 0.55;
            const dIdx = Math.floor((((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 4)) % 8;
            const rM = it.crownR8[dIdx] * (0.85 + 0.25 * hash(it.seed + b, ti));
            const wxL = it.x + Math.cos(ang) * rM * tr.rFrac;
            const wzL = it.z + Math.sin(ang) * rM * tr.rFrac;
            const [pxB, pyB] = proj(wxL, wy, wzL);
            const twig =
              ti === 0
                ? { x0: sx, y0: sy, x1: pxB, y1: pyB + meanRPx * 0.12, w: Math.max(0.85, scale * 0.16), col: '#45382e' }
                : undefined;
            pushBoughBouquet(
              oakTufts,
              wxL,
              wy,
              wzL,
              Math.max(2.8, rM * scale * tr.bScale),
              0.74,
              'leaf_scallop',
              pal,
              ccx,
              ccy,
              meanRPx * 1.12,
              6,
              it.seed * 27 + ti * 13 + b * 3,
              tr.bias,
              twig,
            );
          }
        }
        paintDioramaCanopy(oakTufts, ccx, ccy, meanRPx * 1.15, 'rgba(188, 218, 112, 0.45)', 'rgba(218, 238, 142, 0.38)');
      }
    } else {
      // =========================================================================
      // HAIE / ARBUSTE BAS (< 3.6 m LiDAR CHM) — Fine multi-stemmed botanical shrubs!
      // =========================================================================
      const shrubPalettes = [
        { hi: '#78a444', mid: '#568332', shade: '#365d26', deep: '#203c1c' },
        { hi: '#6a9644', mid: '#4a7633', shade: '#2f5427', deep: '#1c371c' },
      ];
      const sPal = shrubPalettes[Math.floor(it.seed * shrubPalettes.length) % shrubPalettes.length];
      const [ccx, ccy] = proj(it.x, it.y + it.h * 0.48, it.z);
      const shrubTufts: CanopyTuft[] = [];

      const nClusters = 4;
      for (let k = 0; k < nClusters; k++) {
        const ang = (k / nClusters) * Math.PI * 2 + it.seed * 6.28;
        const dIdx = Math.floor((((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI / 4)) % 8;
        const rM = it.crownR8[dIdx] * 0.44;
        const wxL = it.x + Math.cos(ang) * rM;
        const wzL = it.z + Math.sin(ang) * rM;
        const wy = it.y + it.h * (0.36 + (k % 2) * 0.24);
        pushBoughBouquet(
          shrubTufts,
          wxL,
          wy,
          wzL,
          Math.max(1.9, rM * scale * 0.72),
          0.74,
          'leaf_scallop',
          sPal,
          ccx,
          ccy,
          meanRPx * 0.92,
          4,
          it.seed * 15 + k * 4,
          (k % 2) * 0.16 - 0.08,
        );
      }
      paintDioramaCanopy(shrubTufts, ccx, ccy, meanRPx * 0.94, 'rgba(164, 200, 98, 0.36)', 'rgba(196, 224, 126, 0.30)');
    }
  };

  // Helper: 3D Extruded Garden Wall (Muret avec chaperon) & Timber Fence (Clôture bois / Grille)
  const drawWallSegment = (it: Extract<DrawItem, { kind: 'wall' }>) => {
    const dx = it.x1 - it.x0;
    const dz = it.z1 - it.z0;
    const lenM = Math.hypot(dx, dz);
    if (lenM < 0.8) return;
    // Choose face normal pointing toward the camera so wall lighting is physically consistent!
    let wnx = dz / lenM;
    let wnz = -dx / lenM;
    if (wnx * fx + wnz * fz > 0) {
      wnx = -wnx;
      wnz = -wnz;
    }

    const halfT = it.wallKind === 'cloture' ? 0.08 : it.wallKind === 'soutenement' ? 0.26 : 0.16;
    const ox = wnx * halfT;
    const oz = wnz * halfT;

    const b0 = proj(it.x0 + ox, it.y0, it.z0 + oz);
    const b1 = proj(it.x1 + ox, it.y1, it.z1 + oz);
    const t0 = proj(it.x0 + ox, it.y0 + it.heightM, it.z0 + oz);
    const t1 = proj(it.x1 + ox, it.y1 + it.heightM, it.z1 + oz);
    const tb0 = proj(it.x0 - ox, it.y0 + it.heightM, it.z0 - oz);
    const tb1 = proj(it.x1 - ox, it.y1 + it.heightM, it.z1 - oz);

    const wallGroundY = (it.y0 + it.y1) * 0.5;
    const baseByte = encodeShadowHByte(wallGroundY, 0, 4);
    const topByte = encodeShadowHByte(wallGroundY, it.heightM, 6);

    const traceFace = (ctx: CanvasRenderingContext2D) => {
      ctx.beginPath();
      ctx.moveTo(b0[0], b0[1]);
      ctx.lineTo(b1[0], b1[1]);
      ctx.lineTo(t1[0], t1[1]);
      ctx.lineTo(t0[0], t0[1]);
      ctx.closePath();
    };
    const traceCap = (ctx: CanvasRenderingContext2D) => {
      ctx.beginPath();
      ctx.moveTo(t0[0], t0[1]);
      ctx.lineTo(t1[0], t1[1]);
      ctx.lineTo(tb1[0], tb1[1]);
      ctx.lineTo(tb0[0], tb0[1]);
      ctx.closePath();
    };

    const faceCol =
      it.wallKind === 'cloture'
        ? '#a9845d'
        : it.wallKind === 'soutenement'
          ? '#c7bcab'
          : '#e6dbc5';
    const capCol =
      it.wallKind === 'cloture'
        ? '#856241'
        : it.wallKind === 'soutenement'
          ? '#ded4c3'
          : '#f4ede0';

    if (!isPlan) {
      traceFace(aCtx);
      aCtx.fillStyle = faceCol;
      aCtx.fill();

      // Subtle fence posts on wooden clôtures
      if (it.wallKind === 'cloture' && Math.hypot(b1[0] - b0[0], b1[1] - b0[1]) >= 8) {
        const posts = Math.max(1, Math.floor(lenM / 2.2));
        aCtx.strokeStyle = 'rgba(72, 48, 28, 0.52)';
        aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.72);
        for (let p = 0; p <= posts; p++) {
          const u = p / posts;
          const pb = proj(it.x0 + ox + dx * u, it.y0 + (it.y1 - it.y0) * u, it.z0 + oz + dz * u);
          const pt = proj(it.x0 + ox + dx * u, it.y0 + (it.y1 - it.y0) * u + it.heightM, it.z0 + oz + dz * u);
          aCtx.beginPath();
          aCtx.moveTo(pb[0], pb[1]);
          aCtx.lineTo(pt[0], pt[1]);
          aCtx.stroke();
        }
      }

      traceFace(aCtx);
      aCtx.strokeStyle = 'rgba(42, 36, 32, 0.65)';
      aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.72);
      aCtx.stroke();

      traceFace(nCtx);
      nCtx.fillStyle = encodeNormalRgb(wnx, 0.14, wnz);
      nCtx.fill();

      const wGrad = hCtx.createLinearGradient(b0[0], b0[1], t0[0], t0[1]);
      wGrad.addColorStop(0, `rgb(${baseByte},218,128)`);
      wGrad.addColorStop(1, `rgb(${topByte},232,128)`);
      traceFace(hCtx);
      hCtx.fillStyle = wGrad;
      hCtx.fill();
    }

    // Wall coping cap (chaperon / dessus de palissade)
    traceCap(aCtx);
    aCtx.fillStyle = capCol;
    aCtx.fill();
    aCtx.strokeStyle = 'rgba(42, 36, 32, 0.55)';
    aCtx.lineWidth = Math.max(0.38, INK_HAIR * 0.62);
    aCtx.stroke();

    traceCap(nCtx);
    nCtx.fillStyle = 'rgb(128,255,128)';
    nCtx.fill();

    traceCap(hCtx);
    hCtx.fillStyle = `rgb(${topByte},238,0)`;
    hCtx.fill();
  };

  // Helper: BDNB-enriched architectural 2.5D Villes Vivantes / Bordeaux Ligne Claire building!
  const drawArchitecturalBuilding = (it: Extract<DrawItem, { kind: 'bldg' }>) => {
    const n = it.ring.length;
    const obb = computePrincipalAxis(it.ring);
    const eaveY = it.baseY + it.wallH;
    const isFlatRoof = it.roofType === 'flat' || n > 12;
    const parapetH = isFlatRoof ? (obb.lenU > 16 ? 0.80 : 0.58) : 0;
    const wallTopY = eaveY + parapetH;
    const apexY = eaveY + it.ridgeH;
    const baseByte = encodeShadowHByte(it.baseY, 0, 4);
    const eaveByte = encodeShadowHByte(it.baseY, it.wallH, 6);
    const wallTopByte = encodeShadowHByte(it.baseY, it.wallH + parapetH, 6);
    const apexByte = encodeShadowHByte(it.baseY, it.wallH + it.ridgeH, 8);

    const botPts = it.ring.map(([x, z]) => proj(x, it.baseY, z));
    const topPts = it.ring.map(([x, z]) => proj(x, wallTopY, z));

    // BDNB-driven wall palette & architectural character!
    const pick = <T,>(arr: T[]) => arr[Math.floor(it.seed * arr.length)];
    const wallCol =
      it.wallMat === 'brique'
        ? pick(brickTones)
        : it.wallMat === 'bois'
          ? pick(woodTones)
          : it.wallMat === 'beton' || it.wallMat === 'enduit' || it.era === 'contemporain'
            ? pick(renderTones)
            : pick(stoneTones);

    const isContemporary = it.era === 'contemporain' || it.joinery === 'alu';
    const isHistoric = it.era === 'ancien' || it.era === 'entre_deux_guerres' || it.wallMat === 'pierre';
    const isHistoricCollectif = (isHistoric || it.usage === 'collectif') && it.wallH >= 9.2;
    const isCommercial = it.usage === 'tertiaire';
    const shutterCol = shutterPalette[Math.floor(hash(it.seed * 7.3, it.cx) * shutterPalette.length)];
    const hasShutters =
      !isContemporary &&
      it.roofType !== 'flat' &&
      (it.joinery === 'bois' || isHistoric || hash(it.cx * 0.41, it.cz * 0.29) > 0.48);

    // 1) BACKFACE-CULLED, DEPTH-SORTED ARCHITECTURAL FACADES (BDNB-enriched, authentic French window density!)
    if (!isPlan) {
      const visibleWalls: Array<{
        i: number;
        j: number;
        depth: number;
        wnx: number;
        wnz: number;
        lenM: number;
        isShortSide: boolean;
      }> = [];
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const dx = it.ring[j][0] - it.ring[i][0];
        const dz = it.ring[j][1] - it.ring[i][1];
        const lenM = Math.hypot(dx, dz);
        if (lenM < 0.25) continue;
        const wnx = dz / lenM;
        const wnz = -dx / lenM;
        if (wnx * fx + wnz * fz >= 0.04) continue;
        const mx = (it.ring[i][0] + it.ring[j][0]) * 0.5;
        const mz = (it.ring[i][1] + it.ring[j][1]) * 0.5;
        // Detect short gable end wall (runs perpendicular to principal OBB axis u)
        const alignU = Math.abs((dx / lenM) * obb.ux + (dz / lenM) * obb.uz);
        const isShortSide = alignU < 0.45 && obb.lenU > obb.lenV * 1.08;
        visibleWalls.push({ i, j, depth: depthOf(mx, mz), wnx, wnz, lenM, isShortSide });
      }
      visibleWalls.sort((a, b) => b.depth - a.depth);

      // Physically validated floor count (guaranteed floor-to-floor height in [2.35 m .. 4.4 m]!)
      const minPhysF = Math.max(1, Math.ceil(it.wallH / 4.4));
      const maxPhysF = Math.max(minPhysF, Math.floor(it.wallH / 2.35));
      const rawFloors =
        it.floors && it.floors >= 1 ? it.floors : Math.round(it.wallH / 3.05);
      const nFloors = Math.max(minPhysF, Math.min(maxPhysF, Math.min(9, rawFloors)));
      const floorH = it.wallH / nFloors;

      for (const w of visibleWalls) {
        const { i, j, wnx, wnz, lenM, isShortSide } = w;
        const [x0, z0] = it.ring[i];
        const [x1, z1] = it.ring[j];
        const wallN = encodeNormalRgb(wnx, 0.14, wnz);

        const traceWallQuad = (ctx: CanvasRenderingContext2D) => {
          ctx.beginPath();
          ctx.moveTo(botPts[i][0], botPts[i][1]);
          ctx.lineTo(botPts[j][0], botPts[j][1]);
          ctx.lineTo(topPts[j][0], topPts[j][1]);
          ctx.lineTo(topPts[i][0], topPts[i][1]);
          ctx.closePath();
        };

        traceWallQuad(aCtx);
        aCtx.fillStyle = wallCol;
        aCtx.fill();

        traceWallQuad(nCtx);
        nCtx.fillStyle = wallN;
        nCtx.fill();

        // Encode B=128 (vertical wall surface class) -> ZERO self-shadow stripes from own roof eave!
        const wGrad = hCtx.createLinearGradient(botPts[i][0], botPts[i][1], topPts[i][0], topPts[i][1]);
        wGrad.addColorStop(0, `rgb(${baseByte},212,128)`);
        wGrad.addColorStop(1, `rgb(${wallTopByte},228,128)`);
        traceWallQuad(hCtx);
        hCtx.fillStyle = wGrad;
        hCtx.fill();

        const projWidthPx = Math.hypot(botPts[j][0] - botPts[i][0], botPts[j][1] - botPts[i][1]);
        const projHeightPx = Math.hypot(topPts[i][0] - botPts[i][0], topPts[i][1] - botPts[i][1]);

        if (projWidthPx >= 6.5 && projHeightPx >= 4.5) {
          // 1) Delicate ground plinth (soubassement)
          const plinthY = it.baseY + Math.min(0.62, floorH * 0.20);
          const pP1 = proj(x1, plinthY, z1);
          const pP0 = proj(x0, plinthY, z0);
          aCtx.fillStyle = it.wallMat === 'bois' ? '#957758' : '#d6c4a4';
          aCtx.beginPath();
          aCtx.moveTo(botPts[i][0], botPts[i][1]);
          aCtx.lineTo(botPts[j][0], botPts[j][1]);
          aCtx.lineTo(pP1[0], pP1[1]);
          aCtx.lineTo(pP0[0], pP0[1]);
          aCtx.closePath();
          aCtx.fill();

          // 2) Crisp eave overhang cast shadow beneath pitched roof OR subtle parapet cornice band on flat roof
          if (!isFlatRoof) {
            const eaveShadowY = Math.max(it.baseY + 0.5, eaveY - Math.min(0.50, floorH * 0.16));
            const es0 = proj(x0, eaveShadowY, z0);
            const es1 = proj(x1, eaveShadowY, z1);
            aCtx.fillStyle = 'rgba(28, 22, 30, 0.32)';
            aCtx.beginPath();
            aCtx.moveTo(es0[0], es0[1]);
            aCtx.lineTo(es1[0], es1[1]);
            aCtx.lineTo(topPts[j][0], topPts[j][1]);
            aCtx.lineTo(topPts[i][0], topPts[i][1]);
            aCtx.closePath();
            aCtx.fill();
          } else {
            // Subtle architectural acrotère reveal line along outer facade
            const r0 = proj(x0, eaveY, z0);
            const r1 = proj(x1, eaveY, z1);
            aCtx.strokeStyle = 'rgba(54, 48, 44, 0.34)';
            aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.65);
            aCtx.beginPath();
            aCtx.moveTo(r0[0], r0[1]);
            aCtx.lineTo(r1[0], r1[1]);
            aCtx.stroke();
          }

          // 3) Subtle vertical timber cladding on BDNB bois buildings
          if (it.wallMat === 'bois' && projWidthPx >= 12) {
            aCtx.strokeStyle = 'rgba(72, 48, 30, 0.22)';
            aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.55);
            const planks = Math.min(20, Math.floor(lenM / 0.85));
            for (let p = 1; p < planks; p++) {
              const t = p / planks;
              const pb = proj(x0 + (x1 - x0) * t, it.baseY, z0 + (z1 - z0) * t);
              const pt = proj(x0 + (x1 - x0) * t, eaveY, z0 + (z1 - z0) * t);
              aCtx.beginPath();
              aCtx.moveTo(pb[0], pb[1]);
              aCtx.lineTo(pt[0], pt[1]);
              aCtx.stroke();
            }
          }

          // 4) Delicate floor band cornice ONLY on tall multi-story historic/collectif buildings!
          if (isHistoricCollectif && nFloors >= 2 && projHeightPx >= 12) {
            for (let fl = 1; fl < nFloors; fl++) {
              const fy = it.baseY + fl * floorH;
              const fA = proj(x0, fy, z0);
              const fB = proj(x1, fy, z1);
              aCtx.strokeStyle = '#faf2e1';
              aCtx.lineWidth = Math.max(0.6, INK_HAIR * 0.9);
              aCtx.beginPath();
              aCtx.moveTo(fA[0], fA[1] - 0.5);
              aCtx.lineTo(fB[0], fB[1] - 0.5);
              aCtx.stroke();

              aCtx.strokeStyle = 'rgba(54, 44, 42, 0.42)';
              aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.65);
              aCtx.beginPath();
              aCtx.moveTo(fA[0], fA[1] + 0.4);
              aCtx.lineTo(fB[0], fB[1] + 0.4);
              aCtx.stroke();
            }
          }

          // 5) AUTHENTIC SPARSE FRENCH MINIATURE-WORLD WINDOWS (Cazilhac / Berriac / Pennautier scale!)
          // Short gable side walls are often blind (0 windows) or have at most 1 small window;
          // Village houses get 2-3 small delicate windows (NEVER 5 giant dark slabs per wall!)
          const wallSeed = hash(x0 * 0.31 + i * 7.1, z0 * 0.27 + j * 3.7);
          let nBays = 0;
          if (isShortSide && !isHistoricCollectif) {
            if (lenM >= 6.0 && wallSeed > 0.44) {
              nBays = lenM > 11.5 ? 2 : 1;
            }
          } else if (isHistoricCollectif) {
            nBays = Math.floor((lenM - 0.9) / 2.65);
          } else if (isCommercial) {
            nBays = Math.floor((lenM - 1.0) / 3.45);
          } else {
            // Standard French house/villa: realistic 3.85 m bay spacing (8-12 m house = 2-3 delicate windows!)
            nBays = Math.floor((lenM - 1.35) / 3.85);
            if (lenM < 13.5 && nBays > 3) nBays = 3;
            if (lenM >= 4.2 && nBays === 0 && wallSeed > 0.25) nBays = 1;
          }

          if (nBays >= 1 && projWidthPx / nBays >= 5.0) {
            const winWM = isContemporary
              ? Math.min(1.22, lenM / (nBays * 2.8))
              : isHistoricCollectif
                ? Math.min(0.94, lenM / (nBays * 2.4))
                : Math.min(0.84, lenM / (nBays * 3.2));
            const winHM = Math.min(
              isHistoricCollectif ? 1.48 : 1.16,
              floorH * (isHistoricCollectif ? 0.54 : 0.44),
            );
            const shutWM = winWM * 0.34;
            const doorBay = Math.floor(nBays * 0.5);
            const bayPx = projWidthPx / nBays;

            for (let fl = 0; fl < nFloors; fl++) {
              const floorBaseY = it.baseY + fl * floorH;
              const sillY = floorBaseY + floorH * (isHistoricCollectif ? 0.24 : 0.32);
              const topY = Math.min(eaveY - 0.36, sillY + winHM);

              for (let b = 0; b < nBays; b++) {
                // Keep comfortable wall margins at corners (0.14 .. 0.86 on 2-3 bay villas)
                const margin = nBays <= 2 ? 0.14 : 0.08;
                const uCenter = margin + ((b + 0.5) / nBays) * (1 - margin * 2);
                const halfU = (winWM * 0.5) / lenM;
                const u0 = Math.max(0.05, uCenter - halfU);
                const u1 = Math.min(0.95, uCenter + halfU);
                if (u1 <= u0) continue;

                const isShopfront = fl === 0 && isCommercial && !isShortSide;
                const isDoor =
                  !isShopfront &&
                  !isShortSide &&
                  fl === 0 &&
                  b === doorBay &&
                  it.roofType !== 'flat' &&
                  nBays >= 2;
                const wy0 = isDoor || isShopfront ? it.baseY + 0.06 : sillY;
                const wy1 =
                  isDoor || isShopfront
                    ? Math.min(eaveY - 0.32, it.baseY + Math.min(2.15, floorH * 0.76))
                    : topY;

                const wx0 = x0 + (x1 - x0) * u0;
                const wz0 = z0 + (z1 - z0) * u0;
                const wx1 = x0 + (x1 - x0) * u1;
                const wz1 = z0 + (z1 - z0) * u1;

                const q0 = proj(wx0, wy0, wz0);
                const q1 = proj(wx1, wy0, wz1);
                const q2 = proj(wx1, wy1, wz1);
                const q3 = proj(wx0, wy1, wz0);

                // Subtle pale cream stone frame on historic buildings
                if (isHistoric && !isContemporary && bayPx >= 9.0) {
                  const padU = 0.10 / lenM;
                  const f0 = proj(x0 + (x1 - x0) * Math.max(0.02, u0 - padU), wy0 - 0.06, z0 + (z1 - z0) * Math.max(0.02, u0 - padU));
                  const f1 = proj(x0 + (x1 - x0) * Math.min(0.98, u1 + padU), wy0 - 0.06, z0 + (z1 - z0) * Math.min(0.98, u1 + padU));
                  const f2 = proj(x0 + (x1 - x0) * Math.min(0.98, u1 + padU), wy1 + 0.10, z0 + (z1 - z0) * Math.min(0.98, u1 + padU));
                  const f3 = proj(x0 + (x1 - x0) * Math.max(0.02, u0 - padU), wy1 + 0.10, z0 + (z1 - z0) * Math.max(0.02, u0 - padU));
                  aCtx.fillStyle = '#faf2e1';
                  aCtx.beginPath();
                  aCtx.moveTo(f0[0], f0[1]);
                  aCtx.lineTo(f1[0], f1[1]);
                  aCtx.lineTo(f2[0], f2[1]);
                  aCtx.lineTo(f3[0], f3[1]);
                  aCtx.closePath();
                  aCtx.fill();
                }

                // Delicate shutters on traditional French houses
                if (!isDoor && !isShopfront && hasShutters && bayPx >= 8.5) {
                  const sdu = shutWM / lenM;
                  const suL = Math.max(0.03, u0 - sdu);
                  const suR = Math.min(0.97, u1 + sdu);
                  aCtx.fillStyle = shutterCol;
                  aCtx.strokeStyle = 'rgba(38, 34, 34, 0.45)';
                  aCtx.lineWidth = Math.max(0.38, INK_HAIR * 0.55);

                  const sl0 = proj(x0 + (x1 - x0) * suL, wy0, z0 + (z1 - z0) * suL);
                  const sl3 = proj(x0 + (x1 - x0) * suL, wy1, z0 + (z1 - z0) * suL);
                  aCtx.beginPath();
                  aCtx.moveTo(sl0[0], sl0[1]);
                  aCtx.lineTo(q0[0], q0[1]);
                  aCtx.lineTo(q3[0], q3[1]);
                  aCtx.lineTo(sl3[0], sl3[1]);
                  aCtx.closePath();
                  aCtx.fill();
                  aCtx.stroke();

                  const sr1 = proj(x0 + (x1 - x0) * suR, wy0, z0 + (z1 - z0) * suR);
                  const sr2 = proj(x0 + (x1 - x0) * suR, wy1, z0 + (z1 - z0) * suR);
                  aCtx.beginPath();
                  aCtx.moveTo(q1[0], q1[1]);
                  aCtx.lineTo(sr1[0], sr1[1]);
                  aCtx.lineTo(sr2[0], sr2[1]);
                  aCtx.lineTo(q2[0], q2[1]);
                  aCtx.closePath();
                  aCtx.fill();
                  aCtx.stroke();
                }

                // Soft dark-slate glazed window or warm timber doorway (NEVER harsh oversized black holes!)
                aCtx.fillStyle = isDoor ? '#6b4c38' : isShopfront ? '#495d70' : '#3d4a5a';
                aCtx.beginPath();
                aCtx.moveTo(q0[0], q0[1]);
                aCtx.lineTo(q1[0], q1[1]);
                aCtx.lineTo(q2[0], q2[1]);
                aCtx.lineTo(q3[0], q3[1]);
                aCtx.closePath();
                aCtx.fill();

                if (!isDoor && bayPx >= 7.0) {
                  const midY = (wy0 + wy1) * 0.52;
                  const g0 = proj(wx0, midY, wz0);
                  const g1 = proj(wx1, midY, wz1);
                  aCtx.fillStyle = 'rgba(162, 188, 212, 0.34)';
                  aCtx.beginPath();
                  aCtx.moveTo(g0[0], g0[1]);
                  aCtx.lineTo(g1[0], g1[1]);
                  aCtx.lineTo(q2[0], q2[1]);
                  aCtx.lineTo(q3[0], q3[1]);
                  aCtx.closePath();
                  aCtx.fill();

                  const mBot = proj((wx0 + wx1) * 0.5, wy0, (wz0 + wz1) * 0.5);
                  const mTop = proj((wx0 + wx1) * 0.5, wy1, (wz0 + wz1) * 0.5);
                  aCtx.strokeStyle = isContemporary ? 'rgba(42, 46, 52, 0.80)' : 'rgba(248, 242, 230, 0.85)';
                  aCtx.lineWidth = Math.max(0.4, INK_HAIR * 0.55);
                  aCtx.beginPath();
                  aCtx.moveTo(mBot[0], mBot[1]);
                  aCtx.lineTo(mTop[0], mTop[1]);
                  aCtx.stroke();

                  if (fl >= 1 && isHistoricCollectif && bayPx >= 8.5) {
                    const railY = wy0 + (wy1 - wy0) * 0.30;
                    const r0 = proj(wx0, railY, wz0);
                    const r1 = proj(wx1, railY, wz1);
                    aCtx.strokeStyle = '#262429';
                    aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.65);
                    aCtx.beginPath();
                    aCtx.moveTo(r0[0], r0[1]);
                    aCtx.lineTo(r1[0], r1[1]);
                    aCtx.stroke();
                  }
                }

                if (isShopfront) {
                  aCtx.strokeStyle = '#3c4550';
                  aCtx.lineWidth = Math.max(1.0, INK_HAIR * 1.4);
                  aCtx.beginPath();
                  aCtx.moveTo(q3[0], q3[1]);
                  aCtx.lineTo(q2[0], q2[1]);
                  aCtx.stroke();
                }

                aCtx.strokeStyle = isContemporary ? '#2e3238' : INK_SOFT;
                aCtx.lineWidth = Math.max(0.4, INK_HAIR * 0.58);
                aCtx.beginPath();
                aCtx.moveTo(q0[0], q0[1]);
                aCtx.lineTo(q1[0], q1[1]);
                aCtx.lineTo(q2[0], q2[1]);
                aCtx.lineTo(q3[0], q3[1]);
                aCtx.closePath();
                aCtx.stroke();

                if (!isDoor && !isShopfront) {
                  aCtx.strokeStyle = '#faf3e4';
                  aCtx.lineWidth = Math.max(0.55, INK_HAIR * 0.82);
                  aCtx.beginPath();
                  aCtx.moveTo(q0[0], q0[1]);
                  aCtx.lineTo(q1[0], q1[1]);
                  aCtx.stroke();
                }
              }
            }
          }
        }

        traceWallQuad(aCtx);
        aCtx.strokeStyle = 'rgba(56, 46, 40, 0.42)';
        aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.72);
        aCtx.stroke();
      }
    }

    // 2) TRUE FRENCH ARCHITECTURAL ROOF:
    // - Pitched roofs: true 42 cm 3D eave & gable overhang (débord de toiture + gouttière)
    // - Flat roofs: true 3D recessed acrotère parapet wall + dark mineral zinc-gravel terrace deck (distinct from sidewalks!)
    const flatRoofTones = ['#7d8690', '#868f98', '#737d87', '#828a92'];
    const roofCol =
      it.roofType === 'slate'
        ? pick(roofSlateTones)
        : isFlatRoof
          ? pick(flatRoofTones)
          : pick(roofTerraTones);

    if (!isFlatRoof) {
      // Compute footprint area & rectangular fill ratio to distinguish simple 2/4-pan roofs from L/T/U multi-wing villas!
      let polyArea2 = 0;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        polyArea2 += it.ring[i][0] * it.ring[j][1] - it.ring[j][0] * it.ring[i][1];
      }
      const polyArea = Math.abs(polyArea2) * 0.5;
      const fillRatio = polyArea / Math.max(1, obb.lenU * obb.lenV);
      const isElongated = obb.lenU > obb.lenV * 1.12 && obb.lenU > 4.6;
      const useGable = isElongated && n === 4 && fillRatio >= 0.87 && it.seed < 0.72;
      const useUnifiedRoofSolver = !useGable;

      // True metric 42 cm roof overhang (débord de toiture!)
      const overhangM = Math.min(0.44, Math.min(obb.lenU, obb.lenV) * 0.09);
      const overhangRing = offsetPolygonCcw(it.ring, overhangM);
      const eaveDropY = eaveY - 0.14;
      const overhangPts = overhangRing.map(([x, z]) => proj(x, eaveDropY, z));

      const isSlate = it.roofType === 'slate';

      const slopes: Array<{
        depth: number;
        pts2d: Array<[number, number]>;
        eaveA: [number, number];
        eaveB: [number, number];
        eaveMid: [number, number];
        ridgeMid: [number, number];
        slopeN: string;
        tileDir: [number, number];
        widthPx: number;
        slopeLenPx: number;
        isGableTriangle: boolean;
        isFrontEave: boolean;
        isOuterEave: boolean;
        seedIdx: number;
      }> = [];

      const hipEdges: Array<[[number, number], [number, number]]> = [];
      const valleyEdges: Array<[[number, number], [number, number]]> = [];
      const ridgeEdges: Array<[[number, number], [number, number]]> = [];
      const vergeEdges: Array<[[number, number], [number, number]]> = [];
      const ridgeWorldAnchors: Array<[number, number]> = [];

      if (useUnifiedRoofSolver) {
        // === UNIFIED EVENT-DRIVEN STRAIGHT-SKELETON ROOF SOLVER (SHARED 1:1 WITH 3D LIBRE!) ===
        // Handles 4-slope hipped/pyramid roofs AND L, T, U & stepped French villas with true wing ridges, hips (arêtiers) & zinc valleys (noues)!
        const solved = solveArchitecturalRoof(it.ring, eaveY, it.ridgeH);

        for (let fi = 0; fi < solved.faces.length; fi++) {
          const f = solved.faces[fi];
          if (f.pts.length < 3) continue;
          const pts2d = f.pts.map(([x, y, z]) => proj(x, y, z));

          // Find lowest two vertices (eave side) vs highest vertices (ridge side) for crisp tile alignment & height gradient
          const indexed = f.pts.map((p, idx) => ({ p, p2: pts2d[idx], idx }));
          indexed.sort((a, b) => a.p[1] - b.p[1]);
          const lowA = indexed[0];
          const lowB = indexed[1];
          const highPts = indexed.slice(2);

          // Order eaveA -> eaveB along f.eaveDir
          const dotLow =
            (lowB.p[0] - lowA.p[0]) * f.eaveDir[0] + (lowB.p[2] - lowA.p[2]) * f.eaveDir[1];
          const eaveA = dotLow >= 0 ? lowA.p2 : lowB.p2;
          const eaveB = dotLow >= 0 ? lowB.p2 : lowA.p2;

          let mx = 0;
          let mz = 0;
          for (const [x, , z] of f.pts) {
            mx += x;
            mz += z;
          }
          mx /= f.pts.length;
          mz /= f.pts.length;

          const eaveMid: [number, number] = [(eaveA[0] + eaveB[0]) * 0.5, (eaveA[1] + eaveB[1]) * 0.5];
          const ridgeMid: [number, number] =
            highPts.length === 1
              ? highPts[0].p2
              : [
                  (highPts[0].p2[0] + highPts[highPts.length - 1].p2[0]) * 0.5,
                  (highPts[0].p2[1] + highPts[highPts.length - 1].p2[1]) * 0.5,
                ];
          const widthPx = Math.hypot(eaveB[0] - eaveA[0], eaveB[1] - eaveA[1]);
          const slopeLenPx = Math.hypot(ridgeMid[0] - eaveMid[0], ridgeMid[1] - eaveMid[1]);

          const isOuterEave =
            f.isOuterEave ?? (Math.abs(lowA.p[1] - eaveY) < 0.15 && Math.abs(lowB.p[1] - eaveY) < 0.15);
          const [nx, ny, nz] = f.normal;

          slopes.push({
            depth: depthOf(mx, mz),
            pts2d,
            eaveA,
            eaveB,
            eaveMid,
            ridgeMid,
            slopeN: encodeNormalRgb(nx, ny, nz),
            tileDir: [eaveB[0] - eaveA[0], eaveB[1] - eaveA[1]],
            widthPx: isOuterEave ? widthPx : Math.max(4, widthPx),
            slopeLenPx,
            isGableTriangle: false,
            isFrontEave: isOuterEave && nx * fx + nz * fz < 0.04,
            isOuterEave,
            seedIdx: fi,
          });
        }

        for (const e of solved.edges) {
          const pA = proj(e.p0[0], e.p0[1], e.p0[2]);
          const pB = proj(e.p1[0], e.p1[1], e.p1[2]);
          if (e.kind === 'ridge') ridgeEdges.push([pA, pB]);
          else if (e.kind === 'valley') valleyEdges.push([pA, pB]);
          else hipEdges.push([pA, pB]);
        }

        if (solved.chimneyPos) {
          ridgeWorldAnchors.push([solved.chimneyPos[0], solved.chimneyPos[2]]);
        }
      } else {
        // === CLEAN RECTANGULAR 2-SLOPE FRENCH GABLE ROOF ===
        const hipInset = useGable
          ? 0.0
          : isElongated
            ? Math.min(obb.lenV * 0.42, obb.lenU * 0.25)
            : obb.lenU * 0.5;
        const uR1 = obb.uMin + hipInset;
        const uR2 = obb.uMax - hipInset;

        const r1x = obb.ux * uR1 + obb.vx * obb.vMid;
        const r1z = obb.uz * uR1 + obb.vz * obb.vMid;
        const r2x = obb.ux * uR2 + obb.vx * obb.vMid;
        const r2z = obb.uz * uR2 + obb.vz * obb.vMid;
        const gableExt = useGable ? overhangM * 0.82 : 0;
        const r1ExtX = r1x - obb.ux * gableExt;
        const r1ExtZ = r1z - obb.uz * gableExt;
        const r2ExtX = r2x + obb.ux * gableExt;
        const r2ExtZ = r2z + obb.uz * gableExt;

        const r1WallP = proj(r1x, apexY, r1z);
        const r2WallP = proj(r2x, apexY, r2z);
        const r1p = proj(r1ExtX, apexY, r1ExtZ);
        const r2p = proj(r2ExtX, apexY, r2ExtZ);

        if (isElongated) {
          ridgeEdges.push([r1p, r2p]);
          ridgeWorldAnchors.push([r1x + (r2x - r1x) * 0.36, r1z + (r2z - r1z) * 0.36]);
          if (obb.lenU > 16) {
            ridgeWorldAnchors.push([r1x + (r2x - r1x) * 0.74, r1z + (r2z - r1z) * 0.74]);
          }
        } else {
          ridgeWorldAnchors.push([it.cx + obb.ux * 0.5, it.cz + obb.uz * 0.5]);
        }

        const ridgePtFor = (
          x: number,
          z: number,
          extended: boolean,
        ): { wx: number; wz: number; p: [number, number] } => {
          if (!isElongated) return { wx: it.cx, wz: it.cz, p: proj(it.cx, apexY, it.cz) };
          const u = x * obb.ux + z * obb.uz;
          if (Math.abs(u - uR1) <= Math.abs(u - uR2)) {
            return extended
              ? { wx: r1ExtX, wz: r1ExtZ, p: r1p }
              : { wx: r1x, wz: r1z, p: r1WallP };
          }
          return extended
            ? { wx: r2ExtX, wz: r2ExtZ, p: r2p }
            : { wx: r2x, wz: r2z, p: r2WallP };
        };

        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          const [x0, z0] = it.ring[i];
          const [x1, z1] = it.ring[j];
          const dx = x1 - x0;
          const dz = z1 - z0;
          const elen = Math.hypot(dx, dz) || 1;
          const snx = dz / elen;
          const snz = -dx / elen;

          const raWall = ridgePtFor(x0, z0, false);
          const rbWall = ridgePtFor(x1, z1, false);
          const sameRidge = Math.hypot(raWall.wx - rbWall.wx, raWall.wz - rbWall.wz) < 0.25;
          const isGableTriangle = useGable && sameRidge;

          if (isGableTriangle) {
            // Collect gable verge rake edges (tuiles de rive) from overhanging eave tips up to extended ridge apex!
            const raExt = ridgePtFor(x0, z0, true);
            vergeEdges.push([overhangPts[i], raExt.p]);
            vergeEdges.push([overhangPts[j], raExt.p]);
            if (snx * fx + snz * fz >= 0.04) continue;
          }

          const ra = ridgePtFor(x0, z0, !isGableTriangle);
          const rb = ridgePtFor(x1, z1, !isGableTriangle);
          const slopeN = isGableTriangle
            ? encodeNormalRgb(snx, 0.14, snz)
            : encodeNormalRgb(snx * 0.54, 0.84, snz * 0.54);

          const eA = isGableTriangle ? topPts[i] : overhangPts[i];
          const eB = isGableTriangle ? topPts[j] : overhangPts[j];
          const pts2d: Array<[number, number]> = sameRidge ? [eA, eB, ra.p] : [eA, eB, rb.p, ra.p];

          const mx = (x0 + x1 + ra.wx + rb.wx) * 0.25;
          const mz = (z0 + z1 + ra.wz + rb.wz) * 0.25;
          const widthPx = Math.hypot(eB[0] - eA[0], eB[1] - eA[1]);
          const eaveMid: [number, number] = [(eA[0] + eB[0]) * 0.5, (eA[1] + eB[1]) * 0.5];
          const ridgeMid: [number, number] = sameRidge ? ra.p : [(ra.p[0] + rb.p[0]) * 0.5, (ra.p[1] + rb.p[1]) * 0.5];
          const slopeLenPx = Math.hypot(ridgeMid[0] - eaveMid[0], ridgeMid[1] - eaveMid[1]);

          if (!useGable) {
            hipEdges.push([eA, ra.p]);
          }

          slopes.push({
            depth: depthOf(mx, mz) + (isGableTriangle ? 0.12 : 0),
            pts2d,
            eaveA: eA,
            eaveB: eB,
            eaveMid,
            ridgeMid,
            slopeN,
            tileDir: [eB[0] - eA[0], eB[1] - eA[1]],
            widthPx,
            slopeLenPx,
            isGableTriangle,
            isFrontEave: !isGableTriangle && snx * fx + snz * fz < 0.04,
            isOuterEave: !isGableTriangle,
            seedIdx: i,
          });
        }
      }

      slopes.sort((a, b) => b.depth - a.depth);

      // Render each slope with authentic French terracotta/slate tiles (ZERO harsh black stroke borders!)
      for (const sl of slopes) {
        const traceSlope = (ctx: CanvasRenderingContext2D) => {
          ctx.beginPath();
          sl.pts2d.forEach(([sx, sy], k) => (k === 0 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy)));
          ctx.closePath();
        };

        if (sl.isGableTriangle) {
          traceSlope(aCtx);
          aCtx.fillStyle = wallCol;
          aCtx.fill();
          aCtx.strokeStyle = 'rgba(58, 48, 42, 0.35)';
          aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.65);
          aCtx.stroke();

          traceSlope(nCtx);
          nCtx.fillStyle = sl.slopeN;
          nCtx.fill();

          const gGrad = hCtx.createLinearGradient(sl.eaveMid[0], sl.eaveMid[1], sl.ridgeMid[0], sl.ridgeMid[1]);
          gGrad.addColorStop(0, `rgb(${eaveByte},226,128)`);
          gGrad.addColorStop(1, `rgb(${apexByte},236,128)`);
          traceSlope(hCtx);
          hCtx.fillStyle = gGrad;
          hCtx.fill();
          continue;
        }

        // Rich warm sunlit-to-weathered eave slope gradient (Bordeaux terracotta / weathered slate!)
        const slopeGrad = aCtx.createLinearGradient(sl.eaveMid[0], sl.eaveMid[1], sl.ridgeMid[0], sl.ridgeMid[1]);
        if (isSlate) {
          slopeGrad.addColorStop(0, '#4f5c6e');
          slopeGrad.addColorStop(0.55, roofCol);
          slopeGrad.addColorStop(1, '#717f92');
        } else {
          slopeGrad.addColorStop(0, '#c05530');
          slopeGrad.addColorStop(0.52, roofCol);
          slopeGrad.addColorStop(1, '#e68c58');
        }
        traceSlope(aCtx);
        aCtx.fillStyle = slopeGrad;
        aCtx.fill();

        // Clipped architectural tile craftsmanship: canal tile flutes + overlap courses + subtle weathered clay tiles + roof window
        if (sl.widthPx >= 7) {
          aCtx.save();
          traceSlope(aCtx);
          aCtx.clip();

          const ex = sl.tileDir[0];
          const ey = sl.tileDir[1];
          const el = Math.hypot(ex, ey) || 1;
          const uxE = ex / el;
          const uyE = ey / el;
          const sxV = sl.ridgeMid[0] - sl.eaveMid[0];
          const syV = sl.ridgeMid[1] - sl.eaveMid[1];
          const sLen = Math.hypot(sxV, syV) || 1;

          // 1) Down-slope canal tile flutes (tuiles canal / romanes: alternating warm shadow groove + pale sunlit rib!)
          const stepPx = Math.max(2.0, scale * (isSlate ? 0.95 : 0.56));
          const steps = Math.min(40, Math.ceil(sl.widthPx / stepPx));
          const spanDiag = Math.max(sLen * 2.2, 56);
          const rxN = sxV / sLen;
          const ryN = syV / sLen;

          aCtx.lineWidth = Math.max(0.42, INK_HAIR * 0.52);
          for (let k = 1; k < steps; k++) {
            const t = k / steps;
            const bxT = sl.eaveA[0] + ex * t;
            const byT = sl.eaveA[1] + ey * t;
            aCtx.strokeStyle = isSlate ? 'rgba(26, 34, 48, 0.22)' : 'rgba(92, 34, 14, 0.19)';
            aCtx.beginPath();
            aCtx.moveTo(bxT - rxN * 12, byT - ryN * 12);
            aCtx.lineTo(bxT + rxN * spanDiag, byT + ryN * spanDiag);
            aCtx.stroke();

            if (!isSlate && stepPx >= 2.4) {
              aCtx.strokeStyle = 'rgba(255, 226, 190, 0.15)';
              aCtx.beginPath();
              aCtx.moveTo(bxT + uxE * 0.7 - rxN * 12, byT + uyE * 0.7 - ryN * 12);
              aCtx.lineTo(bxT + uxE * 0.7 + rxN * spanDiag, byT + uyE * 0.7 + ryN * spanDiag);
              aCtx.stroke();
            }
          }

          // 2) Subtle horizontal tile-lap courses parallel to the eave
          if (sl.slopeLenPx >= 6) {
            const coursePx = Math.max(2.6, scale * 0.65);
            const nCourses = Math.min(18, Math.floor(sl.slopeLenPx / coursePx));
            aCtx.strokeStyle = isSlate ? 'rgba(22, 30, 44, 0.16)' : 'rgba(84, 30, 14, 0.11)';
            aCtx.lineWidth = Math.max(0.36, INK_HAIR * 0.44);
            for (let c = 1; c < nCourses; c++) {
              const cf = c / nCourses;
              const cx0 = sl.eaveA[0] + sxV * cf;
              const cy0 = sl.eaveA[1] + syV * cf;
              const cx1 = sl.eaveB[0] + sxV * cf;
              const cy1 = sl.eaveB[1] + syV * cf;
              aCtx.beginPath();
              aCtx.moveTo(cx0 - uxE * 18, cy0 - uyE * 18);
              aCtx.lineTo(cx1 + uxE * 18, cy1 + uyE * 18);
              aCtx.stroke();
            }
          }

          // 3) Subtle weathered individual terracotta clay variation (alive hand-painted roof like the Bordeaux master!)
          if (!isSlate && sl.widthPx >= 14 && sl.slopeLenPx >= 7) {
            const nPat = Math.min(12, Math.floor(sl.widthPx / 5));
            for (let p = 0; p < nPat; p++) {
              const fu = hash(it.seed * 17 + sl.seedIdx * 3.1, p);
              const fv = 0.14 + hash(it.seed * 29 + p, sl.seedIdx * 7.3) * 0.72;
              const pxT = sl.eaveA[0] + ex * fu + sxV * fv;
              const pyT = sl.eaveA[1] + ey * fu + syV * fv;
              const isLightClay = hash(p * 4.3, it.seed * 19) > 0.48;
              aCtx.fillStyle = isLightClay ? 'rgba(246, 192, 140, 0.18)' : 'rgba(116, 40, 18, 0.17)';
              aCtx.beginPath();
              aCtx.ellipse(pxT, pyT, Math.max(1.2, stepPx * 0.85), Math.max(0.9, stepPx * 0.48), Math.atan2(ey, ex), 0, Math.PI * 2);
              aCtx.fill();
            }
          }

          // 4) Occasional recessed dark-slate skylight / roof window (Velux) ONLY on primary outer-eave residential slopes
          if (sl.isOuterEave && sl.widthPx >= 28 && sl.slopeLenPx >= 13 && hash(it.seed * 13, sl.seedIdx) > 0.62) {
            const fu = 0.34 + hash(sl.seedIdx, it.seed * 11) * 0.32;
            const fv = 0.44;
            const vx = sl.eaveA[0] + ex * fu + sxV * fv;
            const vy = sl.eaveA[1] + ey * fu + syV * fv;
            const vw = Math.max(2.6, Math.min(5.2, scale * 0.95));
            const vh = Math.max(2.0, Math.min(4.0, sl.slopeLenPx * 0.24));
            const wx0 = vx - uxE * vw * 0.5 - rxN * vh * 0.5;
            const wy0 = vy - uyE * vw * 0.5 - ryN * vh * 0.5;
            const wx1 = vx + uxE * vw * 0.5 - rxN * vh * 0.5;
            const wy1 = vy + uyE * vw * 0.5 - ryN * vh * 0.5;
            const wx2 = vx + uxE * vw * 0.5 + rxN * vh * 0.5;
            const wy2 = vy + uyE * vw * 0.5 + ryN * vh * 0.5;
            const wx3 = vx - uxE * vw * 0.5 + rxN * vh * 0.5;
            const wy3 = vy - uyE * vw * 0.5 + ryN * vh * 0.5;
            aCtx.fillStyle = '#334354';
            aCtx.strokeStyle = '#6f7882';
            aCtx.lineWidth = Math.max(0.55, INK_HAIR * 0.8);
            aCtx.beginPath();
            aCtx.moveTo(wx0, wy0);
            aCtx.lineTo(wx1, wy1);
            aCtx.lineTo(wx2, wy2);
            aCtx.lineTo(wx3, wy3);
            aCtx.closePath();
            aCtx.fill();
            aCtx.stroke();
          }

          aCtx.restore();
        }

        // Authentic half-round metallic zinc gutter (gouttière) ONLY along outer overhanging eaves (NEVER mid-slope!)
        if (sl.isOuterEave && sl.widthPx >= 6) {
          // Soft dark eave fascia underside shadow
          aCtx.strokeStyle = 'rgba(42, 26, 18, 0.38)';
          aCtx.lineWidth = Math.max(0.7, INK_HAIR * 1.05);
          aCtx.beginPath();
          aCtx.moveTo(sl.eaveA[0], sl.eaveA[1] + 0.75);
          aCtx.lineTo(sl.eaveB[0], sl.eaveB[1] + 0.75);
          aCtx.stroke();

          // Metallic zinc gutter rim (brighter silver-zinc on sunlit front eaves)
          aCtx.strokeStyle = sl.isFrontEave ? '#ccd4dc' : '#8b95a1';
          aCtx.lineWidth = Math.max(0.75, INK_HAIR * 1.10);
          aCtx.beginPath();
          aCtx.moveTo(sl.eaveA[0], sl.eaveA[1] + 0.15);
          aCtx.lineTo(sl.eaveB[0], sl.eaveB[1] + 0.15);
          aCtx.stroke();
        }

        traceSlope(nCtx);
        nCtx.fillStyle = sl.slopeN;
        nCtx.fill();

        const sGrad = hCtx.createLinearGradient(sl.eaveMid[0], sl.eaveMid[1], sl.ridgeMid[0], sl.ridgeMid[1]);
        sGrad.addColorStop(0, `rgb(${eaveByte},238,0)`);
        sGrad.addColorStop(1, `rgb(${apexByte},248,0)`);
        traceSlope(hCtx);
        hCtx.fillStyle = sGrad;
        hCtx.fill();
      }

      // === REAL ARCHITECTURAL ROOF TRIM (Bordeaux Master: noues en zinc, tuiles de rive, arêtiers & faîtage!) ===
      const drawMortaredTileCap = (
        pA: [number, number],
        pB: [number, number],
        widthMul: number,
      ) => {
        const segLen = Math.hypot(pB[0] - pA[0], pB[1] - pA[1]);
        if (segLen < 2.2) return;
        // 1) Warm terracotta/slate mortar seating shadow (subtle depth, NEVER black!)
        aCtx.strokeStyle = isSlate ? 'rgba(34, 42, 54, 0.42)' : 'rgba(98, 42, 20, 0.40)';
        aCtx.lineWidth = Math.max(1.25, INK_HAIR * 1.85 * widthMul);
        aCtx.lineCap = 'round';
        aCtx.beginPath();
        aCtx.moveTo(pA[0], pA[1] + 0.45);
        aCtx.lineTo(pB[0], pB[1] + 0.45);
        aCtx.stroke();

        // 2) Luminous warm cream-terracotta mortared half-round cap tile (tuile de faîtage / d'arêtier / de rive)
        aCtx.strokeStyle = isSlate ? '#b6c0cb' : '#f3dbb9';
        aCtx.lineWidth = Math.max(0.85, INK_HAIR * 1.25 * widthMul);
        aCtx.beginPath();
        aCtx.moveTo(pA[0], pA[1]);
        aCtx.lineTo(pB[0], pB[1]);
        aCtx.stroke();

        // 3) Subtle bright sunlit highlight bead along top crest of ridge/hip tiles
        if (!isSlate && segLen >= 8) {
          aCtx.strokeStyle = 'rgba(255, 248, 234, 0.55)';
          aCtx.lineWidth = Math.max(0.4, INK_HAIR * 0.50);
          aCtx.beginPath();
          aCtx.moveTo(pA[0], pA[1] - 0.35);
          aCtx.lineTo(pB[0], pB[1] - 0.35);
          aCtx.stroke();
        }
      };

      // Zinc valleys (noues en zinc) on concave L/T/U wing junctions
      for (const [pA, pB] of valleyEdges) {
        aCtx.strokeStyle = 'rgba(42, 48, 56, 0.45)';
        aCtx.lineWidth = Math.max(1.1, INK_HAIR * 1.55);
        aCtx.beginPath();
        aCtx.moveTo(pA[0], pA[1]);
        aCtx.lineTo(pB[0], pB[1]);
        aCtx.stroke();

        aCtx.strokeStyle = '#96a0aa';
        aCtx.lineWidth = Math.max(0.65, INK_HAIR * 0.90);
        aCtx.beginPath();
        aCtx.moveTo(pA[0], pA[1]);
        aCtx.lineTo(pB[0], pB[1]);
        aCtx.stroke();
      }

      // Hip tiles (tuiles d'arêtier) on convex corners
      for (const [pA, pB] of hipEdges) {
        drawMortaredTileCap(pA, pB, 0.88);
      }

      // Gable verge tiles (tuiles de rive) along gable rakes
      for (const [pA, pB] of vergeEdges) {
        drawMortaredTileCap(pA, pB, 0.96);
      }

      // Ridge tiles (tuiles de faîtage) along top spine
      for (const [pA, pB] of ridgeEdges) {
        drawMortaredTileCap(pA, pB, 1.12);
      }

      // Stone/plaster chimneys (souches de cheminée) with tiny terracotta chimney pots (mitrons)
      if (obb.lenU * scale >= 14 && it.seed < 0.58 && ridgeWorldAnchors.length > 0) {
        const chAnchors = ridgeWorldAnchors.slice(0, obb.lenU > 16 ? 2 : 1);
        for (const [chX, chZ] of chAnchors) {
          const chBase = apexY - 0.25;
          const chTop = apexY + 0.72;
          const cw = 0.28;
          const cTopPts: Array<[number, number]> = [
            proj(chX - cw, chTop, chZ - cw),
            proj(chX + cw, chTop, chZ - cw),
            proj(chX + cw, chTop, chZ + cw),
            proj(chX - cw, chTop, chZ + cw),
          ];
          const cBotL = proj(chX - cw, chBase, chZ + cw);
          const cBotR = proj(chX + cw, chBase, chZ - cw);
          const cBotF = proj(chX + cw, chBase, chZ + cw);

          aCtx.fillStyle = '#eadbc0';
          aCtx.strokeStyle = 'rgba(54, 44, 38, 0.55)';
          aCtx.lineWidth = Math.max(0.42, INK_HAIR * 0.65);
          aCtx.beginPath();
          aCtx.moveTo(cBotL[0], cBotL[1]);
          aCtx.lineTo(cBotF[0], cBotF[1]);
          aCtx.lineTo(cBotR[0], cBotR[1]);
          aCtx.lineTo(cTopPts[1][0], cTopPts[1][1]);
          aCtx.lineTo(cTopPts[2][0], cTopPts[2][1]);
          aCtx.lineTo(cTopPts[3][0], cTopPts[3][1]);
          aCtx.closePath();
          aCtx.fill();
          aCtx.stroke();

          // Cornice cap + tiny terracotta mitron pot
          aCtx.fillStyle = '#d4c4aa';
          aCtx.beginPath();
          cTopPts.forEach(([sx, sy], k) => (k === 0 ? aCtx.moveTo(sx, sy) : aCtx.lineTo(sx, sy)));
          aCtx.closePath();
          aCtx.fill();
          aCtx.stroke();

          const potP = proj(chX, chTop + 0.16, chZ);
          aCtx.fillStyle = '#b95b36';
          aCtx.beginPath();
          aCtx.arc(potP[0], potP[1], Math.max(0.85, scale * 0.11), 0, Math.PI * 2);
          aCtx.fill();
        }
      }
    } else {
      // TRUE 3D RECESSED FLAT / COMMERCIAL / CIVIC ROOF WITH ACROTÈRE (PARAPET WALL) & HIGH-CONTRAST ZINC-GRAVEL DECK!
      const traceCap = (ctx: CanvasRenderingContext2D, pts: Array<[number, number]>) => {
        ctx.beginPath();
        pts.forEach(([sx, sy], k) => (k === 0 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy)));
        ctx.closePath();
      };

      const parapetThick = Math.min(0.48, Math.max(0.28, Math.min(obb.lenU, obb.lenV) * 0.08));
      const innerRing = offsetPolygonCcw(it.ring, -parapetThick);
      const innerTopPts = innerRing.map(([x, z]) => proj(x, wallTopY, z));
      const innerDeckPts = innerRing.map(([x, z]) => proj(x, eaveY, z));

      // 2a. Recessed mineral gravel / zinc-bitumen deck (clipped inside outer parapet top so inner walls sit crisply!)
      aCtx.save();
      traceCap(aCtx, topPts);
      aCtx.clip();

      nCtx.save();
      traceCap(nCtx, topPts);
      nCtx.clip();
      traceCap(nCtx, topPts);
      nCtx.fillStyle = 'rgb(128,255,128)';
      nCtx.fill();

      traceCap(aCtx, topPts);
      aCtx.fillStyle = roofCol;
      aCtx.fill();

      // Architectural standing-seam / bitumen roll joints on the recessed terrace deck
      aCtx.save();
      traceCap(aCtx, innerDeckPts);
      aCtx.clip();
      const bayStepM = 3.0;
      aCtx.strokeStyle = 'rgba(42, 48, 56, 0.22)';
      aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.65);
      for (let u = obb.uMin; u <= obb.uMax; u += bayStepM) {
        const pA = proj(obb.ux * u + obb.vx * obb.vMin, eaveY, obb.uz * u + obb.vz * obb.vMin);
        const pB = proj(obb.ux * u + obb.vx * obb.vMax, eaveY, obb.uz * u + obb.vz * obb.vMax);
        aCtx.beginPath();
        aCtx.moveTo(pA[0], pA[1]);
        aCtx.lineTo(pB[0], pB[1]);
        aCtx.stroke();
      }

      // Recessed roof skylights (lanterneaux) + small 3D technical HVAC boxes on large roofs!
      if (obb.lenU > 11 && obb.lenV > 7.5) {
        const nSky = Math.min(4, Math.max(1, Math.floor(obb.lenU / 11)));
        const skyW = Math.min(3.6, obb.lenU / (nSky * 2.3));
        const skyD = Math.min(2.4, obb.lenV * 0.22);
        for (let s = 0; s < nSky; s++) {
          const su = obb.uMin + ((s + 0.5) / nSky) * obb.lenU;
          const sv = obb.vMid;
          const sx = obb.ux * su + obb.vx * sv;
          const sz = obb.uz * su + obb.vz * sv;
          if (!pointInRing(sx, sz, innerRing)) continue;
          const sp: Array<[number, number]> = [
            proj(sx - obb.ux * skyW * 0.5 - obb.vx * skyD * 0.5, eaveY + 0.35, sz - obb.uz * skyW * 0.5 - obb.vz * skyD * 0.5),
            proj(sx + obb.ux * skyW * 0.5 - obb.vx * skyD * 0.5, eaveY + 0.35, sz + obb.uz * skyW * 0.5 - obb.vz * skyD * 0.5),
            proj(sx + obb.ux * skyW * 0.5 + obb.vx * skyD * 0.5, eaveY + 0.35, sz + obb.uz * skyW * 0.5 + obb.vz * skyD * 0.5),
            proj(sx - obb.ux * skyW * 0.5 + obb.vx * skyD * 0.5, eaveY + 0.35, sz - obb.uz * skyW * 0.5 + obb.vz * skyD * 0.5),
          ];
          const sb: Array<[number, number]> = [
            proj(sx - obb.ux * skyW * 0.5 - obb.vx * skyD * 0.5, eaveY, sz - obb.uz * skyW * 0.5 - obb.vz * skyD * 0.5),
            proj(sx + obb.ux * skyW * 0.5 - obb.vx * skyD * 0.5, eaveY, sz + obb.uz * skyW * 0.5 - obb.vz * skyD * 0.5),
            proj(sx + obb.ux * skyW * 0.5 + obb.vx * skyD * 0.5, eaveY, sz + obb.uz * skyW * 0.5 + obb.vz * skyD * 0.5),
            proj(sx - obb.ux * skyW * 0.5 + obb.vx * skyD * 0.5, eaveY, sz - obb.uz * skyW * 0.5 + obb.vz * skyD * 0.5),
          ];
          // Aluminum raised curb base
          aCtx.fillStyle = '#535c66';
          aCtx.beginPath();
          sb.forEach(([x, y], k) => (k === 0 ? aCtx.moveTo(x, y) : aCtx.lineTo(x, y)));
          aCtx.closePath();
          aCtx.fill();

          // Glazed skylight dome
          aCtx.fillStyle = '#567891';
          aCtx.strokeStyle = '#2d3740';
          aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.72);
          aCtx.beginPath();
          sp.forEach(([x, y], k) => (k === 0 ? aCtx.moveTo(x, y) : aCtx.lineTo(x, y)));
          aCtx.closePath();
          aCtx.fill();
          aCtx.stroke();

          aCtx.strokeStyle = 'rgba(222, 240, 250, 0.65)';
          aCtx.lineWidth = Math.max(0.6, INK_HAIR);
          aCtx.beginPath();
          aCtx.moveTo(sp[0][0], sp[0][1]);
          aCtx.lineTo(sp[2][0], sp[2][1]);
          aCtx.stroke();
        }
      }
      aCtx.restore();

      // 2b. Visible INNER vertical faces of the acrotère parapet wall (real 3D recessed basin depth!)
      if (!isPlan) {
        for (let i = 0; i < n; i++) {
          const j = (i + 1) % n;
          const dx = innerRing[j][0] - innerRing[i][0];
          const dz = innerRing[j][1] - innerRing[i][1];
          const elen = Math.hypot(dx, dz) || 1;
          // Inward normal pointing INTO the recessed roof basin
          const inX = -dz / elen;
          const inZ = dx / elen;
          if (inX * fx + inZ * fz >= 0.04) continue;

          const traceInnerWall = (ctx: CanvasRenderingContext2D) => {
            ctx.beginPath();
            ctx.moveTo(innerDeckPts[i][0], innerDeckPts[i][1]);
            ctx.lineTo(innerDeckPts[j][0], innerDeckPts[j][1]);
            ctx.lineTo(innerTopPts[j][0], innerTopPts[j][1]);
            ctx.lineTo(innerTopPts[i][0], innerTopPts[i][1]);
            ctx.closePath();
          };
          traceInnerWall(aCtx);
          aCtx.fillStyle = '#c9bfb0';
          aCtx.fill();
          aCtx.strokeStyle = 'rgba(42, 36, 32, 0.45)';
          aCtx.lineWidth = Math.max(0.4, INK_HAIR * 0.65);
          aCtx.stroke();

          traceInnerWall(nCtx);
          nCtx.fillStyle = encodeNormalRgb(inX, 0.14, inZ);
          nCtx.fill();
        }
      }
      aCtx.restore();
      nCtx.restore();

      // 2c. Crisp bright zinc-limestone ACROTÈRE coping cap (couvertine) around entire perimeter!
      const traceCopingRing = (ctx: CanvasRenderingContext2D) => {
        ctx.beginPath();
        topPts.forEach(([sx, sy], k) => (k === 0 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy)));
        ctx.closePath();
        innerTopPts.forEach(([sx, sy], k) => (k === 0 ? ctx.moveTo(sx, sy) : ctx.lineTo(sx, sy)));
        ctx.closePath();
      };
      traceCopingRing(aCtx);
      aCtx.fillStyle = '#efe7d8';
      aCtx.fill('evenodd');

      traceCap(aCtx, topPts);
      aCtx.strokeStyle = INK;
      aCtx.lineWidth = INK_HAIR;
      aCtx.stroke();

      traceCap(aCtx, innerTopPts);
      aCtx.strokeStyle = 'rgba(48, 44, 42, 0.62)';
      aCtx.lineWidth = Math.max(0.45, INK_HAIR * 0.72);
      aCtx.stroke();

      // Normals & Heightmap: coping rim stands proud at wallTopByte -> casts REAL physical shadow onto recessed eaveByte deck!
      traceCopingRing(nCtx);
      nCtx.fillStyle = 'rgb(128,255,128)';
      nCtx.fill('evenodd');

      traceCap(hCtx, topPts);
      hCtx.fillStyle = `rgb(${eaveByte},236,0)`;
      hCtx.fill();
      traceCopingRing(hCtx);
      hCtx.fillStyle = `rgb(${wallTopByte},248,0)`;
      hCtx.fill('evenodd');
    }
  };

  for (const it of items) {
    if (it.kind === 'tree') drawBotanicalTree(it);
    else if (it.kind === 'wall') drawWallSegment(it);
    else drawArchitecturalBuilding(it);
  }

  aCtx.restore();
  nCtx.restore();
  hCtx.restore();

  return {
    albedo: albedoCanvas,
    normal: normalCanvas,
    heightAo: heightAoCanvas,
  };
}

export interface Scene3DBuilding {
  ring: Array<[number, number]>;
  cx: number;
  cz: number;
  baseY: number;
  wallH: number;
  ridgeH: number;
  roofType: 'terracotta' | 'slate' | 'flat';
  wallMat?: 'pierre' | 'brique' | 'bois' | 'enduit' | 'beton';
  era?: 'ancien' | 'entre_deux_guerres' | 'moderne' | 'contemporain';
  floors?: number;
  usage?: 'residentiel' | 'collectif' | 'tertiaire' | 'industriel';
  joinery?: 'bois' | 'alu' | 'pvc';
  seed: number;
  area: number;
}

export interface Scene3DWall {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  y0: number;
  y1: number;
  heightM: number;
  wallKind: 'mur' | 'cloture' | 'soutenement';
  seed: number;
}

export interface Scene3DTree {
  x: number;
  y: number;
  z: number;
  h: number;
  species: 'pin_maritime' | 'feuillus' | 'haie';
  meanR: number;
  crownR8: number[];
  seed: number;
}

export interface Scene3DPool {
  ring: Array<[number, number]>;
  cx: number;
  cz: number;
  baseY: number;
  area: number;
  isRectangular: boolean;
  obb: ReturnType<typeof computePrincipalAxis>;
  source: 'ign' | 'osm' | 'ortho';
}

export interface Scene3DEntities {
  buildings: Scene3DBuilding[];
  walls: Scene3DWall[];
  trees: Scene3DTree[];
  pools: Scene3DPool[];
}

/**
 * Orthographic top-down UV-aligned 2048x2048 ground texture for real-time 3D terrain mesh draping:
 * Maps world [-halfM, +halfM] in X and Z directly onto canvas [0, sz] x [0, sz].
 * Combines the Matt DesLauriers painterly IGN BD ORTHO + subtle parcel/forest glazes + crisp vector water,
 * high-contrast roads, warm limestone sidewalks with slab joints, crosswalks, cycle paths & sandy tracks.
 */
export function buildGroundPlanAlbedoCanvas(params: {
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  orthoImg?: HTMLImageElement | null;
  canvasSize?: number;
}): HTMLCanvasElement {
  const { dsm, vectors, orthoImg } = params;
  const spanM = dsm.spanM;
  const halfM = spanM * 0.5;
  const sz = Math.max(1024, Math.min(2048, params.canvasSize ?? 2048));
  const pxPerM = sz / spanM;

  const c = document.createElement('canvas');
  c.width = sz;
  c.height = sz;
  const ctx = c.getContext('2d')!;

  const hash = (a: number, b: number) => {
    const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };
  const toUV = (x: number, z: number): [number, number] => [
    ((x + halfM) / spanM) * sz,
    ((z + halfM) / spanM) * sz,
  ];
  const traceRing = (ring: Array<[number, number]>) => {
    ctx.beginPath();
    for (let i = 0; i < ring.length; i++) {
      const [sx, sy] = toUV(ring[i][0], ring[i][1]);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
  };
  const traceLine = (pts: Array<[number, number]>) => {
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const [sx, sy] = toUV(pts[i][0], pts[i][1]);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
  };

  // Base sunlit botanical ground
  ctx.fillStyle = '#97b45c';
  ctx.fillRect(0, 0, sz, sz);

  const hasOrtho = Boolean(orthoImg && orthoImg.naturalWidth > 32 && orthoImg.naturalHeight > 32);
  if (hasOrtho && orthoImg) {
    const orthoSz = Math.min(sz, Math.max(1024, orthoImg.naturalWidth));
    const painted = buildPainterlyOrthoCanvas(orthoImg, orthoSz);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(painted, 0, 0, sz, sz);
  }

  const hair = Math.max(0.7, Math.min(1.25, sz / 1800));

  // Subtle Cadastre parcels & cultivated furrows
  if (vectors.parcels && vectors.parcels.length > 0 && spanM <= 1600) {
    const bCenters = vectors.buildings.map((b) => {
      let cx = 0;
      let cz = 0;
      const n = Math.max(1, b.ring.length - 1);
      for (let i = 0; i < n; i++) {
        cx += b.ring[i][0];
        cz += b.ring[i][1];
      }
      return [cx / n, cz / n] as [number, number];
    });
    const gardenTones = ['#82ad42', '#7aa43d', '#8db64a', '#769f3a'];
    const fieldEarthTones = ['#d2ac73', '#c8a067', '#dab67f', '#be975f'];
    const courtTones = ['#e2d5c0', '#d8cab4', '#e8dcc8', '#d2c3ac'];

    for (const p of vectors.parcels) {
      if (p.ring.length < 4) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [x, z] of p.ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const areaApprox = (maxX - minX) * (maxZ - minZ);
      if (areaApprox > 24000) continue;

      const pcx = (minX + maxX) * 0.5;
      const pcz = (minZ + maxZ) * 0.5;
      const s = hash(pcx * 0.17, pcz * 0.23);

      let hasBldg = false;
      for (let k = 0; k < bCenters.length; k++) {
        const [bx, bz] = bCenters[k];
        if (bx >= minX && bx <= maxX && bz >= minZ && bz <= maxZ) {
          hasBldg = true;
          break;
        }
      }

      traceRing(p.ring);
      const isEarthField = !hasBldg && areaApprox > 1200 && s > 0.56;
      if (hasBldg && areaApprox < 1100) {
        ctx.fillStyle = courtTones[Math.floor(s * courtTones.length)];
      } else if (hasBldg) {
        ctx.fillStyle = s > 0.62 ? courtTones[Math.floor(s * courtTones.length)] : gardenTones[Math.floor(s * gardenTones.length)];
      } else if (isEarthField) {
        ctx.fillStyle = fieldEarthTones[Math.floor(s * fieldEarthTones.length)];
      } else {
        ctx.fillStyle = gardenTones[Math.floor(s * gardenTones.length)];
      }
      ctx.save();
      ctx.globalAlpha = hasOrtho ? (hasBldg && areaApprox < 1100 ? 0.18 : 0.12) : 0.92;
      ctx.fill();
      ctx.restore();

      if (isEarthField && areaApprox > 1800 && spanM <= 600) {
        ctx.save();
        traceRing(p.ring);
        ctx.clip();
        const obbF = computePrincipalAxis(p.ring.slice(0, p.ring.length - 1));
        ctx.strokeStyle = 'rgba(138, 102, 56, 0.22)';
        ctx.lineWidth = Math.max(0.65, pxPerM * 0.35);
        for (let v = obbF.vMin; v <= obbF.vMax; v += 2.8) {
          const pA = toUV(obbF.ux * obbF.uMin + obbF.vx * v, obbF.uz * obbF.uMin + obbF.vz * v);
          const pB = toUV(obbF.ux * obbF.uMax + obbF.vx * v, obbF.uz * obbF.uMax + obbF.vz * v);
          ctx.beginPath();
          ctx.moveTo(pA[0], pA[1]);
          ctx.lineTo(pB[0], pB[1]);
          ctx.stroke();
        }
        ctx.restore();
      }

      ctx.strokeStyle = hasBldg ? 'rgba(68, 58, 48, 0.38)' : 'rgba(56, 70, 38, 0.28)';
      ctx.lineWidth = hair;
      ctx.stroke();
    }
  }

  // Subtle BD Forêt woodland floor tint (restrained so dune sand stays natural)
  for (const fz of vectors.forestZones) {
    if (fz.ring.length < 3) continue;
    ctx.save();
    ctx.globalAlpha = hasOrtho ? 0.12 : 0.9;
    ctx.fillStyle = fz.species === 'pin_maritime' ? '#58753b' : fz.species === 'feuillus' ? '#63863d' : '#5e7e3c';
    traceRing(fz.ring);
    ctx.fill();
    ctx.restore();
  }

  // Stylized Atlantic Ocean overlay for 3D Libre ground texture
  const coastalEnv3d = buildCoastalEnvironmentField(dsm, vectors, orthoImg, 256);
  if (coastalEnv3d.hasOcean) {
    const oceanPasses = buildStylizedOceanCanvases(coastalEnv3d, dsm);
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(oceanPasses.albCanvas, 0, 0, sz, sz);
    ctx.restore();
  }

  // Water polygons & waterways
  for (const wp of vectors.waterPolygons) {
    if (wp.ring.length < 3) continue;
    traceRing(wp.ring);
    if (wp.kind === 'marsh') {
      ctx.fillStyle = '#829972';
      ctx.fill();
      ctx.strokeStyle = '#627c68';
      ctx.lineWidth = 1.0;
      ctx.stroke();
    } else {
      ctx.fillStyle = wp.kind === 'bassin' ? '#4690a3' : '#4f9bb0';
      ctx.fill();
      ctx.strokeStyle = '#d4c3a3';
      ctx.lineWidth = Math.max(1.5, pxPerM * 1.25);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(28, 54, 62, 0.7)';
      ctx.lineWidth = hair;
      ctx.stroke();
    }
  }

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const w of vectors.waterways) {
    if (w.points.length < 2) continue;
    const wWater = Math.max(2.0, pxPerM * 3.4);
    traceLine(w.points);
    ctx.strokeStyle = '#ccb996';
    ctx.lineWidth = wWater + Math.max(2.0, pxPerM * 1.8);
    ctx.stroke();
    ctx.strokeStyle = '#244b54';
    ctx.lineWidth = wWater + 1.2;
    ctx.stroke();
    ctx.strokeStyle = '#4e96a3';
    ctx.lineWidth = wWater;
    ctx.stroke();
  }

  // High-contrast roads, warm limestone sidewalks, asphalt carriageways, lane dashes & zebra crossings
  const roadSpec = (kind: VectorLayerPackClient['roads'][number]['kind']) => {
    switch (kind) {
      case 'primary':
        return { wM: 7.0, sidewalkM: 2.3, col: '#69727e', curb: '#262b32', paved: true };
      case 'secondary':
        return { wM: 5.4, sidewalkM: 1.9, col: '#77808c', curb: '#2f353d', paved: true };
      case 'street':
        return { wM: 4.1, sidewalkM: 1.5, col: '#868f9b', curb: '#3b424b', paved: true };
      case 'cycle_path':
        return { wM: 2.4, sidewalkM: 0, col: '#d29c6a', curb: '#6b492e', paved: false };
      default:
        return { wM: 2.8, sidewalkM: 0, col: '#dfc79b', curb: '#7d6748', paved: false };
    }
  };

  const validRoads = vectors.roads.filter((r) => r.points.length >= 2);
  for (const r of validRoads) {
    const sp = roadSpec(r.kind);
    if (!sp.paved) continue;
    const swPx = Math.max(2.2, pxPerM * sp.wM) + Math.max(2.6, pxPerM * sp.sidewalkM * 2);
    traceLine(r.points);
    ctx.strokeStyle = '#5c5349';
    ctx.lineWidth = swPx + Math.max(1.4, hair * 1.8);
    ctx.stroke();
  }
  for (const r of validRoads) {
    const sp = roadSpec(r.kind);
    if (!sp.paved) continue;
    const swPx = Math.max(2.2, pxPerM * sp.wM) + Math.max(2.6, pxPerM * sp.sidewalkM * 2);
    traceLine(r.points);
    ctx.strokeStyle = '#efe6d5';
    ctx.lineWidth = swPx;
    ctx.stroke();

    if (spanM <= 600 && swPx >= 8) {
      ctx.save();
      traceLine(r.points);
      ctx.strokeStyle = 'rgba(136, 124, 108, 0.26)';
      ctx.lineWidth = swPx - 1.0;
      ctx.setLineDash([Math.max(0.7, pxPerM * 0.09), Math.max(4.5, pxPerM * 2.2)]);
      ctx.stroke();
      ctx.restore();
    }
  }
  for (const r of validRoads) {
    const sp = roadSpec(r.kind);
    const wPx = Math.max(1.8, pxPerM * sp.wM);
    traceLine(r.points);
    ctx.strokeStyle = sp.curb;
    ctx.lineWidth = wPx + Math.max(1.4, hair * 2.0);
    ctx.stroke();
  }
  const roadZOrder: Array<VectorLayerPackClient['roads'][number]['kind']> = [
    'forest_track',
    'cycle_path',
    'street',
    'secondary',
    'primary',
  ];
  for (const kind of roadZOrder) {
    for (const r of validRoads) {
      if (r.kind !== kind) continue;
      const sp = roadSpec(r.kind);
      traceLine(r.points);
      ctx.strokeStyle = sp.col;
      ctx.lineWidth = Math.max(1.6, pxPerM * sp.wM);
      ctx.stroke();
    }
  }
  for (const r of validRoads) {
    if (r.kind !== 'primary' && r.kind !== 'secondary') continue;
    const sp = roadSpec(r.kind);
    const wPx = Math.max(2.4, pxPerM * sp.wM);
    if (wPx >= 4.5) {
      ctx.save();
      traceLine(r.points);
      ctx.strokeStyle = 'rgba(244, 238, 226, 0.74)';
      ctx.lineWidth = Math.max(0.65, Math.min(1.4, wPx * 0.08));
      const dashLen = Math.max(3.5, pxPerM * 3.0);
      ctx.setLineDash([dashLen, dashLen * 1.15]);
      ctx.stroke();
      ctx.restore();
    }
    if (spanM <= 1200 && r.kind === 'primary') {
      for (let i = 0; i < r.points.length - 1; i++) {
        const [x0, z0] = r.points[i];
        const [x1, z1] = r.points[i + 1];
        const segLen = Math.hypot(x1 - x0, z1 - z0);
        if (i !== 0 || segLen <= 18) continue;
        const ux = (x1 - x0) / segLen;
        const uz = (z1 - z0) / segLen;
        const vx = -uz;
        const vz = ux;
        const cx = x0 + ux * 4.5;
        const cz = z0 + uz * 4.5;
        const halfW = sp.wM * 0.44;
        ctx.strokeStyle = 'rgba(246, 241, 232, 0.88)';
        ctx.lineWidth = Math.max(0.9, pxPerM * 0.45);
        for (let s = -halfW + 0.5; s <= halfW - 0.5; s += 1.0) {
          const pA = toUV(cx + vx * s - ux * 1.3, cz + vz * s - uz * 1.3);
          const pB = toUV(cx + vx * s + ux * 1.3, cz + vz * s + uz * 1.3);
          ctx.beginPath();
          ctx.moveTo(pA[0], pA[1]);
          ctx.lineTo(pB[0], pB[1]);
          ctx.stroke();
        }
      }
    }
  }

  return c;
}

/**
 * Extracts exact 3D buildings (nested-deduplicated), surveyed & residential Cadastre garden walls/fences,
 * and real IGN LiDAR HD CHM tree/hedge instances (with BD Forêt species classification & 8-ray crown radii)
 * so the real-time 3D Free-Orbit scene matches the 4K iso synthesis 1:1.
 */
export function extractSceneEntitiesFor3D(params: {
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  reliefScale: number;
  orthoImg?: HTMLImageElement | null;
  globalMinMnt?: number;
}): Scene3DEntities {
  const { dsm, vectors, reliefScale, orthoImg } = params;
  const spanM = dsm.spanM;
  const halfM = spanM * 0.5;
  const maskN = dsm.size;
  const cellM = spanM / maskN;
  const maskPxPerM = maskN / spanM;
  const minMntRef = params.globalMinMnt ?? dsm.minMnt;

  const hash = (a: number, b: number) => {
    const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };
  const smoothN3d = 256;
  const smoothMnt3d = buildSmoothMntGrid(dsm.mnt, dsm.size, smoothN3d);
  const sampleMntY = (x: number, z: number) =>
    Math.max(0, sampleGrid(smoothMnt3d, smoothN3d, spanM, x, z) - minMntRef) * reliefScale;

  // Build exclusion + BD Forêt species mask at full DSM resolution
  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = maskN;
  maskCanvas.height = maskN;
  const mCtx = maskCanvas.getContext('2d')!;
  mCtx.fillStyle = '#000';
  mCtx.fillRect(0, 0, maskN, maskN);
  const toM = (x: number, z: number): [number, number] => [
    ((x + halfM) / spanM) * maskN,
    ((z + halfM) / spanM) * maskN,
  ];

  for (const fz of vectors.forestZones) {
    if (fz.ring.length < 3) continue;
    mCtx.fillStyle =
      fz.species === 'pin_maritime'
        ? 'rgb(0,0,85)'
        : fz.species === 'feuillus'
          ? 'rgb(0,0,170)'
          : 'rgb(0,0,250)';
    mCtx.beginPath();
    fz.ring.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.closePath();
    mCtx.fill();
  }

  for (const wp of vectors.waterPolygons) {
    if (wp.ring.length < 3) continue;
    mCtx.fillStyle = 'rgb(255,0,0)';
    mCtx.beginPath();
    wp.ring.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.closePath();
    mCtx.fill();
  }

  mCtx.lineCap = 'round';
  mCtx.lineJoin = 'round';
  for (const w of vectors.waterways) {
    if (w.points.length < 2) continue;
    mCtx.strokeStyle = 'rgb(255,0,0)';
    mCtx.lineWidth = Math.max(2.5, maskPxPerM * 4.0);
    mCtx.beginPath();
    w.points.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.stroke();
  }

  const roadExclM = (kind: VectorLayerPackClient['roads'][number]['kind']) => {
    switch (kind) {
      case 'primary':
        return 9.8;
      case 'secondary':
        return 7.8;
      case 'street':
        return 5.8;
      case 'cycle_path':
        return 3.3;
      default:
        return 3.6;
    }
  };
  for (const r of vectors.roads) {
    if (r.points.length < 2) continue;
    mCtx.strokeStyle = 'rgb(0,255,0)';
    mCtx.lineWidth = Math.max(2.0, maskPxPerM * roadExclM(r.kind));
    mCtx.beginPath();
    r.points.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.stroke();
  }

  mCtx.fillStyle = 'rgb(0,255,0)';
  mCtx.strokeStyle = 'rgb(0,255,0)';
  mCtx.lineWidth = Math.max(2.0, maskPxPerM * 2.6);
  for (const b of vectors.buildings) {
    if (b.ring.length < 3) continue;
    mCtx.beginPath();
    b.ring.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.closePath();
    mCtx.fill();
    mCtx.stroke();
  }

  // Exclude swimming pools from tree/bush spawning too
  const resolvedPools3D = mergeAndDetectPools({ dsm, vectors, orthoImg: orthoImg ?? null });
  mCtx.fillStyle = 'rgb(255,0,0)';
  for (const p of resolvedPools3D) {
    if (p.ring.length < 3) continue;
    mCtx.beginPath();
    p.ring.forEach(([x, z], i) => {
      const [mx, my] = toM(x, z);
      if (i === 0) mCtx.moveTo(mx, my);
      else mCtx.lineTo(mx, my);
    });
    mCtx.closePath();
    mCtx.fill();
  }
  const maskData = mCtx.getImageData(0, 0, maskN, maskN).data;

  // CHM smoothing (with strict coastal ocean & bare beach sand filtering for 3D Libre too!)
  const coastalEnv3d = buildCoastalEnvironmentField(dsm, vectors, orthoImg, 256);
  const envN3 = coastalEnv3d.gridN;
  const chmRaw = new Float32Array(maskN * maskN);
  for (let iz = 0; iz < maskN; iz++) {
    const ez = Math.min(envN3 - 1, Math.floor((iz / maskN) * envN3));
    const eRow = ez * envN3;
    const row = iz * maskN;
    for (let ix = 0; ix < maskN; ix++) {
      const i = row + ix;
      const mi = i * 4;
      if (maskData[mi] > 40 || maskData[mi + 1] > 40) {
        chmRaw[i] = 0;
        continue;
      }
      const ex = Math.min(envN3 - 1, Math.floor((ix / maskN) * envN3));
      const eIdx = eRow + ex;
      if (coastalEnv3d.oceanMask[eIdx] || coastalEnv3d.beachMask[eIdx]) {
        chmRaw[i] = 0;
        continue;
      }
      const d = dsm.mns[i] - dsm.mnt[i];
      if (d <= 1.3) {
        chmRaw[i] = 0;
        continue;
      }
      const spByte = maskData[mi + 2];
      if (spByte <= 40 && d < 5.2 && coastalEnv3d.orthoRgba) {
        const oi = eIdx * 4;
        const r = coastalEnv3d.orthoRgba[oi];
        const g = coastalEnv3d.orthoRgba[oi + 1];
        const b = coastalEnv3d.orthoRgba[oi + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if ((r > 122 && r >= g + 2 && r - b >= 12) || (luma > 168 && sat < 26)) {
          chmRaw[i] = 0;
          continue;
        }
      }
      chmRaw[i] = Math.min(28, d);
    }
  }
  const chm = new Float32Array(maskN * maskN);
  for (let iz = 1; iz < maskN - 1; iz++) {
    const row = iz * maskN;
    for (let ix = 1; ix < maskN - 1; ix++) {
      const idx = row + ix;
      if (chmRaw[idx] <= 0.1) continue;
      chm[idx] =
        (chmRaw[idx] * 4 + chmRaw[idx - 1] + chmRaw[idx + 1] + chmRaw[idx - maskN] + chmRaw[idx + maskN]) / 8;
    }
  }

  // 1. Buildings (with nested/duplicate sub-polygon cleanup)
  const drafts: Array<Scene3DBuilding & { skip: boolean }> = [];
  for (const b of vectors.buildings) {
    const nPts = b.ring.length - 1;
    if (nPts < 3) continue;
    const ccwRing = normalizeCcwRing(b.ring.slice(0, nPts));
    let cx = 0;
    let cz = 0;
    for (let i = 0; i < nPts; i++) {
      cx += ccwRing[i][0];
      cz += ccwRing[i][1];
    }
    cx /= nPts;
    cz /= nPts;
    const area = polygonArea(ccwRing);
    if (area < 4.0) continue;

    const mnt = sampleGrid(dsm.mnt, dsm.size, spanM, cx, cz);
    const mns = sampleGrid(dsm.mns, dsm.size, spanM, cx, cz);
    const baseY = sampleMntY(cx, cz);
    const lidarH = Math.max(0, mns - mnt);
    const wallH = Math.max(3.0, b.heightM);
    const ridgeH =
      b.roofType === 'flat'
        ? 0.42
        : Math.max(1.6, Math.min(4.4, lidarH > b.heightM + 0.6 ? lidarH - b.heightM : 2.3));

    drafts.push({
      ring: ccwRing,
      cx,
      cz,
      baseY,
      wallH,
      ridgeH,
      roofType: b.roofType,
      wallMat: b.wallMat,
      era: b.era,
      floors: b.floors,
      usage: b.usage,
      joinery: b.joinery,
      seed: hash(cx * 0.21, cz * 0.37),
      area,
      skip: false,
    });
  }

  for (let i = 0; i < drafts.length; i++) {
    const a = drafts[i];
    for (let j = 0; j < drafts.length; j++) {
      if (i === j) continue;
      const b = drafts[j];
      if (b.area < a.area * 2.0) continue;
      let insideCount = pointInRing(a.cx, a.cz, b.ring) ? 2 : 0;
      for (let k = 0; k < a.ring.length; k++) {
        if (pointInRing(a.ring[k][0], a.ring[k][1], b.ring)) insideCount++;
      }
      if (insideCount >= Math.max(2, Math.ceil(a.ring.length * 0.5))) {
        if (a.wallH <= b.wallH + 1.2) {
          a.skip = true;
        } else {
          a.roofType = 'flat';
          a.baseY = b.baseY + b.wallH;
          a.wallH = Math.max(1.8, Math.min(4.2, a.wallH - b.wallH));
          a.ridgeH = 0.32;
          a.floors = 1;
        }
        break;
      }
    }
  }
  const buildings: Scene3DBuilding[] = drafts.filter((d) => !d.skip);

  // 2. LiDAR CHM Trees & Hedges
  const trees: Scene3DTree[] = [];
  const covered = new Uint8Array(maskN * maskN);
  const dirs8: Array<[number, number]> = [
    [1, 0],
    [0.7071, 0.7071],
    [0, 1],
    [-0.7071, 0.7071],
    [-1, 0],
    [-0.7071, -0.7071],
    [0, -1],
    [0.7071, -0.7071],
  ];

  const peakWinCells = Math.max(2, Math.min(5, Math.round(2.0 / Math.max(0.45, cellM))));
  const peaks: Array<{ ix: number; iz: number; h: number }> = [];
  for (let iz = peakWinCells; iz < maskN - peakWinCells; iz += 2) {
    for (let ix = peakWinCells; ix < maskN - peakWinCells; ix += 2) {
      const h = chm[iz * maskN + ix];
      if (h < 3.4) continue;
      let isMax = true;
      for (let dz = -peakWinCells; dz <= peakWinCells && isMax; dz++) {
        const rOff = (iz + dz) * maskN;
        for (let dx = -peakWinCells; dx <= peakWinCells; dx++) {
          if (dx === 0 && dz === 0) continue;
          if (chm[rOff + ix + dx] > h + 0.05) {
            isMax = false;
            break;
          }
        }
      }
      if (isMax) peaks.push({ ix, iz, h });
    }
  }
  peaks.sort((a, b) => b.h - a.h);

  const maxTrees = spanM <= 600 ? 1200 : spanM <= 1600 ? 2200 : 2800;
  const isDenseCityCore = vectors.buildings.length >= 135 && spanM <= 320;

  for (const pk of peaks) {
    if (trees.length >= maxTrees) break;
    const pIdx = pk.iz * maskN + pk.ix;
    if (covered[pIdx]) continue;

    const wx = -halfM + (pk.ix + 0.5) * cellM;
    const wz = -halfM + (pk.iz + 0.5) * cellM;
    const spByte = maskData[pIdx * 4 + 2];
    const groveNoise =
      Math.sin(wx * 0.038 + 0.7) * Math.cos(wz * 0.034 - 0.5) +
      (hash(Math.floor(wx / 18), Math.floor(wz / 18)) - 0.5) * 0.85;

    let species: Scene3DTree['species'];
    if (pk.h < 3.2) {
      species = 'haie';
    } else if (spByte > 200) {
      species = (pk.h >= 6.2 && groveNoise > -0.22) || (pk.h >= 3.6 && groveNoise > 0.25) ? 'pin_maritime' : 'feuillus';
    } else if (spByte > 130) {
      species = pk.h >= 3.6 ? 'feuillus' : 'haie';
    } else if (spByte > 40) {
      species = 'pin_maritime';
    } else if (isDenseCityCore) {
      species = pk.h >= 3.6 ? 'feuillus' : 'haie';
    } else if (pk.h < 3.6) {
      species = 'haie';
    } else {
      species =
        pk.h >= 7.8
          ? groveNoise > -0.22
            ? 'pin_maritime'
            : 'feuillus'
          : groveNoise > 0.22
            ? 'pin_maritime'
            : 'feuillus';
    }

    const minRM = species === 'haie' ? 1.4 : Math.max(2.0, pk.h * 0.19);
    const maxRM =
      species === 'pin_maritime'
        ? Math.min(7.5, Math.max(3.4, pk.h * 0.36))
        : species === 'feuillus'
          ? Math.min(8.2, Math.max(3.2, pk.h * 0.52))
          : Math.min(3.8, Math.max(1.8, pk.h * 0.65));
    const maxSteps = Math.max(3, Math.ceil(maxRM / cellM));
    const crownR8: number[] = [];
    let sumR = 0;

    for (let d = 0; d < 8; d++) {
      const [dx, dz] = dirs8[d];
      let prevH = pk.h;
      let rFound = minRM;
      for (let s = 1; s <= maxSteps; s++) {
        const sx = Math.round(pk.ix + dx * s);
        const sz = Math.round(pk.iz + dz * s);
        if (sx <= 1 || sx >= maskN - 2 || sz <= 1 || sz >= maskN - 2) break;
        const sh = chm[sz * maskN + sx];
        if (sh < Math.max(1.5, pk.h * 0.40)) break;
        if (s > 2 && sh > prevH + 0.85) break;
        rFound = s * cellM;
        prevH = sh;
      }
      const clampedR = Math.max(minRM, Math.min(maxRM, rFound));
      crownR8.push(clampedR);
      sumR += clampedR;
    }
    const meanR = sumR / 8;

    const coverCells = Math.max(1, Math.round((meanR * 0.72) / cellM));
    const coverR2 = coverCells * coverCells;
    for (let dz = -coverCells; dz <= coverCells; dz++) {
      const cz = pk.iz + dz;
      if (cz < 0 || cz >= maskN) continue;
      for (let dx = -coverCells; dx <= coverCells; dx++) {
        if (dx * dx + dz * dz > coverR2) continue;
        const cx = pk.ix + dx;
        if (cx >= 0 && cx < maskN) covered[cz * maskN + cx] = 1;
      }
    }

    trees.push({
      x: wx,
      y: sampleMntY(wx, wz),
      z: wz,
      h: pk.h,
      species,
      meanR,
      crownR8,
      seed: hash(wx * 1.7, wz * 2.3),
    });
  }

  const hedgeStepCells = Math.max(2, Math.round(Math.max(3.2, spanM / 84) / cellM));
  const passB3d: Array<{ ix: number; iz: number; h: number }> = [];
  for (let iz = hedgeStepCells; iz < maskN - hedgeStepCells; iz += hedgeStepCells) {
    for (let ix = hedgeStepCells; ix < maskN - hedgeStepCells; ix += hedgeStepCells) {
      const idx = iz * maskN + ix;
      if (covered[idx]) continue;
      const h = chm[idx];
      if (h < 1.6) continue;
      passB3d.push({ ix, iz, h });
    }
  }
  const maxUnderstory3d = 1000;
  const keepRatio3d = passB3d.length > maxUnderstory3d ? maxUnderstory3d / passB3d.length : 1.0;

  for (const cand of passB3d) {
    const wx = -halfM + (cand.ix + 0.5) * cellM;
    const wz = -halfM + (cand.iz + 0.5) * cellM;
    if (keepRatio3d < 1.0 && hash(wx * 3.17 + 11.3, wz * 4.73 - 7.1) > keepRatio3d) continue;
    const idx = cand.iz * maskN + cand.ix;
    const h = cand.h;
    const rBase = Math.max(1.5, Math.min(3.8, h * 0.62));
    const crownR8 = dirs8.map((_, d) => rBase * (0.78 + 0.42 * hash(wx + d * 3.1, wz + d * 5.7)));
    const spByte = maskData[idx * 4 + 2];
    const groveN =
      Math.sin(wx * 0.038 + 0.7) * Math.cos(wz * 0.034 - 0.5) +
      (hash(Math.floor(wx / 18), Math.floor(wz / 18)) - 0.5) * 0.85;
    const sp: Scene3DTree['species'] =
      h > 5.6
        ? spByte > 40 && spByte <= 130
          ? 'pin_maritime'
          : spByte > 130 && spByte <= 200
            ? 'feuillus'
            : !isDenseCityCore && groveN > 0.05
              ? 'pin_maritime'
              : 'feuillus'
        : 'haie';
    trees.push({
      x: wx,
      y: sampleMntY(wx, wz),
      z: wz,
      h,
      species: sp,
      meanR: rBase,
      crownR8,
      seed: hash(wx * 2.1, wz * 1.3),
    });
  }

  // 3. Surveyed Walls + Residential Cadastre Murets & Fences
  const walls: Scene3DWall[] = [];
  const isBlockedForWall = (wx: number, wz: number, allowHighChm: boolean): boolean => {
    const [mx, my] = toM(wx, wz);
    const ix = Math.round(mx);
    const iy = Math.round(my);
    if (ix < 1 || ix >= maskN - 1 || iy < 1 || iy >= maskN - 1) return true;
    const idx = iy * maskN + ix;
    const mi = idx * 4;
    if (maskData[mi] > 40 || maskData[mi + 1] > 40) return true;
    if (!allowHighChm && chm[idx] > 2.3) return true;
    return false;
  };
  const pushWallPolyline = (
    pts: Array<[number, number]>,
    wallKind: 'mur' | 'cloture' | 'soutenement',
    heightM: number,
    seed: number,
    clipByMask: boolean,
  ) => {
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, az] = pts[i];
      const [bx, bz] = pts[i + 1];
      const segLen = Math.hypot(bx - ax, bz - az);
      if (segLen < 1.2) continue;
      const subN = Math.max(1, Math.min(8, Math.ceil(segLen / 5.5)));
      for (let s = 0; s < subN; s++) {
        const t0 = s / subN;
        const t1 = (s + 1) / subN;
        const x0 = ax + (bx - ax) * t0;
        const z0 = az + (bz - az) * t0;
        const x1 = ax + (bx - ax) * t1;
        const z1 = az + (bz - az) * t1;
        const mx = (x0 + x1) * 0.5;
        const mz = (z0 + z1) * 0.5;
        if (clipByMask && (isBlockedForWall(mx, mz, false) || isBlockedForWall(x0, z0, false) || isBlockedForWall(x1, z1, false))) {
          continue;
        }
        walls.push({
          x0,
          z0,
          x1,
          z1,
          y0: sampleMntY(x0, z0),
          y1: sampleMntY(x1, z1),
          heightM,
          wallKind,
          seed,
        });
      }
    }
  };

  if (vectors.walls && vectors.walls.length > 0) {
    for (const w of vectors.walls) {
      if (w.points.length < 2) continue;
      pushWallPolyline(w.points, w.kind, w.heightM, hash(w.points[0][0] * 0.31, w.points[0][1] * 0.19), false);
    }
  }

  if (vectors.parcels && vectors.parcels.length > 0 && spanM <= 600) {
    const bCentersWall = buildings.map((b) => [b.cx, b.cz] as [number, number]);
    const seenEdgeKeys = new Set<string>();
    const edgeKey = (x0: number, z0: number, x1: number, z1: number) => {
      const a = `${Math.round(x0 * 0.5)},${Math.round(z0 * 0.5)}`;
      const b = `${Math.round(x1 * 0.5)},${Math.round(z1 * 0.5)}`;
      return a < b ? `${a}|${b}` : `${b}|${a}`;
    };

    for (const p of vectors.parcels) {
      if (p.ring.length < 4) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const [x, z] of p.ring) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      const areaApprox = (maxX - minX) * (maxZ - minZ);
      if (areaApprox < 90 || areaApprox > 3400) continue;

      let hasBldg = false;
      for (let k = 0; k < bCentersWall.length; k++) {
        const [bx, bz] = bCentersWall[k];
        if (bx >= minX && bx <= maxX && bz >= minZ && bz <= maxZ) {
          hasBldg = true;
          break;
        }
      }
      if (!hasBldg) continue;

      const pSeed = hash((minX + maxX) * 0.19, (minZ + maxZ) * 0.27);
      const wallKind: 'mur' | 'cloture' = pSeed > 0.38 ? 'mur' : 'cloture';
      const heightM = wallKind === 'mur' ? 1.35 + pSeed * 0.35 : 1.45;

      for (let i = 0; i < p.ring.length - 1; i++) {
        const pA = p.ring[i];
        const pB = p.ring[i + 1];
        const key = edgeKey(pA[0], pA[1], pB[0], pB[1]);
        if (seenEdgeKeys.has(key)) continue;
        seenEdgeKeys.add(key);
        pushWallPolyline([pA, pB], wallKind, heightM, pSeed, true);
      }
    }
  }

  const pools: Scene3DPool[] = resolvedPools3D.map((p) => ({
    ring: p.ring,
    cx: p.cx,
    cz: p.cz,
    baseY: sampleMntY(p.cx, p.cz),
    area: p.area,
    isRectangular: p.isRectangular,
    obb: p.obb,
    source: p.source,
  }));

  return { buildings, walls, trees, pools };
}

