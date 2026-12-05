import type { MapOrientation } from './types.js';

/**
 * Exact IAG GRS80 / RGF93 Lambert-93 (EPSG:2154) projection (IGN ALG0003 & ALG0004).
 * Sub-centimeter accuracy across metropolitan France.
 */
const GRS80_E = 0.0818191910428158;
const L93_LC = (3.0 * Math.PI) / 180.0;
const L93_N = 0.725607765053267;
const L93_C = 11754255.426096;
const L93_XS = 700000.0;
const L93_YS = 12655612.049876;

/** Exact isometric orthographic pitch: atan(1 / sqrt(2)) = 35.26438968° */
export const ISO_PITCH_DEG = 35.264389682754654;
export const ISO_PITCH_RAD = (ISO_PITCH_DEG * Math.PI) / 180;

/** Target constant cartographic scale: 256 m projected width = 1024 px (0.25 m/px) */
export const TILE_PROJECTED_SPAN_M = 256;
export const TILE_NATIVE_PX = 1024;
export const METERS_PER_PIXEL = TILE_PROJECTED_SPAN_M / TILE_NATIVE_PX; // 0.25 m/px

/**
 * Level 2 seamless overlap lattice (~18.75% overlap):
 * Every tile keeps its exact 256 m x 256 m (1024 px = 0.25 m/px) scale and 512 m IGN capture,
 * while neighboring centers are spaced 208 m apart in screen space -> exact 48 m (192 px) shared
 * overlap strip on every edge for radiometric matching + 2-band Laplacian multi-band blending.
 */
export const TILE_OVERLAP_STEP_M = 208;
export const TILE_OVERLAP_MARGIN_M = TILE_PROJECTED_SPAN_M - TILE_OVERLAP_STEP_M; // 48 m
export const TILE_OVERLAP_RATIO = TILE_OVERLAP_MARGIN_M / TILE_PROJECTED_SPAN_M; // 0.1875

/**
 * Capture footprint fetched from IGN WMS/WFS for each 256m projected tile:
 * At 35.264° pitch and 45° azimuth, a 256m x 256m orthographic screen covers
 * max |dE| = max |dN| = (128 + 128 * sqrt(3)) / sqrt(2) = 247.28 m from center.
 * Using 512 m x 512 m (±256 m) guarantees 100% pixel coverage with zero corner gaps
 * across all 4 isometric orientations (SE, NE, SO, NO) and top-down PLAN.
 */
export const IGN_CAPTURE_SPAN_M = 512;

export function wgs84ToLambert93(lonDeg: number, latDeg: number): { E: number; N: number } {
  const lon = (lonDeg * Math.PI) / 180;
  const lat = (latDeg * Math.PI) / 180;
  const s = Math.sin(lat);
  const L =
    0.5 * Math.log((1 + s) / (1 - s)) -
    (GRS80_E / 2) * Math.log((1 + GRS80_E * s) / (1 - GRS80_E * s));
  const R = L93_C * Math.exp(-L93_N * L);
  const gamma = L93_N * (lon - L93_LC);
  return {
    E: L93_XS + R * Math.sin(gamma),
    N: L93_YS - R * Math.cos(gamma),
  };
}

export function lambert93ToWgs84(E: number, N: number): { lon: number; lat: number } {
  const dx = E - L93_XS;
  const dy = L93_YS - N;
  const R = Math.hypot(dx, dy);
  const gamma = Math.atan2(dx, dy);
  const lon = L93_LC + gamma / L93_N;
  const L = -Math.log(R / L93_C) / L93_N;

  // Iterative isometric latitude inversion (converges in 6 steps to <1e-12 rad)
  let lat = 2 * Math.atan(Math.exp(L)) - Math.PI / 2;
  for (let i = 0; i < 8; i++) {
    const s = Math.sin(lat);
    lat =
      2 *
        Math.atan(
          Math.exp(L) * Math.pow((1 + GRS80_E * s) / (1 - GRS80_E * s), GRS80_E / 2),
        ) -
      Math.PI / 2;
  }

  return {
    lon: (lon * 180) / Math.PI,
    lat: (lat * 180) / Math.PI,
  };
}

/** Snap any Lambert-93 point to the canonical 256 m metric tile grid center */
export function snapToTile256(E: number, N: number): {
  tileX: number;
  tileY: number;
  centerE: number;
  centerN: number;
} {
  const tileX = Math.floor(E / TILE_PROJECTED_SPAN_M);
  const tileY = Math.floor(N / TILE_PROJECTED_SPAN_M);
  return {
    tileX,
    tileY,
    centerE: tileX * TILE_PROJECTED_SPAN_M + TILE_PROJECTED_SPAN_M / 2,
    centerN: tileY * TILE_PROJECTED_SPAN_M + TILE_PROJECTED_SPAN_M / 2,
  };
}

export function makeTileId(centerE: number, centerN: number): string {
  return `E${Math.round(centerE)}_N${Math.round(centerN)}`;
}

/**
 * Camera direction & ground screen-basis vectors for each fixed orientation.
 * World convention in Three.js:
 *   +X = East (+dE)
 *   +Y = Altitude Up (+dZ)
 *   -Z = North (+dN), so +Z = South (-dN)
 */
export function getCameraDirection(view: MapOrientation): {
  camPos: [number, number, number];
  up: [number, number, number];
  /** Ground (dE, dN) vector corresponding to +1 meter right on screen */
  screenRightEN: [number, number];
  /** Ground (dE, dN) vector corresponding to +1 meter up on screen */
  screenUpEN: [number, number];
  /** Clockwise degrees from screen-up to Geographic North (for Wind Rose) */
  northArrowDeg: number;
} {
  const dist = 600;
  if (view === 'PLAN') {
    return {
      camPos: [0, dist, 0.001],
      up: [0, 0, -1],
      screenRightEN: [1, 0],
      screenUpEN: [0, 1],
      northArrowDeg: 0,
    };
  }

  const horiz = dist * Math.cos(ISO_PITCH_RAD);
  const vert = dist * Math.sin(ISO_PITCH_RAD);
  const diag = horiz / Math.SQRT2;
  const invSqrt2 = Math.SQRT1_2;
  // Moving 1m vertically on screen in 35.264° pitch corresponds to sqrt(3) meters on the horizontal ground plane
  const groundUpScale = Math.SQRT2 / Math.sqrt(2 / 3); // = sqrt(3) = 1.73205

  switch (view) {
    case 'SE':
      // Camera positioned to the South-East (+X, +Z), looking North-West (-X, -Z)
      return {
        camPos: [diag, vert, diag],
        up: [0, 1, 0],
        screenRightEN: [invSqrt2, invSqrt2], // NE
        screenUpEN: [-invSqrt2 * groundUpScale, invSqrt2 * groundUpScale], // NW
        northArrowDeg: 45,
      };
    case 'NE':
      // Camera positioned to the North-East (+X, -Z), looking South-West (-X, +Z)
      return {
        camPos: [diag, vert, -diag],
        up: [0, 1, 0],
        screenRightEN: [-invSqrt2, invSqrt2], // NW
        screenUpEN: [-invSqrt2 * groundUpScale, -invSqrt2 * groundUpScale], // SW
        northArrowDeg: -45,
      };
    case 'NO':
      // Camera positioned to the North-West (-X, -Z), looking South-East (+X, +Z)
      return {
        camPos: [-diag, vert, -diag],
        up: [0, 1, 0],
        screenRightEN: [-invSqrt2, -invSqrt2], // SW
        screenUpEN: [invSqrt2 * groundUpScale, -invSqrt2 * groundUpScale], // SE
        northArrowDeg: -135,
      };
    case 'SO':
      // Camera positioned to the South-West (-X, +Z), looking North-East (+X, -Z)
      return {
        camPos: [-diag, vert, diag],
        up: [0, 1, 0],
        screenRightEN: [invSqrt2, -invSqrt2], // SE
        screenUpEN: [invSqrt2 * groundUpScale, invSqrt2 * groundUpScale], // NE
        northArrowDeg: 135,
      };
  }
}

/**
 * Computes the exact Lambert-93 centers for a seamless 2x2 screen-space mosaic
 * centered around (baseCenterE, baseCenterN) for any orientation.
 * When stepM = 256 m, tiles stitch edge-to-edge (512 m block).
 * When stepM = 208 m (Level 2 overlap), tiles share a 48 m (192 px) overlap band (464 m block).
 */
export function getSeamless2x2Centers(
  baseCenterE: number,
  baseCenterN: number,
  view: MapOrientation,
  stepM = TILE_PROJECTED_SPAN_M,
): Array<{
  slot: 'TL' | 'TR' | 'BL' | 'BR';
  gridX: number;
  gridY: number;
  centerE: number;
  centerN: number;
  tileId: string;
}> {
  const { screenRightEN, screenUpEN } = getCameraDirection(view);
  const half = stepM / 2; // 128 m (0% overlap) or 104 m (48 m Level 2 overlap)
  const slots: Array<{ slot: 'TL' | 'TR' | 'BL' | 'BR'; gridX: number; gridY: number; sx: number; sy: number }> = [
    { slot: 'TL', gridX: 0, gridY: 0, sx: -half, sy: half },
    { slot: 'TR', gridX: 1, gridY: 0, sx: half, sy: half },
    { slot: 'BL', gridX: 0, gridY: 1, sx: -half, sy: -half },
    { slot: 'BR', gridX: 1, gridY: 1, sx: half, sy: -half },
  ];

  return slots.map((s) => {
    const centerE = Math.round(baseCenterE + s.sx * screenRightEN[0] + s.sy * screenUpEN[0]);
    const centerN = Math.round(baseCenterN + s.sx * screenRightEN[1] + s.sy * screenUpEN[1]);
    return {
      slot: s.slot,
      gridX: s.gridX,
      gridY: s.gridY,
      centerE,
      centerN,
      tileId: makeTileId(centerE, centerN),
    };
  });
}

/**
 * Exact orthographic projection of a Lambert-93 offset (dE, dN) into screen-space meters
 * for any map orientation:
 *   sx     = +meters to the RIGHT on screen
 *   syDown = +meters DOWNWARD on screen (CSS/Canvas Y convention)
 * Every 256 m tile occupies an exact 256 m x 256 m square centered at (sx, syDown).
 */
export function projectLambertToScreenM(
  dE: number,
  dN: number,
  view: MapOrientation,
): { sx: number; syDown: number } {
  const { screenRightEN, screenUpEN } = getCameraDirection(view);
  const sx = dE * screenRightEN[0] + dN * screenRightEN[1];
  const upNormSq = screenUpEN[0] * screenUpEN[0] + screenUpEN[1] * screenUpEN[1];
  const syUp = (dE * screenUpEN[0] + dN * screenUpEN[1]) / upNormSq;
  return { sx, syDown: -syUp };
}

/**
 * Unifies published tiles across mixed lattices (208 m Level 2, 464 m Mega-Tile 2K blocks,
 * and legacy 256 m edge-to-edge tiles) so 100% of the published territory footprint is displayed
 * with ZERO 100%-buried duplicates:
 * - Ranks tiles by priority: Gemini over raw 3D, Level 2 (208 m) over 256 m, 2K Mega-Tiles over 1K,
 *   and newer generations over older ones.
 * - Greedily keeps every tile that adds uncovered ground area inside its 256 m × 256 m footprint.
 * - Returns kept tiles from lowest to highest priority so higher-priority tiles dominate overlaps.
 */
export function selectUnifiedCoverageTiles<
  T extends {
    centerE: number;
    centerN: number;
    overlapStepM?: number;
    engine?: string;
    generatedAt?: string;
  },
>(tiles: T[], view: MapOrientation): T[] {
  if (tiles.length <= 1) return tiles;

  const origE = tiles[0].centerE;
  const origN = tiles[0].centerN;

  const priorityRank = (t: T): number => {
    const isGemini = t.engine !== 'ign-3d-rebuilt' ? 1 : 0;
    const isL2 = t.overlapStepM === TILE_OVERLAP_STEP_M ? 1 : 0;
    const isMega2k = t.engine === 'gemini-2k' ? 1 : 0;
    return isGemini * 4 + isL2 * 2 + isMega2k;
  };

  const indexed = tiles.map((tile, idx) => {
    const p = projectLambertToScreenM(tile.centerE - origE, tile.centerN - origN, view);
    return {
      tile,
      idx,
      rank: priorityRank(tile),
      ts: tile.generatedAt ?? '',
      sx: p.sx,
      syDown: p.syDown,
    };
  });

  // Sort highest priority first so higher-quality / newer tiles win and bury redundant shifted duplicates
  indexed.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (b.ts !== a.ts) return b.ts.localeCompare(a.ts);
    return a.idx - b.idx;
  });

  // 9-point interior footprint test (center + 4 corners + 4 edge midpoints inside 256 m square)
  const sampleOffsets: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [-92, -92],
    [92, -92],
    [-92, 92],
    [92, 92],
    [0, -100],
    [0, 100],
    [-100, 0],
    [100, 0],
  ];

  const kept: typeof indexed = [];
  for (let i = 0; i < indexed.length; i++) {
    const cand = indexed[i];
    // Gather already-kept higher-priority neighbors within 260 m
    const nearby: Array<{ sx: number; syDown: number }> = [];
    let identicalCenter = false;
    for (let j = 0; j < kept.length; j++) {
      const dx = Math.abs(cand.sx - kept[j].sx);
      const dy = Math.abs(cand.syDown - kept[j].syDown);
      if (dx <= 16 && dy <= 16) {
        identicalCenter = true;
        break;
      }
      if (dx <= 260 && dy <= 260) {
        nearby.push(kept[j]);
      }
    }
    if (identicalCenter) continue;

    if (nearby.length === 0) {
      kept.push(cand);
      continue;
    }

    let addsNewCoverage = false;
    for (let k = 0; k < sampleOffsets.length; k++) {
      const px = cand.sx + sampleOffsets[k][0];
      const py = cand.syDown + sampleOffsets[k][1];
      let covered = false;
      for (let j = 0; j < nearby.length; j++) {
        if (Math.abs(px - nearby[j].sx) <= 124 && Math.abs(py - nearby[j].syDown) <= 124) {
          covered = true;
          break;
        }
      }
      if (!covered) {
        addsNewCoverage = true;
        break;
      }
    }
    if (addsNewCoverage) kept.push(cand);
  }

  // Return lower-priority tiles first and highest-priority tiles last (top of painter's order)
  kept.reverse();
  return kept.map((k) => k.tile);
}

/**
 * Geometric ground-coverage guard: returns true if a candidate 256 m × 256 m tile
 * for `view` is already 100% covered on the ground by one or more existing tiles
 * of the same `view` (whether on 208 m Level-2 lattice, 256 m lattice, or shifted origin).
 * Uses a dense 5×5 (25-point) interior grid test in screen-space meters so adjacent
 * 208 m neighbors and genuine holes always return false, while any duplicate or
 * buried tile returns true.
 */
export function isTileFootprintCovered(
  candidate: { centerE: number; centerN: number; tileId?: string },
  existingTiles: ReadonlyArray<{ centerE: number; centerN: number; tileId?: string }>,
  view: MapOrientation,
  spanM = TILE_PROJECTED_SPAN_M,
): boolean {
  if (existingTiles.length === 0) return false;
  const half = spanM / 2; // 128 m
  const coverRadius = half; // exact 128 m inclusive boundary so edge-to-edge 2×2 Mega-Tile quadrants have zero false crack
  const nearLimit = spanM + 4; // 260 m quick culling threshold

  const nearby: Array<{ sx: number; syDown: number }> = [];
  for (let i = 0; i < existingTiles.length; i++) {
    const ex = existingTiles[i];
    if (candidate.tileId && ex.tileId && candidate.tileId === ex.tileId) {
      return true;
    }
    const dE = ex.centerE - candidate.centerE;
    const dN = ex.centerN - candidate.centerN;
    if (Math.abs(dE) > nearLimit * 1.5 || Math.abs(dN) > nearLimit * 1.5) continue;
    const p = projectLambertToScreenM(dE, dN, view);
    if (Math.abs(p.sx) <= 22 && Math.abs(p.syDown) <= 22) {
      return true;
    }
    if (Math.abs(p.sx) <= nearLimit && Math.abs(p.syDown) <= nearLimit) {
      nearby.push(p);
    }
  }
  if (nearby.length === 0) return false;

  // 5×5 sample grid across [-104, -52, 0, +52, +104] (covers >96% of 256 m footprint & 100% of 208 m core)
  const coords = [-104, -52, 0, 52, 104];
  for (let yi = 0; yi < coords.length; yi++) {
    const py = coords[yi];
    for (let xi = 0; xi < coords.length; xi++) {
      const px = coords[xi];
      let ptCovered = false;
      for (let j = 0; j < nearby.length; j++) {
        if (
          Math.abs(px - nearby[j].sx) <= coverRadius &&
          Math.abs(py - nearby[j].syDown) <= coverRadius
        ) {
          ptCovered = true;
          break;
        }
      }
      if (!ptCovered) return false;
    }
  }
  return true;
}

/**
 * Computes the 4 exact ground Lambert-93 corners [TL, TR, BR, BL] covered by a
 * 256 m x 256 m screen-space tile centered at (centerE, centerN) for the given view.
 * Produces an axis-aligned square for PLAN and an exact 45°-rotated ground parallelogram
 * for SE / NE / SO / NO.
 */
export function getTileGroundFootprintCorners(
  centerE: number,
  centerN: number,
  view: MapOrientation,
  spanM = TILE_PROJECTED_SPAN_M,
): Array<{ E: number; N: number }> {
  const { screenRightEN, screenUpEN } = getCameraDirection(view);
  const half = spanM / 2;
  const offsets: Array<[number, number]> = [
    [-half, half], // TL
    [half, half], // TR
    [half, -half], // BR
    [-half, -half], // BL
  ];
  return offsets.map(([sx, sy]) => ({
    E: centerE + sx * screenRightEN[0] + sy * screenUpEN[0],
    N: centerN + sx * screenRightEN[1] + sy * screenUpEN[1],
  }));
}

/**
 * Snaps a Lambert-93 point to the canonical seamless screen-space tile lattice
 * for the given orientation and spacing stepM (256 m edge-to-edge, or 208 m for Level 2 overlap).
 */
export function snapToSeamlessTile(
  E: number,
  N: number,
  view: MapOrientation,
  stepM = TILE_PROJECTED_SPAN_M,
): { ix: number; iy: number; centerE: number; centerN: number; tileId: string } {
  if (view === 'PLAN') {
    const ix = Math.floor(E / stepM);
    const iy = Math.floor(N / stepM);
    const centerE = Math.round((ix + 0.5) * stepM);
    const centerN = Math.round((iy + 0.5) * stepM);
    return {
      ix,
      iy,
      centerE,
      centerN,
      tileId: makeTileId(centerE, centerN),
    };
  }
  const { screenRightEN, screenUpEN } = getCameraDirection(view);
  const { sx, syDown } = projectLambertToScreenM(E, N, view);
  const syUp = -syDown;
  const ix = Math.floor(sx / stepM);
  const iy = Math.floor(syUp / stepM);
  const cx = (ix + 0.5) * stepM;
  const cy = (iy + 0.5) * stepM;
  const centerE = Math.round(cx * screenRightEN[0] + cy * screenUpEN[0]);
  const centerN = Math.round(cx * screenRightEN[1] + cy * screenUpEN[1]);
  return { ix, iy, centerE, centerN, tileId: makeTileId(centerE, centerN) };
}

/**
 * Computes a seamless cols x rows grid of 256 m screen-space tiles spaced by stepM
 * (256 m = edge-to-edge, 208 m = 48 m / 18.75% Level 2 overlap) covering a dragged Lambert-93 rectangle.
 */
export function computeSeamlessZoneGrid(
  a: { E: number; N: number },
  b: { E: number; N: number },
  view: MapOrientation,
  maxDim = 6,
  stepM = TILE_PROJECTED_SPAN_M,
): {
  tiles: Array<{
    tileId: string;
    centerE: number;
    centerN: number;
    label: string;
    col: number;
    row: number;
  }>;
  cols: number;
  rows: number;
  truncated: boolean;
} {
  const { screenRightEN, screenUpEN } = getCameraDirection(view);
  const minE = Math.min(a.E, b.E);
  const maxE = Math.max(a.E, b.E);
  const minN = Math.min(a.N, b.N);
  const maxN = Math.max(a.N, b.N);

  const corners = [
    { E: minE, N: minN },
    { E: maxE, N: minN },
    { E: maxE, N: maxN },
    { E: minE, N: maxN },
  ];

  let ixMin = Infinity;
  let ixMax = -Infinity;
  let iyMin = Infinity;
  let iyMax = -Infinity;

  for (const c of corners) {
    const { sx, syDown } = projectLambertToScreenM(c.E, c.N, view);
    const ix = Math.floor(sx / stepM);
    const iy = Math.floor(-syDown / stepM);
    if (ix < ixMin) ixMin = ix;
    if (ix > ixMax) ixMax = ix;
    if (iy < iyMin) iyMin = iy;
    if (iy > iyMax) iyMax = iy;
  }

  let truncated = false;
  if (ixMax - ixMin + 1 > maxDim) {
    truncated = true;
    const mid = Math.floor((ixMin + ixMax) / 2);
    ixMin = mid - Math.floor((maxDim - 1) / 2);
    ixMax = ixMin + maxDim - 1;
  }
  if (iyMax - iyMin + 1 > maxDim) {
    truncated = true;
    const mid = Math.floor((iyMin + iyMax) / 2);
    iyMin = mid - Math.floor((maxDim - 1) / 2);
    iyMax = iyMin + maxDim - 1;
  }

  const cols = ixMax - ixMin + 1;
  const rows = iyMax - iyMin + 1;
  const tiles: Array<{
    tileId: string;
    centerE: number;
    centerN: number;
    label: string;
    col: number;
    row: number;
  }> = [];

  // Order top-to-bottom (iyMax -> iyMin), left-to-right (ixMin -> ixMax) in screen space
  for (let iy = iyMax; iy >= iyMin; iy--) {
    for (let ix = ixMin; ix <= ixMax; ix++) {
      const cx = (ix + 0.5) * stepM;
      const cy = (iy + 0.5) * stepM;
      const centerE = Math.round(cx * screenRightEN[0] + cy * screenUpEN[0]);
      const centerN = Math.round(cx * screenRightEN[1] + cy * screenUpEN[1]);
      const tileId = makeTileId(centerE, centerN);
      tiles.push({
        tileId,
        centerE,
        centerN,
        label: `Dalle ${centerE} / ${centerN}`,
        col: ix - ixMin,
        row: iyMax - iy,
      });
    }
  }

  return { tiles, cols, rows, truncated };
}

function isOppositeIsoView(a: MapOrientation, b: MapOrientation): boolean {
  return (
    (a === 'SE' && b === 'NO') ||
    (a === 'NO' && b === 'SE') ||
    (a === 'NE' && b === 'SO') ||
    (a === 'SO' && b === 'NE')
  );
}

/**
 * Projects an existing published view footprint (e.g. SE) onto the target orientation (NO, NE, SO, PLAN).
 * - For exact 180° opposite orientations (SE <-> NO, NE <-> SO): preserves the EXACT 1-to-1 coordinates
 *   (zero re-gridding, zero phantom tile inflation across 208 m / Mega-Tile 464 m lattices!).
 * - For 90° rotated orientations (SE/NO <-> NE/SO): maps interior ground coverage cleanly onto the
 *   target canonical lattice without outer halo bloat.
 */
export function projectFootprintToTargetView(
  sourceTiles: Array<{ centerE: number; centerN: number; overlapStepM?: number }>,
  sourceView: MapOrientation,
  targetView: MapOrientation,
  stepM = TILE_OVERLAP_STEP_M,
): Array<{
  tileId: string;
  centerE: number;
  centerN: number;
  ix: number;
  iy: number;
}> {
  if (sourceTiles.length === 0) return [];

  // Exact 1-to-1 opposite isometric views share the exact same ground rectangle & tile centers!
  if (sourceView === targetView || isOppositeIsoView(sourceView, targetView)) {
    const unified = selectUnifiedCoverageTiles(sourceTiles, sourceView);
    const seen = new Set<string>();
    const out: Array<{ tileId: string; centerE: number; centerN: number; ix: number; iy: number }> = [];
    for (const t of unified) {
      const centerE = Math.round(t.centerE);
      const centerN = Math.round(t.centerN);
      const tileId = makeTileId(centerE, centerN);
      if (seen.has(tileId)) continue;
      seen.add(tileId);
      const { sx, syDown } = projectLambertToScreenM(centerE, centerN, targetView);
      out.push({
        tileId,
        centerE,
        centerN,
        ix: Math.floor(sx / stepM),
        iy: Math.floor(-syDown / stepM),
      });
    }
    return out.sort((a, b) => b.iy - a.iy || a.ix - b.ix);
  }

  const unifiedSource = selectUnifiedCoverageTiles(sourceTiles, sourceView);
  const { screenRightEN: sr, screenUpEN: su } = getCameraDirection(sourceView);
  const { screenRightEN: tr, screenUpEN: tu } = getCameraDirection(targetView);

  const cellMap = new Map<
    string,
    { tileId: string; centerE: number; centerN: number; ix: number; iy: number }
  >();
  // Interior 3x3 core sample points (±56 m inside 256 m tile = avoids spilling an outer halo of phantom cells)
  const offsets = [-56, 0, 56];

  for (const t of unifiedSource) {
    for (let a = 0; a < offsets.length; a++) {
      const ox = offsets[a];
      for (let b = 0; b < offsets.length; b++) {
        const oy = offsets[b];
        const E = t.centerE + ox * sr[0] + oy * su[0];
        const N = t.centerN + ox * sr[1] + oy * su[1];
        const { sx, syDown } = projectLambertToScreenM(E, N, targetView);
        const ix = Math.floor(sx / stepM);
        const iy = Math.floor(-syDown / stepM);
        const key = `${ix}_${iy}`;
        if (!cellMap.has(key)) {
          const cx = (ix + 0.5) * stepM;
          const cy = (iy + 0.5) * stepM;
          const centerE = Math.round(cx * tr[0] + cy * tu[0]);
          const centerN = Math.round(cx * tr[1] + cy * tu[1]);
          cellMap.set(key, {
            tileId: makeTileId(centerE, centerN),
            centerE,
            centerN,
            ix,
            iy,
          });
        }
      }
    }
  }

  // Sweep top-to-bottom (iy desc), left-to-right (ix asc) in target screen space
  return Array.from(cellMap.values()).sort((a, b) => b.iy - a.iy || a.ix - b.ix);
}

export interface MegaBlockQuadrant {
  tileId: string;
  centerE: number;
  centerN: number;
  gridX: 0 | 1;
  gridY: 0 | 1;
  slot: 'NO' | 'NE' | 'SO' | 'SE';
}

export interface MegaBlockViewPlan {
  view: MapOrientation;
  /** Strictly in-zone, uncovered quadrants to publish for this view (zero border overhang) */
  activeQuadIds: string[];
  /** '2k' when >=2 active quadrants ($0.0504 total); '1k' when only 1 active quadrant ($0.0336) */
  mode: '2k' | '1k';
}

export interface PlannedMegaBlock {
  blockKey: string;
  blockCenterE: number;
  blockCenterN: number;
  primaryView: MapOrientation;
  quadrants: MegaBlockQuadrant[];
  viewPlans: MegaBlockViewPlan[];
}

export interface OptimalMegaBlockPlan {
  blocks: PlannedMegaBlock[];
  calls2k: number;
  calls1k: number;
  totalCalls: number;
  totalTiles: number;
  estCostUsd: number;
  est1kBaselineUsd: number;
  savingsPct: number;
}

/**
 * Checks whether a 256 m × 256 m candidate tile in `candidateView` genuinely belongs
 * inside the ground footprint union of `footprintTiles` (defined in `footprintView`),
 * preventing 512 m Mega-Tile edge quadrants from protruding outside the selected zone
 * across 90°-rotated orientations (e.g. NE/SO vs SE/NO).
 */
export function isTileInsideFootprint(
  candidate: { centerE: number; centerN: number },
  footprintProjected: ReadonlyArray<{ sx: number; syDown: number }>,
  footprintView: MapOrientation,
  candidateView: MapOrientation,
  spanM = TILE_PROJECTED_SPAN_M,
): boolean {
  if (footprintProjected.length === 0) return true;
  const { screenRightEN: cr, screenUpEN: cu } = getCameraDirection(candidateView);
  const halfFp = spanM / 2 + 2; // 130 m inclusive boundary of each footprint tile
  const coreOffsets = [-60, 0, 60];
  let hits = 0;

  for (let yi = 0; yi < coreOffsets.length; yi++) {
    const oy = coreOffsets[yi];
    for (let xi = 0; xi < coreOffsets.length; xi++) {
      const ox = coreOffsets[xi];
      const E = candidate.centerE + ox * cr[0] + oy * cu[0];
      const N = candidate.centerN + ox * cr[1] + oy * cu[1];
      const p = projectLambertToScreenM(E, N, footprintView);
      let inside = false;
      for (let j = 0; j < footprintProjected.length; j++) {
        if (
          Math.abs(p.sx - footprintProjected[j].sx) <= halfFp &&
          Math.abs(p.syDown - footprintProjected[j].syDown) <= halfFp
        ) {
          inside = true;
          break;
        }
      }
      if (inside) {
        // Center point inside OR >=2 inner-core points inside => genuinely in-zone
        if (ox === 0 && oy === 0) return true;
        hits++;
        if (hits >= 2) return true;
      }
    }
  }
  return false;
}

/**
 * Plans the mathematically lowest-cost hybrid 2K Mega-Tile + auto-1K single-tile execution
 * across canonical isometric/plan lattices while strictly clipping every published quadrant
 * to the exact target footprint (zero overhanging border tiles, zero buried duplicates).
 *
 * - Evaluates 6 phase offsets per canonical lattice (SE/NO, NE/SO, PLAN) and picks the phase
 *   with minimum total USD cost (2K = $0.0504 for 2–4 active quadrants, 1K = $0.0336 for 1).
 * - Guarantees opposite orientations (SE<->NO, NE<->SO) share the exact same block coordinates
 *   so IGN bundles are fetched once per block and contours match 1:1.
 */
export function planOptimalMegaBlocksForTargets(params: {
  targetsByView: Map<MapOrientation, Array<{ tileId: string; centerE: number; centerN: number }>>;
  footprintTiles: ReadonlyArray<{ centerE: number; centerN: number }>;
  footprintView: MapOrientation;
  existingByView: Map<
    MapOrientation,
    ReadonlyArray<{ tileId?: string; centerE: number; centerN: number }>
  >;
  blockStepM: number;
  overwrite?: boolean;
}): OptimalMegaBlockPlan {
  const { targetsByView, footprintTiles, footprintView, existingByView, blockStepM, overwrite } =
    params;

  const COST_2K = 0.0504;
  const COST_1K = 0.0336;
  const canonicalViewFor = (v: MapOrientation): MapOrientation =>
    v === 'NO' ? 'SE' : v === 'SO' ? 'NE' : v;

  const footprintProjected = footprintTiles.map((t) =>
    projectLambertToScreenM(t.centerE, t.centerN, footprintView),
  );

  // Partition pending views by canonical lattice: SE (SE/NO), NE (NE/SO), PLAN
  const viewsByLattice = new Map<MapOrientation, MapOrientation[]>();
  for (const [v, list] of targetsByView.entries()) {
    if (list.length === 0) continue;
    const canon = canonicalViewFor(v);
    const arr = viewsByLattice.get(canon) ?? [];
    if (!arr.includes(v)) arr.push(v);
    viewsByLattice.set(canon, arr);
  }

  const allBlocks: PlannedMegaBlock[] = [];
  let totalCalls2k = 0;
  let totalCalls1k = 0;
  let totalPlannedTiles = 0;

  const quadDefs: ReadonlyArray<{
    dx: number;
    dy: number;
    gridX: 0 | 1;
    gridY: 0 | 1;
    slot: 'NO' | 'NE' | 'SO' | 'SE';
  }> = [
    { dx: -128, dy: 128, gridX: 0, gridY: 0, slot: 'NO' },
    { dx: 128, dy: 128, gridX: 1, gridY: 0, slot: 'NE' },
    { dx: -128, dy: -128, gridX: 0, gridY: 1, slot: 'SO' },
    { dx: 128, dy: -128, gridX: 1, gridY: 1, slot: 'SE' },
  ];

  for (const [canonV, latticeViews] of viewsByLattice.entries()) {
    const { screenRightEN, screenUpEN } = getCameraDirection(canonV);

    // Pre-project all pending targets of this canonical lattice once
    const projectedTargetsByView = new Map<
      MapOrientation,
      Array<{ tileId: string; centerE: number; centerN: number; sx: number; syUp: number }>
    >();
    let minSx = Infinity;
    let maxSx = -Infinity;
    let minSy = Infinity;
    let maxSy = -Infinity;

    for (const v of latticeViews) {
      const existing = existingByView.get(v) ?? [];
      const raw = targetsByView.get(v) ?? [];
      const pending: Array<{
        tileId: string;
        centerE: number;
        centerN: number;
        sx: number;
        syUp: number;
      }> = [];
      for (const t of raw) {
        if (!overwrite && isTileFootprintCovered(t, existing, v)) continue;
        const p = projectLambertToScreenM(t.centerE, t.centerN, canonV);
        const syUp = -p.syDown;
        pending.push({ ...t, sx: p.sx, syUp });
        if (p.sx < minSx) minSx = p.sx;
        if (p.sx > maxSx) maxSx = p.sx;
        if (syUp < minSy) minSy = syUp;
        if (syUp > maxSy) maxSy = syUp;
      }
      if (pending.length > 0) projectedTargetsByView.set(v, pending);
    }

    if (projectedTargetsByView.size === 0) continue;

    // Candidate grid origins: canonical (0,0) + half-step shifts + exact zone bottom-left/top-right anchors
    const halfStep = blockStepM / 2;
    const anchorOffset = halfStep - 128; // puts bottom-left quadrant center dead-on (minSx, minSy)
    const candidatePhases: Array<{ ox: number; oy: number; isCanonical: boolean }> = [
      { ox: 0, oy: 0, isCanonical: true },
      { ox: halfStep, oy: 0, isCanonical: false },
      { ox: 0, oy: halfStep, isCanonical: false },
      { ox: halfStep, oy: halfStep, isCanonical: false },
      { ox: minSx - anchorOffset, oy: minSy - anchorOffset, isCanonical: false },
      { ox: maxSx - (halfStep + 128), oy: maxSy - (halfStep + 128), isCanonical: false },
    ];

    let bestEval: {
      blocks: PlannedMegaBlock[];
      calls2k: number;
      calls1k: number;
      tiles: number;
      costUsd: number;
      isCanonical: boolean;
    } | null = null;

    for (const phase of candidatePhases) {
      const blockMap = new Map<
        string,
        {
          bx: number;
          by: number;
          blockCenterE: number;
          blockCenterN: number;
          quadrants: MegaBlockQuadrant[];
          targetsPerView: Map<
            MapOrientation,
            Array<{ tileId: string; centerE: number; centerN: number; sx: number; syUp: number }>
          >;
        }
      >();

      for (const [v, pending] of projectedTargetsByView.entries()) {
        for (const t of pending) {
          // Register every block overlapping this target tile's interior (±96 m) so edge targets never miss an adjacent block
          const bxMin = Math.floor((t.sx - 96 - phase.ox) / blockStepM);
          const bxMax = Math.floor((t.sx + 96 - phase.ox) / blockStepM);
          const byMin = Math.floor((t.syUp - 96 - phase.oy) / blockStepM);
          const byMax = Math.floor((t.syUp + 96 - phase.oy) / blockStepM);
          for (let by = byMin; by <= byMax; by++) {
            for (let bx = bxMin; bx <= bxMax; bx++) {
              const key = `${canonV}_${bx}_${by}`;
              let blk = blockMap.get(key);
              if (!blk) {
                const cx = phase.ox + (bx + 0.5) * blockStepM;
                const cy = phase.oy + (by + 0.5) * blockStepM;
                const blockCenterE = Math.round(cx * screenRightEN[0] + cy * screenUpEN[0]);
                const blockCenterN = Math.round(cx * screenRightEN[1] + cy * screenUpEN[1]);
                const quadrants: MegaBlockQuadrant[] = quadDefs.map((q) => {
                  const qx = cx + q.dx;
                  const qy = cy + q.dy;
                  const centerE = Math.round(qx * screenRightEN[0] + qy * screenUpEN[0]);
                  const centerN = Math.round(qx * screenRightEN[1] + qy * screenUpEN[1]);
                  return {
                    tileId: makeTileId(centerE, centerN),
                    centerE,
                    centerN,
                    gridX: q.gridX,
                    gridY: q.gridY,
                    slot: q.slot,
                  };
                });
                blk = {
                  bx,
                  by,
                  blockCenterE,
                  blockCenterN,
                  quadrants,
                  targetsPerView: new Map(),
                };
                blockMap.set(key, blk);
              }
              const arr = blk.targetsPerView.get(v) ?? [];
              if (!arr.some((x) => x.tileId === t.tileId)) arr.push(t);
              blk.targetsPerView.set(v, arr);
            }
          }
        }
      }

      // Build strictly in-footprint viewPlans for every block, preventing intra-plan duplicates across adjacent blocks
      const plannedCoveredByView = new Map<
        MapOrientation,
        Array<{ tileId?: string; centerE: number; centerN: number }>
      >();
      for (const v of latticeViews) {
        plannedCoveredByView.set(v, overwrite ? [] : [...(existingByView.get(v) ?? [])]);
      }

      const phaseBlocks: PlannedMegaBlock[] = [];
      let calls2k = 0;
      let calls1k = 0;
      let tilesCount = 0;

      // Process denser blocks first (4-quadrant interior blocks before outer edge blocks)
      const orderedRawBlocks = Array.from(blockMap.entries()).sort((a, b) => {
        const countA = Array.from(a[1].targetsPerView.values()).reduce((s, l) => s + l.length, 0);
        const countB = Array.from(b[1].targetsPerView.values()).reduce((s, l) => s + l.length, 0);
        if (countB !== countA) return countB - countA;
        return b[1].by - a[1].by || a[1].bx - b[1].bx;
      });

      for (const [blockKey, rawBlk] of orderedRawBlocks) {
        const viewPlans: MegaBlockViewPlan[] = [];
        const quadrants = rawBlk.quadrants.map((q) => ({ ...q }));

        for (const v of latticeViews) {
          const blkTargets = rawBlk.targetsPerView.get(v);
          if (!blkTargets || blkTargets.length === 0) continue;
          const coveredSoFar = plannedCoveredByView.get(v) ?? [];

          // Keep ONLY quadrants strictly inside the target footprint AND not yet covered
          const activeIds: string[] = [];
          for (const q of quadrants) {
            if (!isTileInsideFootprint(q, footprintProjected, footprintView, v)) continue;
            if (!overwrite && isTileFootprintCovered(q, coveredSoFar, v)) continue;
            activeIds.push(q.tileId);
          }

          if (activeIds.length === 0) continue;

          const mode: '2k' | '1k' = activeIds.length >= 2 ? '2k' : '1k';
          viewPlans.push({ view: v, activeQuadIds: activeIds, mode });
          for (const q of quadrants) {
            if (activeIds.includes(q.tileId)) {
              coveredSoFar.push({ tileId: q.tileId, centerE: q.centerE, centerN: q.centerN });
            }
          }
          if (mode === '2k') calls2k++;
          else calls1k++;
          tilesCount += activeIds.length;
        }

        if (viewPlans.length === 0) continue;

        // If every pending view of this block is a single 1K tile and maps to 1 exact target coordinate,
        // snap that sole quadrant dead-center onto the target coordinate for pixel-exact alignment
        if (viewPlans.every((vp) => vp.mode === '1k')) {
          const allUniqueTargets = new Map<string, { centerE: number; centerN: number }>();
          for (const list of rawBlk.targetsPerView.values()) {
            for (const t of list) allUniqueTargets.set(t.tileId, t);
          }
          if (allUniqueTargets.size === 1) {
            const soleTarget = Array.from(allUniqueTargets.values())[0];
            const soleId = viewPlans[0].activeQuadIds[0];
            if (viewPlans.every((vp) => vp.activeQuadIds[0] === soleId)) {
              const targetQuad = quadrants.find((q) => q.tileId === soleId);
              if (targetQuad) {
                const newTileId = makeTileId(soleTarget.centerE, soleTarget.centerN);
                targetQuad.centerE = soleTarget.centerE;
                targetQuad.centerN = soleTarget.centerN;
                targetQuad.tileId = newTileId;
                for (const vp of viewPlans) vp.activeQuadIds = [newTileId];
              }
            }
          }
        }

        phaseBlocks.push({
          blockKey: `${blockKey}_${Math.round(phase.ox)}_${Math.round(phase.oy)}`,
          blockCenterE: rawBlk.blockCenterE,
          blockCenterN: rawBlk.blockCenterN,
          primaryView: canonV,
          quadrants,
          viewPlans,
        });
      }

      // Guarantee 100% coverage of every pending target with ZERO border overhang:
      // Any residual uncovered edge target gets an exact 1K single-tile block centered dead-on its own coordinates
      // (shared across opposite views SE<->NO or NE<->SO so IGN is still fetched once!).
      const residualByCoord = new Map<
        string,
        { tileId: string; centerE: number; centerN: number; views: MapOrientation[] }
      >();
      for (const [v, pending] of projectedTargetsByView.entries()) {
        const coveredSoFar = plannedCoveredByView.get(v) ?? [];
        for (const t of pending) {
          if (isTileFootprintCovered(t, coveredSoFar, v)) continue;
          const prev = residualByCoord.get(t.tileId);
          if (prev) {
            if (!prev.views.includes(v)) prev.views.push(v);
          } else {
            residualByCoord.set(t.tileId, {
              tileId: t.tileId,
              centerE: t.centerE,
              centerN: t.centerN,
              views: [v],
            });
          }
          coveredSoFar.push({ tileId: t.tileId, centerE: t.centerE, centerN: t.centerN });
        }
      }
      for (const res of residualByCoord.values()) {
        phaseBlocks.push({
          blockKey: `edge1k_${canonV}_${res.tileId}`,
          blockCenterE: res.centerE,
          blockCenterN: res.centerN,
          primaryView: canonV,
          quadrants: [
            {
              tileId: res.tileId,
              centerE: res.centerE,
              centerN: res.centerN,
              gridX: 0,
              gridY: 0,
              slot: 'NO',
            },
          ],
          viewPlans: res.views.map((v) => ({
            view: v,
            activeQuadIds: [res.tileId],
            mode: '1k' as const,
          })),
        });
        calls1k += res.views.length;
        tilesCount += res.views.length;
      }

      const costUsd = calls2k * COST_2K + calls1k * COST_1K;
      const totalCalls = calls2k + calls1k;
      const isBetter =
        !bestEval ||
        costUsd < bestEval.costUsd - 0.0005 ||
        (Math.abs(costUsd - bestEval.costUsd) <= 0.0005 &&
          (totalCalls < bestEval.calls2k + bestEval.calls1k ||
            (totalCalls === bestEval.calls2k + bestEval.calls1k &&
              phase.isCanonical &&
              !bestEval.isCanonical)));

      if (isBetter) {
        bestEval = {
          blocks: phaseBlocks,
          calls2k,
          calls1k,
          tiles: tilesCount,
          costUsd,
          isCanonical: phase.isCanonical,
        };
      }
    }

    if (bestEval) {
      allBlocks.push(...bestEval.blocks);
      totalCalls2k += bestEval.calls2k;
      totalCalls1k += bestEval.calls1k;
      totalPlannedTiles += bestEval.tiles;
    }
  }

  // Sort blocks geographically by 500 m sector so SE/NO and NE/SO progress together seamlessly
  allBlocks.sort((a, b) => {
    const secNA = Math.floor(a.blockCenterN / 500);
    const secNB = Math.floor(b.blockCenterN / 500);
    if (secNA !== secNB) return secNB - secNA;
    const secEA = Math.floor(a.blockCenterE / 500);
    const secEB = Math.floor(b.blockCenterE / 500);
    if (secEA !== secEB) return secEA - secEB;
    if (a.primaryView !== b.primaryView) return a.primaryView === 'SE' ? -1 : 1;
    return b.blockCenterN - a.blockCenterN || a.blockCenterE - b.blockCenterE;
  });

  const estCostUsd = Number((totalCalls2k * COST_2K + totalCalls1k * COST_1K).toFixed(2));
  const est1kBaselineUsd = Number((totalPlannedTiles * COST_1K).toFixed(2));
  const savingsPct =
    est1kBaselineUsd > 0
      ? Math.max(0, Math.round((1 - estCostUsd / est1kBaselineUsd) * 100))
      : 0;

  return {
    blocks: allBlocks,
    calls2k: totalCalls2k,
    calls1k: totalCalls1k,
    totalCalls: totalCalls2k + totalCalls1k,
    totalTiles: totalPlannedTiles,
    estCostUsd,
    est1kBaselineUsd,
    savingsPct,
  };
}

export interface SectorPreset {
  id: string;
  name: string;
  subtitle: string;
  /** Overview map bbox in Lambert-93 (EPSG:2154) */
  bbox: { minE: number; minN: number; maxE: number; maxN: number };
  areaKm2: number;
  tileCount256m: number;
  witnessTiles: Array<{
    id: string;
    label: string;
    subtitle: string;
    centerE: number;
    centerN: number;
    defaultProjectPrompt: string;
  }>;
}

export const SECTOR_PRESETS: SectorPreset[] = [
  {
    id: 'emprise-1-lege',
    name: 'Emprise 1 · Lège-Cap-Ferret / Grand Crohot / Arès',
    subtitle: '14,1 × 10,8 km · Littoral atlantique, dune, pinède, bourg & bassin',
    bbox: { minE: 362496, minN: 6414336, maxE: 376576, maxN: 6425088 },
    areaKm2: 151.4,
    tileCount256m: 1480,
    witnessTiles: [
      {
        id: 'lege-bourg',
        label: 'Bourg de Lège (Mairie)',
        subtitle: 'Tissu bâti girondin, voirie & jardins · ~350 bâtiments réels',
        centerE: 372224,
        centerN: 6418816,
        defaultProjectPrompt:
          'Réaménager la place centrale en parvis piéton pavé de pierre claire avec halle bois bioclimatique, arbres feuillus d’ombrage et piste cyclable sécurisée le long de la voie principale.',
      },
      {
        id: 'grand-crohot',
        label: 'Le Grand Crohot (Dune & Plage)',
        subtitle: 'Transition océan, cordon dunaire, parking & pinède littorale',
        centerE: 365952,
        centerN: 6419584,
        defaultProjectPrompt:
          'Remplacer une partie du parking bitumé par une halte écologique en bois sur pilotis (pavillon dunaire, ombrières vélos et passerelle bois vers la plage) entourée d’oyats et de pins maritimes.',
      },
      {
        id: 'foret-lege',
        label: 'Forêt de Lège & Pistes DFCI',
        subtitle: 'Massif de pins maritimes, parcelles sylvicoles & pistes sableuses',
        centerE: 369152,
        centerN: 6419328,
        defaultProjectPrompt:
          'Intégrer un observatoire forestier en pin maritime et une voie verte cyclable longeant la piste DFCI existante sans abattage du massif.',
      },
      {
        id: 'ares-centre',
        label: 'Arès · Bourg & Bassin',
        subtitle: 'Quartier résidentiel littoral et frange des prés salés',
        centerE: 372736,
        centerN: 6416640,
        defaultProjectPrompt:
          'Créer une promenade plantée et des équipements légers en bois ostréicole en lisière sud du quartier.',
      },
    ],
  },
  {
    id: 'temoin-bordeaux-bourse',
    name: 'Témoin DA 1:1 · Bordeaux Place de la Bourse',
    subtitle: '2,0 × 1,8 km · Comparaison directe à l’échelle de votre référence Bordeaux',
    bbox: { minE: 416960, minN: 6421248, maxE: 419008, maxN: 6423040 },
    areaKm2: 3.7,
    tileCount256m: 56,
    witnessTiles: [
      {
        id: 'bordeaux-bourse',
        label: 'Place de la Bourse & Quais',
        subtitle: 'Témoin exact 1:1 de bordeaux_test.png · ~600 bâtiments IGN',
        centerE: 417920,
        centerN: 6422144,
        defaultProjectPrompt:
          'Végétaliser les abords des quais avec des alignements d’arbres supplémentaires et des kiosques légers tout en préservant la façade classique et le Miroir d’eau.',
      },
    ],
  },
  {
    id: 'emprise-2-merignac',
    name: 'Emprise 2 · Mérignac / Aéroport (Phase 2)',
    subtitle: '6,4 × 5,1 km · Tissu métropolitain, échoppes, zones d’activités & pistes',
    bbox: { minE: 409600, minN: 6418688, maxE: 416000, maxN: 6423808 },
    areaKm2: 32.8,
    tileCount256m: 500,
    witnessTiles: [
      {
        id: 'merignac-centre',
        label: 'Mérignac · Centre & Avenue de Bordeaux',
        subtitle: 'Tissu urbain mixte, échoppes et grands îlots',
        centerE: 414080,
        centerN: 6420352,
        defaultProjectPrompt:
          'Transformer un îlot de stationnement en parc urbain planté et îlot résidentiel bois-pierre à toitures terre cuite.',
      },
    ],
  },
  {
    id: 'emprise-3-lescarran',
    name: 'Emprise 3 · Le Porge / Lescarran (Phase 2)',
    subtitle: '5,1 × 4,1 km · Massif landais, crastes et périmètre incendie été 2026',
    bbox: { minE: 375552, minN: 6426880, maxE: 380672, maxN: 6430976 },
    areaKm2: 21.0,
    tileCount256m: 320,
    witnessTiles: [
      {
        id: 'lescarran-porge',
        label: 'Lescarran · Lisière & Craste',
        subtitle: 'Hameau, parcelles forestières et zone EFFIS 562583',
        centerE: 377728,
        centerN: 6428416,
        defaultProjectPrompt:
          'Représenter les parcelles forestières touchées par l’incendie d’été 2026 (troncs calcinés gris-charbon, sol sableux cendré) tout en gardant intact le hameau de Lescarran.',
      },
    ],
  },
];
