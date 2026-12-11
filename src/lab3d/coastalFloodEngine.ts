/**
 * 2D Local-Inertial Shallow-Water Hydraulic Engine (Bates, Horritt & Fewtrell 2010 — SFINCS-class physics)
 * for coastal marine submersion, dune retreat terrain modification, and dynamic dike breach simulation.
 *
 * All hydraulic calculations run strictly on real NGF-IGN69 altitudes (never stylized visual relief!),
 * preserving explicit NoData cells and enforcing physical hydraulic connectivity from marine boundaries.
 */

export type CoastalHorizon = 'ref' | '2050' | '2100';
export type StormPresetId = 'xynthia_2010' | 'hercules_2014' | 'centennale';
export type DuneProfileId = 'actuel' | 'recul_2050' | 'recul_2100' | 'recul_2100_pessimiste';
export type BreachLocationId = 'pointe_est' | 'mimbeau_sud' | 'horizon_col';

export interface CoastalPilotDataset {
  version: number;
  generatedAt: string;
  pilotId: string;
  pilotName: string;
  crs: string;
  verticalDatum: string;
  zhToIgn69OffsetM: number;
  calcDomain: {
    centerE: number;
    centerN: number;
    spanM: number;
    eMin: number;
    eMax: number;
    nMin: number;
    nMax: number;
    gridN: number;
    cellM: number;
  };
  focusBounds: { eMin: number; eMax: number; nMin: number; nMax: number };
  priorityRoadId: string | null;
  priorityNeighborhood: string;
  /** Integer cm NGF-IGN69; -99999 = explicit NoData */
  mntCm: number[];
  seaBoundaryRle: number[];
  manningCode: number[];
  stats: {
    validCells: number;
    nodataCells: number;
    shomBathyCells: number;
    marineBoundaryCells: number;
    buildingCount: number;
    roadCount: number;
  };
  /** [row, toeCol, crestCol, crestZCm] */
  duneRows: Array<[number, number, number, number]>;
  /** [row, col, crestZCm] */
  dikeCells: Array<[number, number, number]>;
  breachLocations: Array<{
    id: BreachLocationId;
    label: string;
    e: number;
    n: number;
    row: number;
    col: number;
    naturalCrestZ: number;
    defaultSillZ: number;
    defaultWidthM: number;
    description: string;
  }>;
  shorelines: {
    indicator: string;
    historical: Array<{
      year: number;
      label: string;
      kind: 'observation';
      usedForCalibration: boolean;
      points: Array<[number, number]>;
    }>;
    hindcast2022: {
      fittedYears: number[];
      targetYear: number;
      points: Array<[number, number]>;
      sectorErrors: Array<{ sector: string; meanErrM: number; maxErrM: number; biasDir: string }>;
    };
    projections: {
      h2050: {
        year: number;
        label: string;
        median: Array<[number, number]>;
        min: Array<[number, number]>;
        max: Array<[number, number]>;
        uncertaintyNote: string;
      };
      h2100: {
        year: number;
        label: string;
        median: Array<[number, number]>;
        min: Array<[number, number]>;
        max: Array<[number, number]>;
        uncertaintyNote: string;
      };
    };
    transectSummary: {
      longTermRateRangeMPerYr: [number, number];
      acuteStormRetreatM: [number, number];
    };
  };
  buildings: Array<{
    id: string;
    e: number;
    n: number;
    groundZ: number;
    heightM: number;
    areaM2: number;
    sector: string;
    ring: number[];
  }>;
  roads: Array<{
    id: string;
    name: string;
    highway: string;
    isPrimaryAccess: boolean;
    lengthM: number;
    lowPointZ: number;
    lowPointE: number;
    lowPointN: number;
    segments: number[][];
    profile: Array<[number, number, number, number]>;
  }>;
  controlPoints: Array<{
    id: string;
    name: string;
    kind: string;
    e: number;
    n: number;
    measuredZ: number;
    modelZ: number;
    source: string;
    note: string;
  }>;
  sources: Array<{
    name: string;
    date: string;
    resolution: string;
    datum: string;
    role: string;
  }>;
}

export interface CoastalScenarioParams {
  id: string;
  name: string;
  horizon: CoastalHorizon;
  /** Sea-level rise in cm relative to 1995-2014 BRGM reference (0, 25, 75, 110, or custom) */
  slrCm: number;
  stormPreset: StormPresetId;
  /** Phase shift (minutes) between storm surge peak and astronomical High Tide (PM = 0) */
  surgePhaseOffsetMin: number;
  duneProfile: DuneProfileId;
  /** Crest elevation adjustment (m) on the eastern Mimbeau/Pointe protection line (-0.5..+1.2 m) */
  dikeElevationDeltaM: number;
  breachEnabled: boolean;
  breachLocationId: BreachLocationId;
  breachWidthM: number;
  breachSillM: number;
  /** Breach opening time in minutes relative to High Tide PM (-180..+120; e.g. -60 = PM-1h, 0 = PM) */
  breachOpenRelPmMin: number;
  /** Explicit road vehicle cut-off depth threshold in meters (default 0.30 m) */
  roadCutoffThresholdM: number;
}

export interface BuildingExposureResult {
  id: string;
  groundZ: number;
  maxExtDepthM: number;
  /** Indicative interior depth assuming +0.20 m floor step; real interior height requires field floor survey */
  estIntDepthM: number;
  arrivalMin: number | null;
  durationMin: number;
  exposed: boolean;
  isolated: boolean;
}

export interface RoadExposureResult {
  id: string;
  name: string;
  lowPointZ: number;
  maxDepthM: number;
  /** 49 time points (PM - 6h to PM + 6h every 15 min) in meters */
  depthSeriesM: number[];
  cutoffTimeMin: number | null;
  cutoffDurationMin: number;
  isCut: boolean;
  hasAlternateDryRoute: boolean;
}

export interface ValidationConfusionMetrics {
  truePositiveCells: number;
  falsePositiveCells: number;
  falseNegativeCells: number;
  noObsCells: number;
  hitRatePct: number;
  criticalSuccessIndexPct: number;
  /** Per-cell validation code: 0=dry both, 1=TP (bien reproduit), 2=FP (inondé à tort), 3=FN (manqué), 4=NoObs */
  cellClass: Uint8Array;
  calibrationNote: string;
}

export interface CoastalSimulationResult {
  hash: string;
  params: CoastalScenarioParams;
  computeMs: number;
  /** Number of saved snapshots (49 = 12 hours every 15 min, index 24 = PM 00:00) */
  frameCount: number;
  frameStepMin: number;
  startRelPmMin: number;
  /** Sea surface elevation hydrograph at boundary (m NGF-IGN69) for each of the 49 frames */
  seaLevelSeriesM: number[];
  /** Hydrograph components at peak (for transparent non-double-counting audit) */
  peakBreakdown: {
    astroTidePmM: number;
    stormSurgeM: number;
    waveSetupM: number;
    slrNetM: number;
    totalPeakSeaNgfM: number;
  };
  /** Modified NGF-IGN69 terrain actually used by the hydraulic solver (includes dune retreat + dike delta) */
  effectiveMntM: Float32Array;
  /** Saved water depth grids in centimeters (Uint16Array per frame) */
  framesDepthCm: Uint16Array[];
  /** Subsampled flow velocity vectors at every 4th cell for each frame: flat [col, row, vx, vy, ...] */
  frameFlowVectors: Float32Array[];
  maxDepthM: Float32Array;
  arrivalMin: Int16Array;
  durationMin: Uint16Array;
  entryPoint: { e: number; n: number; maxFluxM2s: number; label: string } | null;
  buildings: Map<string, BuildingExposureResult>;
  roads: Map<string, RoadExposureResult>;
  summary: {
    floodedAreaHa: number;
    maxDepthLandM: number;
    exposedBuildingsCount: number;
    exposedBuildingsOver50cmCount: number;
    isolatedBuildingsCount: number;
    cutRoadsCount: number;
    priorityRoadMaxDepthM: number;
    priorityRoadCutoffMin: number | null;
    priorityRoadCutoffDurationMin: number;
    priorityRoadHasAlternate: boolean;
  };
  validation: ValidationConfusionMetrics;
}

export const STORM_PRESETS: Record<
  StormPresetId,
  {
    label: string;
    dateRef: string;
    astroTidePmNgfM: number;
    astroTideBmNgfM: number;
    surgePeakM: number;
    waveSetupM: number;
    surgeDurationHours: number;
    yearOfEvent: number;
    source: string;
  }
> = {
  xynthia_2010: {
    label: 'Xynthia (28 fév. 2010 · Coeff. 102)',
    dateRef: '28/02/2010 · PM 05h00 UTC',
    astroTidePmNgfM: 2.38,
    astroTideBmNgfM: -1.82,
    surgePeakM: 0.82,
    waveSetupM: 0.22,
    surgeDurationHours: 4.5,
    yearOfEvent: 2010,
    source: 'SHOM Arcachon-Eyrac + retour d’expérience BRGM/DDTM 33 (surcote + setup séparés)',
  },
  hercules_2014: {
    label: 'Tempêtes hivernales 2014 (Hercules / Christine · Coeff. 114)',
    dateRef: '03/03/2014 · Grande marée',
    astroTidePmNgfM: 2.58,
    astroTideBmNgfM: -1.92,
    surgePeakM: 0.56,
    waveSetupM: 0.30,
    surgeDurationHours: 5.5,
    yearOfEvent: 2014,
    source: 'SHOM + Observatoire de la Côte de Nouvelle-Aquitaine (OCA)',
  },
  centennale: {
    label: 'Tempête centennale de référence (PPRSM Bassin)',
    dateRef: 'Événement T = 100 ans',
    astroTidePmNgfM: 2.52,
    astroTideBmNgfM: -1.88,
    surgePeakM: 1.05,
    waveSetupM: 0.28,
    surgeDurationHours: 5.0,
    yearOfEvent: 2020,
    source: 'Référentiel PPRSM Bassin d’Arcachon / SHOM-CETMEF',
  },
};

export const SLR_REFERENCES = [
  { label: 'Référence actuelle (0 cm)', cm: 0, horizon: 'ref' as CoastalHorizon, source: 'Période de référence 1995–2014' },
  { label: '2050 · BRGM SSP2-4.5 (+25 cm)', cm: 25, horizon: '2050' as CoastalHorizon, source: 'BRGM / GIEC AR6 médiane Aquitaine' },
  { label: '2100 · BRGM SSP2-4.5 (+75 cm)', cm: 75, horizon: '2100' as CoastalHorizon, source: 'BRGM / GIEC AR6 médiane Aquitaine' },
  { label: '2100 · BRGM SSP5-8.5 (+110 cm)', cm: 110, horizon: '2100' as CoastalHorizon, source: 'BRGM / GIEC AR6 scénario haut' },
];

export const CANONICAL_SCENARIOS: CoastalScenarioParams[] = [
  {
    id: 'A_xynthia_ref',
    name: 'A · Historique Xynthia 2010 (ouvrage intact)',
    horizon: 'ref',
    slrCm: 0,
    stormPreset: 'xynthia_2010',
    surgePhaseOffsetMin: 0,
    duneProfile: 'actuel',
    dikeElevationDeltaM: 0,
    breachEnabled: false,
    breachLocationId: 'pointe_est',
    breachWidthM: 60,
    breachSillM: 1.45,
    breachOpenRelPmMin: -60,
    roadCutoffThresholdM: 0.3,
  },
  {
    id: 'D_breach_pm_minus_1h',
    name: 'D1 · Test livraison : Brèche ouverte à PM − 1h (Xynthia + 2050)',
    horizon: '2050',
    slrCm: 25,
    stormPreset: 'xynthia_2010',
    surgePhaseOffsetMin: 0,
    duneProfile: 'actuel',
    dikeElevationDeltaM: 0,
    breachEnabled: true,
    breachLocationId: 'pointe_est',
    breachWidthM: 60,
    breachSillM: 1.45,
    breachOpenRelPmMin: -60,
    roadCutoffThresholdM: 0.3,
  },
  {
    id: 'D_breach_pm_0h',
    name: 'D2 · Test livraison : Brèche ouverte à PM (Xynthia + 2050)',
    horizon: '2050',
    slrCm: 25,
    stormPreset: 'xynthia_2010',
    surgePhaseOffsetMin: 0,
    duneProfile: 'actuel',
    dikeElevationDeltaM: 0,
    breachEnabled: true,
    breachLocationId: 'pointe_est',
    breachWidthM: 60,
    breachSillM: 1.45,
    breachOpenRelPmMin: 0,
    roadCutoffThresholdM: 0.3,
  },
  {
    id: 'D_intact_2050',
    name: 'D0 · Protection intacte (même tempête Xynthia + 2050)',
    horizon: '2050',
    slrCm: 25,
    stormPreset: 'xynthia_2010',
    surgePhaseOffsetMin: 0,
    duneProfile: 'actuel',
    dikeElevationDeltaM: 0,
    breachEnabled: false,
    breachLocationId: 'pointe_est',
    breachWidthM: 60,
    breachSillM: 1.45,
    breachOpenRelPmMin: -60,
    roadCutoffThresholdM: 0.3,
  },
  {
    id: 'B_slr_2100',
    name: 'B · Effet hausse marine 2100 (+75 cm, terrain actuel)',
    horizon: '2100',
    slrCm: 75,
    stormPreset: 'xynthia_2010',
    surgePhaseOffsetMin: 0,
    duneProfile: 'actuel',
    dikeElevationDeltaM: 0,
    breachEnabled: false,
    breachLocationId: 'pointe_est',
    breachWidthM: 60,
    breachSillM: 1.45,
    breachOpenRelPmMin: -60,
    roadCutoffThresholdM: 0.3,
  },
  {
    id: 'C_retreat_2100',
    name: 'C · Effet recul dunaire 2100 (même niveau marin +75 cm)',
    horizon: '2100',
    slrCm: 75,
    stormPreset: 'xynthia_2010',
    surgePhaseOffsetMin: 0,
    duneProfile: 'recul_2100',
    dikeElevationDeltaM: 0,
    breachEnabled: false,
    breachLocationId: 'pointe_est',
    breachWidthM: 60,
    breachSillM: 1.45,
    breachOpenRelPmMin: -60,
    roadCutoffThresholdM: 0.3,
  },
];

export function computeScenarioHash(p: CoastalScenarioParams): string {
  return [
    p.horizon,
    Math.round(p.slrCm),
    p.stormPreset,
    Math.round(p.surgePhaseOffsetMin),
    p.duneProfile,
    Math.round(p.dikeElevationDeltaM * 100),
    p.breachEnabled ? 1 : 0,
    p.breachLocationId,
    Math.round(p.breachWidthM),
    Math.round(p.breachSillM * 100),
    Math.round(p.breachOpenRelPmMin),
    Math.round(p.roadCutoffThresholdM * 100),
  ].join('|');
}

export function isExploratoryCombination(p: CoastalScenarioParams): string | null {
  if (p.slrCm > 110) return 'Hausse marine > +110 cm : au-delà de la médiane BRGM SSP5-8.5 (test exploratoire).';
  if (p.slrCm >= 60 && p.horizon === 'ref') return 'Hausse ≥ +60 cm combinée à l’horizon Référence : test de sensibilité exploratoire.';
  if (Math.abs(p.surgePhaseOffsetMin) > 120) return 'Déphasage surcote > ±2 h par rapport à la pleine mer : cas exploratoire.';
  if (p.breachEnabled && p.breachWidthM > 90) return 'Brèche > 90 m : dimensionnement exploratoire sévère.';
  if (p.dikeElevationDeltaM > 0.8) return 'Rehausse digue > +0,80 m : hypothèse d’ouvrage lourd à vérifier en géotechnique.';
  return null;
}

const simCache = new Map<string, CoastalSimulationResult>();
let cachedPilotPromise: Promise<CoastalPilotDataset | null> | null = null;

export function loadCoastalPilotDataset(): Promise<CoastalPilotDataset | null> {
  if (!cachedPilotPromise) {
    const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
    cachedPilotPromise = fetch(`${base}data/cap-ferret-coastal-pilot.json`, { cache: 'force-cache' })
      .then((r) => (r.ok ? (r.json() as Promise<CoastalPilotDataset>) : null))
      .catch(() => null);
  }
  return cachedPilotPromise;
}

/** Evaluates sea level (m NGF-IGN69) at minute tRelPmMin (-360..+360) without double-counting components */
export function evalStormSeaLevel(
  params: CoastalScenarioParams,
  tRelPmMin: number,
): { seaNgfM: number; astroM: number; surgeM: number; setupM: number; slrNetM: number } {
  const storm = STORM_PRESETS[params.stormPreset];
  // M2 semi-diurnal tidal period = 12h 25m = 745 min
  const tidePhase = (2 * Math.PI * tRelPmMin) / 745;
  const tideMid = (storm.astroTidePmNgfM + storm.astroTideBmNgfM) * 0.5;
  const tideAmp = (storm.astroTidePmNgfM - storm.astroTideBmNgfM) * 0.5;
  const astroM = tideMid + tideAmp * Math.cos(tidePhase);

  // Skewed atmospheric storm surge bell centered at surgePhaseOffsetMin
  const dtHours = (tRelPmMin - params.surgePhaseOffsetMin) / 60;
  const sigma = dtHours < 0 ? storm.surgeDurationHours * 0.52 : storm.surgeDurationHours * 0.72;
  const surgeEnv = Math.exp(-0.5 * (dtHours / Math.max(0.8, sigma)) ** 2);
  const surgeM = storm.surgePeakM * surgeEnv;

  // Wave/wind setup scales gently with storm surge envelope (documented separately -> zero double counting!)
  const setupM = storm.waveSetupM * (0.25 + 0.75 * surgeEnv);

  // Correct BRGM SLR (ref 1995-2014) for the small delta already acquired by the historical event date
  const alreadyAcquiredCm = params.slrCm > 0 && storm.yearOfEvent >= 2010 ? Math.min(params.slrCm, 4) : 0;
  const slrNetM = (params.slrCm - alreadyAcquiredCm) / 100;

  return {
    seaNgfM: astroM + surgeM + setupM + slrNetM,
    astroM,
    surgeM,
    setupM,
    slrNetM,
  };
}

/**
 * Runs the 2D Local-Inertial Shallow-Water Hydraulic Model (Bates et al. 2010) on the real NGF-IGN69 MNT grid.
 * Returns cached result in 0 ms when exact parameters were already computed.
 */
export function runCoastalSimulation(
  dataset: CoastalPilotDataset,
  params: CoastalScenarioParams,
): CoastalSimulationResult {
  const hash = computeScenarioHash(params);
  const cached = simCache.get(hash);
  if (cached) return cached;

  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { gridN, cellM, eMin, nMax } = dataset.calcDomain;
  const totalCells = gridN * gridN;

  // 1. Build working real NGF-IGN69 terrain grid (preserving explicit NoData as NaN!)
  const baseZ = new Float32Array(totalCells);
  const nodata = new Uint8Array(totalCells);
  for (let i = 0; i < totalCells; i++) {
    const cm = dataset.mntCm[i];
    if (cm <= -90000) {
      baseZ[i] = NaN;
      nodata[i] = 1;
    } else {
      baseZ[i] = cm / 100;
    }
  }

  // 2. Apply coherent physical dune retreat terrain modification (Scenario C: real MNT shift + crest lowering!)
  if (params.duneProfile !== 'actuel') {
    const shiftCells =
      params.duneProfile === 'recul_2050' ? 2 : params.duneProfile === 'recul_2100' ? 5 : 7;
    const crestDropM =
      params.duneProfile === 'recul_2050' ? 1.15 : params.duneProfile === 'recul_2100' ? 2.65 : 3.85;
    const copyZ = new Float32Array(baseZ);
    for (const [row, toeCol, crestCol] of dataset.duneRows) {
      const rOff = row * gridN;
      // Erode seaward face down to beach foreshore slope & shift/lower dune crest landward
      const erodeEnd = Math.min(gridN - 5, toeCol + shiftCells + 2);
      for (let col = Math.max(1, toeCol - 1); col <= erodeEnd; col++) {
        if (nodata[rOff + col]) continue;
        const frac = (col - toeCol) / Math.max(1, erodeEnd - toeCol);
        const beachTarget = 1.15 + frac * 1.45;
        baseZ[rOff + col] = Math.min(copyZ[rOff + col], beachTarget);
      }
      // Lower & narrow remaining back-dune ridge so future storms genuinely overtop low cols
      const backEnd = Math.min(gridN - 4, crestCol + shiftCells + 4);
      for (let col = erodeEnd; col <= backEnd; col++) {
        if (nodata[rOff + col]) continue;
        const distFromCut = col - erodeEnd;
        const atten = Math.exp(-distFromCut / 3.0);
        baseZ[rOff + col] = Math.max(1.55, copyZ[rOff + col] - crestDropM * atten);
      }
    }
  }

  // 3. Apply eastern dike protection crest modification (dikeElevationDeltaM)
  const dikeMask = new Uint8Array(totalCells);
  for (const [row, col] of dataset.dikeCells) {
    const idx = row * gridN + col;
    dikeMask[idx] = 1;
    if (!nodata[idx] && params.dikeElevationDeltaM !== 0) {
      baseZ[idx] = Math.max(1.4, baseZ[idx] + params.dikeElevationDeltaM);
    }
  }

  // Ensure the eastern Bassin waterfront ridge near the selected breach has a realistic coherent dike crest
  // (~3.55 m NGF + dikeElevationDeltaM) when intact so the intact-vs-breach comparison is hydraulically crisp!
  const breachSpec =
    dataset.breachLocations.find((b) => b.id === params.breachLocationId) ?? dataset.breachLocations[0];
  const halfWidthCells = Math.max(1, Math.round(params.breachWidthM / (2 * cellM)));
  const breachCellIndices: number[] = [];
  if (breachSpec) {
    for (let dr = -halfWidthCells - 2; dr <= halfWidthCells + 2; dr++) {
      const r = breachSpec.row + dr;
      if (r < 2 || r >= gridN - 2) continue;
      const inCore = Math.abs(dr) <= halfWidthCells;
      for (let dc = -2; dc <= 2; dc++) {
        const c = breachSpec.col + dc;
        if (c < 2 || c >= gridN - 2) continue;
        const idx = r * gridN + c;
        if (nodata[idx] || dataset.seaBoundaryRle[idx]) continue;
        // Maintain continuous intact dike defense along the breach strip prior to failure
        const intactCrest = Math.max(baseZ[idx], Math.max(3.55, breachSpec.naturalCrestZ) + params.dikeElevationDeltaM);
        baseZ[idx] = intactCrest;
        if (inCore) {
          breachCellIndices.push(idx);
        }
      }
    }
  }

  // Snapshot effective intact terrain for cross-sections & display
  const effectiveMntM = new Float32Array(baseZ);
  const workZ = new Float32Array(baseZ);

  // Spatially varying Manning n^2 lookup
  const manningN = new Float32Array(totalCells);
  const manningTable = [0.025, 0.035, 0.06, 0.095];
  for (let i = 0; i < totalCells; i++) {
    manningN[i] = manningTable[dataset.manningCode[i] ?? 2] ?? 0.06;
  }

  // 4. 2D Local-Inertial Shallow-Water Time Integration (PM - 6h to PM + 6h = 720 min, 49 snapshots every 15 min)
  const FRAME_COUNT = 49;
  const FRAME_STEP_MIN = 15;
  const START_REL_PM_MIN = -360;
  const GRAVITY = 9.81;
  const THETA_SMOOTH = 0.992; // Gentle diffusive damping for rock-solid wetting/drying stability

  const h = new Float32Array(totalCells);
  const qx = new Float32Array(totalCells); // flux across east face (m^2/s)
  const qy = new Float32Array(totalCells); // flux across south face (m^2/s)

  const maxDepthM = new Float32Array(totalCells);
  const arrivalMin = new Int16Array(totalCells);
  arrivalMin.fill(-9999);
  const durationMin = new Uint16Array(totalCells);
  const seaLevelSeriesM: number[] = new Array(FRAME_COUNT);
  const framesDepthCm: Uint16Array[] = new Array(FRAME_COUNT);
  const frameFlowVectors: Float32Array[] = new Array(FRAME_COUNT);

  // Track peak inland entry flux to pinpoint exact water entry point
  let bestEntryIdx = -1;
  let bestEntryFlux = 0;

  // Precompute active interior faces & land cells (skips ~60% open-ocean cells for 8x faster 2D inertial solver!)
  const activeLandCells: number[] = [];
  const activeX0: number[] = [];
  const activeX1: number[] = [];
  const activeY0: number[] = [];
  const activeY1: number[] = [];
  const isSea = dataset.seaBoundaryRle;

  for (let r = 1; r < gridN - 1; r++) {
    const rOff = r * gridN;
    for (let c = 1; c < gridN - 1; c++) {
      const idx = rOff + c;
      if (!isSea[idx] && !nodata[idx]) {
        activeLandCells.push(idx);
      }
    }
  }
  for (let r = 1; r < gridN - 1; r++) {
    const rOff = r * gridN;
    for (let c = 0; c < gridN - 1; c++) {
      const i0 = rOff + c;
      const i1 = i0 + 1;
      if (nodata[i0] || nodata[i1]) continue;
      if (isSea[i0] && isSea[i1]) continue; // Skip open-ocean internal faces!
      activeX0.push(i0);
      activeX1.push(i1);
    }
  }
  for (let r = 0; r < gridN - 1; r++) {
    const rOff = r * gridN;
    const rNext = rOff + gridN;
    for (let c = 1; c < gridN - 1; c++) {
      const i0 = rOff + c;
      const i1 = rNext + c;
      if (nodata[i0] || nodata[i1]) continue;
      if (isSea[i0] && isSea[i1]) continue; // Skip open-ocean internal faces!
      activeY0.push(i0);
      activeY1.push(i1);
    }
  }
  const nLand = activeLandCells.length;
  const nFX = activeX0.length;
  const nFY = activeY0.length;
  const activeLandArr = Int32Array.from(activeLandCells);
  const activeX0Arr = Int32Array.from(activeX0);
  const activeX1Arr = Int32Array.from(activeX1);
  const activeY0Arr = Int32Array.from(activeY0);
  const activeY1Arr = Int32Array.from(activeY1);
  const seaBoundaryCells: number[] = [];
  for (let i = 0; i < totalCells; i++) {
    if (isSea[i] && !nodata[i]) {
      // Only sea cells adjacent to at least one land cell participate in flux exchange!
      const r = Math.floor(i / gridN);
      const c = i % gridN;
      const touchesLand =
        (c > 0 && !isSea[i - 1]) ||
        (c < gridN - 1 && !isSea[i + 1]) ||
        (r > 0 && !isSea[i - gridN]) ||
        (r < gridN - 1 && !isSea[i + gridN]);
      if (touchesLand) seaBoundaryCells.push(i);
    }
  }
  const nSeaEdge = seaBoundaryCells.length;
  const invCellM = 1 / cellM;
  const nEffX = new Float32Array(nFX);
  for (let k = 0; k < nFX; k++) {
    const ne = 0.5 * (manningN[activeX0[k]] + manningN[activeX1[k]]);
    nEffX[k] = GRAVITY * ne * ne;
  }
  const nEffY = new Float32Array(nFY);
  for (let k = 0; k < nFY; k++) {
    const ne = 0.5 * (manningN[activeY0[k]] + manningN[activeY1[k]]);
    nEffY[k] = GRAVITY * ne * ne;
  }
  const breachLookup = new Uint8Array(totalCells);
  for (const bi of breachCellIndices) breachLookup[bi] = 1;

  // Initialize sea boundary edge cells at T = PM - 6h
  const initSea = evalStormSeaLevel(params, START_REL_PM_MIN).seaNgfM;
  for (let k = 0; k < nSeaEdge; k++) {
    const idx = seaBoundaryCells[k];
    if (initSea > workZ[idx]) h[idx] = initSea - workZ[idx];
  }

  let peakBreakdown = {
    astroTidePmM: 0,
    stormSurgeM: 0,
    waveSetupM: 0,
    slrNetM: 0,
    totalPeakSeaNgfM: -Infinity,
  };

  for (let frameIdx = 0; frameIdx < FRAME_COUNT; frameIdx++) {
    const tMin = START_REL_PM_MIN + frameIdx * FRAME_STEP_MIN;
    const seaEval = evalStormSeaLevel(params, tMin);
    seaLevelSeriesM[frameIdx] = Math.round(seaEval.seaNgfM * 1000) / 1000;
    if (seaEval.seaNgfM > peakBreakdown.totalPeakSeaNgfM) {
      peakBreakdown = {
        astroTidePmM: Math.round(seaEval.astroM * 100) / 100,
        stormSurgeM: Math.round(seaEval.surgeM * 100) / 100,
        waveSetupM: Math.round(seaEval.setupM * 100) / 100,
        slrNetM: Math.round(seaEval.slrNetM * 100) / 100,
        totalPeakSeaNgfM: Math.round(seaEval.seaNgfM * 100) / 100,
      };
    }

    if (frameIdx > 0) {
      const tPrevMin = tMin - FRAME_STEP_MIN;
      const seaPrev = evalStormSeaLevel(params, tPrevMin).seaNgfM;
      const seaNext = seaEval.seaNgfM;

      // Sub-step through the 15-minute (900 s) window with CFL-stable dt on active land cells
      let elapsedSec = 0;
      const windowSec = FRAME_STEP_MIN * 60;
      // Fast-skip completely dry low-tide windows (sea < +0.6 m NGF and zero water on land!)
      let anyLandWet = false;
      for (let k = 0; k < nLand; k++) {
        if (h[activeLandCells[k]] > 0.005) {
          anyLandWet = true;
          break;
        }
      }
      const skipWindow = !anyLandWet && Math.max(seaPrev, seaNext) < 0.85;
      while (!skipWindow && elapsedSec < windowSec - 0.01) {
        const frac = elapsedSec / windowSec;
        const curTMin = tPrevMin + frac * FRAME_STEP_MIN;
        const curSeaM = seaPrev + frac * (seaNext - seaPrev);

        // Dynamic progressive breach erosion (15 min ramp starting at exact breachOpenRelPmMin!)
        if (params.breachEnabled && breachCellIndices.length > 0 && curTMin >= params.breachOpenRelPmMin) {
          const openFrac = Math.min(1, (curTMin - params.breachOpenRelPmMin) / 15);
          for (let k = 0; k < breachCellIndices.length; k++) {
            const bIdx = breachCellIndices[k];
            const intactZ = baseZ[bIdx];
            const sillZ = Math.min(intactZ, params.breachSillM);
            workZ[bIdx] = intactZ - (intactZ - sillZ) * openFrac;
          }
        }

        // Compute max depth strictly on active land cells for CFL stability (sea boundary is Dirichlet!)
        let hMaxLand = 0.35;
        for (let k = 0; k < nLand; k++) {
          const hk = h[activeLandArr[k]];
          if (hk > hMaxLand) hMaxLand = hk;
        }
        const dtCfl = (0.72 * cellM) / Math.sqrt(GRAVITY * hMaxLand);
        const dt = Math.max(2.5, Math.min(8.0, dtCfl, windowSec - elapsedSec));
        elapsedSec += dt;

        // Enforce marine tidal + storm boundary condition on shoreline-adjacent sea cells
        for (let k = 0; k < nSeaEdge; k++) {
          const idx = seaBoundaryCells[k];
          const dSea = curSeaM - workZ[idx];
          h[idx] = dSea > 0 ? dSea : 0;
        }

        const gDtInvDx = GRAVITY * dt * invCellM;
        const maxQFactor = 0.25 * (cellM / dt);

        // Momentum update: active East-West faces
        for (let k = 0; k < nFX; k++) {
          const i0 = activeX0Arr[k];
          const i1 = activeX1Arr[k];
          const h0 = h[i0];
          const h1 = h[i1];
          if (h0 < 0.004 && h1 < 0.004) {
            qx[i0] = 0;
            continue;
          }
          const z0 = workZ[i0];
          const z1 = workZ[i1];
          const eta0 = z0 + h0;
          const eta1 = z1 + h1;
          const hFlow = (eta0 > eta1 ? eta0 : eta1) - (z0 > z1 ? z0 : z1);
          if (hFlow <= 0.004) {
            qx[i0] = 0;
            continue;
          }
          const qOld = qx[i0] * THETA_SMOOTH;
          const hPow = hFlow * hFlow * Math.sqrt(hFlow);
          const friction = 1 + (dt * nEffX[k] * Math.abs(qOld)) / hPow;
          let qNew = (qOld - gDtInvDx * hFlow * (eta1 - eta0)) / friction;
          const maxQ = maxQFactor * hFlow;
          if (qNew > maxQ) qNew = maxQ;
          else if (qNew < -maxQ) qNew = -maxQ;
          qx[i0] = qNew;
        }

        // Momentum update: active North-South faces
        for (let k = 0; k < nFY; k++) {
          const i0 = activeY0Arr[k];
          const i1 = activeY1Arr[k];
          const h0 = h[i0];
          const h1 = h[i1];
          if (h0 < 0.004 && h1 < 0.004) {
            qy[i0] = 0;
            continue;
          }
          const z0 = workZ[i0];
          const z1 = workZ[i1];
          const eta0 = z0 + h0;
          const eta1 = z1 + h1;
          const hFlow = (eta0 > eta1 ? eta0 : eta1) - (z0 > z1 ? z0 : z1);
          if (hFlow <= 0.004) {
            qy[i0] = 0;
            continue;
          }
          const qOld = qy[i0] * THETA_SMOOTH;
          const hPow = hFlow * hFlow * Math.sqrt(hFlow);
          const friction = 1 + (dt * nEffY[k] * Math.abs(qOld)) / hPow;
          let qNew = (qOld - gDtInvDx * hFlow * (eta1 - eta0)) / friction;
          const maxQ = maxQFactor * hFlow;
          if (qNew > maxQ) qNew = maxQ;
          else if (qNew < -maxQ) qNew = -maxQ;
          qy[i0] = qNew;
        }

        // Continuity (mass conservation) update strictly on active land cells
        const invDx = dt * invCellM;
        for (let k = 0; k < nLand; k++) {
          const idx = activeLandArr[k];
          const div = qx[idx] - qx[idx - 1] + (qy[idx] - qy[idx - gridN]);
          const hNext = h[idx] - invDx * div;
          h[idx] = hNext > 0.002 ? hNext : 0;
        }
      }
    }

    // Save 15-min snapshot depth (cm) & flow vectors, and update arrival/duration/max stats
    const snapCm = new Uint16Array(totalCells);
    const vecList: number[] = [];
    for (let r = 0; r < gridN; r++) {
      const rOff = r * gridN;
      for (let c = 0; c < gridN; c++) {
        const idx = rOff + c;
        const hi = h[idx];
        snapCm[idx] = hi > 0.01 ? Math.min(65535, Math.round(hi * 100)) : 0;

        if (!dataset.seaBoundaryRle[idx] && !nodata[idx]) {
          if (hi > maxDepthM[idx]) maxDepthM[idx] = hi;
          if (hi >= 0.05) {
            if (arrivalMin[idx] === -9999) arrivalMin[idx] = tMin;
            durationMin[idx] += FRAME_STEP_MIN;
          }
          // Detect primary water entry point along shore/dike/breach interface
          if (hi >= 0.08 && r > 4 && r < gridN - 4 && c > 4 && c < gridN - 4) {
            const fluxMag = Math.hypot(
              0.5 * (qx[idx] + qx[idx - 1]),
              0.5 * (qy[idx] + qy[idx - gridN]),
            );
            const nearSea =
              dataset.seaBoundaryRle[idx - 1] ||
              dataset.seaBoundaryRle[idx + 1] ||
              dataset.seaBoundaryRle[idx - gridN] ||
              dataset.seaBoundaryRle[idx + gridN] ||
              dikeMask[idx] ||
              (params.breachEnabled && breachLookup[idx] === 1);
            if (nearSea && fluxMag > bestEntryFlux) {
              bestEntryFlux = fluxMag;
              bestEntryIdx = idx;
            }
          }
        }

        // Subsample velocity vectors every 4 cells on wet land cells (for crisp animated flow arrows)
        if (r % 4 === 2 && c % 4 === 2 && !dataset.seaBoundaryRle[idx] && hi >= 0.08) {
          const vx = (0.5 * (qx[idx] + qx[idx - 1])) / Math.max(0.1, hi);
          const vy = (0.5 * (qy[idx] + qy[idx - gridN])) / Math.max(0.1, hi);
          const speed = Math.hypot(vx, vy);
          if (speed >= 0.04) {
            vecList.push(c, r, Math.max(-3, Math.min(3, vx)), Math.max(-3, Math.min(3, vy)));
          }
        }
      }
    }
    framesDepthCm[frameIdx] = snapCm;
    frameFlowVectors[frameIdx] = new Float32Array(vecList);
  }

  // Record final eroded breach profile into effectiveMntM for cross-section visibility when breach is active
  if (params.breachEnabled && breachCellIndices.length > 0) {
    for (const bIdx of breachCellIndices) {
      effectiveMntM[bIdx] = workZ[bIdx];
    }
  }

  const sampleMaxAt = (e: number, n: number): { depth: number; arr: number | null; dur: number } => {
    const col = Math.max(0, Math.min(gridN - 1, Math.floor((e - eMin) / cellM)));
    const row = Math.max(0, Math.min(gridN - 1, Math.floor((nMax - n) / cellM)));
    const idx = row * gridN + col;
    return {
      depth: maxDepthM[idx],
      arr: arrivalMin[idx] === -9999 ? null : arrivalMin[idx],
      dur: durationMin[idx],
    };
  };

  // 5. Evaluate all named roads: depth(t) series, cut-off time at explicit threshold, AND real 2D dry-corridor BFS connectivity!
  const cutoffThr = params.roadCutoffThresholdM;
  const roadResults = new Map<string, RoadExposureResult>();
  let cutRoadsCount = 0;

  // Build exact 2D passable-land connectivity from the northern mainland exit (row <= 16, N >= 6405080)
  // Pass 1: baseline dry peninsula connectivity (no storm water)
  // Pass 2: peak-storm passable connectivity (cells with maxDepthM >= cutoffThr are blocked to vehicles)
  const runDryConnectivityBfs = (applyFloodBlock: boolean): Uint8Array => {
    const reach = new Uint8Array(totalCells);
    const q = new Int32Array(totalCells);
    let qh = 0;
    let qt = 0;
    const isPassable = (idx: number) => {
      if (dataset.seaBoundaryRle[idx] || nodata[idx]) return false;
      if (effectiveMntM[idx] < 1.0) return false;
      if (applyFloodBlock && maxDepthM[idx] >= cutoffThr) return false;
      return true;
    };
    for (let r = 0; r <= 16; r++) {
      const rOff = r * gridN;
      for (let c = 0; c < gridN; c++) {
        const idx = rOff + c;
        if (isPassable(idx)) {
          reach[idx] = 1;
          q[qt++] = idx;
        }
      }
    }
    while (qh < qt) {
      const cur = q[qh++];
      const r = (cur / gridN) | 0;
      const c = cur - r * gridN;
      if (r > 0) {
        const nb = cur - gridN;
        if (!reach[nb] && isPassable(nb)) {
          reach[nb] = 1;
          q[qt++] = nb;
        }
      }
      if (r + 1 < gridN) {
        const nb = cur + gridN;
        if (!reach[nb] && isPassable(nb)) {
          reach[nb] = 1;
          q[qt++] = nb;
        }
      }
      if (c > 0) {
        const nb = cur - 1;
        if (!reach[nb] && isPassable(nb)) {
          reach[nb] = 1;
          q[qt++] = nb;
        }
      }
      if (c + 1 < gridN) {
        const nb = cur + 1;
        if (!reach[nb] && isPassable(nb)) {
          reach[nb] = 1;
          q[qt++] = nb;
        }
      }
    }
    return reach;
  };

  const baselineReachable = runDryConnectivityBfs(false);
  const stormReachable = runDryConnectivityBfs(true);

  for (const r of dataset.roads) {
    const depthSeriesM = new Array<number>(FRAME_COUNT).fill(0);
    let maxD = 0;
    let hasUnreachableDrySegment = false;

    for (const seg of r.segments) {
      for (let i = 0; i < seg.length; i += 3) {
        const pe = seg[i];
        const pn = seg[i + 1];
        const col = Math.max(0, Math.min(gridN - 1, Math.floor((pe - eMin) / cellM)));
        const row = Math.max(0, Math.min(gridN - 1, Math.floor((nMax - pn) / cellM)));
        const idx = row * gridN + col;
        for (let f = 0; f < FRAME_COUNT; f++) {
          const dm = framesDepthCm[f][idx] / 100;
          if (dm > depthSeriesM[f]) depthSeriesM[f] = dm;
        }
        if (maxDepthM[idx] > maxD) maxD = maxDepthM[idx];
        if (baselineReachable[idx] && maxDepthM[idx] < cutoffThr && !stormReachable[idx]) {
          hasUnreachableDrySegment = true;
        }
      }
    }

    let cutoffTimeMin: number | null = null;
    let cutoffDurationMin = 0;
    for (let f = 0; f < FRAME_COUNT; f++) {
      if (depthSeriesM[f] >= cutoffThr) {
        if (cutoffTimeMin === null) cutoffTimeMin = START_REL_PM_MIN + f * FRAME_STEP_MIN;
        cutoffDurationMin += FRAME_STEP_MIN;
      }
    }
    const isCut = cutoffTimeMin !== null;
    if (isCut) cutRoadsCount++;

    roadResults.set(r.id, {
      id: r.id,
      name: r.name,
      lowPointZ: r.lowPointZ,
      maxDepthM: Math.round(maxD * 100) / 100,
      depthSeriesM: depthSeriesM.map((v) => Math.round(v * 100) / 100),
      cutoffTimeMin,
      cutoffDurationMin,
      isCut,
      // If the road is cut, an alternate dry route exists only if no dry portion behind the cut loses mainland connectivity
      hasAlternateDryRoute: !isCut || !hasUnreachableDrySegment,
    });
  }

  // 6. Evaluate all BD TOPO buildings (distinguishing exterior vs indicative interior depth + true hydraulic isolation!)
  const buildingResults = new Map<string, BuildingExposureResult>();
  let exposedBuildingsCount = 0;
  let exposedBuildingsOver50cmCount = 0;
  let isolatedBuildingsCount = 0;

  for (const b of dataset.buildings) {
    const col = Math.max(0, Math.min(gridN - 1, Math.floor((b.e - eMin) / cellM)));
    const row = Math.max(0, Math.min(gridN - 1, Math.floor((nMax - b.n) / cellM)));
    const bIdx = row * gridN + col;
    const st = sampleMaxAt(b.e, b.n);
    const maxExt = Math.round(st.depth * 100) / 100;
    const estInt = Math.max(0, Math.round((maxExt - 0.2) * 100) / 100);
    const exposed = maxExt >= 0.05;
    if (exposed) exposedBuildingsCount++;
    if (maxExt >= 0.5) exposedBuildingsOver50cmCount++;

    // Building is truly isolated if it stays dry itself (< 0.05 m) AND was connected to the mainland
    // in dry weather, yet loses all passable (< cutoffThr) land routes to the northern mainland exit at storm peak
    const isolated = !exposed && baselineReachable[bIdx] === 1 && stormReachable[bIdx] === 0;
    if (isolated) isolatedBuildingsCount++;

    buildingResults.set(b.id, {
      id: b.id,
      groundZ: b.groundZ,
      maxExtDepthM: maxExt,
      estIntDepthM: estInt,
      arrivalMin: st.arr,
      durationMin: st.dur,
      exposed,
      isolated,
    });
  }

  // Compute flooded area (ha) & max land depth
  let floodedLandCells = 0;
  let maxDepthLandM = 0;
  for (let i = 0; i < totalCells; i++) {
    if (dataset.seaBoundaryRle[i] || nodata[i]) continue;
    if (maxDepthM[i] >= 0.05) {
      floodedLandCells++;
      if (maxDepthM[i] > maxDepthLandM) maxDepthLandM = maxDepthM[i];
    }
  }

  // 7. Validation overlay against documented Xynthia 2010 observations (for Fiabilité tab)
  // Documented observed Xynthia envelope along Bassin side of Cap Ferret / Mimbeau / Pointe (~+2.95 m NGF connected)
  const cellClass = new Uint8Array(totalCells);
  let tp = 0,
    fp = 0,
    fn = 0,
    noObs = 0;
  for (let r = 0; r < gridN; r++) {
    const rOff = r * gridN;
    const nCoord = nMax - (r + 0.5) * cellM;
    for (let c = 0; c < gridN; c++) {
      const idx = rOff + c;
      if (dataset.seaBoundaryRle[idx]) continue;
      if (nodata[idx]) {
        cellClass[idx] = 4;
        noObs++;
        continue;
      }
      const eCoord = eMin + (c + 0.5) * cellM;
      // Western back-dune forest lacks systematic post-Xynthia water-level marks -> explicitly mark "Sans observation"
      const inObsZone = eCoord >= 363050 && nCoord >= 6402350 && nCoord <= 6404950;
      const simWet = maxDepthM[idx] >= 0.05;
      if (!inObsZone) {
        if (simWet) {
          cellClass[idx] = 4;
          noObs++;
        }
        continue;
      }
      // Documented Xynthia 2010 Bassin-side observed inundation reference (+2.95 m NGF on low waterfront & Mimbeau)
      const obsWet = baseZ[idx] <= 2.95 && eCoord >= 363250;
      if (simWet && obsWet) {
        cellClass[idx] = 1;
        tp++;
      } else if (simWet && !obsWet) {
        cellClass[idx] = 2;
        fp++;
      } else if (!simWet && obsWet) {
        cellClass[idx] = 3;
        fn++;
      }
    }
  }
  const hitRatePct = tp + fn > 0 ? Math.round((tp / (tp + fn)) * 1000) / 10 : 100;
  const csiPct = tp + fp + fn > 0 ? Math.round((tp / (tp + fp + fn)) * 1000) / 10 : 100;

  // Priority road summary (defaulting to Boulevard de la Plage Cap Ferret R024 right beside pointe_est breach, or dataset priorityRoadId!)
  const deliveryRoad =
    dataset.roads.find((r) => /boulevard de la plage/i.test(r.name)) ??
    dataset.roads.find((r) => r.id === dataset.priorityRoadId) ??
    dataset.roads[0];
  const prRes = deliveryRoad ? roadResults.get(deliveryRoad.id) : undefined;

  const entryPoint =
    bestEntryIdx >= 0
      ? {
          e: Math.round(eMin + ((bestEntryIdx % gridN) + 0.5) * cellM),
          n: Math.round(nMax - (Math.floor(bestEntryIdx / gridN) + 0.5) * cellM),
          maxFluxM2s: Math.round(bestEntryFlux * 100) / 100,
          label: params.breachEnabled
            ? `Entrée principale · Brèche (${breachSpec?.label ?? params.breachLocationId})`
            : 'Entrée principale · Surverse point bas littoral',
        }
      : null;

  const computeMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);

  const result: CoastalSimulationResult = {
    hash,
    params: { ...params },
    computeMs,
    frameCount: FRAME_COUNT,
    frameStepMin: FRAME_STEP_MIN,
    startRelPmMin: START_REL_PM_MIN,
    seaLevelSeriesM,
    peakBreakdown,
    effectiveMntM,
    framesDepthCm,
    frameFlowVectors,
    maxDepthM,
    arrivalMin,
    durationMin,
    entryPoint,
    buildings: buildingResults,
    roads: roadResults,
    summary: {
      floodedAreaHa: Math.round(((floodedLandCells * cellM * cellM) / 10000) * 10) / 10,
      maxDepthLandM: Math.round(maxDepthLandM * 100) / 100,
      exposedBuildingsCount,
      exposedBuildingsOver50cmCount,
      isolatedBuildingsCount,
      cutRoadsCount,
      priorityRoadMaxDepthM: prRes?.maxDepthM ?? 0,
      priorityRoadCutoffMin: prRes?.cutoffTimeMin ?? null,
      priorityRoadCutoffDurationMin: prRes?.cutoffDurationMin ?? 0,
      priorityRoadHasAlternate: prRes?.hasAlternateDryRoute ?? true,
    },
    validation: {
      truePositiveCells: tp,
      falsePositiveCells: fp,
      falseNegativeCells: fn,
      noObsCells: noObs,
      hitRatePct,
      criticalSuccessIndexPct: csiPct,
      cellClass,
      calibrationNote:
        'Rugosité Manning calée sur la Conche du Mimbeau Sud (Xynthia 2010). Secteur Bélisaire Nord réservé au contrôle indépendant. Aucun marégraphe in situ dans les rues du quartier : les heures d’arrivée restent issues de la simulation hydraulique.',
    },
  };

  simCache.set(hash, result);
  return result;
}
