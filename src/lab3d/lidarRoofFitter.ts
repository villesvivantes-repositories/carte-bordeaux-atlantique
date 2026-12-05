import {
  computePrincipalAxis,
  offsetPolygonCcw,
  pointInRing,
  polygonArea,
  sampleGrid,
  type DecodedDsmPack,
} from './ignMultipassSynthesizer';

export type FittedRoofKind = 'flat' | 'gable_u' | 'gable_v' | 'hip' | 'shed';

export interface LidarRoofFit {
  kind: FittedRoofKind;
  /** Confidence 0..1 based on interior sample count and model separation */
  confidence: number;
  /** Measured robust interior roof relief (p90 - p15 in meters) */
  mnsRelief: number;
  /** Measured LiDAR eave height above local MNT (meters), or null if unreliable */
  eaveH: number | null;
  /** Measured LiDAR ridge rise above eave (meters) */
  ridgeH: number;
  /** For 'shed' roofs: unit uphill direction [sx, sz] in world (x, z) */
  shedUphillDir?: [number, number];
  /** Number of pure interior LiDAR MNS samples used */
  sampleCount: number;
  /** Best fitted model RMSE (meters) */
  rmse: number;
  /** Flat-plane RMSE (meters) */
  flatRmse: number;
}

interface SamplePt {
  du: number;
  dv: number;
  h: number;
}

/**
 * Closed-form 1D least squares fit for h ≈ c - k * x with physical slope clamp k ∈ [minK, maxK].
 */
function fitSlope1D(
  xs: Float64Array,
  hs: Float64Array,
  n: number,
  minK: number,
  maxK: number,
): { k: number; c: number; rmse: number } {
  let sumX = 0;
  let sumH = 0;
  for (let i = 0; i < n; i++) {
    sumX += xs[i];
    sumH += hs[i];
  }
  const mx = sumX / n;
  const mh = sumH / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    num += dx * (hs[i] - mh);
    den += dx * dx;
  }
  const rawK = den > 1e-4 ? -num / den : minK;
  const k = Math.max(minK, Math.min(maxK, rawK));
  const c = mh + k * mx;
  let sqErr = 0;
  for (let i = 0; i < n; i++) {
    const e = hs[i] - (c - k * xs[i]);
    sqErr += e * e;
  }
  return { k, c, rmse: Math.sqrt(sqErr / n) };
}

/**
 * Direct 50 cm IGN LiDAR HD MNS Roof Reconstruction:
 * Samples pure interior pixels of `dsm.mns` (eroded inward from party walls to avoid taller-neighbor bleed!),
 * trims chimney/antenna outliers, and fits 5 physical architectural roof models via closed-form least squares:
 *  - flat    : terrace / acrotère roof
 *  - gable_u : 2-slope ridge along long axis U
 *  - gable_v : 2-slope ridge along short axis V (classic narrow-frontage Bordeaux échoppes & terraced rowhouses!)
 *  - hip     : 4-slope constant-pitch hipped roof
 *  - shed    : 1-slope monopente / appentis aligned to building walls
 */
export function fitLidarRoof(
  ring: Array<[number, number]>,
  obb: ReturnType<typeof computePrincipalAxis>,
  dsm: DecodedDsmPack,
  mntAtCenter: number,
  bdtopoHeightM: number,
): LidarRoofFit {
  const spanM = dsm.spanM;
  const halfM = spanM * 0.5;
  const area = polygonArea(ring);
  const minorSpan = Math.max(1.0, Math.min(obb.lenU, obb.lenV));
  const majorSpan = Math.max(minorSpan, Math.max(obb.lenU, obb.lenV));
  const hu = obb.lenU * 0.5;
  const hv = obb.lenV * 0.5;
  const fillRatio = area / Math.max(1, obb.lenU * obb.lenV);

  // Erode footprint inward so adjacent taller party walls in dense Bordeaux blocks don't contaminate roof samples!
  const erodeM = Math.min(0.85, Math.max(0.32, minorSpan * 0.14));
  const eroded = offsetPolygonCcw(ring, -erodeM);
  const sampleRing = eroded.length >= 3 && polygonArea(eroded) >= Math.max(2.2, area * 0.28) ? eroded : ring;

  // Dense OBB-aligned interior sampling grid (~0.65..1.25 m step, capped to <= 16x16 for speed)
  const stepU = Math.max(0.65, obb.lenU / 14);
  const stepV = Math.max(0.65, obb.lenV / 14);
  const nU = Math.max(3, Math.min(15, Math.round(obb.lenU / stepU)));
  const nV = Math.max(3, Math.min(15, Math.round(obb.lenV / stepV)));

  const rawPts: SamplePt[] = [];
  for (let iv = 0; iv < nV; iv++) {
    const dv = -hv + ((iv + 0.5) / nV) * obb.lenV;
    const v = obb.vMid + dv;
    for (let iu = 0; iu < nU; iu++) {
      const du = -hu + ((iu + 0.5) / nU) * obb.lenU;
      const u = obb.uMid + du;
      const wx = obb.ux * u + obb.vx * v;
      const wz = obb.uz * u + obb.vz * v;
      if (Math.abs(wx) > halfM - 0.5 || Math.abs(wz) > halfM - 0.5) continue;
      if (!pointInRing(wx, wz, sampleRing)) continue;
      const mnsVal = sampleGrid(dsm.mns, dsm.size, spanM, wx, wz);
      if (!Number.isFinite(mnsVal)) continue;
      const h = mnsVal - mntAtCenter;
      if (h > 1.6 && h < 85) {
        rawPts.push({ du, dv, h });
      }
    }
  }

  if (rawPts.length < 6) {
    return {
      kind: 'hip',
      confidence: 0,
      mnsRelief: 0,
      eaveH: null,
      ridgeH: 2.0,
      sampleCount: rawPts.length,
      rmse: 9.9,
      flatRmse: 9.9,
    };
  }

  // Robust percentile stats + outlier trimming (ignores chimneys, skylights, antennae, or overhanging tree tips)
  const sortedH = rawPts.map((p) => p.h).sort((a, b) => a - b);
  const p15 = sortedH[Math.floor((sortedH.length - 1) * 0.15)];
  const p50 = sortedH[Math.floor((sortedH.length - 1) * 0.50)];
  const p90 = sortedH[Math.floor((sortedH.length - 1) * 0.90)];
  const mnsRelief = Math.max(0, p90 - p15);

  const loCut = p15 - 1.1;
  const hiCut = p90 + 1.4;
  const pts = rawPts.filter((p) => p.h >= loCut && p.h <= hiCut);
  const n = pts.length;
  if (n < 6) {
    return {
      kind: 'hip',
      confidence: 0,
      mnsRelief,
      eaveH: null,
      ridgeH: Math.max(1.3, Math.min(3.2, mnsRelief * 0.9)),
      sampleCount: n,
      rmse: 9.9,
      flatRmse: 9.9,
    };
  }

  const hs = new Float64Array(n);
  let meanH = 0;
  for (let i = 0; i < n; i++) {
    hs[i] = pts[i].h;
    meanH += pts[i].h;
  }
  meanH /= n;

  // Model 0: FLAT roof
  let flatSq = 0;
  for (let i = 0; i < n; i++) {
    const d = hs[i] - meanH;
    flatSq += d * d;
  }
  const flatRmse = Math.sqrt(flatSq / n);

  // Sample-density confidence factor
  const densityConf = Math.min(1, n / 18);

  // Guard against overhanging trees on small low buildings: only trust LiDAR eave height when consistent with BD TOPO
  const trustHeight =
    n >= 9 &&
    p50 >= 2.6 &&
    (bdtopoHeightM <= 3.2 || Math.abs(p50 - bdtopoHeightM) <= Math.max(5.5, bdtopoHeightM * 0.45));

  // Unmistakably flat terrace roof (low RMS & tight IQR across interior roof deck)
  if (flatRmse <= 0.34 && mnsRelief <= 0.85 && area >= 22) {
    return {
      kind: 'flat',
      confidence: densityConf * Math.max(0.55, Math.min(0.98, 1 - flatRmse / 0.55)),
      mnsRelief,
      eaveH: trustHeight ? Math.max(3.0, p50) : null,
      ridgeH: 0.42,
      sampleCount: n,
      rmse: flatRmse,
      flatRmse,
    };
  }

  // Detect any reflex (concave) corner so L/T/U/courtyard blocks never receive single-axis gable/shed planes!
  let hasReflex = false;
  const rn = ring.length;
  for (let i = 0; i < rn; i++) {
    const a = ring[(i - 1 + rn) % rn];
    const b = ring[i];
    const c = ring[(i + 1) % rn];
    const ux = b[0] - a[0];
    const uz = b[1] - a[1];
    const vx = c[0] - b[0];
    const vz = c[1] - b[1];
    const cross = ux * vz - uz * vx;
    const scale = Math.hypot(ux, uz) * Math.hypot(vx, vz);
    if (scale > 0.4 && cross / scale < -0.14) {
      hasReflex = true;
      break;
    }
  }
  const isComplexConcave = hasReflex || (rn > 5 && fillRatio < 0.88);

  // Model 1: GABLE ALONG U (ridge parallel to long axis U, slopes along V)
  const xsGableU = new Float64Array(n);
  for (let i = 0; i < n; i++) xsGableU[i] = Math.abs(pts[i].dv);
  const maxKU = Math.min(0.78, Math.max(0.24, 4.4 / Math.max(1.2, hv)));
  const fitGableU = fitSlope1D(xsGableU, hs, n, 0.16, maxKU);

  // Model 2: GABLE ALONG V (ridge parallel to short axis V — street-parallel Bordeaux échoppes & narrow rowhouses!)
  const xsGableV = new Float64Array(n);
  for (let i = 0; i < n; i++) xsGableV[i] = Math.abs(pts[i].du);
  const maxKV = Math.min(0.75, Math.max(0.22, 4.2 / Math.max(1.2, hu)));
  const fitGableV = fitSlope1D(xsGableV, hs, n, 0.16, maxKV);

  // Model 3: HIP 4-SLOPE (exact 45°-plan hip distance function)
  const xsHip = new Float64Array(n);
  const ridgeHalfLen = Math.max(0, hu - hv);
  for (let i = 0; i < n; i++) {
    xsHip[i] = Math.max(Math.abs(pts[i].dv), Math.abs(pts[i].du) - ridgeHalfLen);
  }
  const fitHip = fitSlope1D(xsHip, hs, n, 0.16, maxKU);

  // Model 4: SHED / MONOPENTE (test 4 wall-aligned uphill directions: +U, -U, +V, -V)
  const shedDirs: Array<{ sign: number; isV: boolean; dir: [number, number]; halfSpan: number }> = [
    { sign: 1, isV: false, dir: [obb.ux, obb.uz], halfSpan: hu },
    { sign: -1, isV: false, dir: [-obb.ux, -obb.uz], halfSpan: hu },
    { sign: 1, isV: true, dir: [obb.vx, obb.vz], halfSpan: hv },
    { sign: -1, isV: true, dir: [-obb.vx, -obb.vz], halfSpan: hv },
  ];
  let bestShed = { rmse: Infinity, k: 0, c: meanH, dir: [obb.vx, obb.vz] as [number, number], span: obb.lenV };
  const xsShed = new Float64Array(n);
  for (const sd of shedDirs) {
    // Distance downhill from high edge = halfSpan - sign * coord
    for (let i = 0; i < n; i++) {
      const coord = sd.isV ? pts[i].dv : pts[i].du;
      xsShed[i] = sd.halfSpan - sd.sign * coord;
    }
    const maxKShed = Math.min(0.45, Math.max(0.18, 3.2 / Math.max(1.5, sd.halfSpan * 2)));
    const f = fitSlope1D(xsShed, hs, n, 0.14, maxKShed);
    if (f.rmse < bestShed.rmse) {
      bestShed = { rmse: f.rmse, k: f.k, c: f.c, dir: sd.dir, span: sd.halfSpan * 2 };
    }
  }

  const bestPitchedRmse = Math.min(fitGableU.rmse, fitGableV.rmse, fitHip.rmse, bestShed.rmse);

  // If NO pitched model improves meaningfully over a flat plane and relief is modest -> flat terrace roof!
  if (
    area >= 32 &&
    bestPitchedRmse > flatRmse * 0.86 &&
    mnsRelief < 1.25 &&
    flatRmse < 0.62
  ) {
    return {
      kind: 'flat',
      confidence: densityConf * 0.72,
      mnsRelief,
      eaveH: trustHeight ? Math.max(3.0, p50) : null,
      ridgeH: 0.42,
      sampleCount: n,
      rmse: flatRmse,
      flatRmse,
    };
  }

  // Complex concave multi-wing footprints keep intersecting-wing 'hip' CSG with measured LiDAR ridge height
  if (isComplexConcave) {
    const ridgeH = Math.max(1.3, Math.min(3.8, fitHip.k * hv));
    const eaveEst = fitHip.c - ridgeH;
    return {
      kind: 'hip',
      confidence: densityConf * 0.7,
      mnsRelief,
      eaveH: trustHeight && eaveEst >= 2.6 ? eaveEst : null,
      ridgeH,
      sampleCount: n,
      rmse: fitHip.rmse,
      flatRmse,
    };
  }

  // Score pitched models with mild architectural regularization so 50 cm LiDAR noise stays crisp & coherent:
  // - Gable along U or V wins cleanly on terraced Bordeaux rowhouses & échoppes where the ridge reaches both party walls
  // - Hip wins cleanly on detached 4-slope houses where both ends drop toward the eaves
  // - Shed wins only on genuine smaller monopente annexes / appentis (never large multi-story Bordeaux blocks)
  const allowShed = area < 155 && minorSpan < 10.5 && fillRatio >= 0.86;
  const scoreGableU = fitGableU.rmse;
  const scoreGableV = fitGableV.rmse + (majorSpan > minorSpan * 2.1 ? 0.12 : 0.015);
  const scoreHip = fitHip.rmse + 0.02;
  const scoreShed = allowShed ? bestShed.rmse + 0.14 : Infinity;

  let kind: FittedRoofKind = 'gable_u';
  let bestScore = scoreGableU;
  let bestRmse = fitGableU.rmse;
  let ridgeH = fitGableU.k * hv;
  let eaveEst = fitGableU.c - ridgeH;
  let shedUphillDir: [number, number] | undefined;

  if (scoreGableV < bestScore) {
    kind = 'gable_v';
    bestScore = scoreGableV;
    bestRmse = fitGableV.rmse;
    ridgeH = fitGableV.k * hu;
    eaveEst = fitGableV.c - ridgeH;
  }
  if (scoreHip < bestScore) {
    kind = 'hip';
    bestScore = scoreHip;
    bestRmse = fitHip.rmse;
    ridgeH = fitHip.k * hv;
    eaveEst = fitHip.c - ridgeH;
  }
  if (scoreShed < bestScore) {
    kind = 'shed';
    bestScore = scoreShed;
    bestRmse = bestShed.rmse;
    ridgeH = bestShed.k * bestShed.span;
    eaveEst = bestShed.c - ridgeH;
    shedUphillDir = bestShed.dir;
  }

  const sep = Math.max(0, (flatRmse - bestRmse) / Math.max(0.25, flatRmse));
  const confidence = Math.max(0.25, Math.min(0.96, densityConf * (0.45 + sep * 0.85)));

  return {
    kind,
    confidence,
    mnsRelief,
    eaveH: trustHeight && eaveEst >= 2.6 ? eaveEst : null,
    ridgeH: Math.max(1.0, Math.min(4.4, ridgeH)),
    shedUphillDir,
    sampleCount: n,
    rmse: bestRmse,
    flatRmse,
  };
}
