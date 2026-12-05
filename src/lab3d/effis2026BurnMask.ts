import * as THREE from 'three';
import { GIRONDE_BOUNDS } from './tileDataSource';

export interface Effis2026FireFeature {
  id: string;
  commune: string;
  province: string;
  fireDate: string;
  finalDate: string;
  areaHa: number;
  bboxL93: [number, number, number, number];
  /** Array of polygons; each polygon is an array of rings [outer, ...holes] in EPSG:2154 [E, N] meters */
  polygons: Array<Array<Array<[number, number]>>>;
}

export interface Effis2026Dataset {
  source: string;
  crs: string;
  generatedAt: string;
  fireCount: number;
  totalAreaHa: number;
  fires: Effis2026FireFeature[];
}

let datasetPromise: Promise<Effis2026Dataset | null> | null = null;
let cachedDataset: Effis2026Dataset | null = null;
let cachedTexture: THREE.CanvasTexture | null = null;

export function getCachedEffis2026Dataset(): Effis2026Dataset | null {
  return cachedDataset;
}

export async function loadEffis2026Dataset(): Promise<Effis2026Dataset | null> {
  if (cachedDataset) return cachedDataset;
  if (datasetPromise) return datasetPromise;

  const base = (import.meta.env.BASE_URL || '/').replace(/\/+$/, '');
  const url = `${base}/data/effis-2026-gironde.json`;

  datasetPromise = fetch(url)
    .then(async (res) => {
      if (!res.ok) return null;
      const data = (await res.json()) as Effis2026Dataset;
      if (!data || !Array.isArray(data.fires)) return null;
      cachedDataset = data;
      return data;
    })
    .catch(() => null);

  return datasetPromise;
}

/**
 * Rasterizes the official Copernicus EFFIS 2026 Lambert-93 burn perimeters (including all unburnt interior holes)
 * into a 2048x2048 RGBA GPU texture covering GIRONDE_BOUNDS (40m x 48m/px, anti-aliased):
 *   R = exact burn perimeter mask (255 = inside burnt area, 0 = outside or unburnt enclave)
 *   G = smooth core-severity field (softly falls off near perimeter edge for realistic heat-singed pine fringe)
 */
export async function getEffis2026BurnMaskTexture(): Promise<{
  texture: THREE.CanvasTexture;
  dataset: Effis2026Dataset;
} | null> {
  const dataset = await loadEffis2026Dataset();
  if (!dataset) return null;
  if (cachedTexture) return { texture: cachedTexture, dataset };

  const SIZE = 2048;
  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = SIZE;
  maskCanvas.height = SIZE;
  const mCtx = maskCanvas.getContext('2d');
  if (!mCtx) return null;

  const { eMin, nMin, spanE, spanN } = GIRONDE_BOUNDS;
  const toX = (e: number) => ((e - eMin) / spanE) * SIZE;
  const toY = (n: number) => (1 - (n - nMin) / spanN) * SIZE;

  mCtx.fillStyle = '#000000';
  mCtx.fillRect(0, 0, SIZE, SIZE);
  mCtx.fillStyle = '#ffffff';

  for (const fire of dataset.fires) {
    for (const poly of fire.polygons) {
      if (poly.length === 0) continue;
      mCtx.beginPath();
      for (const ring of poly) {
        if (ring.length < 3) continue;
        mCtx.moveTo(toX(ring[0][0]), toY(ring[0][1]));
        for (let i = 1; i < ring.length; i++) {
          mCtx.lineTo(toX(ring[i][0]), toY(ring[i][1]));
        }
        mCtx.closePath();
      }
      // Even-odd fill preserves every unburnt interior enclave/hamlet hole accurately!
      mCtx.fill('evenodd');
    }
  }

  // Create soft core-severity pass via portable 2-stage downsample/upsample blur (works identically in all browsers)
  const blurSmall = document.createElement('canvas');
  blurSmall.width = 256;
  blurSmall.height = 256;
  const bsCtx = blurSmall.getContext('2d');
  const blurFull = document.createElement('canvas');
  blurFull.width = SIZE;
  blurFull.height = SIZE;
  const bfCtx = blurFull.getContext('2d');

  if (bsCtx && bfCtx) {
    bsCtx.imageSmoothingEnabled = true;
    bsCtx.imageSmoothingQuality = 'high';
    bsCtx.drawImage(maskCanvas, 0, 0, 256, 256);
    bfCtx.imageSmoothingEnabled = true;
    bfCtx.imageSmoothingQuality = 'high';
    bfCtx.drawImage(blurSmall, 0, 0, SIZE, SIZE);

    const sharpData = mCtx.getImageData(0, 0, SIZE, SIZE);
    const softData = bfCtx.getImageData(0, 0, SIZE, SIZE);
    const sd = sharpData.data;
    const bd = softData.data;
    for (let i = 0; i < sd.length; i += 4) {
      const exact = sd[i];
      const soft = bd[i];
      sd[i] = exact; // R: crisp official EFFIS 2026 perimeter
      sd[i + 1] = exact > 0 ? Math.min(255, Math.round((soft * exact) / 255)) : 0; // G: burn core depth
      sd[i + 2] = 0;
      sd[i + 3] = 255;
    }
    mCtx.putImageData(sharpData, 0, 0);
  }

  const tex = new THREE.CanvasTexture(maskCanvas);
  tex.flipY = true; // UV.y = (N - nMin) / spanN matches north-up canvas row 0 = nMax
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;

  cachedTexture = tex;
  return { texture: tex, dataset };
}

function pointInRing(x: number, y: number, ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Exact point-in-polygon test against the official Copernicus EFFIS 2026 Gironde perimeters (with unburnt holes) */
export function isPointInEffis2026Burn(
  easting: number,
  northing: number,
  dataset: Effis2026Dataset | null = cachedDataset,
): boolean {
  if (!dataset) return false;
  for (const fire of dataset.fires) {
    const [minE, minN, maxE, maxN] = fire.bboxL93;
    if (easting < minE || easting > maxE || northing < minN || northing > maxN) continue;
    for (const poly of fire.polygons) {
      if (poly.length === 0) continue;
      if (!pointInRing(easting, northing, poly[0])) continue;
      let inHole = false;
      for (let h = 1; h < poly.length; h++) {
        if (pointInRing(easting, northing, poly[h])) {
          inHole = true;
          break;
        }
      }
      if (!inHole) return true;
    }
  }
  return false;
}
