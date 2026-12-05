import {
  pointInRing,
  sampleGrid,
  type DecodedDsmPack,
  type VectorLayerPackClient,
} from './ignMultipassSynthesizer';

export type BridgeStyle =
  | 'aquitaine'
  | 'chaban'
  | 'pierre'
  | 'stone_arch'
  | 'modern_girder';

export interface BridgeStation3D {
  x: number;
  z: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  groundY: number;
  deckY: number;
  distM: number;
  overWater: boolean;
}

export interface BridgePier3D {
  x: number;
  z: number;
  nx: number;
  nz: number;
  tx: number;
  tz: number;
  botY: number;
  topY: number;
  halfW: number;
  thickM: number;
  pointedCutwater: boolean;
}

export interface BridgePylon3D {
  x: number;
  z: number;
  nx: number;
  nz: number;
  tx: number;
  tz: number;
  botY: number;
  deckY: number;
  topY: number;
  halfW: number;
  kind: 'aquitaine_h' | 'chaban_twin';
}

export interface BridgeCable3D {
  pts: Array<[number, number, number]>;
  radiusM: number;
  kind: 'main' | 'hanger';
}

export interface BridgeSpan3D {
  style: BridgeStyle;
  roadKind: VectorLayerPackClient['roads'][number]['kind'];
  widthM: number;
  deckThickM: number;
  stations: BridgeStation3D[];
  piers: BridgePier3D[];
  pylons: BridgePylon3D[];
  cables: BridgeCable3D[];
}

// Verified EPSG:2154 (Lambert-93) landmark bridge corridors across Bordeaux & Garonne
const AQUITAINE_CENTER: [number, number] = [420827, 6426277];
const AQUITAINE_PYLON_W: [number, number] = [420660, 6426386];
const AQUITAINE_PYLON_E: [number, number] = [420994, 6426168];

const CHABAN_CENTER: [number, number] = [419516, 6424023];
const CHABAN_TOWER_W: [number, number] = [419468, 6424056];
const CHABAN_TOWER_E: [number, number] = [419564, 6423990];

const PIERRE_CENTER: [number, number] = [418562, 6421798];

function isOverRiverOrEstuary(
  x: number,
  z: number,
  waterPolys: VectorLayerPackClient['waterPolygons'],
): boolean {
  for (let i = 0; i < waterPolys.length; i++) {
    const wp = waterPolys[i];
    if (wp.kind !== 'river' && wp.kind !== 'estuary' && wp.kind !== 'bassin') continue;
    if (!pointInRing(x, z, wp.ring)) continue;
    let inHole = false;
    if (wp.holes) {
      for (const h of wp.holes) {
        if (pointInRing(x, z, h)) {
          inHole = true;
          break;
        }
      }
    }
    if (!inHole) return true;
  }
  return false;
}

function classifyBridgeStyle(
  midX: number,
  midZ: number,
  centerE: number | undefined,
  centerN: number | undefined,
  name: string | undefined,
  roadKind: VectorLayerPackClient['roads'][number]['kind'],
  widthM: number,
  maxClearanceM: number,
): BridgeStyle {
  const lowName = (name ?? '').toLowerCase();
  if (lowName.includes('aquitaine')) return 'aquitaine';
  if (lowName.includes('chaban')) return 'chaban';
  if (lowName.includes('pont de pierre')) return 'pierre';

  if (Number.isFinite(centerE) && Number.isFinite(centerN)) {
    const e = centerE! + midX;
    const n = centerN! - midZ;
    if (Math.hypot(e - AQUITAINE_CENTER[0], n - AQUITAINE_CENTER[1]) < 880) {
      return 'aquitaine';
    }
    if (Math.hypot(e - CHABAN_CENTER[0], n - CHABAN_CENTER[1]) < 360) {
      return 'chaban';
    }
    if (Math.hypot(e - PIERRE_CENTER[0], n - PIERRE_CENTER[1]) < 340) {
      return 'pierre';
    }
  }

  if (roadKind !== 'primary' && widthM <= 11.5 && maxClearanceM <= 9.5) {
    return 'stone_arch';
  }
  return 'modern_girder';
}

function resamplePolyline(
  pts: Array<[number, number]>,
  stepM: number,
): Array<[number, number]> {
  if (pts.length < 2) return pts;
  const out: Array<[number, number]> = [pts[0]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const segLen = Math.hypot(dx, dz);
    if (segLen < 0.05) continue;
    let d = stepM - carry;
    while (d < segLen) {
      const t = d / segLen;
      out.push([a[0] + dx * t, a[1] + dz * t]);
      d += stepM;
    }
    carry = segLen - (d - stepM);
  }
  const last = pts[pts.length - 1];
  const prev = out[out.length - 1];
  if (Math.hypot(last[0] - prev[0], last[1] - prev[1]) > 0.8) {
    out.push(last);
  }
  return out;
}

/**
 * Chain adjacent collinear bridge segments that share endpoints (within 4 m) into continuous spans
 * so arches, piers & suspension cables run seamlessly across multi-segment BD TOPO polylines.
 */
function chainBridgeSegments(
  segments: Array<{
    points: Array<[number, number]>;
    kind: VectorLayerPackClient['roads'][number]['kind'];
    widthM?: number;
    name?: string;
  }>,
) {
  const used = new Uint8Array(segments.length);
  const chains: Array<{
    points: Array<[number, number]>;
    kind: VectorLayerPackClient['roads'][number]['kind'];
    widthM?: number;
    name?: string;
  }> = [];

  for (let i = 0; i < segments.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let pts = [...segments[i].points];
    const kind = segments[i].kind;
    let widthM = segments[i].widthM;
    let name = segments[i].name;

    let extended = true;
    while (extended) {
      extended = false;
      const head = pts[0];
      const tail = pts[pts.length - 1];
      for (let j = 0; j < segments.length; j++) {
        if (used[j] || segments[j].kind !== kind) continue;
        const cand = segments[j].points;
        const cHead = cand[0];
        const cTail = cand[cand.length - 1];
        if (Math.hypot(tail[0] - cHead[0], tail[1] - cHead[1]) < 4.5) {
          pts = pts.concat(cand.slice(1));
        } else if (Math.hypot(tail[0] - cTail[0], tail[1] - cTail[1]) < 4.5) {
          pts = pts.concat([...cand].reverse().slice(1));
        } else if (Math.hypot(head[0] - cTail[0], head[1] - cTail[1]) < 4.5) {
          pts = cand.slice(0, -1).concat(pts);
        } else if (Math.hypot(head[0] - cHead[0], head[1] - cHead[1]) < 4.5) {
          pts = [...cand].reverse().slice(0, -1).concat(pts);
        } else {
          continue;
        }
        used[j] = 1;
        if (!widthM && segments[j].widthM) widthM = segments[j].widthM;
        if (!name && segments[j].name) name = segments[j].name;
        extended = true;
        break;
      }
    }
    chains.push({ points: pts, kind, widthM, name });
  }
  return chains;
}

/**
 * Extracts physically accurate 3D bridges (deck elevation from 50 cm IGN LiDAR HD MNS,
 * piers, masonry arches, and iconic Bordeaux superstructures: Pont d'Aquitaine suspension pylons/cables,
 * Pont Chaban-Delmas vertical-lift towers, Pont de Pierre 17 stone arches).
 *
 * Also returns the set of road indices that are elevated bridges so ground-road rendering
 * skips painting sunken flat asphalt onto the river underneath them!
 */
export function extractBridges3D(params: {
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  sampleMntY: (x: number, z: number) => number;
  reliefScale: number;
  globalMinMnt: number;
}): {
  bridges: BridgeSpan3D[];
  bridgeRoadIndices: Set<number>;
} {
  const { dsm, vectors, sampleMntY, reliefScale, globalMinMnt } = params;
  const spanM = dsm.spanM;
  const halfM = spanM * 0.5;
  const bridges: BridgeSpan3D[] = [];
  const bridgeRoadIndices = new Set<number>();

  if (spanM >= 2048 || !vectors.roads || vectors.roads.length === 0) {
    return { bridges, bridgeRoadIndices };
  }

  const rawSegments: Array<{
    points: Array<[number, number]>;
    kind: VectorLayerPackClient['roads'][number]['kind'];
    widthM?: number;
    name?: string;
  }> = [];

  for (let ri = 0; ri < vectors.roads.length; ri++) {
    const r = vectors.roads[ri];
    if (r.points.length < 2) continue;

    // 1) Explicit IGN BD TOPO bridge attribute (position_par_rapport_au_sol >= 1 or franchissement=Pont)
    if (r.isBridge) {
      bridgeRoadIndices.add(ri);
      rawSegments.push({
        points: r.points,
        kind: r.kind,
        widthM: r.widthM,
        name: r.name,
      });
      continue;
    }

    // 2) Fallback: road segment visibly crossing a river/estuary water polygon (e.g. Garonne / Dordogne)
    if (vectors.waterPolygons.length > 0 && r.kind !== 'forest_track') {
      let waterPts = 0;
      let totalChecks = 0;
      for (let i = 0; i < r.points.length; i++) {
        const [px, pz] = r.points[i];
        totalChecks++;
        if (isOverRiverOrEstuary(px, pz, vectors.waterPolygons)) waterPts++;
        if (i > 0) {
          const mx = (r.points[i - 1][0] + px) * 0.5;
          const mz = (r.points[i - 1][1] + pz) * 0.5;
          totalChecks++;
          if (isOverRiverOrEstuary(mx, mz, vectors.waterPolygons)) waterPts++;
        }
      }
      if (waterPts >= 2 && waterPts / Math.max(1, totalChecks) >= 0.35) {
        bridgeRoadIndices.add(ri);
        rawSegments.push({
          points: r.points,
          kind: r.kind,
          widthM: r.widthM,
          name: r.name,
        });
      }
    }
  }

  if (rawSegments.length === 0) {
    return { bridges, bridgeRoadIndices };
  }

  const chains = chainBridgeSegments(rawSegments);
  const sampleMnsWorldY = (x: number, z: number): number => {
    const cx = Math.max(-halfM + 1, Math.min(halfM - 1, x));
    const cz = Math.max(-halfM + 1, Math.min(halfM - 1, z));
    const mns = sampleGrid(dsm.mns, dsm.size, spanM, cx, cz);
    return Math.max(0, mns - globalMinMnt) * reliefScale;
  };

  for (const ch of chains) {
    const resampled = resamplePolyline(ch.points, 9.0);
    if (resampled.length < 2) continue;

    // Total length check (skip micro 3m culverts)
    let totalLen = 0;
    for (let i = 1; i < resampled.length; i++) {
      totalLen += Math.hypot(
        resampled[i][0] - resampled[i - 1][0],
        resampled[i][1] - resampled[i - 1][1],
      );
    }
    if (totalLen < 12) continue;

    const midPt = resampled[Math.floor(resampled.length * 0.5)];
    const defaultW =
      ch.kind === 'primary'
        ? 14.5
        : ch.kind === 'secondary'
          ? 10.5
          : ch.kind === 'cycle_path'
            ? 3.8
            : 8.2;
    let widthM = ch.widthM ? Math.max(defaultW * 0.85, ch.widthM + 3.2) : defaultW;

    // Sample raw LiDAR HD MNS deck elevations & local MNT ground elevations
    const nS = resampled.length;
    const rawGroundY = new Float64Array(nS);
    const rawDeckY = new Float64Array(nS);
    const overWaterFlags = new Uint8Array(nS);
    const dists = new Float64Array(nS);

    for (let i = 0; i < nS; i++) {
      const [x, z] = resampled[i];
      if (i > 0) {
        dists[i] =
          dists[i - 1] + Math.hypot(x - resampled[i - 1][0], z - resampled[i - 1][1]);
      }
      const gY = sampleMntY(x, z);
      const mY = sampleMnsWorldY(x, z);
      const overW = isOverRiverOrEstuary(x, z, vectors.waterPolygons);
      overWaterFlags[i] = overW ? 1 : 0;
      rawGroundY[i] = gY;
      // Keep real LiDAR MNS height when clearly elevated above MNT/water, else minimum realistic bridge clearance
      const minClear = overW ? 4.4 : 2.6;
      const mnsClear = mY - gY;
      rawDeckY[i] =
        mnsClear >= 2.0 && mnsClear <= 62.0
          ? mY
          : gY + minClear;
    }

    // Smooth deck elevation profile (5-point Gaussian-like filter so trucks/pylon hits never dent the road deck!)
    const smoothDeckY = new Float64Array(nS);
    let maxClear = 0;
    for (let i = 0; i < nS; i++) {
      let sum = 0;
      let wSum = 0;
      for (let k = -2; k <= 2; k++) {
        const j = Math.max(0, Math.min(nS - 1, i + k));
        const w = k === 0 ? 4 : Math.abs(k) === 1 ? 2.5 : 1.0;
        sum += rawDeckY[j] * w;
        wSum += w;
      }
      smoothDeckY[i] = Math.max(rawGroundY[i] + (overWaterFlags[i] ? 3.8 : 1.8), sum / wSum);
      const c = smoothDeckY[i] - rawGroundY[i];
      if (c > maxClear) maxClear = c;
    }

    const style = classifyBridgeStyle(
      midPt[0],
      midPt[1],
      vectors.centerE,
      vectors.centerN,
      ch.name,
      ch.kind,
      widthM,
      maxClear,
    );

    // Refine authentic width & vertical deck clearance for Bordeaux's signature landmarks
    if (style === 'aquitaine') {
      widthM = Math.max(widthM, 19.5);
    } else if (style === 'chaban') {
      widthM = Math.max(widthM, 21.0);
    } else if (style === 'pierre') {
      widthM = Math.max(widthM, 18.0);
    }

    const deckThickM =
      style === 'aquitaine'
        ? 3.2
        : style === 'chaban'
          ? 2.8
          : style === 'pierre'
            ? 2.4
            : style === 'stone_arch'
              ? 1.9
              : 2.1;

    // Build oriented stations along the deck
    const stations: BridgeStation3D[] = [];
    for (let i = 0; i < nS; i++) {
      const pPrev = resampled[Math.max(0, i - 1)];
      const pNext = resampled[Math.min(nS - 1, i + 1)];
      const dx = pNext[0] - pPrev[0];
      const dz = pNext[1] - pPrev[1];
      const len = Math.hypot(dx, dz) || 1;
      const tx = dx / len;
      const tz = dz / len;
      const nx = -tz;
      const nz = tx;

      // Enforce realistic minimum navigation clearance for major Garonne crossings if MNS had water dropouts
      let dy = smoothDeckY[i];
      if (overWaterFlags[i]) {
        if (style === 'aquitaine') {
          // Pont d'Aquitaine climbs smoothly to ~53 m navigation clearance at main channel!
          const wE = (vectors.centerE ?? AQUITAINE_CENTER[0]) + resampled[i][0];
          const wN = (vectors.centerN ?? AQUITAINE_CENTER[1]) - resampled[i][1];
          const dCenter = Math.hypot(wE - AQUITAINE_CENTER[0], wN - AQUITAINE_CENTER[1]);
          const archCurve = Math.max(0, 1 - Math.pow(dCenter / 560, 2));
          const targetClear = (14 + 36 * archCurve) * Math.min(1.15, reliefScale);
          dy = Math.max(dy, rawGroundY[i] + targetClear);
        } else if (style === 'chaban') {
          dy = Math.max(dy, rawGroundY[i] + 13.5);
        } else if (style === 'pierre') {
          const wE = (vectors.centerE ?? PIERRE_CENTER[0]) + resampled[i][0];
          const wN = (vectors.centerN ?? PIERRE_CENTER[1]) - resampled[i][1];
          const dCenter = Math.hypot(wE - PIERRE_CENTER[0], wN - PIERRE_CENTER[1]);
          const crown = Math.max(0, 1 - Math.pow(dCenter / 260, 2));
          dy = Math.max(dy, rawGroundY[i] + 7.5 + 3.6 * crown);
        } else {
          dy = Math.max(dy, rawGroundY[i] + 7.2);
        }
      }

      stations.push({
        x: resampled[i][0],
        z: resampled[i][1],
        tx,
        tz,
        nx,
        nz,
        groundY: rawGroundY[i],
        deckY: dy,
        distM: dists[i],
        overWater: overWaterFlags[i] === 1,
      });
    }

    // Place regular piers supporting the bridge deck
    const piers: BridgePier3D[] = [];
    const pierSpacing =
      style === 'pierre'
        ? 27.5
        : style === 'stone_arch'
          ? 18.0
          : style === 'aquitaine'
            ? 46.0
            : style === 'chaban'
              ? 44.0
              : 34.0;

    let nextPierDist = pierSpacing * 0.55;
    for (let i = 1; i < stations.length - 1; i++) {
      const st = stations[i];
      if (st.distM < nextPierDist) continue;
      nextPierDist = st.distM + pierSpacing;

      // Keep main central navigation channel open under Pont d'Aquitaine (394 m main span!) and Chaban lift span (117 m!)
      if (style === 'aquitaine' && Number.isFinite(vectors.centerE) && Number.isFinite(vectors.centerN)) {
        const wE = vectors.centerE! + st.x;
        const wN = vectors.centerN! - st.z;
        if (Math.hypot(wE - AQUITAINE_CENTER[0], wN - AQUITAINE_CENTER[1]) < 188) {
          continue;
        }
      }
      if (style === 'chaban' && Number.isFinite(vectors.centerE) && Number.isFinite(vectors.centerN)) {
        const wE = vectors.centerE! + st.x;
        const wN = vectors.centerN! - st.z;
        if (Math.hypot(wE - CHABAN_CENTER[0], wN - CHABAN_CENTER[1]) < 56) {
          continue;
        }
      }

      if (st.deckY - st.groundY < 2.2) continue;
      piers.push({
        x: st.x,
        z: st.z,
        nx: st.nx,
        nz: st.nz,
        tx: st.tx,
        tz: st.tz,
        botY: st.groundY - 1.5,
        topY: st.deckY - deckThickM * 0.65,
        halfW: widthM * (style === 'pierre' ? 0.56 : 0.44),
        thickM: style === 'pierre' ? 3.8 : style === 'stone_arch' ? 2.6 : 2.8,
        pointedCutwater: style === 'pierre' || style === 'stone_arch',
      });
    }

    // Landmark superstructures (pylons + suspension cables + hangers!)
    const pylons: BridgePylon3D[] = [];
    const cables: BridgeCable3D[] = [];

    if (style === 'aquitaine' && Number.isFinite(vectors.centerE) && Number.isFinite(vectors.centerN)) {
      const cE = vectors.centerE!;
      const cN = vectors.centerN!;
      const pylonCoords: Array<[number, number]> = [AQUITAINE_PYLON_W, AQUITAINE_PYLON_E];
      const pylonStations: Array<{ st: BridgeStation3D; topY: number }> = [];

      // Find nearest station on deck for each of the 2 monumental H-pylons (if inside or near this tile!)
      for (const [pE, pN] of pylonCoords) {
        const px = pE - cE;
        const pz = -(pN - cN);
        // Project onto bridge axis via closest station
        let bestIdx = -1;
        let bestD = Infinity;
        for (let i = 0; i < stations.length; i++) {
          const d = Math.hypot(stations[i].x - px, stations[i].z - pz);
          if (d < bestD) {
            bestD = d;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0 && bestD < 55) {
          const st = stations[bestIdx];
          const topY = st.groundY + 102 * Math.min(1.12, reliefScale);
          pylons.push({
            x: st.x,
            z: st.z,
            nx: st.nx,
            nz: st.nz,
            tx: st.tx,
            tz: st.tz,
            botY: st.groundY - 2.0,
            deckY: st.deckY,
            topY,
            halfW: widthM * 0.54,
            kind: 'aquitaine_h',
          });
          pylonStations.push({ st, topY });
        }
      }

      // Synthesize iconic parabolic main suspension cables + vertical steel hangers on BOTH sides of the deck!
      const pWx = AQUITAINE_PYLON_W[0] - cE;
      const pWz = -(AQUITAINE_PYLON_W[1] - cN);
      const pEx = AQUITAINE_PYLON_E[0] - cE;
      const pEz = -(AQUITAINE_PYLON_E[1] - cN);
      const spanDx = pEx - pWx;
      const spanDz = pEz - pWz;
      const mainSpanLen = Math.hypot(spanDx, spanDz) || 394;
      const ux = spanDx / mainSpanLen;
      const uz = spanDz / mainSpanLen;
      const midEaveRef = stations[Math.floor(stations.length * 0.5)];
      const waterFloorY = midEaveRef.groundY;
      const pylonTopGlobal = waterFloorY + 102 * Math.min(1.12, reliefScale);
      const midSagY = waterFloorY + 54 * Math.min(1.12, reliefScale);

      const evalCableY = (x: number, z: number, deckY: number): number => {
        const s = (x - pWx) * ux + (z - pWz) * uz;
        if (s >= 0 && s <= mainSpanLen) {
          const u = (s / mainSpanLen) * 2 - 1; // -1 at West pylon, 0 at center, +1 at East pylon
          return midSagY + (pylonTopGlobal - midSagY) * u * u;
        }
        const outside = s < 0 ? -s : s - mainSpanLen;
        const sideSpan = 165;
        const t = Math.min(1, outside / sideSpan);
        const drop = (pylonTopGlobal - (deckY + 2.5)) * (1 - Math.pow(1 - t, 1.75));
        return Math.max(deckY + 1.8, pylonTopGlobal - drop);
      };

      for (const side of [-1, 1]) {
        const mainPts: Array<[number, number, number]> = [];
        for (let i = 0; i < stations.length; i++) {
          const st = stations[i];
          const wE = cE + st.x;
          const wN = cN - st.z;
          if (Math.hypot(wE - AQUITAINE_CENTER[0], wN - AQUITAINE_CENTER[1]) > 370) continue;
          const cx = st.x + st.nx * side * (widthM * 0.52);
          const cz = st.z + st.nz * side * (widthM * 0.52);
          const cy = evalCableY(st.x, st.z, st.deckY);
          mainPts.push([cx, cy, cz]);

          // Vertical steel suspentes every ~2 stations (~18 m)
          if (i % 2 === 0 && cy > st.deckY + 3.2) {
            cables.push({
              pts: [
                [cx, st.deckY + 0.6, cz],
                [cx, cy, cz],
              ],
              radiusM: 0.14,
              kind: 'hanger',
            });
          }
        }
        if (mainPts.length >= 2) {
          cables.push({ pts: mainPts, radiusM: 0.42, kind: 'main' });
        }
      }
    } else if (style === 'chaban' && Number.isFinite(vectors.centerE) && Number.isFinite(vectors.centerN)) {
      const cE = vectors.centerE!;
      const cN = vectors.centerN!;
      for (const [tE, tN] of [CHABAN_TOWER_W, CHABAN_TOWER_E]) {
        const px = tE - cE;
        const pz = -(tN - cN);
        let bestIdx = -1;
        let bestD = Infinity;
        for (let i = 0; i < stations.length; i++) {
          const d = Math.hypot(stations[i].x - px, stations[i].z - pz);
          if (d < bestD) {
            bestD = d;
            bestIdx = i;
          }
        }
        if (bestIdx >= 0 && bestD < 45) {
          const st = stations[bestIdx];
          pylons.push({
            x: st.x,
            z: st.z,
            nx: st.nx,
            nz: st.nz,
            tx: st.tx,
            tz: st.tz,
            botY: st.groundY - 2.0,
            deckY: st.deckY,
            topY: st.groundY + 77 * Math.min(1.12, reliefScale),
            halfW: widthM * 0.56,
            kind: 'chaban_twin',
          });
        }
      }
    }

    bridges.push({
      style,
      roadKind: ch.kind,
      widthM,
      deckThickM,
      stations,
      piers,
      pylons,
      cables,
    });
  }

  return { bridges, bridgeRoadIndices };
}
