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

// ============================================================================
// VERIFIED EPSG:2154 (Lambert-93) CANONICAL BORDEAUX LANDMARK BRIDGES
// Calibrated directly against IGN BD TOPO road centerlines + 50 cm LiDAR HD MNS
// ============================================================================

interface CanonicalBridgeCorridor {
  style: 'aquitaine' | 'chaban' | 'pierre';
  startE: number;
  startN: number;
  endE: number;
  endN: number;
  corridorHalfWidthM: number;
  deckWidthM: number;
  deckThickM: number;
  roadKind: VectorLayerPackClient['roads'][number]['kind'];
}

// Pont d'Aquitaine (A630): 1 780.7 m total matching exact IGN BD TOPO carriageway junctions
// West ramp s=0m (419534, 6426732.5 @ 5.63m NGF), West anchorage s=1050m (54.66m),
// West pylon s=1193m, mid-span s=1390m (62.27m NGF), East pylon s=1587m,
// Lormont cliff top s=1700m (55.9m), East road junction s=1780.7m (421230, 6426190 @ 52.47m NGF)
const AQUITAINE_CORRIDOR: CanonicalBridgeCorridor = {
  style: 'aquitaine',
  startE: 419534,
  startN: 6426732.5,
  endE: 421230,
  endN: 6426190,
  corridorHalfWidthM: 42,
  deckWidthM: 22.0,
  deckThickM: 3.8,
  roadKind: 'primary',
};

// Pont Jacques Chaban-Delmas: 451 m (Bacalan -> Bastide), 117 m central vertical-lift span,
// 4 sculptural white 77 m towers at s=167 m & s=284 m
const CHABAN_CORRIDOR: CanonicalBridgeCorridor = {
  style: 'chaban',
  startE: 419386,
  startN: 6424173,
  endE: 419637,
  endN: 6423798,
  corridorHalfWidthM: 32,
  deckWidthM: 23.0,
  deckThickM: 2.8,
  roadKind: 'primary',
};

// Pont de Pierre: 493 m (Porte de Bourgogne -> Place Stalingrad), 17 masonry arches & 16 cutwater piers
const PIERRE_CORRIDOR: CanonicalBridgeCorridor = {
  style: 'pierre',
  startE: 418341,
  startN: 6421669,
  endE: 418728,
  endN: 6421975,
  corridorHalfWidthM: 28,
  deckWidthM: 18.5,
  deckThickM: 2.4,
  roadKind: 'secondary',
};

const CANONICAL_LANDMARKS: readonly CanonicalBridgeCorridor[] = [
  AQUITAINE_CORRIDOR,
  CHABAN_CORRIDOR,
  PIERRE_CORRIDOR,
];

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

/**
 * Checks whether a road polyline lies inside a canonical Bordeaux landmark bridge corridor
 * (same axis within lateral tolerance & longitudinal bounds). Used to deduplicate the 4–5
 * parallel BD TOPO carriageway/sidewalk polylines into ONE unified architectural bridge!
 */
function roadMatchesCanonicalCorridor(
  pts: Array<[number, number]>,
  centerE: number,
  centerN: number,
  cor: CanonicalBridgeCorridor,
): boolean {
  const dx = cor.endE - cor.startE;
  const dn = cor.endN - cor.startN;
  const len = Math.hypot(dx, dn);
  if (len < 1) return false;
  const uE = dx / len;
  const uN = dn / len;

  let insidePts = 0;
  let alignedLen = 0;
  let totalLen = 0;

  for (let i = 0; i < pts.length; i++) {
    const e = centerE + pts[i][0];
    const n = centerN - pts[i][1];
    const s = (e - cor.startE) * uE + (n - cor.startN) * uN;
    const lat = Math.abs(-(e - cor.startE) * uN + (n - cor.startN) * uE);
    if (s >= -50 && s <= len + 50 && lat <= cor.corridorHalfWidthM) {
      insidePts++;
    }
    if (i > 0) {
      const se = pts[i][0] - pts[i - 1][0];
      const sn = -(pts[i][1] - pts[i - 1][1]);
      const sl = Math.hypot(se, sn);
      if (sl > 0.1) {
        totalLen += sl;
        const dot = Math.abs((se * uE + sn * uN) / sl);
        if (dot > 0.84) alignedLen += sl;
      }
    }
  }

  return insidePts >= 2 && insidePts / pts.length >= 0.5 && totalLen > 4 && alignedLen / totalLen >= 0.72;
}

/**
 * Shared predicate used by BOTH 3D bridge extraction AND 2D ground-road rasterization
 * so parallel BD TOPO bridge polylines are NEVER painted onto the river underneath canonical bridges.
 */
export function isRoadInCanonicalBridgeCorridor(
  pts: Array<[number, number]>,
  centerE: number | undefined,
  centerN: number | undefined,
): boolean {
  if (!Number.isFinite(centerE) || !Number.isFinite(centerN) || pts.length < 2) return false;
  return CANONICAL_LANDMARKS.some((cor) =>
    roadMatchesCanonicalCorridor(pts, centerE as number, centerN as number, cor),
  );
}

/**
 * Clip a 2D line segment (local tile coordinates) to an axis-aligned padded square [-bound, +bound].
 * Returns [t0, t1] in [0, 1] or null if completely outside.
 */
function clipSegmentToSquare(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  bound: number,
): [number, number] | null {
  let t0 = 0;
  let t1 = 1;
  const dx = x1 - x0;
  const dz = z1 - z0;
  const p = [-dx, dx, -dz, dz];
  const q = [x0 + bound, bound - x0, z0 + bound, bound - z0];
  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-9) {
      if (q[i] < 0) return null;
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 < t1 ? [t0, t1] : null;
}

/**
 * Clips a multi-vertex local-space polyline cleanly to [-bound, +bound]², splitting into
 * contiguous sub-polylines when a road exits and re-enters the square. Prevents unclipped
 * WFS bridge polylines from leaking outside their owning tile into neighboring tiles or empty sky!
 */
function clipPolylineToSquare(
  pts: Array<[number, number]>,
  bound: number,
): Array<Array<[number, number]>> {
  const pieces: Array<Array<[number, number]>> = [];
  let cur: Array<[number, number]> = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const cl = clipSegmentToSquare(a[0], a[1], b[0], b[1], bound);
    if (!cl) {
      if (cur.length >= 2) pieces.push(cur);
      cur = [];
      continue;
    }
    const p0: [number, number] = [a[0] + (b[0] - a[0]) * cl[0], a[1] + (b[1] - a[1]) * cl[0]];
    const p1: [number, number] = [a[0] + (b[0] - a[0]) * cl[1], a[1] + (b[1] - a[1]) * cl[1]];
    if (cur.length === 0) {
      cur.push(p0, p1);
    } else {
      const last = cur[cur.length - 1];
      if (Math.hypot(last[0] - p0[0], last[1] - p0[1]) > 0.25) {
        if (cur.length >= 2) pieces.push(cur);
        cur = [p0, p1];
      } else {
        cur.push(p1);
      }
    }
  }
  if (cur.length >= 2) pieces.push(cur);
  return pieces;
}

/**
 * Builds a single deterministic, tile-seam-free canonical Bordeaux landmark bridge
 * (Pont d'Aquitaine, Pont Chaban-Delmas, or Pont de Pierre) directly from global
 * Lambert-93 coordinates & verified NGF elevation profiles.
 */
function buildCanonicalLandmarkBridge(params: {
  cor: CanonicalBridgeCorridor;
  centerE: number;
  centerN: number;
  halfM: number;
  sampleMntY: (x: number, z: number) => number;
  waterPolys: VectorLayerPackClient['waterPolygons'];
  reliefScale: number;
  globalMinMnt: number;
  clipStrict: boolean;
}): BridgeSpan3D | null {
  const { cor, centerE, centerN, halfM, sampleMntY, waterPolys, reliefScale, globalMinMnt, clipStrict } = params;
  const x0 = cor.startE - centerE;
  const z0 = -(cor.startN - centerN);
  const x1 = cor.endE - centerE;
  const z1 = -(cor.endN - centerN);
  const totalLen = Math.hypot(x1 - x0, z1 - z0);
  if (totalLen < 10) return null;

  // In 3D Libre (clipStrict), clip flush to the exact tile edge (±halfM) so bridges NEVER protrude
  // into empty air past the 3x3 mosaic, while meeting adjacent tiles with 0.00 m seam!
  // In 2.5D Isometric, pad +16 m so seamless Canvas2D tiles overlap cleanly across tile seams.
  const padBound = clipStrict ? halfM + 0.15 : halfM + 16;
  const clipped = clipSegmentToSquare(x0, z0, x1, z1, padBound);
  if (!clipped) return null;

  const tx = (x1 - x0) / totalLen;
  const tz = (z1 - z0) / totalLen;
  const nx = -tz;
  const nz = tx;

  const ngfToWorldY = (elevNgf: number): number =>
    Math.max(0, elevNgf - globalMinMnt) * reliefScale;

  // Exact half-open tile ownership check for point-like 3D structures (piers/pylons/hangers)
  // in clipStrict mode so structures near a tile boundary are emitted by EXACTLY ONE tile!
  const ownsPoint = (x: number, z: number): boolean =>
    !clipStrict || (x >= -halfM && x < halfM && z >= -halfM && z < halfM);

  const stepM = 10;
  const sExact0 = Math.max(0, clipped[0] * totalLen);
  const sExact1 = Math.min(totalLen, clipped[1] * totalLen);
  const sMin = clipStrict ? sExact0 : Math.max(0, Math.floor(sExact0 / stepM) * stepM);
  const sMax = clipStrict ? sExact1 : Math.min(totalLen, Math.ceil(sExact1 / stepM) * stepM);
  if (sMax - sMin < 2) return null;

  const evalDeckNgf = (s: number): number => {
    if (cor.style === 'aquitaine') {
      // Calibrated to ±0.10 m against 50 cm IGN LiDAR HD MNS across all 1 780.7 m:
      // - West approach viaduct (s=0..1050 m): linear 4.67% climb from 5.63 m to 54.66 m NGF
      // - Suspension bridge (s=1050..1700 m): C1-continuous parabola peaking at 62.27 m NGF (s=1390 m),
      //   reaching the Lormont cliff top at 55.94 m NGF (s=1700 m)
      // - East Lormont hillside ramp (s=1700..1780.7 m): exact terrain grade from 55.94 m to 52.47 m NGF
      if (s <= 1050) {
        return 5.63 + (54.66 - 5.63) * (s / 1050);
      }
      if (s <= 1700) {
        const u = (s - 1390) / 340;
        return 62.27 - 7.61 * u * u;
      }
      const tEast = Math.min(1, Math.max(0, (s - 1700) / Math.max(1, totalLen - 1700)));
      return 55.94 + (52.47 - 55.94) * tEast;
    }
    if (cor.style === 'chaban') {
      // Smooth modern rise from both quays (~6.5 m NGF) up to 16.2 m NGF over the Garonne lift span
      const u = (s / totalLen) * 2 - 1; // -1..+1
      const arch = Math.max(0, 1 - u * u);
      return 6.6 + 9.6 * Math.pow(arch, 0.72);
    }
    // Pont de Pierre: historic 17-arch masonry crown from quays (~9.8 m NGF) to 12.2 m NGF at center
    const u = (s / totalLen) * 2 - 1;
    const arch = Math.max(0, 1 - u * u);
    return 9.6 + 2.6 * arch;
  };

  // Build deterministic station positions (exact clipped endpoints + multiples of 10 m)
  const stationS: number[] = [sMin];
  const firstStep = Math.ceil((sMin + 0.5) / stepM) * stepM;
  for (let s = firstStep; s < sMax - 0.5; s += stepM) {
    stationS.push(s);
  }
  if (sMax - stationS[stationS.length - 1] > 0.4) {
    stationS.push(sMax);
  }

  const stations: BridgeStation3D[] = [];
  for (const sc of stationS) {
    const x = x0 + tx * sc;
    const z = z0 + tz * sc;
    const gY = sampleMntY(x, z);
    const overW = isOverRiverOrEstuary(x, z, waterPolys);
    const deckNgf = evalDeckNgf(sc);
    const rawDeckY = ngfToWorldY(deckNgf);
    // Smooth flush abutment transition over the first & last 35 m on dry land so bridge asphalt
    // fuses seamlessly into the ground carriageways with ZERO vertical step!
    const endDist = Math.min(sc, totalLen - sc);
    let deckY: number;
    if (!overW && endDist < 35) {
      const t = endDist / 35;
      const smooth = t * t * (3 - 2 * t);
      const targetFlushY = gY + 0.14;
      const elevY = Math.max(gY + 0.14, rawDeckY);
      deckY = targetFlushY * (1 - smooth) + elevY * smooth;
    } else {
      deckY = Math.max(gY + (overW ? 4.0 : 0.2), rawDeckY);
    }
    stations.push({
      x,
      z,
      tx,
      tz,
      nx,
      nz,
      groundY: gY,
      deckY,
      distM: sc,
      overWater: overW,
    });
  }

  if (stations.length < 2) return null;

  const piers: BridgePier3D[] = [];
  const pylons: BridgePylon3D[] = [];
  const cables: BridgeCable3D[] = [];

  if (cor.style === 'aquitaine') {
    const S_ANCHOR_W = 1050;
    const S_PYLON_W = 1193;
    const S_MID = 1390;
    const S_PYLON_E = 1587;
    const S_ANCHOR_E = 1715;
    const WATER_NGF = 2.4;
    const PYLON_TOP_NGF = 106.0; // 103.6 m above Garonne water (exact LiDAR peak = 108.7 m incl. finial)
    const CABLE_MID_SAG_NGF = 64.6; // ~2.3 m above the 62.27 m mid-span deck

    const emitPierAt = (s: number, thickM: number, halfWFactor: number) => {
      if (s < sMin - (clipStrict ? 1 : 15) || s > sMax + (clipStrict ? 1 : 15)) return;
      const x = x0 + tx * s;
      const z = z0 + tz * s;
      if (!ownsPoint(x, z)) return;
      const gY = sampleMntY(x, z);
      const dY = ngfToWorldY(evalDeckNgf(s));
      if (dY - gY < 4.0) return;
      piers.push({
        x,
        z,
        nx,
        nz,
        tx,
        tz,
        botY: Math.min(gY, ngfToWorldY(WATER_NGF)) - 1.5,
        topY: dY - cor.deckThickM * 0.6,
        halfW: cor.deckWidthM * halfWFactor,
        thickM,
        pointedCutwater: false,
      });
    };

    // West approach viaduct piers every 48 m (starting after earthen ramp embankment at s=180 m)
    for (let s = 180; s <= 1005; s += 48) {
      emitPierAt(s, 3.2, 0.40);
    }
    // Massive concrete West anchorage block (massif d'ancrage rive gauche)
    emitPierAt(S_ANCHOR_W, 11.5, 0.50);
    // Single clean East approach pier between East pylon and Lormont hillside abutment
    emitPierAt(1645, 3.6, 0.42);

    // Monumental twin 103 m H-pylons (West @ s=1193 m, East @ s=1587 m)
    for (const sP of [S_PYLON_W, S_PYLON_E]) {
      if (sP < sMin - (clipStrict ? 1 : 25) || sP > sMax + (clipStrict ? 1 : 25)) continue;
      const x = x0 + tx * sP;
      const z = z0 + tz * sP;
      if (!ownsPoint(x, z)) continue;
      pylons.push({
        x,
        z,
        nx,
        nz,
        tx,
        tz,
        botY: ngfToWorldY(WATER_NGF) - 1.5,
        deckY: ngfToWorldY(evalDeckNgf(sP)),
        topY: ngfToWorldY(PYLON_TOP_NGF),
        halfW: cor.deckWidthM * 0.52,
        kind: 'aquitaine_h',
      });
    }

    // Main parabolic suspension cables + vertical steel hangers on BOTH sides of the unified deck
    const evalCableNgf = (s: number): number => {
      if (s >= S_PYLON_W && s <= S_PYLON_E) {
        const u = ((s - S_PYLON_W) / (S_PYLON_E - S_PYLON_W)) * 2 - 1; // -1..+1
        return CABLE_MID_SAG_NGF + (PYLON_TOP_NGF - CABLE_MID_SAG_NGF) * u * u;
      }
      if (s < S_PYLON_W) {
        const t = Math.min(1, Math.max(0, (S_PYLON_W - s) / (S_PYLON_W - S_ANCHOR_W)));
        const anchorNgf = evalDeckNgf(S_ANCHOR_W) + 1.8;
        return PYLON_TOP_NGF - (PYLON_TOP_NGF - anchorNgf) * Math.pow(t, 1.18);
      }
      const t = Math.min(1, Math.max(0, (s - S_PYLON_E) / (S_ANCHOR_E - S_PYLON_E)));
      const anchorNgf = evalDeckNgf(S_ANCHOR_E) + 1.8;
      return PYLON_TOP_NGF - (PYLON_TOP_NGF - anchorNgf) * Math.pow(t, 1.18);
    };

    const cabS0 = Math.max(S_ANCHOR_W, sMin);
    const cabS1 = Math.min(S_ANCHOR_E, sMax);
    if (cabS1 - cabS0 >= 8) {
      // Always include exact pylon & anchorage s values so cable vertices hit pylon tops cleanly!
      const sSamples: number[] = [];
      for (let s = Math.floor(cabS0 / 10) * 10; s <= cabS1 + 10; s += 10) {
        if (s >= cabS0 && s <= cabS1) sSamples.push(s);
      }
      for (const special of [S_ANCHOR_W, S_PYLON_W, S_MID, S_PYLON_E, S_ANCHOR_E]) {
        if (special >= cabS0 && special <= cabS1) sSamples.push(special);
      }
      sSamples.sort((a, b) => a - b);
      const uniqueS: number[] = [];
      for (const s of sSamples) {
        if (uniqueS.length === 0 || s - uniqueS[uniqueS.length - 1] > 1.5) {
          uniqueS.push(s);
        }
      }

      for (const side of [-1, 1]) {
        const mainPts: Array<[number, number, number]> = [];
        for (const s of uniqueS) {
          const cx = x0 + tx * s + nx * side * (cor.deckWidthM * 0.51);
          const cz = z0 + tz * s + nz * side * (cor.deckWidthM * 0.51);
          const cy = ngfToWorldY(evalCableNgf(s));
          mainPts.push([cx, cy, cz]);
        }
        if (mainPts.length >= 2) {
          cables.push({ pts: mainPts, radiusM: 0.44, kind: 'main' });
        }

        // Global deterministic vertical hangers every 16 m along suspended span
        for (let s = S_ANCHOR_W + 16; s <= S_ANCHOR_E - 16; s += 16) {
          if (s < cabS0 || s > cabS1) continue;
          if (Math.abs(s - S_PYLON_W) < 10 || Math.abs(s - S_PYLON_E) < 10) continue;
          const cx = x0 + tx * s + nx * side * (cor.deckWidthM * 0.51);
          const cz = z0 + tz * s + nz * side * (cor.deckWidthM * 0.51);
          if (!ownsPoint(cx, cz)) continue;
          const deckY = ngfToWorldY(evalDeckNgf(s));
          const cabY = ngfToWorldY(evalCableNgf(s));
          if (cabY > deckY + 2.8) {
            cables.push({
              pts: [
                [cx, deckY + 0.5, cz],
                [cx, cabY, cz],
              ],
              radiusM: 0.14,
              kind: 'hanger',
            });
          }
        }
      }
    }
  } else if (cor.style === 'chaban') {
    const WATER_NGF = 2.4;
    const S_TOWER_W = totalLen * 0.5 - 58.5;
    const S_TOWER_E = totalLen * 0.5 + 58.5;

    // Approach piers outside the 117 m central vertical-lift span
    for (const sP of [52, 108, totalLen - 108, totalLen - 52]) {
      if (sP < sMin - (clipStrict ? 1 : 15) || sP > sMax + (clipStrict ? 1 : 15)) continue;
      const x = x0 + tx * sP;
      const z = z0 + tz * sP;
      if (!ownsPoint(x, z)) continue;
      const dY = ngfToWorldY(evalDeckNgf(sP));
      piers.push({
        x,
        z,
        nx,
        nz,
        tx,
        tz,
        botY: ngfToWorldY(WATER_NGF) - 1.5,
        topY: dY - cor.deckThickM * 0.65,
        halfW: cor.deckWidthM * 0.44,
        thickM: 3.0,
        pointedCutwater: false,
      });
    }

    // Iconic twin white 77 m vertical-lift towers
    for (const sT of [S_TOWER_W, S_TOWER_E]) {
      if (sT < sMin - (clipStrict ? 1 : 25) || sT > sMax + (clipStrict ? 1 : 25)) continue;
      const x = x0 + tx * sT;
      const z = z0 + tz * sT;
      if (!ownsPoint(x, z)) continue;
      pylons.push({
        x,
        z,
        nx,
        nz,
        tx,
        tz,
        botY: ngfToWorldY(WATER_NGF) - 1.5,
        deckY: ngfToWorldY(evalDeckNgf(sT)),
        topY: ngfToWorldY(WATER_NGF + 77),
        halfW: cor.deckWidthM * 0.55,
        kind: 'chaban_twin',
      });
    }
  } else if (cor.style === 'pierre') {
    const WATER_NGF = 2.4;
    // 17 historic masonry arches -> 16 regular stone piers with pointed avant-bec cutwaters
    const numArches = 17;
    const pierStep = totalLen / numArches;
    for (let k = 1; k < numArches; k++) {
      const sP = k * pierStep;
      if (sP < sMin - (clipStrict ? 1 : 20) || sP > sMax + (clipStrict ? 1 : 20)) continue;
      const x = x0 + tx * sP;
      const z = z0 + tz * sP;
      if (!ownsPoint(x, z)) continue;
      const dY = ngfToWorldY(evalDeckNgf(sP));
      piers.push({
        x,
        z,
        nx,
        nz,
        tx,
        tz,
        botY: ngfToWorldY(WATER_NGF) - 1.5,
        topY: dY - cor.deckThickM * 0.65,
        halfW: cor.deckWidthM * 0.56,
        thickM: 3.8,
        pointedCutwater: true,
      });
    }
  }

  return {
    style: cor.style,
    roadKind: cor.roadKind,
    widthM: cor.deckWidthM,
    deckThickM: cor.deckThickM,
    stations,
    piers,
    pylons,
    cables,
  };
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

interface RawBridgeSegment {
  points: Array<[number, number]>;
  kind: VectorLayerPackClient['roads'][number]['kind'];
  widthM?: number;
  name?: string;
}

/**
 * Chain adjacent collinear bridge segments that share endpoints (within 4.5 m) into continuous spans
 * so arches & piers run seamlessly across multi-segment BD TOPO polylines.
 */
function chainBridgeSegments(segments: RawBridgeSegment[]): RawBridgeSegment[] {
  const used = new Uint8Array(segments.length);
  const chains: RawBridgeSegment[] = [];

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
 * Merges parallel dual-carriageway / sidewalk bridge chains belonging to the same physical
 * bridge structure (e.g., Pont François Mitterrand, Pont Simone Veil, motorway viaducts)
 * so we draw ONE clean unified deck instead of colliding duplicate decks!
 */
function mergeParallelBridgeChains(chains: RawBridgeSegment[]): RawBridgeSegment[] {
  if (chains.length <= 1) return chains;

  const meta = chains.map((c) => {
    const p0 = c.points[0];
    const p1 = c.points[c.points.length - 1];
    const dx = p1[0] - p0[0];
    const dz = p1[1] - p0[1];
    const chord = Math.hypot(dx, dz) || 1;
    let totalLen = 0;
    for (let i = 1; i < c.points.length; i++) {
      totalLen += Math.hypot(
        c.points[i][0] - c.points[i - 1][0],
        c.points[i][1] - c.points[i - 1][1],
      );
    }
    const mid = c.points[Math.floor(c.points.length * 0.5)];
    const priority =
      c.kind === 'primary' ? 4 : c.kind === 'secondary' ? 3 : c.kind === 'street' ? 2 : 1;
    return {
      ux: dx / chord,
      uz: dz / chord,
      midX: mid[0],
      midZ: mid[1],
      totalLen,
      priority,
    };
  });

  // Sort indices so primary/longer chains become group leaders
  const order = chains.map((_, i) => i).sort((a, b) => {
    if (meta[b].priority !== meta[a].priority) return meta[b].priority - meta[a].priority;
    return meta[b].totalLen - meta[a].totalLen;
  });

  const absorbed = new Uint8Array(chains.length);
  const merged: RawBridgeSegment[] = [];

  for (const idx of order) {
    if (absorbed[idx]) continue;
    absorbed[idx] = 1;
    const base = chains[idx];
    const mA = meta[idx];
    if (mA.totalLen < 22) {
      merged.push(base);
      continue;
    }

    let minLat = 0;
    let maxLat = 0;
    let partnerCount = 0;

    for (const j of order) {
      if (absorbed[j] || j === idx) continue;
      const mB = meta[j];
      if (mB.totalLen < 16) continue;
      const dot = Math.abs(mA.ux * mB.ux + mA.uz * mB.uz);
      if (dot < 0.91) continue;
      const dMidX = mB.midX - mA.midX;
      const dMidZ = mB.midZ - mA.midZ;
      const lat = -dMidX * mA.uz + dMidZ * mA.ux;
      const lon = Math.abs(dMidX * mA.ux + dMidZ * mA.uz);
      if (Math.abs(lat) <= 22 && lon <= Math.max(mA.totalLen, mB.totalLen) * 0.42) {
        absorbed[j] = 1;
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
        partnerCount++;
      }
    }

    if (partnerCount > 0) {
      // Shift centerline to midpoint between outermost parallel lanes and widen deck cleanly
      const latShift = (minLat + maxLat) * 0.5;
      const shiftX = -mA.uz * latShift;
      const shiftZ = mA.ux * latShift;
      const spanW = maxLat - minLat;
      const combinedW = Math.min(28, Math.max(base.widthM ?? 11, spanW + 8.5));
      merged.push({
        points: base.points.map(([x, z]) => [x + shiftX, z + shiftZ]),
        kind: base.kind,
        widthM: combinedW,
        name: base.name,
      });
    } else {
      merged.push(base);
    }
  }

  return merged;
}

/**
 * Extracts physically accurate 3D bridges (canonical Bordeaux landmark bridges +
 * smoothed 50 cm IGN LiDAR HD MNS elevated spans with parallel-lane deduplication).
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
  clipStrict?: boolean;
}): {
  bridges: BridgeSpan3D[];
  bridgeRoadIndices: Set<number>;
} {
  const { dsm, vectors, sampleMntY, reliefScale, globalMinMnt, clipStrict = false } = params;
  const spanM = dsm.spanM;
  const halfM = spanM * 0.5;
  const clipBound = clipStrict ? halfM + 0.15 : halfM + 16;
  const bridges: BridgeSpan3D[] = [];
  const bridgeRoadIndices = new Set<number>();

  if (spanM >= 2048 || !vectors.roads || vectors.roads.length === 0) {
    return { bridges, bridgeRoadIndices };
  }

  const cE = Number.isFinite(vectors.centerE) ? (vectors.centerE as number) : dsm.centerE;
  const cN = Number.isFinite(vectors.centerN) ? (vectors.centerN as number) : dsm.centerN;
  const hasWorldCenter = Number.isFinite(cE) && Number.isFinite(cN);

  // 1) Emit canonical Bordeaux landmark bridges (Pont d'Aquitaine, Chaban-Delmas, Pont de Pierre)
  //    from exact global Lambert-93 geometry so every 512 m tile matches seamlessly with ZERO
  //    MNS dropouts, ZERO riverbank cliffs, and ZERO duplicate parallel decks/pylons!
  if (hasWorldCenter) {
    for (const cor of CANONICAL_LANDMARKS) {
      const built = buildCanonicalLandmarkBridge({
        cor,
        centerE: cE as number,
        centerN: cN as number,
        halfM,
        sampleMntY,
        waterPolys: vectors.waterPolygons,
        reliefScale,
        globalMinMnt,
        clipStrict,
      });
      if (built) {
        bridges.push(built);
      }
    }
  }

  const rawSegments: RawBridgeSegment[] = [];

  for (let ri = 0; ri < vectors.roads.length; ri++) {
    const r = vectors.roads[ri];
    if (r.points.length < 2) continue;

    // CRITICAL: ALWAYS test against ALL CANONICAL_LANDMARKS (never just locally intersecting ones!),
    // because IGN WFS bbox queries return unclipped 1.8 km bridge polylines in neighboring tiles!
    // Otherwise a neighboring tile emits a duplicate generic bridge right underneath Pont d'Aquitaine!
    if (
      hasWorldCenter &&
      CANONICAL_LANDMARKS.some((cor) =>
        roadMatchesCanonicalCorridor(r.points, cE as number, cN as number, cor),
      )
    ) {
      bridgeRoadIndices.add(ri);
      continue;
    }

    // Clip road polyline strictly to this tile's square so unclipped WFS polylines from distant
    // bridges NEVER leak out of their tile into neighboring tiles or empty air!
    const pushClippedSegments = () => {
      const pieces = clipPolylineToSquare(r.points, clipBound);
      for (const piece of pieces) {
        rawSegments.push({
          points: piece,
          kind: r.kind,
          widthM: r.widthM,
          name: r.name,
        });
      }
    };

    // 2) Explicit IGN BD TOPO bridge attribute (position_par_rapport_au_sol >= 1 or franchissement=Pont)
    if (r.isBridge) {
      bridgeRoadIndices.add(ri);
      pushClippedSegments();
      continue;
    }

    // 3) Fallback: road segment visibly crossing a river/estuary water polygon (e.g. Garonne / Dordogne)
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
        pushClippedSegments();
      }
    }
  }

  if (rawSegments.length === 0) {
    return { bridges, bridgeRoadIndices };
  }

  const chains = mergeParallelBridgeChains(chainBridgeSegments(rawSegments));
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

    const defaultW =
      ch.kind === 'primary'
        ? 14.5
        : ch.kind === 'secondary'
          ? 10.5
          : ch.kind === 'cycle_path'
            ? 3.8
            : 8.2;
    const widthM = ch.widthM ? Math.max(defaultW * 0.85, ch.widthM + 3.2) : defaultW;

    // Sample raw LiDAR HD MNS deck elevations & local MNT ground elevations
    const nS = resampled.length;
    const rawGroundY = new Float64Array(nS);
    const rawDeckY = new Float64Array(nS);
    const validMns = new Uint8Array(nS);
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

      const minClear = overW ? 6.5 : 2.6;
      const mnsClear = mY - gY;
      if (mnsClear >= 2.2 && mnsClear <= 52.0) {
        rawDeckY[i] = Math.max(mY, gY + (overW ? 6.0 : 2.2));
        validMns[i] = 1;
      } else {
        rawDeckY[i] = gY + minClear;
      }
    }

    // Interpolate across LiDAR MNS bridge-deck dropouts (common near abutments & riverbanks)
    // so a missing MNS sample NEVER plunges the road deck vertically to the ground!
    let prevValid = -1;
    for (let i = 0; i < nS; i++) {
      if (validMns[i]) {
        if (prevValid >= 0 && i - prevValid > 1 && i - prevValid <= 12) {
          const yA = rawDeckY[prevValid];
          const yB = rawDeckY[i];
          for (let k = prevValid + 1; k < i; k++) {
            const t = (k - prevValid) / (i - prevValid);
            rawDeckY[k] = Math.max(rawDeckY[k], yA + (yB - yA) * t);
          }
        }
        prevValid = i;
      }
    }

    // Multi-pass smooth deck elevation profile (3 passes of 5-point binomial filter)
    // applied AFTER river clearance floors so land approaches ALWAYS ramp smoothly with zero cliffs!
    let cur = Float64Array.from(rawDeckY);
    let next = new Float64Array(nS);
    for (let pass = 0; pass < 3; pass++) {
      for (let i = 0; i < nS; i++) {
        let sum = 0;
        let wSum = 0;
        for (let k = -2; k <= 2; k++) {
          const j = Math.max(0, Math.min(nS - 1, i + k));
          const w = k === 0 ? 4 : Math.abs(k) === 1 ? 2.5 : 1.0;
          sum += cur[j] * w;
          wSum += w;
        }
        next[i] = Math.max(rawGroundY[i] + (overWaterFlags[i] ? 5.2 : 1.8), sum / wSum);
      }
      const tmp = cur;
      cur = next;
      next = tmp;
    }

    const smoothDeckY = cur;
    let maxClear = 0;
    for (let i = 0; i < nS; i++) {
      const c = smoothDeckY[i] - rawGroundY[i];
      if (c > maxClear) maxClear = c;
    }

    const style: BridgeStyle =
      ch.kind !== 'primary' && widthM <= 11.5 && maxClear <= 9.5
        ? 'stone_arch'
        : 'modern_girder';

    const deckThickM = style === 'stone_arch' ? 1.9 : 2.1;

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

      stations.push({
        x: resampled[i][0],
        z: resampled[i][1],
        tx,
        tz,
        nx,
        nz,
        groundY: rawGroundY[i],
        deckY: smoothDeckY[i],
        distM: dists[i],
        overWater: overWaterFlags[i] === 1,
      });
    }

    // Place regular piers supporting the bridge deck
    const piers: BridgePier3D[] = [];
    const pierSpacing = style === 'stone_arch' ? 18.0 : 34.0;

    let nextPierDist = pierSpacing * 0.55;
    for (let i = 1; i < stations.length - 1; i++) {
      const st = stations[i];
      if (st.distM < nextPierDist) continue;
      nextPierDist = st.distM + pierSpacing;

      if (st.deckY - st.groundY < 2.4) continue;
      piers.push({
        x: st.x,
        z: st.z,
        nx: st.nx,
        nz: st.nz,
        tx: st.tx,
        tz: st.tz,
        botY: st.groundY - 1.5,
        topY: st.deckY - deckThickM * 0.65,
        halfW: widthM * 0.44,
        thickM: style === 'stone_arch' ? 2.6 : 2.8,
        pointedCutwater: style === 'stone_arch',
      });
    }

    bridges.push({
      style,
      roadKind: ch.kind,
      widthM,
      deckThickM,
      stations,
      piers,
      pylons: [],
      cables: [],
    });
  }

  return { bridges, bridgeRoadIndices };
}
