import {
  computePrincipalAxis,
  normalizeCcwRing,
  polygonArea,
  type DecodedDsmPack,
  type VectorLayerPackClient,
} from './ignMultipassSynthesizer';

export interface ResolvedPool {
  /** Open CCW ring of [x, z] meter coordinates (no duplicate closing vertex) */
  ring: Array<[number, number]>;
  cx: number;
  cz: number;
  area: number;
  isRectangular: boolean;
  obb: ReturnType<typeof computePrincipalAxis>;
  source: 'ign' | 'osm';
}

function ringCentroid(ring: Array<[number, number]>): [number, number] {
  let cx = 0;
  let cz = 0;
  for (const [x, z] of ring) {
    cx += x;
    cz += z;
  }
  const n = Math.max(1, ring.length);
  return [cx / n, cz / n];
}

function cleanOpenRing(raw: Array<[number, number]>): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (const p of raw) {
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) >= 0.2) {
      pts.push([p[0], p[1]]);
    }
  }
  while (
    pts.length > 3 &&
    Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) < 0.25
  ) {
    pts.pop();
  }
  return pts.length >= 3 ? normalizeCcwRing(pts) : [];
}

function buildResolvedPool(
  rawRing: Array<[number, number]>,
  source: 'ign' | 'osm',
): ResolvedPool | null {
  const ring = cleanOpenRing(rawRing);
  if (ring.length < 3) return null;
  const area = polygonArea(ring);
  if (area < 5.0 || area > 1600) return null;
  const obb = computePrincipalAxis(ring);
  const fill = area / Math.max(1, obb.lenU * obb.lenV);
  const [cx, cz] = ringCentroid(ring);
  const isRectangular = ring.length <= 5 && fill >= 0.82;
  return { ring, cx, cz, area, isRectangular, obb, source };
}

/**
 * Resolves strictly verified vector swimming pools from IGN BD TOPO® and OpenStreetMap.
 * Deduplicates overlapping IGN/OSM entries so each real pool renders cleanly once.
 */
export function mergeAndDetectPools(params: {
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  orthoImg: HTMLImageElement | ImageBitmap | null;
}): ResolvedPool[] {
  const { vectors } = params;
  const resolved: ResolvedPool[] = [];

  for (const vp of vectors.pools ?? []) {
    const source: 'ign' | 'osm' = vp.source === 'ign' ? 'ign' : 'osm';
    const p = buildResolvedPool(vp.ring, source);
    if (!p) continue;
    const rNew = Math.sqrt(p.area / Math.PI);
    const overlaps = resolved.some((ep) => {
      const rEp = Math.sqrt(ep.area / Math.PI);
      return Math.hypot(p.cx - ep.cx, p.cz - ep.cz) < Math.max(2.5, (rNew + rEp) * 0.75);
    });
    if (!overlaps) resolved.push(p);
  }

  return resolved;
}
