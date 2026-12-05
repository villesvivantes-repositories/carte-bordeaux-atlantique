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

export interface ArchitecturalRoofResult {
  eaveRing: Array<[number, number]>;
  faces: RoofFace3D[];
  edges: RoofEdge3D[];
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
      if (sinAng < 0.17 && dotAng > 0) continue;

      // Flatten tiny micro-notches (< 0.75 m perpendicular deviation)
      const acx = c[0] - a[0];
      const acz = c[1] - a[1];
      const acLen = Math.hypot(acx, acz) || 1;
      const perpDist = Math.abs((b[0] - a[0]) * acz - (b[1] - a[1]) * acx) / acLen;
      if (Math.min(lu, lv) < 1.05 && perpDist < 0.65) continue;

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

/**
 * Decomposes ANY complex concave French building footprint (L, T, U, stepped villa, or 135° bent boomerang villa)
 * into 1..3 clean intersecting architectural rectangular wings — just like real French carpentry!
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

  if (n <= 4 || (!hasReflex && fillRatio >= 0.85) || fillRatio >= 0.90) {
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
  const candidateAxes = edgeAxes.slice(0, 3).map((a) => [Math.cos(a.ang), Math.sin(a.ang)] as [number, number]);
  if (candidateAxes.length === 0) candidateAxes.push([obb.ux, obb.uz]);

  // Evaluate candidate grids along each wall orientation
  const wings: WingRect[] = [];
  const maxWings = area > 220 ? 4 : 3;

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
      const cand = findBestAxisWing(g.inside, g.uncovered, g.W, g.H, g.uMin, g.vMin, cell, g.ux, g.uz, 0.87);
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

    // Slight penetration (+0.35 m on interior junction ends, +overhangM on outer eaves)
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
      // Extend sec along its long axis toward main's center by up to half of main's width so the two ridges meet cleanly!
      const toMainU = (main.cx - sec.cx) * sec.ux + (main.cz - sec.cz) * sec.uz;
      const distU = Math.abs(toMainU);
      const ext = Math.min(main.halfV * 1.05, Math.max(0.4, distU - sec.halfU + main.halfV * 0.85));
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

/** Clip a 3D roof ridge/hip edge so only the portion strictly above all OTHER wings remains visible */
function clipEdgeAgainstOtherWings(
  p0: [number, number, number],
  p1: [number, number, number],
  ownIdx: number,
  wingRoofs: WingRoof[],
): Array<[[number, number, number], [number, number, number]]> {
  const N = 16;
  const vis: boolean[] = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const x = p0[0] + (p1[0] - p0[0]) * t;
    const y = p0[1] + (p1[1] - p0[1]) * t;
    const z = p0[2] + (p1[2] - p0[2]) * t;
    let occluded = false;
    for (let m = 0; m < wingRoofs.length; m++) {
      if (m === ownIdx) continue;
      if (evalWingRoofH(wingRoofs[m], x, z) > y + 0.03) {
        occluded = true;
        break;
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
 * - Decomposes any building (rectangle, square, L, T, U, stepped, or 135° bent boomerang villa) into 1..4 clean rectangular wings.
 * - Gives every wing the exact same physical roof pitch (so narrower wings tuck cleanly beneath taller main slopes!).
 * - Computes exact 2D convex-difference CSG (`F \ C_{m > F}`) so ZERO faces overlap, ZERO spikes/bowties/starbursts ever appear,
 *   and exact crisp valleys (noues), hips (arêtiers) and ridges (faîtages) form automatically!
 */
export function solveArchitecturalRoof(
  rawRing: Array<[number, number]>,
  eaveY: number,
  ridgeH: number,
): ArchitecturalRoofResult {
  const cleanRing = simplifyFootprintRing(rawRing);
  const obb = computePrincipalAxis(cleanRing);
  const minSpan = Math.max(1.0, Math.min(obb.lenU, obb.lenV));
  const overhangM = Math.min(0.42, Math.max(0.20, minSpan * 0.05));
  const rawEave = offsetPolygonCcw(cleanRing, overhangM);
  const eaveRing = signedArea2(rawEave) > 0.2 ? rawEave : cleanRing;

  const wings = decomposeIntoArchitecturalWings(cleanRing, overhangM, obb);

  // Uniform physical roof slope across all wings, anchored so the widest main wing reaches `eaveY + ridgeH`
  let maxHalfV = 1.0;
  for (const w of wings) {
    if (w.halfV > maxHalfV) maxHalfV = w.halfV;
  }
  const tanPitch = Math.max(0.26, Math.min(0.85, ridgeH / maxHalfV));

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

        // Convex region where Wing m's roof is higher than sl.plane:
        // Start with Wing m's outer rectangle and clip by all 4 planes: P_{m,j} >= sl.plane + eps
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

        // Emit crisp metallic zinc valley (noue) along genuine slope-to-slope intersection seams
        for (const [ca, cb] of cuts) {
          const ya = evalPlane(sl.plane, ca[0], ca[1]);
          const yb = evalPlane(sl.plane, cb[0], cb[1]);
          // Keep cuts that rise above eaveY (true intersecting roof valley, not an eave border)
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

      // Emit surviving clean planar 3D faces (each piece is a convex polygon on `sl.plane`)
      for (const poly of pieces) {
        if (poly.length < 3) continue;
        const pts3: Array<[number, number, number]> = ensureUpwardWinding(
          poly.map(([x, z]) => [x, evalPlane(sl.plane, x, z), z] as [number, number, number]),
        );

        // Check if this piece actually touches the outer eave line (y ≈ eaveY)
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

    // Clip this wing's ridge & 4 hip edges against all other wings so zero lines poke inside another roof!
    if (wr.ridgeSeg) {
      for (const [a, b] of clipEdgeAgainstOtherWings(wr.ridgeSeg[0], wr.ridgeSeg[1], k, wingRoofs)) {
        edges.push({ p0: a, p1: b, kind: 'ridge' });
      }
    }
    for (const [ha, hb] of wr.hipSegs) {
      for (const [a, b] of clipEdgeAgainstOtherWings(ha, hb, k, wingRoofs)) {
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
  } else if (wingRoofs.length > 0) {
    chimneyPos = [wingRoofs[0].wing.cx, wingRoofs[0].ridgeY, wingRoofs[0].wing.cz];
  }

  return { eaveRing, faces, edges, chimneyPos, obb };
}
