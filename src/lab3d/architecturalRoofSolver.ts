import { computePrincipalAxis, normalizeCcwRing, offsetPolygonCcw, polygonArea } from './ignMultipassSynthesizer';

export interface RoofFace3D {
  /** 3+ vertices in CCW upward-facing order: [x, y, z] */
  pts: Array<[number, number, number]>;
  /** Unit direction along the eave edge (dx, dz) for canal-tile / flute alignment */
  eaveDir: [number, number];
  /** Eave anchor point (x, z) for consistent UV / tile phase */
  eaveOrigin: [number, number];
  /** Unit outward/upward face normal (nx, ny, nz) */
  normal: [number, number, number];
  /** True only for faces touching an exposed outer eave */
  isOuterEave?: boolean;
  /** Exact 2D outer eave segment [x0, z0, x1, z1] if this face touches an outer eave */
  outerEaveSeg?: [number, number, number, number];
}

export interface RoofEdge3D {
  p0: [number, number, number];
  p1: [number, number, number];
  kind: 'ridge' | 'hip' | 'valley';
}

export interface RoofGableWall3D {
  /** 3+ vertices in outward-facing vertical wall order: [x, y, z] */
  pts: Array<[number, number, number]>;
  /** Unit horizontal outward wall normal (nx, 0, nz) */
  normal: [number, number, number];
}

export interface RoofFitHint {
  kind?: 'hip' | 'gable_u' | 'gable_v' | 'shed';
  shedUphillDir?: [number, number];
}

export interface ArchitecturalRoofResult {
  eaveRing: Array<[number, number]>;
  faces: RoofFace3D[];
  edges: RoofEdge3D[];
  gableWalls: RoofGableWall3D[];
  chimneyPos: [number, number, number] | null;
  obb: ReturnType<typeof computePrincipalAxis>;
}

interface Plane2D {
  /** y(x, z) = ax * x + az * z + c */
  ax: number;
  az: number;
  c: number;
}

interface WingRect {
  cx: number;
  cz: number;
  ux: number;
  uz: number;
  vx: number;
  vz: number;
  halfU: number; // along u (long axis >= halfV)
  halfV: number; // along v (short axis)
  corners: Array<[number, number]>; // CCW in (x, z)
}

interface WingRoof {
  wing: WingRect;
  /** 4 outer edge roof slope planes y(x, z) */
  planes: Plane2D[];
  /** 4 slope faces (2D CCW polygons + plane + eave metadata) */
  slopes: Array<{
    poly: Array<[number, number]>;
    plane: Plane2D;
    eaveDir: [number, number];
    eaveOrigin: [number, number];
    eaveP0: [number, number];
    eaveP1: [number, number];
  }>;
  ridgeSeg: [[number, number, number], [number, number, number]] | null;
  hipSegs: Array<[[number, number, number], [number, number, number]]>;
  ridgeY: number;
}

function signedArea2(ring: Array<[number, number]>): number {
  let a2 = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    a2 += ring[i][0] * ring[j][1] - ring[j][0] * ring[i][1];
  }
  return a2;
}

function evalPlane(p: Plane2D, x: number, z: number): number {
  return p.ax * x + p.az * z + p.c;
}

function evalWingRoofH(wr: WingRoof, x: number, z: number): number {
  let h = Infinity;
  for (let i = 0; i < 4; i++) {
    const v = evalPlane(wr.planes[i], x, z);
    if (v < h) h = v;
  }
  return h;
}

function pointInPoly(x: number, z: number, poly: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const zi = poly[i][1];
    const xj = poly[j][0];
    const zj = poly[j][1];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Clean IGN BD TOPO micro-jogs and near-collinear wall vertices while preserving true architectural wings.
 */
export function simplifyFootprintRing(rawRing: Array<[number, number]>): Array<[number, number]> {
  const ccw = normalizeCcwRing(rawRing);
  if (ccw.length <= 3) return ccw;

  const dedup: Array<[number, number]> = [];
  for (let i = 0; i < ccw.length; i++) {
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.hypot(ccw[i][0] - prev[0], ccw[i][1] - prev[1]) >= 0.40) {
      dedup.push(ccw[i]);
    }
  }
  while (
    dedup.length > 3 &&
    Math.hypot(dedup[0][0] - dedup[dedup.length - 1][0], dedup[0][1] - dedup[dedup.length - 1][1]) < 0.40
  ) {
    dedup.pop();
  }
  if (dedup.length <= 3) return dedup;

  let pts = dedup;
  for (let pass = 0; pass < 4; pass++) {
    const next: Array<[number, number]> = [];
    const n = pts.length;
    if (n <= 4) break;
    for (let i = 0; i < n; i++) {
      const a = pts[(i - 1 + n) % n];
      const b = pts[i];
      const c = pts[(i + 1) % n];
      const ux = b[0] - a[0];
      const uz = b[1] - a[1];
      const vx = c[0] - b[0];
      const vz = c[1] - b[1];
      const lu = Math.hypot(ux, uz) || 1;
      const lv = Math.hypot(vx, vz) || 1;
      const sinAng = Math.abs(ux * vz - uz * vx) / (lu * lv);
      const dotAng = (ux * vx + uz * vz) / (lu * lv);
      if (sinAng < 0.21 && dotAng > 0) continue;

      // Flatten tiny cadastral micro-jogs (< 0.72 m perpendicular deviation on short edges)
      const acx = c[0] - a[0];
      const acz = c[1] - a[1];
      const acLen = Math.hypot(acx, acz) || 1;
      const perpDist = Math.abs((b[0] - a[0]) * acz - (b[1] - a[1]) * acx) / acLen;
      if (Math.min(lu, lv) < 1.35 && perpDist < 0.72) continue;

      next.push(b);
    }
    if (next.length < 3 || next.length === pts.length) break;
    pts = next;
  }

  return normalizeCcwRing(pts);
}

function computeFaceNormal(pts: Array<[number, number, number]>): [number, number, number] {
  if (pts.length < 3) return [0, 1, 0];
  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  const len = Math.hypot(nx, ny, nz);
  if (len < 1e-6) return [0, 1, 0];
  nx /= len;
  ny /= len;
  nz /= len;
  if (ny < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
  }
  return [nx, ny, nz];
}

function ensureUpwardWinding(pts: Array<[number, number, number]>): Array<[number, number, number]> {
  if (pts.length < 3) return pts;
  let ny = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    ny += (a[2] - b[2]) * (a[0] + b[0]);
  }
  return ny < 0 ? [...pts].reverse() : pts;
}

/**
 * Sutherland-Hodgman clip of a 2D polygon against half-plane: a*x + b*z + c >= 0
 */
function clipPolyHalfPlane(
  poly: Array<[number, number]>,
  a: number,
  b: number,
  c: number,
): Array<[number, number]> {
  const n = poly.length;
  if (n < 3) return [];
  const out: Array<[number, number]> = [];
  const evalHP = (p: [number, number]) => a * p[0] + b * p[1] + c;

  let prev = poly[n - 1];
  let prevD = evalHP(prev);
  for (let i = 0; i < n; i++) {
    const cur = poly[i];
    const curD = evalHP(cur);
    const prevIn = prevD >= -1e-6;
    const curIn = curD >= -1e-6;
    if (curIn) {
      if (!prevIn) {
        const t = prevD / (prevD - curD);
        out.push([prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t]);
      }
      out.push(cur);
    } else if (prevIn) {
      const t = prevD / (prevD - curD);
      out.push([prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t]);
    }
    prev = cur;
    prevD = curD;
  }

  // Deduplicate near-identical consecutive vertices
  const clean: Array<[number, number]> = [];
  for (const p of out) {
    const last = clean[clean.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 1e-4) {
      clean.push(p);
    }
  }
  if (
    clean.length > 1 &&
    Math.hypot(clean[0][0] - clean[clean.length - 1][0], clean[0][1] - clean[clean.length - 1][1]) <= 1e-4
  ) {
    clean.pop();
  }
  return clean.length >= 3 && Math.abs(signedArea2(clean)) > 0.015 ? clean : [];
}

/**
 * Exact 2D subtraction: returns array of convex pieces representing `subject \ clipConvex`
 * where both `subject` and `clipConvex` are CCW convex polygons.
 * Also collects cut seam segments lying strictly on the intersection boundary (true 3D valleys / intersections!).
 */
function subtractConvexPoly(
  subject: Array<[number, number]>,
  clipConvex: Array<[number, number]>,
  outCuts: Array<[[number, number], [number, number]]>,
): Array<Array<[number, number]>> {
  const cn = clipConvex.length;
  if (cn < 3 || subject.length < 3) return subject.length >= 3 ? [subject] : [];

  // Quick AABB disjoint reject
  let sMinX = Infinity, sMaxX = -Infinity, sMinZ = Infinity, sMaxZ = -Infinity;
  for (const [x, z] of subject) {
    if (x < sMinX) sMinX = x;
    if (x > sMaxX) sMaxX = x;
    if (z < sMinZ) sMinZ = z;
    if (z > sMaxZ) sMaxZ = z;
  }
  let cMinX = Infinity, cMaxX = -Infinity, cMinZ = Infinity, cMaxZ = -Infinity;
  for (const [x, z] of clipConvex) {
    if (x < cMinX) cMinX = x;
    if (x > cMaxX) cMaxX = x;
    if (z < cMinZ) cMinZ = z;
    if (z > cMaxZ) cMaxZ = z;
  }
  if (sMaxX < cMinX - 1e-3 || cMaxX < sMinX - 1e-3 || sMaxZ < cMinZ - 1e-3 || cMaxZ < sMinZ - 1e-3) {
    return [subject];
  }

  // Test if subject intersects clipConvex at all
  let insideRem = subject;
  for (let i = 0; i < cn; i++) {
    const a = clipConvex[i];
    const b = clipConvex[(i + 1) % cn];
    // Inward normal of CCW edge a->b is (-(bz-az), bx-ax)
    const nx = -(b[1] - a[1]);
    const nz = b[0] - a[0];
    const c = -(nx * a[0] + nz * a[1]);
    insideRem = clipPolyHalfPlane(insideRem, nx, nz, c);
    if (insideRem.length < 3) return [subject]; // Completely disjoint!
  }

  // Sequentially slice off outside pieces along each edge of clipConvex
  const outsidePieces: Array<Array<[number, number]>> = [];
  let rem = subject;

  for (let i = 0; i < cn; i++) {
    if (rem.length < 3) break;
    const a = clipConvex[i];
    const b = clipConvex[(i + 1) % cn];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-4) continue;
    // Inward normal (points INTO clipConvex)
    const inNx = -dz / len;
    const inNz = dx / len;
    const inC = -(inNx * a[0] + inNz * a[1]);

    // Outside piece lies where inNx*x + inNz*z + inC <= 0 => -inNx*x - inNz*z - inC >= 0
    const outPart = clipPolyHalfPlane(rem, -inNx, -inNz, -inC);
    if (outPart.length >= 3) {
      outsidePieces.push(outPart);
    }

    // Remaining inside piece to continue slicing
    const nextRem = clipPolyHalfPlane(rem, inNx, inNz, inC);

    // Record the exact cut segment shared between outPart and nextRem (potential 3D valley line!)
    if (outPart.length >= 3 && nextRem.length >= 3) {
      const onLine: Array<[number, number]> = [];
      for (const p of nextRem) {
        if (Math.abs(inNx * p[0] + inNz * p[1] + inC) < 0.025) {
          onLine.push(p);
        }
      }
      if (onLine.length >= 2) {
        // Pick extreme points along edge direction (dx, dz)
        let minP = onLine[0];
        let maxP = onLine[0];
        let minT = minP[0] * dx + minP[1] * dz;
        let maxT = minT;
        for (let k = 1; k < onLine.length; k++) {
          const t = onLine[k][0] * dx + onLine[k][1] * dz;
          if (t < minT) {
            minT = t;
            minP = onLine[k];
          }
          if (t > maxT) {
            maxT = t;
            maxP = onLine[k];
          }
        }
        if (Math.hypot(maxP[0] - minP[0], maxP[1] - minP[1]) >= 0.35) {
          outCuts.push([minP, maxP]);
        }
      }
    }

    rem = nextRem;
  }

  return outsidePieces;
}

/** Build the exact 4-slope constant-pitch hipped roof over a single architectural rectangle */
function buildWingRoof(wing: WingRect, eaveY: number, tanPitch: number): WingRoof {
  const { cx, cz, ux, uz, vx, vz, halfU, halfV, corners } = wing;
  const ridgeH = halfV * tanPitch;
  const ridgeY = eaveY + ridgeH;

  // Classic 45°-plan hip roof: ridge inset from each short end equals halfV (meets at single apex if square!)
  const ridgeHalfLen = Math.max(0, halfU - halfV);
  const isSquare = ridgeHalfLen < 0.28;

  const rA2: [number, number] = isSquare ? [cx, cz] : [cx - ux * ridgeHalfLen, cz - uz * ridgeHalfLen];
  const rB2: [number, number] = isSquare ? [cx, cz] : [cx + ux * ridgeHalfLen, cz + uz * ridgeHalfLen];

  // Corners in CCW order:
  // c0 = (-halfU, -halfV), c1 = (+halfU, -halfV), c2 = (+halfU, +halfV), c3 = (-halfU, +halfV)
  // Edge 0 (c0->c1): long side -V, inward normal = +V, meets rA2 -> rB2
  // Edge 1 (c1->c2): short end +U, inward normal = -U, meets rB2
  // Edge 2 (c2->c3): long side +V, inward normal = -V, meets rB2 -> rA2
  // Edge 3 (c3->c0): short end -U, inward normal = +U, meets rA2
  const [c0, c1, c2, c3] = corners;

  const makeSlopePlane = (pOnEdge: [number, number], inNx: number, inNz: number): Plane2D => {
    const ax = inNx * tanPitch;
    const az = inNz * tanPitch;
    const c = eaveY - (ax * pOnEdge[0] + az * pOnEdge[1]);
    return { ax, az, c };
  };

  const p0 = makeSlopePlane(c0, vx, vz);
  const p1 = makeSlopePlane(c1, -ux, -uz);
  const p2 = makeSlopePlane(c2, -vx, -vz);
  const p3 = makeSlopePlane(c3, ux, uz);

  const slopes: WingRoof['slopes'] = [
    {
      poly: isSquare ? [c0, c1, rA2] : [c0, c1, rB2, rA2],
      plane: p0,
      eaveDir: [ux, uz],
      eaveOrigin: c0,
      eaveP0: c0,
      eaveP1: c1,
    },
    {
      poly: [c1, c2, rB2],
      plane: p1,
      eaveDir: [vx, vz],
      eaveOrigin: c1,
      eaveP0: c1,
      eaveP1: c2,
    },
    {
      poly: isSquare ? [c2, c3, rA2] : [c2, c3, rA2, rB2],
      plane: p2,
      eaveDir: [-ux, -uz],
      eaveOrigin: c2,
      eaveP0: c2,
      eaveP1: c3,
    },
    {
      poly: [c3, c0, rA2],
      plane: p3,
      eaveDir: [-vx, -vz],
      eaveOrigin: c3,
      eaveP0: c3,
      eaveP1: c0,
    },
  ];

  const rA3: [number, number, number] = [rA2[0], ridgeY, rA2[1]];
  const rB3: [number, number, number] = [rB2[0], ridgeY, rB2[1]];

  const ridgeSeg: WingRoof['ridgeSeg'] = isSquare ? null : [rA3, rB3];
  const hipSegs: WingRoof['hipSegs'] = [
    [[c0[0], eaveY, c0[1]], rA3],
    [[c1[0], eaveY, c1[1]], rB3],
    [[c2[0], eaveY, c2[1]], rB3],
    [[c3[0], eaveY, c3[1]], rA3],
  ];

  return { wing, planes: [p0, p1, p2, p3], slopes, ridgeSeg, hipSegs, ridgeY };
}

function makeWingRect(
  cx: number,
  cz: number,
  ux: number,
  uz: number,
  halfU: number,
  halfV: number,
): WingRect {
  // Always orient so halfU >= halfV (u is the long ridge axis)
  let rx = ux;
  let rz = uz;
  let hu = halfU;
  let hv = halfV;
  if (hv > hu) {
    rx = -uz;
    rz = ux;
    hu = halfV;
    hv = halfU;
  }
  const vx = -rz;
  const vz = rx;
  const c0: [number, number] = [cx - rx * hu - vx * hv, cz - rz * hu - vz * hv];
  const c1: [number, number] = [cx + rx * hu - vx * hv, cz + rz * hu - vz * hv];
  const c2: [number, number] = [cx + rx * hu + vx * hv, cz + rz * hu + vz * hv];
  const c3: [number, number] = [cx - rx * hu + vx * hv, cz - rz * hu + vz * hv];
  return { cx, cz, ux: rx, uz: rz, vx, vz, halfU: hu, halfV: hv, corners: [c0, c1, c2, c3] };
}

/**
 * Exact 2D Largest-Rectangle-In-Histogram finder for a binary grid `good[row * W + col]`,
 * weighted to prefer rectangles covering the most `uncovered` cells while staying inside `inside` cells!
 */
function findBestAxisWing(
  inside: Uint8Array,
  uncovered: Uint8Array,
  W: number,
  H: number,
  uMin: number,
  vMin: number,
  cell: number,
  ux: number,
  uz: number,
  minInsideRatio: number,
): {
  score: number;
  uncovCount: number;
  u0: number;
  u1: number;
  v0: number;
  v1: number;
  ux: number;
  uz: number;
} | null {
  // Build 2D prefix sums for O(1) rectangle area & purity evaluation
  const stride = W + 1;
  const psIn = new Int32Array((H + 1) * stride);
  const psUncov = new Int32Array((H + 1) * stride);
  for (let r = 0; r < H; r++) {
    let rowIn = 0;
    let rowUn = 0;
    const dst = (r + 1) * stride;
    const prev = r * stride;
    const src = r * W;
    for (let c = 0; c < W; c++) {
      rowIn += inside[src + c];
      rowUn += uncovered[src + c];
      psIn[dst + c + 1] = psIn[prev + c + 1] + rowIn;
      psUncov[dst + c + 1] = psUncov[prev + c + 1] + rowUn;
    }
  }

  const rectSum = (ps: Int32Array, r0: number, c0: number, r1: number, c1: number) =>
    ps[r1 * stride + c1] - ps[r0 * stride + c1] - ps[r1 * stride + c0] + ps[r0 * stride + c0];

  // Use classic maximal histogram rectangles on `inside` (fast O(W*H)) to get tight exact inscribed wings!
  const heights = new Int32Array(W);
  type BestCand = {
    score: number;
    uncovCount: number;
    r0: number;
    r1: number;
    c0: number;
    c1: number;
  };
  const bestHolder: { val: BestCand | null } = { val: null };

  const evalCandidate = (r0: number, r1: number, c0: number, c1: number): boolean => {
    const rw = c1 - c0;
    const rh = r1 - r0;
    if (rw < 3 || rh < 3) return false;
    const total = rw * rh;
    const inCnt = rectSum(psIn, r0, c0, r1, c1);
    if (inCnt / total < minInsideRatio) return false;
    const uncovCnt = rectSum(psUncov, r0, c0, r1, c1);
    if (uncovCnt < 6) return false;
    // Favor covering the most uncovered pixels + clean compact architectural proportions
    const score = uncovCnt * 1.45 + inCnt * 0.25;
    if (!bestHolder.val || score > bestHolder.val.score) {
      bestHolder.val = { score, uncovCount: uncovCnt, r0, r1, c0, c1 };
      return true;
    }
    return false;
  };

  // Pass A: strict inscribed rectangles via O(W*H) histogram stack
  const stack: number[] = [];
  for (let r = 0; r < H; r++) {
    const src = r * W;
    for (let c = 0; c < W; c++) {
      heights[c] = inside[src + c] ? heights[c] + 1 : 0;
    }
    stack.length = 0;
    for (let c = 0; c <= W; c++) {
      const h = c < W ? heights[c] : 0;
      while (stack.length > 0 && heights[stack[stack.length - 1]] > h) {
        const top = stack.pop()!;
        const hh = heights[top];
        const left = stack.length > 0 ? stack[stack.length - 1] + 1 : 0;
        if (hh >= 3 && c - left >= 3) {
          evalCandidate(r + 1 - hh, r + 1, left, c);
        }
      }
      stack.push(c);
    }
  }

  // Pass B: try expanding the best rectangle by 1-2 cells in each direction if purity stays >= minInsideRatio
  if (bestHolder.val) {
    let { r0, r1, c0, c1 } = bestHolder.val;
    for (let pass = 0; pass < 3; pass++) {
      let grew = false;
      if (r0 > 0 && evalCandidate(r0 - 1, r1, c0, c1)) {
        r0 = bestHolder.val.r0;
        grew = true;
      }
      if (r1 < H && evalCandidate(r0, r1 + 1, c0, c1)) {
        r1 = bestHolder.val.r1;
        grew = true;
      }
      if (c0 > 0 && evalCandidate(r0, r1, c0 - 1, c1)) {
        c0 = bestHolder.val.c0;
        grew = true;
      }
      if (c1 < W && evalCandidate(r0, r1, c0, c1 + 1)) {
        c1 = bestHolder.val.c1;
        grew = true;
      }
      if (!grew) break;
    }
  }

  const b = bestHolder.val;
  if (!b) return null;
  return {
    score: b.score,
    uncovCount: b.uncovCount,
    u0: uMin + b.c0 * cell,
    u1: uMin + b.c1 * cell,
    v0: vMin + b.r0 * cell,
    v1: vMin + b.r1 * cell,
    ux,
    uz,
  };
}

function isConvexCcw(ring: Array<[number, number]>): boolean {
  const n = ring.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i++) {
    const a = ring[(i - 1 + n) % n];
    const b = ring[i];
    const c = ring[(i + 1) % n];
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (cross < -1e-4) return false;
  }
  return true;
}

function pointInTriangle2D(
  px: number,
  pz: number,
  a: [number, number],
  b: [number, number],
  c: [number, number],
): boolean {
  const c1 = (b[0] - a[0]) * (pz - a[1]) - (b[1] - a[1]) * (px - a[0]);
  const c2 = (c[0] - b[0]) * (pz - b[1]) - (c[1] - b[1]) * (px - b[0]);
  const c3 = (a[0] - c[0]) * (pz - c[1]) - (a[1] - c[1]) * (px - c[0]);
  return c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6;
}

/**
 * Decompose any simple CCW polygon (including L/T/U/courtyard footprints) into a minimal set of CCW convex polygons
 * via ear-clipping + greedy Hertel-Mehlhorn merging. Always terminates cleanly.
 */
function decomposeToConvexPolys(rawRing: Array<[number, number]>): Array<Array<[number, number]>> {
  const ring = normalizeCcwRing(rawRing);
  if (ring.length < 3) return [];
  if (isConvexCcw(ring)) return [ring];

  const verts: Array<[number, number]> = ring.map((p) => [p[0], p[1]]);
  const tris: Array<Array<[number, number]>> = [];
  let guard = verts.length * verts.length + 16;

  while (verts.length > 3 && guard-- > 0) {
    const m = verts.length;
    let clipped = false;
    for (let i = 0; i < m; i++) {
      const a = verts[(i - 1 + m) % m];
      const b = verts[i];
      const c = verts[(i + 1) % m];
      const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (cross <= 1e-5) continue;

      let hasInside = false;
      for (let k = 0; k < m; k++) {
        if (k === i || k === (i - 1 + m) % m || k === (i + 1) % m) continue;
        if (pointInTriangle2D(verts[k][0], verts[k][1], a, b, c)) {
          hasInside = true;
          break;
        }
      }
      if (hasInside) continue;

      if (Math.abs(signedArea2([a, b, c])) > 0.02) {
        tris.push([a, b, c]);
      }
      verts.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (verts.length === 3 && Math.abs(signedArea2(verts)) > 0.02) {
    tris.push([verts[0], verts[1], verts[2]]);
  }
  if (tris.length === 0) return [ring];

  // Greedy Hertel-Mehlhorn merge of adjacent triangles that stay convex (keeps L-shapes as 2 quads, U-shapes as 3!)
  const polys: Array<Array<[number, number]>> = tris;
  const samePt = (p: [number, number], q: [number, number]) =>
    Math.abs(p[0] - q[0]) < 1e-4 && Math.abs(p[1] - q[1]) < 1e-4;

  let mergedAny = true;
  while (mergedAny && polys.length > 1) {
    mergedAny = false;
    outer: for (let i = 0; i < polys.length; i++) {
      const pi = polys[i];
      for (let j = i + 1; j < polys.length; j++) {
        const pj = polys[j];
        for (let ei = 0; ei < pi.length; ei++) {
          const a = pi[ei];
          const b = pi[(ei + 1) % pi.length];
          for (let ej = 0; ej < pj.length; ej++) {
            const c = pj[ej];
            const d = pj[(ej + 1) % pj.length];
            // Shared opposite-direction diagonal: a==d && b==c
            if (samePt(a, d) && samePt(b, c)) {
              const cand: Array<[number, number]> = [];
              for (let k = 0; k < pi.length; k++) {
                cand.push(pi[(ei + 1 + k) % pi.length]);
              }
              for (let k = 1; k < pj.length - 1; k++) {
                cand.push(pj[(ej + 1 + k) % pj.length]);
              }
              if (isConvexCcw(cand)) {
                polys[i] = cand;
                polys.splice(j, 1);
                mergedAny = true;
                break outer;
              }
            }
          }
        }
      }
    }
  }
  return polys;
}

function clipConvexPolyToConvex(
  subject: Array<[number, number]>,
  clipConvex: Array<[number, number]>,
): Array<[number, number]> {
  let res = subject;
  const cn = clipConvex.length;
  for (let i = 0; i < cn; i++) {
    const a = clipConvex[i];
    const b = clipConvex[(i + 1) % cn];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 1e-5) continue;
    const nx = -dz / len;
    const nz = dx / len;
    const c = -(nx * a[0] + nz * a[1]);
    res = clipPolyHalfPlane(res, nx, nz, c);
    if (res.length < 3) return [];
  }
  return res;
}

/**
 * Exact Constant-Pitch Straight-Skeleton Hipped Roof for ANY Convex CCW Polygon
 * (rectangles, squares, trapezoids, parallelograms, triangles, beveled Bordeaux pans coupés):
 * - Every roof face is the exact lower envelope cell { P_i <= P_j for all j != i } clipped to eaveRing.
 * - ZERO overhang outside eaveRing, ZERO wall-to-roof gaps on angled facades, exact 3D hips & ridges!
 */
function solveConvexHipRoof(
  eaveRing: Array<[number, number]>,
  eaveY: number,
  ridgeH: number,
  obb: ReturnType<typeof computePrincipalAxis>,
): ArchitecturalRoofResult {
  const m = eaveRing.length;
  const edgePlanes: Array<{
    inNx: number;
    inNz: number;
    c: number;
    eaveDir: [number, number];
    eaveOrigin: [number, number];
  }> = [];

  for (let i = 0; i < m; i++) {
    const a = eaveRing[i];
    const b = eaveRing[(i + 1) % m];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.15) continue;
    const inNx = -dz / len;
    const inNz = dx / len;
    const c = -(inNx * a[0] + inNz * a[1]);
    edgePlanes.push({
      inNx,
      inNz,
      c,
      eaveDir: [dx / len, dz / len],
      eaveOrigin: a,
    });
  }

  const rawCells: Array<{
    poly: Array<[number, number]>;
    plane: (typeof edgePlanes)[number];
  }> = [];

  let maxDist = 0;
  for (let i = 0; i < edgePlanes.length; i++) {
    const pi = edgePlanes[i];
    let cell: Array<[number, number]> = [...eaveRing];
    for (let j = 0; j < edgePlanes.length; j++) {
      if (i === j) continue;
      const pj = edgePlanes[j];
      const da = pj.inNx - pi.inNx;
      const db = pj.inNz - pi.inNz;
      const dc = pj.c - pi.c;
      if (Math.hypot(da, db) < 1e-5) {
        if (dc < -1e-4) {
          cell = [];
          break;
        }
        continue;
      }
      cell = clipPolyHalfPlane(cell, da, db, dc);
      if (cell.length < 3) break;
    }
    if (cell.length >= 3 && Math.abs(signedArea2(cell)) > 0.05) {
      for (const [x, z] of cell) {
        const d = Math.max(0, pi.inNx * x + pi.inNz * z + pi.c);
        if (d > maxDist) maxDist = d;
      }
      rawCells.push({ poly: cell, plane: pi });
    }
  }

  const tanPitch = Math.max(0.05, Math.min(0.65, ridgeH / Math.max(0.6, maxDist)));
  const faces: RoofFace3D[] = [];
  const edges: RoofEdge3D[] = [];
  const edgeKeys = new Set<string>();

  for (const { poly, plane } of rawCells) {
    const pts3: Array<[number, number, number]> = ensureUpwardWinding(
      poly.map(([x, z]) => {
        const d = Math.max(0, plane.inNx * x + plane.inNz * z + plane.c);
        return [x, eaveY + Math.min(ridgeH, d * tanPitch), z] as [number, number, number];
      }),
    );

    let eaveVertCount = 0;
    for (const pt of pts3) {
      if (pt[1] <= eaveY + 0.08) eaveVertCount++;
    }

    faces.push({
      pts: pts3,
      eaveDir: plane.eaveDir,
      eaveOrigin: plane.eaveOrigin,
      normal: computeFaceNormal(pts3),
      isOuterEave: eaveVertCount >= 2,
    });

    // Emit exact deduplicated ridges & hips along interior face boundaries
    for (let k = 0; k < pts3.length; k++) {
      const pA = pts3[k];
      const pB = pts3[(k + 1) % pts3.length];
      const maxH = Math.max(pA[1], pB[1]);
      if (maxH <= eaveY + 0.16) continue; // outer eave edge
      const edgeLen = Math.hypot(pB[0] - pA[0], pB[2] - pA[2]);
      if (edgeLen < 0.28) continue;

      const keyA = `${Math.round(pA[0] * 8)},${Math.round(pA[2] * 8)}`;
      const keyB = `${Math.round(pB[0] * 8)},${Math.round(pB[2] * 8)}`;
      const key = keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);

      const minH = Math.min(pA[1], pB[1]);
      const kind: RoofEdge3D['kind'] = minH > eaveY + 0.18 ? 'ridge' : 'hip';
      if (kind === 'hip' && edgeLen < 0.80) continue;
      edges.push({ p0: pA, p1: pB, kind });
    }
  }

  let bestRidge: RoofEdge3D | null = null;
  let bestScore = -1;
  for (const e of edges) {
    if (e.kind !== 'ridge') continue;
    const len = Math.hypot(e.p1[0] - e.p0[0], e.p1[2] - e.p0[2]);
    const hAvg = (e.p0[1] + e.p1[1]) * 0.5;
    const score = hAvg * 2.0 + len;
    if (score > bestScore) {
      bestScore = score;
      bestRidge = e;
    }
  }

  let chimneyPos: [number, number, number] | null = null;
  if (bestRidge) {
    chimneyPos = [
      bestRidge.p0[0] * 0.62 + bestRidge.p1[0] * 0.38,
      (bestRidge.p0[1] + bestRidge.p1[1]) * 0.5,
      bestRidge.p0[2] * 0.62 + bestRidge.p1[2] * 0.38,
    ];
  } else if (faces.length > 0) {
    let topPt: [number, number, number] = faces[0].pts[0];
    for (const f of faces) {
      for (const p of f.pts) {
        if (p[1] > topPt[1]) topPt = p;
      }
    }
    chimneyPos = topPt;
  }

  return { eaveRing, faces, edges, gableWalls: [], chimneyPos, obb };
}

/**
 * Exact 2-Slope Gabled Roof (along U or V) clipped strictly to `eaveRing`,
 * with solid stone/plaster triangular gable end walls (`pignons`) along any raised facade!
 * Essential for Bordeaux terraced rowhouses & échoppes whose ridges run continuously parallel to the street!
 */
function solveGableRoof(
  cleanRing: Array<[number, number]>,
  eaveRing: Array<[number, number]>,
  eaveY: number,
  ridgeH: number,
  obb: ReturnType<typeof computePrincipalAxis>,
  alongV: boolean,
): ArchitecturalRoofResult {
  const rx = alongV ? obb.vx : obb.ux;
  const rz = alongV ? obb.vz : obb.uz;
  const sx = -rz;
  const sz = rx;

  let sMin = Infinity;
  let sMax = -Infinity;
  for (const [x, z] of eaveRing) {
    const s = x * sx + z * sz;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
  }
  const sMid = (sMin + sMax) * 0.5;
  const halfS = Math.max(0.5, (sMax - sMin) * 0.5);
  const tanPitch = Math.max(0.05, Math.min(0.65, ridgeH / halfS));
  const actualRidgeH = Math.min(ridgeH, halfS * tanPitch);

  const evalGableY = (x: number, z: number): number => {
    const distFromRidge = Math.abs(x * sx + z * sz - sMid);
    return eaveY + Math.min(actualRidgeH, Math.max(0, halfS - distFromRidge) * tanPitch);
  };

  const eaveConvexParts = decomposeToConvexPolys(eaveRing);
  const faces: RoofFace3D[] = [];

  for (const cvx of eaveConvexParts) {
    // Side A: s <= sMid  <=>  -sx*x - sz*z + sMid >= 0
    const polyA = clipPolyHalfPlane(cvx, -sx, -sz, sMid);
    if (polyA.length >= 3 && Math.abs(signedArea2(polyA)) > 0.08) {
      const pts3 = ensureUpwardWinding(
        polyA.map(([x, z]) => [x, evalGableY(x, z), z] as [number, number, number]),
      );
      faces.push({
        pts: pts3,
        eaveDir: [rx, rz],
        eaveOrigin: polyA[0],
        normal: computeFaceNormal(pts3),
        isOuterEave: true,
      });
    }

    // Side B: s >= sMid  <=>  sx*x + sz*z - sMid >= 0
    const polyB = clipPolyHalfPlane(cvx, sx, sz, -sMid);
    if (polyB.length >= 3 && Math.abs(signedArea2(polyB)) > 0.08) {
      const pts3 = ensureUpwardWinding(
        polyB.map(([x, z]) => [x, evalGableY(x, z), z] as [number, number, number]),
      );
      faces.push({
        pts: pts3,
        eaveDir: [-rx, -rz],
        eaveOrigin: polyB[0],
        normal: computeFaceNormal(pts3),
        isOuterEave: true,
      });
    }
  }

  // Exact ridge line where s = sMid intersects eaveRing
  const ridgeCrossings: Array<[number, number]> = [];
  for (let i = 0; i < eaveRing.length; i++) {
    const a = eaveRing[i];
    const b = eaveRing[(i + 1) % eaveRing.length];
    const dA = a[0] * sx + a[1] * sz - sMid;
    const dB = b[0] * sx + b[1] * sz - sMid;
    if ((dA <= 0 && dB >= 0) || (dA >= 0 && dB <= 0)) {
      const denom = dB - dA;
      if (Math.abs(denom) > 1e-6) {
        const t = -dA / denom;
        if (t >= -1e-4 && t <= 1 + 1e-4) {
          ridgeCrossings.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        }
      }
    }
  }

  const edges: RoofEdge3D[] = [];
  let chimneyPos: [number, number, number] | null = null;
  if (ridgeCrossings.length >= 2) {
    ridgeCrossings.sort((p, q) => p[0] * rx + p[1] * rz - (q[0] * rx + q[1] * rz));
    const r0 = ridgeCrossings[0];
    const r1 = ridgeCrossings[ridgeCrossings.length - 1];
    const ridgeY = eaveY + actualRidgeH;
    if (Math.hypot(r1[0] - r0[0], r1[1] - r0[1]) >= 0.35) {
      edges.push({
        p0: [r0[0], ridgeY, r0[1]],
        p1: [r1[0], ridgeY, r1[1]],
        kind: 'ridge',
      });
      chimneyPos = [r0[0] * 0.62 + r1[0] * 0.38, ridgeY, r0[1] * 0.62 + r1[1] * 0.38];
    }
  }

  // Emit exact vertical gable end walls (pignons) along cleanRing edges where roof rises above eaveY
  const gableWalls: RoofGableWall3D[] = [];
  const cn = cleanRing.length;
  for (let i = 0; i < cn; i++) {
    const a = cleanRing[i];
    const b = cleanRing[(i + 1) % cn];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.25) continue;
    const outNx = dz / len;
    const outNz = -dx / len;

    const yA = evalGableY(a[0], a[1]);
    const yB = evalGableY(b[0], b[1]);
    const dA = a[0] * sx + a[1] * sz - sMid;
    const dB = b[0] * sx + b[1] * sz - sMid;

    let midPt: [number, number, number] | null = null;
    if ((dA < -1e-3 && dB > 1e-3) || (dA > 1e-3 && dB < -1e-3)) {
      const t = -dA / (dB - dA);
      if (t > 0.02 && t < 0.98) {
        midPt = [a[0] + dx * t, eaveY + actualRidgeH, a[1] + dz * t];
      }
    }

    const peakY = Math.max(yA, yB, midPt ? midPt[1] : eaveY);
    if (peakY <= eaveY + 0.14) continue;

    const pts: Array<[number, number, number]> = [
      [a[0], eaveY, a[1]],
      [b[0], eaveY, b[1]],
    ];
    if (yB > eaveY + 0.04) pts.push([b[0], yB, b[1]]);
    if (midPt) pts.push(midPt);
    if (yA > eaveY + 0.04) pts.push([a[0], yA, a[1]]);
    if (pts.length >= 3) {
      gableWalls.push({ pts, normal: [outNx, 0, outNz] });
    }
  }

  return { eaveRing, faces, edges, gableWalls, chimneyPos, obb };
}

/**
 * Exact 1-Slope Monopente / Appentis Roof clipped strictly to `eaveRing`,
 * with solid upper side & back wall enclosures (`gableWalls`) so ZERO hollow gaps appear!
 */
function solveShedRoof(
  cleanRing: Array<[number, number]>,
  eaveRing: Array<[number, number]>,
  eaveY: number,
  ridgeH: number,
  obb: ReturnType<typeof computePrincipalAxis>,
  uphillDir: [number, number],
): ArchitecturalRoofResult {
  const uLen = Math.hypot(uphillDir[0], uphillDir[1]) || 1;
  const sx = uphillDir[0] / uLen;
  const sz = uphillDir[1] / uLen;

  let sMin = Infinity;
  let sMax = -Infinity;
  for (const [x, z] of eaveRing) {
    const s = x * sx + z * sz;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
  }
  const spanS = Math.max(0.8, sMax - sMin);
  const tanPitch = Math.max(0.04, Math.min(0.45, ridgeH / spanS));
  const evalShedY = (x: number, z: number) =>
    eaveY + Math.min(ridgeH, Math.max(0, x * sx + z * sz - sMin) * tanPitch);

  const eaveConvexParts = decomposeToConvexPolys(eaveRing);
  const faces: RoofFace3D[] = [];
  const eaveDir: [number, number] = [-sz, sx];

  for (const cvx of eaveConvexParts) {
    if (cvx.length < 3 || Math.abs(signedArea2(cvx)) < 0.08) continue;
    const pts3 = ensureUpwardWinding(
      cvx.map(([x, z]) => [x, evalShedY(x, z), z] as [number, number, number]),
    );
    faces.push({
      pts: pts3,
      eaveDir,
      eaveOrigin: cvx[0],
      normal: computeFaceNormal(pts3),
      isOuterEave: true,
    });
  }

  const gableWalls: RoofGableWall3D[] = [];
  const cn = cleanRing.length;
  for (let i = 0; i < cn; i++) {
    const a = cleanRing[i];
    const b = cleanRing[(i + 1) % cn];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = Math.hypot(dx, dz);
    if (len < 0.25) continue;
    const outNx = dz / len;
    const outNz = -dx / len;

    const yA = evalShedY(a[0], a[1]);
    const yB = evalShedY(b[0], b[1]);
    if (Math.max(yA, yB) <= eaveY + 0.14) continue;

    const pts: Array<[number, number, number]> = [
      [a[0], eaveY, a[1]],
      [b[0], eaveY, b[1]],
    ];
    if (yB > eaveY + 0.04) pts.push([b[0], yB, b[1]]);
    if (yA > eaveY + 0.04) pts.push([a[0], yA, a[1]]);
    if (pts.length >= 3) {
      gableWalls.push({ pts, normal: [outNx, 0, outNz] });
    }
  }

  return { eaveRing, faces, edges: [], gableWalls, chimneyPos: null, obb };
}

/**
 * Decomposes ANY complex concave French building footprint (L, T, U, stepped villa, or 135° bent boomerang villa)
 * into 1..6 clean intersecting architectural rectangular wings — just like real French carpentry!
 */
function decomposeIntoArchitecturalWings(
  cleanRing: Array<[number, number]>,
  overhangM: number,
  obb: ReturnType<typeof computePrincipalAxis>,
): WingRect[] {
  const area = polygonArea(cleanRing);
  const fillRatio = area / Math.max(1, obb.lenU * obb.lenV);

  // Check if building is genuinely a single rectangular / square volume (no deep concave wing!)
  let hasReflex = false;
  const n = cleanRing.length;
  for (let i = 0; i < n; i++) {
    const a = cleanRing[(i - 1 + n) % n];
    const b = cleanRing[i];
    const c = cleanRing[(i + 1) % n];
    const ux = b[0] - a[0];
    const uz = b[1] - a[1];
    const vx = c[0] - b[0];
    const vz = c[1] - b[1];
    const lu = Math.hypot(ux, uz) || 1;
    const lv = Math.hypot(vx, vz) || 1;
    const cross = (ux * vz - uz * vx) / (lu * lv);
    if (cross < -0.22 && Math.min(lu, lv) >= 1.5) {
      hasReflex = true;
      break;
    }
  }

  // Only bypass decomposition when truly rectangular (never on skewed trapezoids/parallelograms!)
  if ((!hasReflex && fillRatio >= 0.92) || fillRatio >= 0.94) {
    const cx = obb.ux * obb.uMid + obb.vx * obb.vMid;
    const cz = obb.uz * obb.uMid + obb.vz * obb.vMid;
    return [makeWingRect(cx, cz, obb.ux, obb.uz, obb.lenU * 0.5 + overhangM, obb.lenV * 0.5 + overhangM)];
  }

  // Extract distinct principal wall orientations (modulo 90° so orthogonal wings share 1 frame, bent wings get 2!)
  const edgeAxes: Array<{ ang: number; weight: number }> = [];
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const dx = cleanRing[j][0] - cleanRing[i][0];
    const dz = cleanRing[j][1] - cleanRing[i][1];
    const len = Math.hypot(dx, dz);
    if (len < 1.6) continue;
    let ang = Math.atan2(dz, dx) % (Math.PI * 0.5);
    if (ang < 0) ang += Math.PI * 0.5;
    let merged = false;
    for (const ax of edgeAxes) {
      const diff = Math.min(Math.abs(ax.ang - ang), Math.PI * 0.5 - Math.abs(ax.ang - ang));
      if (diff < 0.19) {
        ax.weight += len;
        merged = true;
        break;
      }
    }
    if (!merged) edgeAxes.push({ ang, weight: len });
  }
  edgeAxes.sort((a, b) => b.weight - a.weight);
  const candidateAxes = edgeAxes.slice(0, 4).map((a) => [Math.cos(a.ang), Math.sin(a.ang)] as [number, number]);
  if (candidateAxes.length === 0) candidateAxes.push([obb.ux, obb.uz]);

  // Evaluate candidate grids along each wall orientation
  const wings: WingRect[] = [];
  const maxWings = area > 650 ? 6 : area > 220 ? 4 : 3;

  // Compute global raster resolution (~0.45 m per cell, capped at 56 cells on longest span -> super fast!)
  const maxSpan = Math.max(obb.lenU, obb.lenV, 4);
  const cell = Math.max(0.32, maxSpan / 48);

  // Precompute grid geometry per candidate axis
  const axisGrids = candidateAxes.map(([ux, uz]) => {
    const vx = -uz;
    const vz = ux;
    let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
    for (const [x, z] of cleanRing) {
      const u = x * ux + z * uz;
      const v = x * vx + z * vz;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    const W = Math.max(4, Math.min(64, Math.ceil((uMax - uMin) / cell)));
    const H = Math.max(4, Math.min(64, Math.ceil((vMax - vMin) / cell)));
    const inside = new Uint8Array(W * H);
    const uncovered = new Uint8Array(W * H);
    let totalInside = 0;
    for (let r = 0; r < H; r++) {
      const v = vMin + (r + 0.5) * cell;
      for (let c = 0; c < W; c++) {
        const u = uMin + (c + 0.5) * cell;
        const wx = ux * u + vx * v;
        const wz = uz * u + vz * v;
        if (pointInPoly(wx, wz, cleanRing)) {
          inside[r * W + c] = 1;
          uncovered[r * W + c] = 1;
          totalInside++;
        }
      }
    }
    return { ux, uz, vx, vz, uMin, vMin, W, H, inside, uncovered, totalInside };
  });

  const markWingCovered = (w: WingRect) => {
    for (const g of axisGrids) {
      for (let r = 0; r < g.H; r++) {
        const v = g.vMin + (r + 0.5) * cell;
        for (let c = 0; c < g.W; c++) {
          const idx = r * g.W + c;
          if (!g.uncovered[idx]) continue;
          const u = g.uMin + (c + 0.5) * cell;
          const wx = g.ux * u + g.vx * v;
          const wz = g.uz * u + g.vz * v;
          // Check inside wing rect (with tiny 0.35 m margin)
          const du = Math.abs((wx - w.cx) * w.ux + (wz - w.cz) * w.uz);
          const dv = Math.abs((wx - w.cx) * w.vx + (wz - w.cz) * w.vz);
          if (du <= w.halfU + 0.35 && dv <= w.halfV + 0.35) {
            g.uncovered[idx] = 0;
          }
        }
      }
    }
  };

  for (let wIdx = 0; wIdx < maxWings; wIdx++) {
    let bestCand: ReturnType<typeof findBestAxisWing> = null;
    for (const g of axisGrids) {
      // Stricter 0.92 purity prevents rectangular wings from protruding meters into adjacent streets/courtyards
      const cand = findBestAxisWing(g.inside, g.uncovered, g.W, g.H, g.uMin, g.vMin, cell, g.ux, g.uz, 0.92);
      if (cand && (!bestCand || cand.score > bestCand.score)) {
        bestCand = cand;
      }
    }
    if (!bestCand) break;

    const lenU = bestCand.u1 - bestCand.u0;
    const lenV = bestCand.v1 - bestCand.v0;
    const uncovArea = bestCand.uncovCount * cell * cell;
    // Stop adding tiny insignificant wings (< 6.5 m² uncovered or < 1.8 m wide)
    if (wIdx > 0 && (uncovArea < Math.max(6.5, area * 0.07) || Math.min(lenU, lenV) < 1.8)) {
      break;
    }

    const vx = -bestCand.uz;
    const vz = bestCand.ux;
    const uMid = (bestCand.u0 + bestCand.u1) * 0.5;
    const vMid = (bestCand.v0 + bestCand.v1) * 0.5;
    const cx = bestCand.ux * uMid + vx * vMid;
    const cz = bestCand.uz * uMid + vz * vMid;

    const rawW = makeWingRect(cx, cz, bestCand.ux, bestCand.uz, lenU * 0.5 + overhangM, lenV * 0.5 + overhangM);
    wings.push(rawW);
    markWingCovered(rawW);

    // Check remaining coverage on primary axis grid
    const g0 = axisGrids[0];
    let remUncov = 0;
    for (let i = 0; i < g0.uncovered.length; i++) remUncov += g0.uncovered[i];
    if (remUncov / Math.max(1, g0.totalInside) < 0.075) break;
  }

  // Snap secondary wings slightly deeper into the primary wing if they sit right adjacent (eliminates hair-thin seams!)
  if (wings.length >= 2) {
    const main = wings[0];
    for (let k = 1; k < wings.length; k++) {
      const sec = wings[k];
      const toMainU = (main.cx - sec.cx) * sec.ux + (main.cz - sec.cz) * sec.uz;
      const distU = Math.abs(toMainU);
      const ext = Math.min(main.halfV * 0.85, Math.max(0.35, distU - sec.halfU + main.halfV * 0.72));
      if (ext > 0.2 && distU > 0.5) {
        const dir = toMainU >= 0 ? 1 : -1;
        const shift = ext * 0.5 * dir;
        wings[k] = makeWingRect(
          sec.cx + sec.ux * shift,
          sec.cz + sec.uz * shift,
          sec.ux,
          sec.uz,
          sec.halfU + ext * 0.5,
          sec.halfV,
        );
      }
    }
  }

  if (wings.length === 0) {
    const cx = obb.ux * obb.uMid + obb.vx * obb.vMid;
    const cz = obb.uz * obb.uMid + obb.vz * obb.vMid;
    wings.push(makeWingRect(cx, cz, obb.ux, obb.uz, obb.lenU * 0.5 + overhangM, obb.lenV * 0.5 + overhangM));
  }

  return wings;
}

/** Clip a 3D roof ridge/hip edge so only the portion strictly inside `eaveRing` and above all OTHER wings remains visible */
function clipEdgeAgainstOtherWings(
  p0: [number, number, number],
  p1: [number, number, number],
  ownIdx: number,
  wingRoofs: WingRoof[],
  eaveRing: Array<[number, number]>,
): Array<[[number, number, number], [number, number, number]]> {
  const N = 20;
  const vis: boolean[] = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const x = p0[0] + (p1[0] - p0[0]) * t;
    const y = p0[1] + (p1[1] - p0[1]) * t;
    const z = p0[2] + (p1[2] - p0[2]) * t;
    let occluded = !pointInPoly(x, z, eaveRing);
    if (!occluded) {
      for (let m = 0; m < wingRoofs.length; m++) {
        if (m === ownIdx) continue;
        if (evalWingRoofH(wingRoofs[m], x, z) > y + 0.03) {
          occluded = true;
          break;
        }
      }
    }
    vis.push(!occluded);
  }

  const out: Array<[[number, number, number], [number, number, number]]> = [];
  let start = -1;
  for (let i = 0; i <= N; i++) {
    if (vis[i] && start === -1) start = i;
    const isEnd = (!vis[i] || i === N) && start !== -1;
    if (isEnd) {
      const end = vis[i] ? i : i - 1;
      if (end > start) {
        const t0 = start / N;
        const t1 = end / N;
        const a: [number, number, number] = [
          p0[0] + (p1[0] - p0[0]) * t0,
          p0[1] + (p1[1] - p0[1]) * t0,
          p0[2] + (p1[2] - p0[2]) * t0,
        ];
        const b: [number, number, number] = [
          p0[0] + (p1[0] - p0[0]) * t1,
          p0[1] + (p1[1] - p0[1]) * t1,
          p0[2] + (p1[2] - p0[2]) * t1,
        ];
        if (Math.hypot(b[0] - a[0], b[2] - a[2]) >= 0.35) {
          out.push([a, b]);
        }
      }
      start = -1;
    }
  }
  return out;
}

/**
 * Exact Intersecting-Wing Architectural Roof CSG Solver (shared 1:1 between 4K Isometric & 3D Libre!).
 * - For ANY convex footprint (rectangles, trapezoids, parallelograms, beveled Bordeaux corner blocks):
 *   computes the exact straight-skeleton lower-envelope hipped roof with 0.00 m overhang error!
 * - For concave footprints (L, T, U, stepped, courtyard blocks): decomposes into architectural wings,
 *   computes exact 2D convex-difference CSG (`F \ C_{m > F}`), and strictly clips every surviving face & edge to `eaveRing`
 *   so ZERO floating roof flaps ever protrude into neighboring streets or courtyards!
 */
export function solveArchitecturalRoof(
  rawRing: Array<[number, number]>,
  eaveY: number,
  ridgeH: number,
  fitHint?: RoofFitHint,
): ArchitecturalRoofResult {
  const cleanRing = simplifyFootprintRing(rawRing);
  const obb = computePrincipalAxis(cleanRing);
  const minSpan = Math.max(1.0, Math.min(obb.lenU, obb.lenV));
  let minEdge = minSpan;
  for (let i = 0; i < cleanRing.length; i++) {
    const a = cleanRing[i];
    const b = cleanRing[(i + 1) % cleanRing.length];
    const el = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (el > 0.25 && el < minEdge) minEdge = el;
  }
  const overhangM = Math.min(0.36, Math.max(0.14, Math.min(minSpan * 0.045, minEdge * 0.28)));
  const rawEave = offsetPolygonCcw(cleanRing, overhangM);
  const eaveRing = signedArea2(rawEave) > 0.2 ? normalizeCcwRing(rawEave) : cleanRing;

  // Dispatch directly to LiDAR-fitted 2-slope gable (U or V) or 1-slope monopente (shed) when requested!
  if (fitHint?.kind === 'gable_u' || fitHint?.kind === 'gable_v') {
    return solveGableRoof(cleanRing, eaveRing, eaveY, ridgeH, obb, fitHint.kind === 'gable_v');
  }
  if (fitHint?.kind === 'shed' && fitHint.shedUphillDir) {
    return solveShedRoof(cleanRing, eaveRing, eaveY, ridgeH, obb, fitHint.shedUphillDir);
  }

  // Fast exact path for ANY convex building (rectangles, trapezoids, parallelograms, beveled corner blocks!)
  if (isConvexCcw(eaveRing) && eaveRing.length <= 10) {
    return solveConvexHipRoof(eaveRing, eaveY, ridgeH, obb);
  }

  const wings = decomposeIntoArchitecturalWings(cleanRing, overhangM, obb);
  const eaveConvexParts = decomposeToConvexPolys(eaveRing);

  // Uniform physical roof slope across all wings, anchored so the widest main wing reaches `eaveY + ridgeH`
  let maxHalfV = 1.0;
  for (const w of wings) {
    if (w.halfV > maxHalfV) maxHalfV = w.halfV;
  }
  const tanPitch = Math.max(0.05, Math.min(0.65, ridgeH / maxHalfV));

  const wingRoofs = wings.map((w) => buildWingRoof(w, eaveY, tanPitch));

  const faces: RoofFace3D[] = [];
  const edges: RoofEdge3D[] = [];
  const valleyKeys = new Set<string>();

  for (let k = 0; k < wingRoofs.length; k++) {
    const wr = wingRoofs[k];

    for (let s = 0; s < wr.slopes.length; s++) {
      const sl = wr.slopes[s];
      let pieces: Array<Array<[number, number]>> = [normalizeCcwRing(sl.poly)];

      // Subtract every OTHER wing's strictly higher roof region `C_{m > F}`
      for (let m = 0; m < wingRoofs.length; m++) {
        if (m === k || pieces.length === 0) continue;
        const other = wingRoofs[m];

        // Deterministic tie-break so coplanar identical-height wing overlaps never z-fight
        const eps = m < k ? -1e-4 : 1e-4;

        let occ: Array<[number, number]> = [...other.wing.corners];
        for (let j = 0; j < 4; j++) {
          const pm = other.planes[j];
          const da = pm.ax - sl.plane.ax;
          const dz = pm.az - sl.plane.az;
          const dc = pm.c - sl.plane.c - eps;
          if (Math.hypot(da, dz) < 1e-5) {
            if (dc < 0) {
              occ = [];
              break;
            }
          } else {
            occ = clipPolyHalfPlane(occ, da, dz, dc);
            if (occ.length < 3) break;
          }
        }
        if (occ.length < 3) continue;

        const nextPieces: Array<Array<[number, number]>> = [];
        const cuts: Array<[[number, number], [number, number]]> = [];
        for (const p of pieces) {
          const sub = subtractConvexPoly(p, occ, cuts);
          for (const sp of sub) nextPieces.push(sp);
        }
        pieces = nextPieces;

        // Emit crisp metallic zinc valley (noue) along genuine slope-to-slope intersection seams inside eaveRing
        for (const [ca, cb] of cuts) {
          const mx = (ca[0] + cb[0]) * 0.5;
          const mz = (ca[1] + cb[1]) * 0.5;
          if (!pointInPoly(mx, mz, eaveRing)) continue;
          const ya = evalPlane(sl.plane, ca[0], ca[1]);
          const yb = evalPlane(sl.plane, cb[0], cb[1]);
          if (Math.max(ya, yb) < eaveY + 0.18) continue;
          const keyA = `${Math.round(ca[0] * 4)},${Math.round(ca[1] * 4)}`;
          const keyB = `${Math.round(cb[0] * 4)},${Math.round(cb[1] * 4)}`;
          const key = keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
          if (!valleyKeys.has(key)) {
            valleyKeys.add(key);
            edges.push({
              p0: [ca[0], ya, ca[1]],
              p1: [cb[0], yb, cb[1]],
              kind: 'valley',
            });
          }
        }
      }

      // Strictly clip every surviving slope piece against the building's true `eaveRing` footprint
      // so NO rectangular wing overhang can ever protrude into an adjacent street or courtyard!
      const clippedPieces: Array<Array<[number, number]>> = [];
      for (const poly of pieces) {
        if (poly.length < 3) continue;
        for (const cvx of eaveConvexParts) {
          const clipped = clipConvexPolyToConvex(poly, cvx);
          if (clipped.length >= 3 && Math.abs(signedArea2(clipped)) > 0.10) {
            clippedPieces.push(clipped);
          }
        }
      }

      // Emit surviving clean planar 3D faces (each piece is a convex polygon on `sl.plane`)
      for (const poly of clippedPieces) {
        const pts3: Array<[number, number, number]> = ensureUpwardWinding(
          poly.map(([x, z]) => [x, Math.min(eaveY + ridgeH, evalPlane(sl.plane, x, z)), z] as [number, number, number]),
        );

        let eaveVertCount = 0;
        for (const pt of pts3) {
          if (pt[1] <= eaveY + 0.08) eaveVertCount++;
        }
        const isOuterEave = eaveVertCount >= 2;

        faces.push({
          pts: pts3,
          eaveDir: sl.eaveDir,
          eaveOrigin: sl.eaveOrigin,
          normal: computeFaceNormal(pts3),
          isOuterEave,
        });
      }
    }

    // Clip this wing's ridge & 4 hip edges against eaveRing and all other wings so zero lines poke outside!
    if (wr.ridgeSeg) {
      for (const [a, b] of clipEdgeAgainstOtherWings(wr.ridgeSeg[0], wr.ridgeSeg[1], k, wingRoofs, eaveRing)) {
        edges.push({ p0: a, p1: b, kind: 'ridge' });
      }
    }
    for (const [ha, hb] of wr.hipSegs) {
      for (const [a, b] of clipEdgeAgainstOtherWings(ha, hb, k, wingRoofs, eaveRing)) {
        edges.push({ p0: a, p1: b, kind: 'hip' });
      }
    }
  }

  // Place chimney cleanly on the highest main ridge segment
  let bestRidge: RoofEdge3D | null = null;
  let bestScore = -1;
  for (const e of edges) {
    if (e.kind !== 'ridge') continue;
    const len = Math.hypot(e.p1[0] - e.p0[0], e.p1[2] - e.p0[2]);
    const hAvg = (e.p0[1] + e.p1[1]) * 0.5;
    const score = hAvg * 2.0 + len;
    if (score > bestScore) {
      bestScore = score;
      bestRidge = e;
    }
  }

  let chimneyPos: [number, number, number] | null = null;
  if (bestRidge) {
    chimneyPos = [
      bestRidge.p0[0] * 0.62 + bestRidge.p1[0] * 0.38,
      (bestRidge.p0[1] + bestRidge.p1[1]) * 0.5,
      bestRidge.p0[2] * 0.62 + bestRidge.p1[2] * 0.38,
    ];
  } else if (wingRoofs.length > 0 && pointInPoly(wingRoofs[0].wing.cx, wingRoofs[0].wing.cz, eaveRing)) {
    chimneyPos = [wingRoofs[0].wing.cx, wingRoofs[0].ridgeY, wingRoofs[0].wing.cz];
  }

  return { eaveRing, faces, edges, gableWalls: [], chimneyPos, obb };
}

