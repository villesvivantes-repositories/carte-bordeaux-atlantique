/**
 * Builds a lightweight, clipped, Douglas-Peucker-simplified Lambert-93 vector pack
 * of Gironde major roads & railways from OpenStreetMap Overpass API (0 EUR, 100% open data):
 *
 *   - motorway  : A630 Rocade, A10, A62, A63, A660
 *   - trunk     : N215, N230, N89, major expressways
 *   - primary   : D106 (Cap Ferret), D1215 (Médoc), D1010, D113, D936, D3, D6...
 *   - secondary : Connecting departmental roads (lakes, beaches, Entre-deux-Mers, Blayais)
 *   - rail      : Main & branch SNCF railway lines (LGV, Arcachon, Médoc/Le Verdon, Libourne, Langon)
 *
 * Output:
 *   - public/data/gironde-roads.json  (compact delta-integer Lambert-93 polylines, clipped to GIRONDE_BOUNDS)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { GIRONDE_BOUNDS } from '../src/lab3d/tileDataSource';

export type RegionalWayKind = 'motorway' | 'trunk' | 'primary' | 'secondary' | 'rail';

export interface GirondeRoadsPack {
  version: number;
  generatedAt: string;
  originE: number;
  originN: number;
  bounds: { eMin: number; eMax: number; nMin: number; nMax: number };
  /** Each entry is a flat integer array [dE0, dN0, dE1, dN1, ...] in meters relative to (originE, originN) */
  layers: Record<RegionalWayKind, number[][]>;
}

/** Exact IGN WGS84 (lonDeg, latDeg) -> RGF93 / Lambert-93 (EPSG:2154) */
function wgs84ToLambert93(lonDeg: number, latDeg: number): [number, number] {
  const e = 0.0818191910428158;
  const n = 0.725607765053267;
  const C = 11754255.426096;
  const xs = 700000.0;
  const ys = 12655612.049876;
  const lon0 = (3.0 * Math.PI) / 180.0;

  const lon = (lonDeg * Math.PI) / 180.0;
  const lat = (latDeg * Math.PI) / 180.0;
  const sinLat = Math.sin(lat);
  const L =
    0.5 * Math.log((1 + sinLat) / (1 - sinLat)) -
    (e / 2) * Math.log((1 + e * sinLat) / (1 - e * sinLat));
  const R = C * Math.exp(-n * L);
  const gamma = n * (lon - lon0);
  return [xs + R * Math.sin(gamma), ys - R * Math.cos(gamma)];
}

type Pt = [number, number];

function distSqToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) {
    const px = p[0] - a[0];
    const py = p[1] - a[1];
    return px * px + py * py;
  }
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  const px = p[0] - (a[0] + t * dx);
  const py = p[1] - (a[1] + t * dy);
  return px * px + py * py;
}

function simplifyDP(pts: Pt[], tolM: number): Pt[] {
  if (pts.length <= 2) return pts;
  const tolSq = tolM * tolM;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [i0, i1] = stack.pop()!;
    let maxD = -1;
    let maxIdx = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const d = distSqToSegment(pts[i], pts[i0], pts[i1]);
      if (d > maxD) {
        maxD = d;
        maxIdx = i;
      }
    }
    if (maxD > tolSq && maxIdx > i0 && maxIdx < i1) {
      keep[maxIdx] = 1;
      stack.push([i0, maxIdx], [maxIdx, i1]);
    }
  }
  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push(pts[i]);
  }
  return out;
}

/** Liang-Barsky segment clipping against [eMin, eMax] x [nMin, nMax] */
function clipSegment(
  a: Pt,
  b: Pt,
  eMin: number,
  eMax: number,
  nMin: number,
  nMax: number,
): [Pt, Pt] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const checks: Array<[number, number]> = [
    [-dx, a[0] - eMin],
    [dx, eMax - a[0]],
    [-dy, a[1] - nMin],
    [dy, nMax - a[1]],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return [
    [a[0] + t0 * dx, a[1] + t0 * dy],
    [a[0] + t1 * dx, a[1] + t1 * dy],
  ];
}

function clipPolylineToBounds(
  pts: Pt[],
  eMin: number,
  eMax: number,
  nMin: number,
  nMax: number,
): Pt[][] {
  const out: Pt[][] = [];
  let cur: Pt[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const clipped = clipSegment(pts[i], pts[i + 1], eMin, eMax, nMin, nMax);
    if (!clipped) {
      if (cur.length >= 2) out.push(cur);
      cur = [];
      continue;
    }
    const [c0, c1] = clipped;
    if (cur.length === 0) {
      cur.push(c0, c1);
    } else {
      const prev = cur[cur.length - 1];
      if (Math.hypot(prev[0] - c0[0], prev[1] - c0[1]) < 1.0) {
        cur.push(c1);
      } else {
        if (cur.length >= 2) out.push(cur);
        cur = [c0, c1];
      }
    }
  }
  if (cur.length >= 2) out.push(cur);
  return out;
}

/** Merge polylines sharing exact rounded endpoints so dashed rail & road strokes flow cleanly */
function mergeConnectedPolylines(lines: Pt[][]): Pt[][] {
  const keyOf = (p: Pt) => `${Math.round(p[0] * 0.5)}_${Math.round(p[1] * 0.5)}`;
  const remaining = lines.map((pts, idx) => ({ idx, pts, used: false }));
  const byEnd = new Map<string, number[]>();
  const addEnd = (k: string, idx: number) => {
    let arr = byEnd.get(k);
    if (!arr) {
      arr = [];
      byEnd.set(k, arr);
    }
    arr.push(idx);
  };
  for (const item of remaining) {
    addEnd(keyOf(item.pts[0]), item.idx);
    addEnd(keyOf(item.pts[item.pts.length - 1]), item.idx);
  }

  const merged: Pt[][] = [];
  for (const seed of remaining) {
    if (seed.used) continue;
    seed.used = true;
    const chain = [...seed.pts];

    // Extend forward
    while (true) {
      const tail = chain[chain.length - 1];
      const cands = byEnd.get(keyOf(tail));
      if (!cands) break;
      let extended = false;
      for (const ci of cands) {
        const cand = remaining[ci];
        if (cand.used) continue;
        const cStart = cand.pts[0];
        const cEnd = cand.pts[cand.pts.length - 1];
        if (keyOf(cStart) === keyOf(tail)) {
          cand.used = true;
          for (let j = 1; j < cand.pts.length; j++) chain.push(cand.pts[j]);
          extended = true;
          break;
        } else if (keyOf(cEnd) === keyOf(tail)) {
          cand.used = true;
          for (let j = cand.pts.length - 2; j >= 0; j--) chain.push(cand.pts[j]);
          extended = true;
          break;
        }
      }
      if (!extended) break;
    }

    // Extend backward
    while (true) {
      const head = chain[0];
      const cands = byEnd.get(keyOf(head));
      if (!cands) break;
      let extended = false;
      for (const ci of cands) {
        const cand = remaining[ci];
        if (cand.used) continue;
        const cStart = cand.pts[0];
        const cEnd = cand.pts[cand.pts.length - 1];
        if (keyOf(cEnd) === keyOf(head)) {
          cand.used = true;
          chain.unshift(...cand.pts.slice(0, -1));
          extended = true;
          break;
        } else if (keyOf(cStart) === keyOf(head)) {
          cand.used = true;
          chain.unshift(...cand.pts.slice(1).reverse());
          extended = true;
          break;
        }
      }
      if (!extended) break;
    }

    merged.push(chain);
  }
  return merged;
}

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

async function fetchOverpassJson(query: string): Promise<{
  elements: Array<{
    type: string;
    id: number;
    tags?: Record<string, string>;
    geometry?: Array<{ lat: number; lon: number }>;
  }>;
}> {
  let lastErr: unknown;
  for (const endpoint of OVERPASS_ENDPOINTS) {
    try {
      console.log(`Querying ${endpoint}...`);
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': 'BordeauxAtlantiqueMap/1.0 (VillesVivantes)',
        },
        body: `data=${encodeURIComponent(query)}`,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const json = (await res.json()) as {
        elements: Array<{
          type: string;
          id: number;
          tags?: Record<string, string>;
          geometry?: Array<{ lat: number; lon: number }>;
        }>;
      };
      if (Array.isArray(json.elements) && json.elements.length > 0) {
        return json;
      }
      throw new Error('Empty elements list');
    } catch (err) {
      console.warn(`Failed on ${endpoint}:`, err instanceof Error ? err.message : String(err));
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('All Overpass endpoints failed');
}

async function main() {
  // Generous WGS84 bbox covering 100% of GIRONDE_BOUNDS (352256..434176, 6381568..6479872)
  const bbox = '44.40,-1.48,45.36,-0.32';
  const query = `
[out:json][timeout:90];
(
  way["highway"~"^(motorway|trunk|primary|secondary)$"](${bbox});
  way["railway"="rail"][!"service"]["usage"~"^(main|branch)$"](${bbox});
  way["railway"="rail"][!"service"][!"usage"]["passenger"!="no"](${bbox});
);
out tags geom;
`.trim();

  const data = await fetchOverpassJson(query);
  console.log(`Fetched ${data.elements.length} OSM ways.`);

  const rawByKind: Record<RegionalWayKind, Pt[][]> = {
    motorway: [],
    trunk: [],
    primary: [],
    secondary: [],
    rail: [],
  };

  // Inset clip margin (180 m) so strokes sit cleanly inside the 3D diorama bevel
  const eMin = GIRONDE_BOUNDS.eMin + 180;
  const eMax = GIRONDE_BOUNDS.eMax - 180;
  const nMin = GIRONDE_BOUNDS.nMin + 180;
  const nMax = GIRONDE_BOUNDS.nMax - 180;

  for (const el of data.elements) {
    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2 || !el.tags) continue;
    const hw = el.tags.highway;
    const rw = el.tags.railway;
    let kind: RegionalWayKind | null = null;
    if (hw === 'motorway' || hw === 'trunk' || hw === 'primary' || hw === 'secondary') {
      kind = hw;
    } else if (rw === 'rail') {
      // Skip abandoned/disused/miniature/construction tracks
      if (el.tags.service || el.tags.abandoned || el.tags.disused || el.tags.construction) continue;
      kind = 'rail';
    }
    if (!kind) continue;

    const pts: Pt[] = el.geometry.map((g) => wgs84ToLambert93(g.lon, g.lat));
    const clipped = clipPolylineToBounds(pts, eMin, eMax, nMin, nMax);
    for (const seg of clipped) {
      rawByKind[kind].push(seg);
    }
  }

  const tolByKind: Record<RegionalWayKind, number> = {
    motorway: 24,
    trunk: 26,
    primary: 32,
    secondary: 45,
    rail: 24,
  };
  const minLenByKind: Record<RegionalWayKind, number> = {
    motorway: 120,
    trunk: 120,
    primary: 160,
    secondary: 260,
    rail: 220,
  };

  const layers: Record<RegionalWayKind, number[][]> = {
    motorway: [],
    trunk: [],
    primary: [],
    secondary: [],
    rail: [],
  };

  const oE = GIRONDE_BOUNDS.originE;
  const oN = GIRONDE_BOUNDS.originN;

  for (const kind of ['motorway', 'trunk', 'primary', 'secondary', 'rail'] as const) {
    const merged = mergeConnectedPolylines(rawByKind[kind]);
    const tol = tolByKind[kind];
    const minLen = minLenByKind[kind];
    let ptCount = 0;

    for (const line of merged) {
      const simp = simplifyDP(line, tol);
      if (simp.length < 2) continue;
      let len = 0;
      for (let i = 1; i < simp.length; i++) {
        len += Math.hypot(simp[i][0] - simp[i - 1][0], simp[i][1] - simp[i - 1][1]);
      }
      if (len < minLen) continue;
      const flat: number[] = [];
      for (const [e, n] of simp) {
        flat.push(Math.round(e - oE), Math.round(n - oN));
      }
      layers[kind].push(flat);
      ptCount += simp.length;
    }
    console.log(
      `  ${kind.padEnd(10)}: ${rawByKind[kind].length} raw -> ${layers[kind].length} merged polylines (${ptCount} pts)`,
    );
  }

  const pack: GirondeRoadsPack = {
    version: 1,
    generatedAt: new Date().toISOString(),
    originE: oE,
    originN: oN,
    bounds: {
      eMin: GIRONDE_BOUNDS.eMin,
      eMax: GIRONDE_BOUNDS.eMax,
      nMin: GIRONDE_BOUNDS.nMin,
      nMax: GIRONDE_BOUNDS.nMax,
    },
    layers,
  };

  const outPath = path.resolve(process.cwd(), 'public/data/gironde-roads.json');
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const jsonText = JSON.stringify(pack);
  await fs.writeFile(outPath, jsonText, 'utf8');
  console.log(`Wrote ${outPath} (${(jsonText.length / 1024).toFixed(1)} KB raw).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
