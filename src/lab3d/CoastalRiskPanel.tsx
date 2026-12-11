import React, { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Columns2,
  Copy,
  Crosshair,
  Info,
  Layers,
  MapPin,
  Pause,
  Play,
  RefreshCw,
  Route,
  Ruler,
  ShieldCheck,
  Sliders,
  Waves,
  X,
} from 'lucide-react';
import {
  CANONICAL_SCENARIOS,
  SLR_REFERENCES,
  STORM_PRESETS,
  computeScenarioHash,
  isExploratoryCombination,
  type BreachLocationId,
  type CoastalHorizon,
  type CoastalPilotDataset,
  type CoastalScenarioParams,
  type CoastalSimulationResult,
  type DuneProfileId,
  type StormPresetId,
} from './coastalFloodEngine';
import type { ReliabilityMapMode } from './coastalOverlayRenderer';

export type CoastalPanelTab = 'sim' | 'builder' | 'reliability' | 'sources';

export interface CoastalRiskPanelProps {
  dataset: CoastalPilotDataset;
  simA: CoastalSimulationResult | null;
  simB: CoastalSimulationResult | null;
  paramsA: CoastalScenarioParams;
  paramsB: CoastalScenarioParams;
  computing: boolean;
  compareMode: boolean;
  setCompareMode: (v: boolean) => void;
  splitRatio: number;
  setSplitRatio: (v: number) => void;
  frameIdx: number;
  setFrameIdx: (v: number) => void;
  playingStorm: boolean;
  setPlayingStorm: (v: boolean) => void;
  showFlood: boolean;
  setShowFlood: (v: boolean) => void;
  showFlowArrows: boolean;
  setShowFlowArrows: (v: boolean) => void;
  showShorelines: boolean;
  setShowShorelines: (v: boolean) => void;
  showShorelineUncertainty: boolean;
  setShowShorelineUncertainty: (v: boolean) => void;
  showExposedAssets: boolean;
  setShowExposedAssets: (v: boolean) => void;
  reliabilityMode: ReliabilityMapMode;
  setReliabilityMode: (m: ReliabilityMapMode) => void;
  selectedBuildingId: string | null;
  setSelectedBuildingId: (id: string | null) => void;
  selectedRoadId: string | null;
  setSelectedRoadId: (id: string | null) => void;
  drawingCrossSection: boolean;
  setDrawingCrossSection: (v: boolean) => void;
  crossSectionPts: Array<[number, number]>;
  setCrossSectionPts: (pts: Array<[number, number]>) => void;
  onApplyPresetPair: (a: CoastalScenarioParams, b: CoastalScenarioParams, enableCompare: boolean, focusRoadId?: string) => void;
  onComputeScenario: (slot: 'A' | 'B', params: CoastalScenarioParams) => void;
  onChangeHorizon: (h: CoastalHorizon) => void;
  onFocusPilot: () => void;
  onFlyToPoint: (e: number, n: number, zoom?: number) => void;
  onClose: () => void;
}

function fmtRelPm(min: number | null): string {
  if (min === null || min <= -9000) return '—';
  if (min === 0) return 'PM (0h00)';
  const sign = min < 0 ? '−' : '+';
  const abs = Math.abs(min);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `PM ${sign} ${h}h${String(m).padStart(2, '0')}`;
}

function fmtDur(min: number): string {
  if (min <= 0) return '0 min';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}` : `${m} min`;
}

/** Sample real NGF-IGN69 elevation + water surface along user cross-section line A -> B */
function sampleCrossSection(
  dataset: CoastalPilotDataset,
  simA: CoastalSimulationResult | null,
  simB: CoastalSimulationResult | null,
  frameIdx: number,
  pts: Array<[number, number]>,
) {
  if (pts.length < 2 || !simA) return null;
  const [e0, n0] = pts[0];
  const [e1, n1] = pts[1];
  const totalDistM = Math.hypot(e1 - e0, n1 - n0);
  if (totalDistM < 20) return null;
  const N = 64;
  const { gridN, cellM, eMin, nMax } = dataset.calcDomain;
  const fA = simA.framesDepthCm[Math.max(0, Math.min(simA.frameCount - 1, frameIdx))];
  const fB = simB ? simB.framesDepthCm[Math.max(0, Math.min(simB.frameCount - 1, frameIdx))] : null;
  const seaA = simA.seaLevelSeriesM[Math.max(0, Math.min(simA.frameCount - 1, frameIdx))] ?? 0;
  const seaB = simB ? simB.seaLevelSeriesM[Math.max(0, Math.min(simB.frameCount - 1, frameIdx))] ?? 0 : 0;

  const samples: Array<{
    distM: number;
    zA: number;
    zB: number;
    etaA: number | null;
    etaB: number | null;
    isRoad: boolean;
  }> = [];

  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const e = e0 + (e1 - e0) * t;
    const n = n0 + (n1 - n0) * t;
    const col = Math.max(0, Math.min(gridN - 1, Math.floor((e - eMin) / cellM)));
    const row = Math.max(0, Math.min(gridN - 1, Math.floor((nMax - n) / cellM)));
    const idx = row * gridN + col;
    const zA = Number.isFinite(simA.effectiveMntM[idx]) ? simA.effectiveMntM[idx] : 0;
    const zB = simB && Number.isFinite(simB.effectiveMntM[idx]) ? simB.effectiveMntM[idx] : zA;
    const isSea = dataset.seaBoundaryRle[idx] === 1;
    const dA = isSea ? Math.max(0, seaA - zA) : (fA?.[idx] ?? 0) / 100;
    const dB = fB ? (isSea ? Math.max(0, seaB - zB) : (fB[idx] ?? 0) / 100) : 0;
    const isRoad = dataset.manningCode[idx] === 1 && zA >= 1.2 && zA <= 5.5;
    samples.push({
      distM: Math.round(totalDistM * t),
      zA,
      zB,
      etaA: dA >= 0.04 ? zA + dA : null,
      etaB: fB && dB >= 0.04 ? zB + dB : null,
      isRoad,
    });
  }
  return { totalDistM: Math.round(totalDistM), samples };
}

export const CoastalRiskPanel: React.FC<CoastalRiskPanelProps> = ({
  dataset,
  simA,
  simB,
  paramsA,
  paramsB,
  computing,
  compareMode,
  setCompareMode,
  splitRatio,
  setSplitRatio,
  frameIdx,
  setFrameIdx,
  playingStorm,
  setPlayingStorm,
  showFlood,
  setShowFlood,
  showFlowArrows,
  setShowFlowArrows,
  showShorelines,
  setShowShorelines,
  showShorelineUncertainty,
  setShowShorelineUncertainty,
  showExposedAssets,
  setShowExposedAssets,
  reliabilityMode,
  setReliabilityMode,
  selectedBuildingId,
  setSelectedBuildingId,
  selectedRoadId,
  setSelectedRoadId,
  drawingCrossSection,
  setDrawingCrossSection,
  crossSectionPts,
  setCrossSectionPts,
  onApplyPresetPair,
  onComputeScenario,
  onChangeHorizon,
  onFocusPilot,
  onFlyToPoint,
  onClose,
}) => {
  const [tab, setTab] = useState<CoastalPanelTab>('sim');
  const [relSubTab, setRelSubTab] = useState<'maquette' | 'retreat' | 'submersion'>('submersion');
  const [revealObs2022, setRevealObs2022] = useState<boolean>(true);
  const [draftSlot, setDraftSlot] = useState<'A' | 'B'>('B');
  const [draft, setDraft] = useState<CoastalScenarioParams>(() => ({ ...paramsB }));
  const [copiedJson, setCopiedJson] = useState<boolean>(false);

  const activeApplied = draftSlot === 'A' ? paramsA : paramsB;
  const draftHash = computeScenarioHash(draft);
  const appliedHash = computeScenarioHash(activeApplied);
  const needsRecalc = draftHash !== appliedHash;
  const exploratoryMsg = isExploratoryCombination(draft);

  const curRelPmMin = simA ? simA.startRelPmMin + frameIdx * simA.frameStepMin : 0;
  const curSeaA = simA ? simA.seaLevelSeriesM[frameIdx] ?? 0 : 0;
  const curSeaB = simB ? simB.seaLevelSeriesM[frameIdx] ?? 0 : 0;

  const deliveryRoad = useMemo(
    () =>
      dataset.roads.find((r) => /boulevard de la plage/i.test(r.name)) ??
      dataset.roads.find((r) => r.id === dataset.priorityRoadId) ??
      dataset.roads[0] ??
      null,
    [dataset],
  );

  const activeRoad = useMemo(
    () => dataset.roads.find((r) => r.id === selectedRoadId) ?? deliveryRoad,
    [dataset, selectedRoadId, deliveryRoad],
  );

  const selectedBuilding = useMemo(
    () => (selectedBuildingId ? dataset.buildings.find((b) => b.id === selectedBuildingId) ?? null : null),
    [dataset, selectedBuildingId],
  );

  const roadResA = activeRoad && simA ? simA.roads.get(activeRoad.id) ?? null : null;
  const roadResB = activeRoad && simB ? simB.roads.get(activeRoad.id) ?? null : null;

  const bldgResA = selectedBuilding && simA ? simA.buildings.get(selectedBuilding.id) ?? null : null;
  const bldgResB = selectedBuilding && simB ? simB.buildings.get(selectedBuilding.id) ?? null : null;

  const nearestControlPoint = useMemo(() => {
    const refE = selectedBuilding?.e ?? activeRoad?.lowPointE;
    const refN = selectedBuilding?.n ?? activeRoad?.lowPointN;
    if (refE === undefined || refN === undefined || dataset.controlPoints.length === 0) return null;
    let best = dataset.controlPoints[0];
    let bestD = Infinity;
    for (const cp of dataset.controlPoints) {
      const d = Math.hypot(cp.e - refE, cp.n - refN);
      if (d < bestD) {
        bestD = d;
        best = cp;
      }
    }
    return { cp: best, distM: Math.round(bestD) };
  }, [dataset, selectedBuilding, activeRoad]);

  const crossSectionData = useMemo(
    () => sampleCrossSection(dataset, simA, compareMode ? simB : null, frameIdx, crossSectionPts),
    [dataset, simA, simB, compareMode, frameIdx, crossSectionPts],
  );

  const handleTabChange = (next: CoastalPanelTab) => {
    setTab(next);
    if (next === 'reliability') {
      setReliabilityMode(
        relSubTab === 'maquette' ? 'maquette' : relSubTab === 'retreat' ? 'retreat_hindcast' : 'submersion_validation',
      );
    } else {
      setReliabilityMode('none');
    }
  };

  const handleRelSubChange = (sub: 'maquette' | 'retreat' | 'submersion') => {
    setRelSubTab(sub);
    setReliabilityMode(
      sub === 'maquette' ? 'maquette' : sub === 'retreat' ? 'retreat_hindcast' : 'submersion_validation',
    );
  };

  const triggerDeliveryTest = () => {
    const d1 = CANONICAL_SCENARIOS[1]; // Brèche PM - 1h
    const d2 = CANONICAL_SCENARIOS[2]; // Brèche PM
    setDraftSlot('B');
    setDraft({ ...d2 });
    setTab('sim');
    setReliabilityMode('none');
    if (deliveryRoad) setSelectedRoadId(deliveryRoad.id);
    setFrameIdx(22); // PM - 0h30 (right when D1 surge wave hits Boulevard de la Plage while D2 has not breached yet!)
    onApplyPresetPair(d1, d2, true, deliveryRoad?.id);
  };

  const handleDuplicateToDraft = (from: 'A' | 'B') => {
    const src = from === 'A' ? paramsA : paramsB;
    setDraftSlot('B');
    setDraft({ ...src, id: `custom_${Date.now()}`, name: `${src.name} (variante)` });
  };

  const handleCopyParamsJson = () => {
    const payload = {
      pilot: dataset.pilotId,
      crs: dataset.crs,
      verticalDatum: dataset.verticalDatum,
      scenarioA: paramsA,
      scenarioB: compareMode ? paramsB : undefined,
      draftScenario: draft,
    };
    void navigator.clipboard?.writeText(JSON.stringify(payload, null, 2));
    setCopiedJson(true);
    window.setTimeout(() => setCopiedJson(false), 1800);
  };

  return (
    <aside
      aria-label="Simulation Trait de côte & Submersion marine"
      className="fixed top-16 left-3 bottom-20 z-30 w-[370px] sm:w-[410px] max-w-[94vw] bg-white/96 dark:bg-[#121A22]/96 backdrop-blur-md border border-[#D8E0E8] dark:border-[#283544] rounded-2xl shadow-2xl flex flex-col overflow-hidden text-[#141C24] dark:text-[#ECF2F8]"
    >
      {/* Header */}
      <div className="px-3.5 py-2.5 border-b border-[#E2E8F0] dark:border-[#243140] flex items-center justify-between gap-2 bg-[#F8FAFC] dark:bg-[#0F1720]">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Waves className="w-4 h-4 text-[#0284C7] shrink-0" />
            <h2 className="text-xs font-bold tracking-tight truncate">
              Trait de côte &amp; Submersion marine
            </h2>
          </div>
          <div className="text-[10px] text-[#526273] dark:text-[#93A5B8] truncate">
            Pilote : {dataset.pilotName} · {dataset.verticalDatum}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onFocusPilot}
            title="Centrer la caméra sur le secteur pilote Cap Ferret"
            className="p-1.5 rounded-lg text-[#1D5B79] hover:bg-[#E2E8F0] dark:hover:bg-[#1E2A36] cursor-pointer"
          >
            <Crosshair className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            title="Fermer le module littoral"
            className="p-1.5 rounded-lg text-[#64748B] hover:text-[#141C24] hover:bg-[#E2E8F0] dark:hover:bg-[#1E2A36] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Epistemic transparency bar: Observation vs Simulation vs Hypothèse */}
      <div className="px-3.5 py-1.5 bg-[#F1F5F9]/80 dark:bg-[#0C131A] border-b border-[#E2E8F0] dark:border-[#243140] flex items-center justify-between gap-1 text-[10px]">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold">Observation</span>
          <span className="px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 font-semibold">Simulation 2D</span>
          <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-semibold">Hypothèse</span>
        </div>
        {computing && (
          <span className="flex items-center gap-1 text-[#0284C7] font-semibold">
            <RefreshCw className="w-3 h-3 animate-spin" />
            Calcul 2D…
          </span>
        )}
      </div>

      {/* 2 Distinct Core Controls: HORIZON + HEURE DE LA TEMPÊTE */}
      <div className="px-3.5 py-2 border-b border-[#E2E8F0] dark:border-[#243140] space-y-2 bg-white dark:bg-[#121A22]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold text-[#334155] dark:text-[#CBD5E1]">1. Horizon</span>
          <div className="flex items-center gap-0.5 bg-[#EDF2F7] dark:bg-[#1E2A36] p-0.5 rounded-lg">
            {(
              [
                ['ref', 'Référence'],
                ['2050', '2050'],
                ['2100', '2100'],
              ] as const
            ).map(([h, lbl]) => (
              <button
                key={h}
                type="button"
                onClick={() => onChangeHorizon(h)}
                className={`px-2 py-0.5 text-[11px] font-semibold rounded-md cursor-pointer transition-colors ${
                  paramsA.horizon === h
                    ? 'bg-[#1D5B79] text-white shadow-xs'
                    : 'text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24]'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-[#334155] dark:text-[#CBD5E1]">
              2. Heure de la tempête
            </span>
            <span className="text-[11px] font-mono tabular-nums font-semibold text-[#0284C7]">
              {fmtRelPm(curRelPmMin)} · η = +{curSeaA.toFixed(2)} m NGF
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPlayingStorm(!playingStorm)}
              title={playingStorm ? 'Pause tempête' : 'Animer la montée, le pic et la décrue'}
              className="p-1.5 rounded-lg bg-[#EDF2F7] dark:bg-[#1E2A36] hover:bg-[#E2E8F0] text-[#141C24] dark:text-white cursor-pointer shrink-0"
            >
              {playingStorm ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
            <input
              type="range"
              aria-label="Heure de la tempête"
              min={0}
              max={(simA?.frameCount ?? 49) - 1}
              step={1}
              value={frameIdx}
              onChange={(e) => {
                setPlayingStorm(false);
                setFrameIdx(Number(e.target.value));
              }}
              className="w-full accent-[#0284C7] cursor-pointer"
            />
          </div>
          {/* Compact sea-level hydrograph sparkline */}
          {simA && (
            <svg viewBox="0 0 320 34" className="w-full h-8 overflow-visible">
              <line x1="0" y1="28" x2="320" y2="28" stroke="#CBD5E1" strokeWidth="0.7" />
              <line x1="160" y1="2" x2="160" y2="30" stroke="#94A3B8" strokeWidth="0.8" strokeDasharray="2 2" />
              <path
                d={simA.seaLevelSeriesM
                  .map((z, idx) => {
                    const x = (idx / (simA.frameCount - 1)) * 320;
                    const y = 30 - ((z + 2.2) / 7.0) * 26;
                    return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
                  })
                  .join(' ')}
                fill="none"
                stroke="#0284C7"
                strokeWidth="1.8"
              />
              {compareMode && simB && (
                <path
                  d={simB.seaLevelSeriesM
                    .map((z, idx) => {
                      const x = (idx / (simB.frameCount - 1)) * 320;
                      const y = 30 - ((z + 2.2) / 7.0) * 26;
                      return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
                    })
                    .join(' ')}
                  fill="none"
                  stroke="#D97706"
                  strokeWidth="1.4"
                  strokeDasharray="3 2"
                />
              )}
              <line
                x1={(frameIdx / (simA.frameCount - 1)) * 320}
                y1="1"
                x2={(frameIdx / (simA.frameCount - 1)) * 320}
                y2="31"
                stroke="#EF4444"
                strokeWidth="1.6"
              />
              <text x="2" y="33" fontSize="8" fill="#64748B">PM−6h</text>
              <text x="150" y="33" fontSize="8" fill="#475569" fontWeight="bold">PM</text>
              <text x="292" y="33" fontSize="8" fill="#64748B">PM+6h</text>
            </svg>
          )}
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="grid grid-cols-4 border-b border-[#E2E8F0] dark:border-[#243140] bg-[#F8FAFC] dark:bg-[#0F1720] text-[11px] font-semibold">
        {(
          [
            ['sim', 'Simu & A/B', Columns2],
            ['builder', 'Scénario', Sliders],
            ['reliability', 'Fiabilité', ShieldCheck],
            ['sources', 'Sources', Info],
          ] as const
        ).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            onClick={() => handleTabChange(id)}
            className={`py-2 px-1 flex items-center justify-center gap-1 border-b-2 transition-colors cursor-pointer ${
              tab === id
                ? 'border-[#0284C7] text-[#0284C7] bg-white dark:bg-[#121A22]'
                : 'border-transparent text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24]'
            }`}
          >
            <Icon className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{label}</span>
          </button>
        ))}
      </div>

      {/* Scrollable Tab Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-3 text-xs">
        {/* ================= TAB 1: SIMULATION, A/B & INSPECTOR ================= */}
        {tab === 'sim' && (
          <>
            {/* Quick 1-Click Comparisons (1 factor varied at a time!) */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-bold text-[#334155] dark:text-[#CBD5E1]">
                  Comparaisons prêtes (1 facteur à la fois)
                </span>
                <button
                  type="button"
                  onClick={() => setCompareMode(!compareMode)}
                  className={`px-2 py-0.5 text-[10px] font-semibold rounded-md cursor-pointer ${
                    compareMode ? 'bg-[#0284C7] text-white' : 'bg-[#EDF2F7] text-[#334155]'
                  }`}
                >
                  {compareMode ? 'A/B actif' : 'Activer A/B'}
                </button>
              </div>
              <div className="grid grid-cols-1 gap-1.5">
                <button
                  type="button"
                  onClick={triggerDeliveryTest}
                  className="text-left px-2.5 py-1.5 rounded-lg border border-[#0284C7]/40 bg-[#F0F9FF] dark:bg-[#0C2538] hover:bg-[#E0F2FE] cursor-pointer"
                >
                  <div className="flex items-center justify-between text-[11px] font-bold text-[#0369A1] dark:text-[#7DD3FC]">
                    <span>★ Test livraison : Brèche PM − 1h vs PM</span>
                    <ChevronRight className="w-3.5 h-3.5" />
                  </div>
                  <div className="text-[10px] text-[#475569] dark:text-[#94A3B8]">
                    Même tempête · brèche 60 m identique · courbes sur {deliveryRoad?.name ?? 'route d’accès'}
                  </div>
                </button>

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      onApplyPresetPair(CANONICAL_SCENARIOS[3], CANONICAL_SCENARIOS[1], true, deliveryRoad?.id)
                    }
                    className="text-left px-2 py-1.5 rounded-lg border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2A36] cursor-pointer"
                  >
                    <div className="text-[11px] font-semibold">D · Intacte vs Brèche</div>
                    <div className="text-[10px] text-[#64748B]">Prioritaire · 2050</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onApplyPresetPair(CANONICAL_SCENARIOS[0], CANONICAL_SCENARIOS[4], true)}
                    className="text-left px-2 py-1.5 rounded-lg border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2A36] cursor-pointer"
                  >
                    <div className="text-[11px] font-semibold">B · Hausse marine</div>
                    <div className="text-[10px] text-[#64748B]">Réf. vs 2100 (+75 cm)</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onApplyPresetPair(CANONICAL_SCENARIOS[4], CANONICAL_SCENARIOS[5], true)}
                    className="text-left px-2 py-1.5 rounded-lg border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2A36] cursor-pointer"
                  >
                    <div className="text-[11px] font-semibold">C · Recul dunaire</div>
                    <div className="text-[10px] text-[#64748B]">Même mer 2100 · MNT</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onApplyPresetPair(CANONICAL_SCENARIOS[0], CANONICAL_SCENARIOS[0], false)}
                    className="text-left px-2 py-1.5 rounded-lg border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F1F5F9] dark:hover:bg-[#1E2A36] cursor-pointer"
                  >
                    <div className="text-[11px] font-semibold">A · Xynthia 2010</div>
                    <div className="text-[10px] text-[#64748B]">Historique de réf.</div>
                  </button>
                </div>
              </div>
            </div>

            {/* Split position slider when A/B is active */}
            {compareMode && simA && simB && (
              <div className="p-2.5 rounded-xl bg-[#F8FAFC] dark:bg-[#0F1720] border border-[#CBD5E1] dark:border-[#283544] space-y-2">
                <div className="flex items-center justify-between text-[11px] font-bold">
                  <span className="text-[#0284C7] truncate max-w-[46%]">A: {paramsA.name}</span>
                  <span className="text-[#D97706] truncate max-w-[46%] text-right">B: {paramsB.name}</span>
                </div>
                <input
                  type="range"
                  aria-label="Position du rideau comparateur A/B"
                  min={0.15}
                  max={0.85}
                  step={0.01}
                  value={splitRatio}
                  onChange={(e) => setSplitRatio(Number(e.target.value))}
                  className="w-full accent-[#0284C7] cursor-pointer"
                />
                <div className="grid grid-cols-3 gap-1.5 text-center text-[10px]">
                  <div className="p-1.5 rounded-lg bg-white dark:bg-[#16202B] border border-[#E2E8F0] dark:border-[#243140]">
                    <div className="text-[#64748B]">Bâtis atteints</div>
                    <div className="font-mono font-bold text-xs">
                      <span className="text-[#0284C7]">{simA.summary.exposedBuildingsCount}</span>
                      {' / '}
                      <span className="text-[#D97706]">{simB.summary.exposedBuildingsCount}</span>
                    </div>
                  </div>
                  <div className="p-1.5 rounded-lg bg-white dark:bg-[#16202B] border border-[#E2E8F0] dark:border-[#243140]">
                    <div className="text-[#64748B]">Routes coupées</div>
                    <div className="font-mono font-bold text-xs">
                      <span className="text-[#0284C7]">{simA.summary.cutRoadsCount}</span>
                      {' / '}
                      <span className="text-[#D97706]">{simB.summary.cutRoadsCount}</span>
                    </div>
                  </div>
                  <div className="p-1.5 rounded-lg bg-white dark:bg-[#16202B] border border-[#E2E8F0] dark:border-[#243140]">
                    <div className="text-[#64748B]">Surface (ha)</div>
                    <div className="font-mono font-bold text-xs">
                      <span className="text-[#0284C7]">{simA.summary.floodedAreaHa}</span>
                      {' / '}
                      <span className="text-[#D97706]">{simB.summary.floodedAreaHa}</span>
                    </div>
                  </div>
                </div>
                <div className="text-[10px] text-[#475569] dark:text-[#94A3B8] flex justify-between">
                  <span>Pic mer A : +{simA.peakBreakdown.totalPeakSeaNgfM.toFixed(2)} m NGF</span>
                  <span>Pic mer B : +{simB.peakBreakdown.totalPeakSeaNgfM.toFixed(2)} m NGF</span>
                </div>
              </div>
            )}

            {/* Layer Toggles & Unified Depth Legend */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1">
                {[
                  ['Submersion 2D', showFlood, setShowFlood],
                  ['Flèches flux', showFlowArrows, setShowFlowArrows],
                  ['Trait de côte', showShorelines, setShowShorelines],
                  ['Incertitude', showShorelineUncertainty, setShowShorelineUncertainty],
                  ['Bâtis & Routes', showExposedAssets, setShowExposedAssets],
                ].map(([lbl, val, setter]) => (
                  <button
                    key={lbl as string}
                    type="button"
                    onClick={() => (setter as (v: boolean) => void)(!(val as boolean))}
                    className={`px-2 py-1 rounded-md text-[10px] font-semibold cursor-pointer border ${
                      val
                        ? 'bg-[#1D5B79] text-white border-[#1D5B79]'
                        : 'bg-white dark:bg-[#16202B] text-[#526273] border-[#D8E0E8] dark:border-[#283544]'
                    }`}
                  >
                    {lbl as string}
                  </button>
                ))}
              </div>
              <div className="flex items-center justify-between text-[10px] bg-[#F8FAFC] dark:bg-[#0F1720] px-2 py-1 rounded-lg border border-[#E2E8F0] dark:border-[#243140]">
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-[#38BDF8]" />0,05–0,3m</span>
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-[#0284C7]" />0,3–0,6m</span>
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-[#1D4ED8]" />0,6–1,2m</span>
                <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-[#312E81]" />&gt;1,2m</span>
              </div>
            </div>

            {/* Water Entry Point */}
            {simA?.entryPoint && (
              <button
                type="button"
                onClick={() => onFlyToPoint(simA.entryPoint!.e, simA.entryPoint!.n, 0.58)}
                className="w-full text-left px-2.5 py-1.5 rounded-lg bg-[#FEF3C7]/70 dark:bg-[#2C200B] border border-[#F59E0B]/40 flex items-center justify-between gap-2 cursor-pointer"
              >
                <div className="min-w-0">
                  <div className="text-[10px] font-bold text-[#92400E] dark:text-[#FCD34D] truncate">
                    {simA.entryPoint.label}
                  </div>
                  <div className="text-[10px] text-[#78350F] dark:text-[#FDE68A]">
                    Flux pic : {simA.entryPoint.maxFluxM2s.toFixed(2)} m²/s · cliquer pour zoomer
                  </div>
                </div>
                <MapPin className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
              </button>
            )}

            {/* ROAD INSPECTOR & DUAL A/B HYDROGRAPH CURVE (KEY DELIVERY TEST VISUAL!) */}
            {activeRoad && roadResA && (
              <div className="p-2.5 rounded-xl border border-[#CBD5E1] dark:border-[#283544] bg-white dark:bg-[#16202B] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Route className="w-3.5 h-3.5 text-[#EF4444] shrink-0" />
                    <span className="text-[11px] font-bold truncate">{activeRoad.name}</span>
                  </div>
                  <select
                    aria-label="Choisir une route d'accès"
                    value={activeRoad.id}
                    onChange={(e) => {
                      setSelectedRoadId(e.target.value);
                      const rd = dataset.roads.find((r) => r.id === e.target.value);
                      if (rd) onFlyToPoint(rd.lowPointE, rd.lowPointN, 0.55);
                    }}
                    className="text-[10px] bg-[#EDF2F7] dark:bg-[#1E2A36] rounded px-1.5 py-0.5 max-w-[115px] truncate cursor-pointer"
                  >
                    {dataset.roads.slice(0, 20).map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name} ({r.lowPointZ.toFixed(1)}m)
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                  <div className="bg-[#F8FAFC] dark:bg-[#0F1720] p-1.5 rounded">
                    <div className="text-[#64748B]">Point bas (LiDAR HD)</div>
                    <div className="font-mono font-bold">+{activeRoad.lowPointZ.toFixed(2)} m NGF</div>
                  </div>
                  <div className="bg-[#F8FAFC] dark:bg-[#0F1720] p-1.5 rounded">
                    <div className="text-[#64748B]">Seuil coupure véhicule</div>
                    <div className="font-mono font-bold">≥ {paramsA.roadCutoffThresholdM.toFixed(2)} m</div>
                  </div>
                  <div className="bg-[#F0F9FF] dark:bg-[#0C2538] p-1.5 rounded">
                    <div className="text-[#0369A1] font-semibold">Scénario A · Max / Coupure</div>
                    <div className="font-mono font-bold text-[#0284C7]">
                      {roadResA.maxDepthM.toFixed(2)} m · {fmtRelPm(roadResA.cutoffTimeMin)}
                    </div>
                    <div className="text-[9px] text-[#475569]">
                      Durée coupure : {fmtDur(roadResA.cutoffDurationMin)} ·{' '}
                      {roadResA.hasAlternateDryRoute ? 'Contournement sec OK' : 'ISOLEMENT (aucun accès sec)'}
                    </div>
                  </div>
                  {compareMode && roadResB ? (
                    <div className="bg-[#FFFBEB] dark:bg-[#2C200B] p-1.5 rounded">
                      <div className="text-[#B45309] font-semibold">Scénario B · Max / Coupure</div>
                      <div className="font-mono font-bold text-[#D97706]">
                        {roadResB.maxDepthM.toFixed(2)} m · {fmtRelPm(roadResB.cutoffTimeMin)}
                      </div>
                      <div className="text-[9px] text-[#78350F]">
                        Écart pic : {(roadResA.maxDepthM - roadResB.maxDepthM >= 0 ? '+' : '')}
                        {(roadResA.maxDepthM - roadResB.maxDepthM).toFixed(2)} m · Écart à {fmtRelPm(curRelPmMin)} :{' '}
                        {((roadResA.depthSeriesM[frameIdx] ?? 0) - (roadResB.depthSeriesM[frameIdx] ?? 0) >= 0 ? '+' : '')}
                        {((roadResA.depthSeriesM[frameIdx] ?? 0) - (roadResB.depthSeriesM[frameIdx] ?? 0)).toFixed(2)} m
                      </div>
                    </div>
                  ) : (
                    <div className="bg-[#F8FAFC] dark:bg-[#0F1720] p-1.5 rounded">
                      <div className="text-[#64748B]">Hauteur à {fmtRelPm(curRelPmMin)}</div>
                      <div className="font-mono font-bold">{(roadResA.depthSeriesM[frameIdx] ?? 0).toFixed(2)} m</div>
                    </div>
                  )}
                </div>

                {/* Dual SVG Water-Depth Curve on Access Road (Delivery Test Core Requirement!) */}
                <div>
                  <div className="text-[10px] font-semibold text-[#475569] dark:text-[#94A3B8] mb-0.5 flex justify-between">
                    <span>Chronologie hauteur d’eau sur la route (m)</span>
                    <span className="font-mono">
                      A={(roadResA.depthSeriesM[frameIdx] ?? 0).toFixed(2)}m
                      {compareMode && roadResB ? ` · B=${(roadResB.depthSeriesM[frameIdx] ?? 0).toFixed(2)}m` : ''}
                    </span>
                  </div>
                  {(() => {
                    const maxY = Math.max(
                      0.8,
                      roadResA.maxDepthM * 1.15,
                      compareMode && roadResB ? roadResB.maxDepthM * 1.15 : 0,
                    );
                    const yOf = (v: number) => 66 - (v / maxY) * 58;
                    const thrY = yOf(paramsA.roadCutoffThresholdM);
                    const xCur = (frameIdx / (roadResA.depthSeriesM.length - 1)) * 310;
                    return (
                      <svg viewBox="0 0 320 78" className="w-full h-20 bg-[#F8FAFC] dark:bg-[#0F1720] rounded-lg border border-[#E2E8F0] dark:border-[#243140]">
                        <line x1="0" y1={thrY} x2="310" y2={thrY} stroke="#EF4444" strokeWidth="1" strokeDasharray="3 2" />
                        <text x="242" y={Math.max(10, thrY - 3)} fontSize="8" fill="#EF4444">
                          Seuil {paramsA.roadCutoffThresholdM.toFixed(2)}m
                        </text>
                        <line x1="155" y1="4" x2="155" y2="66" stroke="#94A3B8" strokeWidth="0.8" strokeDasharray="2 2" />
                        {/* Scenario A curve */}
                        <path
                          d={roadResA.depthSeriesM
                            .map((d, i) => `${i === 0 ? 'M' : 'L'}${((i / (roadResA.depthSeriesM.length - 1)) * 310).toFixed(1)},${yOf(d).toFixed(1)}`)
                            .join(' ')}
                          fill="none"
                          stroke="#0284C7"
                          strokeWidth="2.2"
                        />
                        {/* Scenario B curve */}
                        {compareMode && roadResB && (
                          <path
                            d={roadResB.depthSeriesM
                              .map((d, i) => `${i === 0 ? 'M' : 'L'}${((i / (roadResB.depthSeriesM.length - 1)) * 310).toFixed(1)},${yOf(d).toFixed(1)}`)
                              .join(' ')}
                            fill="none"
                            stroke="#D97706"
                            strokeWidth="2.0"
                            strokeDasharray="5 3"
                          />
                        )}
                        <line x1={xCur} y1="4" x2={xCur} y2="68" stroke="#141C24" strokeWidth="1.2" />
                        <text x="4" y="75" fontSize="8" fill="#64748B">PM−6h</text>
                        <text x="148" y="75" fontSize="8" fill="#475569" fontWeight="bold">PM</text>
                        <text x="282" y="75" fontSize="8" fill="#64748B">PM+6h</text>
                        <text x="4" y="12" fontSize="8" fill="#475569">{maxY.toFixed(1)}m</text>
                      </svg>
                    );
                  })()}
                </div>

                {/* Longitudinal elevation profile of road */}
                {activeRoad.profile.length >= 2 && (
                  <div>
                    <div className="text-[10px] text-[#64748B] mb-0.5">
                      Profil en long MNT ({activeRoad.lengthM} m) · point bas +{activeRoad.lowPointZ.toFixed(2)} m NGF
                    </div>
                    {(() => {
                      const zVals = activeRoad.profile.map((p) => p[1]);
                      const zMin = Math.min(0, ...zVals) - 0.5;
                      const zMax = Math.max(5, ...zVals) + 0.5;
                      const maxD = Math.max(1, activeRoad.profile[activeRoad.profile.length - 1][0]);
                      const xOf = (d: number) => (d / maxD) * 310;
                      const yOf = (z: number) => 42 - ((z - zMin) / Math.max(1, zMax - zMin)) * 36;
                      return (
                        <svg viewBox="0 0 320 46" className="w-full h-11 bg-[#F8FAFC] dark:bg-[#0F1720] rounded border border-[#E2E8F0] dark:border-[#243140]">
                          <path
                            d={
                              activeRoad.profile.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p[0]).toFixed(1)},${yOf(p[1]).toFixed(1)}`).join(' ') +
                              ' L310,44 L0,44 Z'
                            }
                            fill="rgba(148, 163, 184, 0.35)"
                            stroke="#475569"
                            strokeWidth="1.4"
                          />
                          <line x1="0" y1={yOf(curSeaA)} x2="310" y2={yOf(curSeaA)} stroke="#0284C7" strokeWidth="1" strokeDasharray="3 2" />
                        </svg>
                      );
                    })()}
                  </div>
                )}
              </div>
            )}

            {/* SELECTED BUILDING INSPECTOR (click any building on the 3D map!) */}
            {selectedBuilding && bldgResA && (
              <div className="p-2.5 rounded-xl border border-[#F59E0B]/50 bg-[#FFFBEB]/60 dark:bg-[#231B0E] space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold">
                    Bâtiment {selectedBuilding.id} · {selectedBuilding.sector}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSelectedBuildingId(null)}
                    className="text-[10px] text-[#64748B] hover:text-[#141C24] cursor-pointer"
                  >
                    Fermer
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                  <div>Cote terrain NGF : <b>+{selectedBuilding.groundZ.toFixed(2)} m</b></div>
                  <div>Emprise : <b>{selectedBuilding.areaM2} m²</b></div>
                  <div>
                    Hauteur max <b>extérieure</b> :{' '}
                    <b className="text-[#0284C7]">{bldgResA.maxExtDepthM.toFixed(2)} m</b>
                    {compareMode && bldgResB ? ` (B: ${bldgResB.maxExtDepthM.toFixed(2)} m)` : ''}
                  </div>
                  <div>
                    Hauteur <b>intérieure</b> estimée : <b>{bldgResA.estIntDepthM.toFixed(2)} m</b>
                    <span className="block text-[9px] text-[#B45309]">Hypothèse seuil +0,20 m — relevé plancher requis</span>
                  </div>
                  <div>Arrivée eau : <b>{fmtRelPm(bldgResA.arrivalMin)}</b></div>
                  <div>Durée submersion : <b>{fmtDur(bldgResA.durationMin)}</b></div>
                </div>
                <div className="text-[10px] pt-1 border-t border-[#F59E0B]/30 space-y-0.5">
                  <div>
                    Statut :{' '}
                    <b>
                      {bldgResA.exposed
                        ? 'Directement exposé'
                        : bldgResA.isolated
                          ? 'Hors d’eau mais ISOLÉ (route d’accès coupée)'
                          : 'Hors d’eau et accessible'}
                    </b>
                  </div>
                  {nearestControlPoint && (
                    <div className="text-[#526273] dark:text-[#CBD5E1]">
                      Contrôle le plus proche : {nearestControlPoint.cp.id} ({nearestControlPoint.distM} m · ΔZ ={' '}
                      {(nearestControlPoint.cp.modelZ - nearestControlPoint.cp.measuredZ).toFixed(2)} m)
                    </div>
                  )}
                  <div className="text-[#92400E] dark:text-[#FDE68A]">
                    Stabilité 2050/2100 :{' '}
                    {selectedBuilding.groundZ < 3.4
                      ? 'Exposition confirmée dès 2050 (stable entre scénarios).'
                      : selectedBuilding.groundZ < 4.25
                        ? 'Désaccord entre scénarios : protégé si digue intacte 2050, exposé en cas de brèche ou à 2100.'
                        : 'Hors submersion directe dans les scénarios plausibles (vérifier isolement des accès).'}
                  </div>
                </div>
              </div>
            )}

            {/* INTERACTIVE CROSS-SECTION (Mer -> Quartier) */}
            <div className="p-2.5 rounded-xl border border-[#D8E0E8] dark:border-[#283544] bg-[#F8FAFC] dark:bg-[#0F1720] space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold flex items-center gap-1">
                  <Ruler className="w-3.5 h-3.5 text-[#1D5B79]" />
                  Coupe interactive (Mer → Quartier)
                </span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setCrossSectionPts([]);
                      setDrawingCrossSection(!drawingCrossSection);
                    }}
                    className={`px-2 py-0.5 rounded text-[10px] font-semibold cursor-pointer ${
                      drawingCrossSection ? 'bg-[#EAB308] text-[#141C24]' : 'bg-[#1D5B79] text-white'
                    }`}
                  >
                    {drawingCrossSection ? 'Cliquer A puis B…' : 'Tracer (2 clics)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDrawingCrossSection(false);
                      // Preset sea-to-Bassin section across dune -> Boulevard de la Plage -> Pointe breach
                      setCrossSectionPts([
                        [362300, 6403400],
                        [363850, 6403350],
                      ]);
                    }}
                    className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#EDF2F7] dark:bg-[#1E2A36] cursor-pointer"
                  >
                    Coupe type
                  </button>
                </div>
              </div>

              {crossSectionData ? (
                <div className="space-y-1">
                  <div className="text-[10px] text-[#64748B] flex justify-between">
                    <span>A → B ({crossSectionData.totalDistM} m · NGF-IGN69)</span>
                    <span>Instant : {fmtRelPm(curRelPmMin)}</span>
                  </div>
                  {(() => {
                    const zs = crossSectionData.samples.map((s) => s.zA);
                    const zMin = Math.min(-1, ...zs);
                    const zMax = Math.max(6, ...zs) + 1.5;
                    const xOf = (i: number) => (i / (crossSectionData.samples.length - 1)) * 310;
                    const yOf = (z: number) => 86 - ((z - zMin) / Math.max(1, zMax - zMin)) * 76;
                    return (
                      <svg viewBox="0 0 320 96" className="w-full h-24 bg-white dark:bg-[#121A22] rounded-lg border border-[#E2E8F0] dark:border-[#243140]">
                        {/* Water fill Scenario A */}
                        {crossSectionData.samples.map((s, i) => {
                          if (s.etaA === null) return null;
                          const x = xOf(i);
                          const yTop = yOf(s.etaA);
                          const yBot = yOf(s.zA);
                          return (
                            <rect
                              key={`wa-${i}`}
                              x={x - 2.6}
                              y={yTop}
                              width={5.4}
                              height={Math.max(1, yBot - yTop)}
                              fill="rgba(2, 132, 199, 0.48)"
                            />
                          );
                        })}
                        {/* Water surface line B if A/B active */}
                        {compareMode && (
                          <path
                            d={crossSectionData.samples
                              .map((s, i) =>
                                s.etaB !== null ? `${i === 0 || crossSectionData.samples[i - 1].etaB === null ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(s.etaB).toFixed(1)}` : '',
                              )
                              .join(' ')}
                            fill="none"
                            stroke="#D97706"
                            strokeWidth="1.8"
                            strokeDasharray="4 2"
                          />
                        )}
                        {/* Terrain MNT polygon */}
                        <path
                          d={
                            crossSectionData.samples
                              .map((s, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(s.zA).toFixed(1)}`)
                              .join(' ') + ' L310,92 L0,92 Z'
                          }
                          fill="rgba(180, 154, 114, 0.55)"
                          stroke="#78350F"
                          strokeWidth="1.5"
                        />
                        {/* Road markers along section */}
                        {crossSectionData.samples.map((s, i) =>
                          s.isRoad ? (
                            <circle key={`rd-${i}`} cx={xOf(i)} cy={yOf(s.zA)} r="2" fill="#EF4444" />
                          ) : null,
                        )}
                        <text x="4" y="12" fontSize="8" fill="#475569">+{zMax.toFixed(0)}m</text>
                        <text x="4" y="92" fontSize="8" fill="#64748B">A (0 m)</text>
                        <text x="262" y="92" fontSize="8" fill="#64748B">B ({crossSectionData.totalDistM} m)</text>
                      </svg>
                    );
                  })()}
                </div>
              ) : (
                <div className="text-[10px] text-[#64748B]">
                  Clique sur « Coupe type » ou trace 2 points sur la carte pour visualiser terrain, dune/digue, routes et niveau d’eau calculé à {fmtRelPm(curRelPmMin)}.
                </div>
              )}
            </div>
          </>
        )}

        {/* ================= TAB 2: CRÉER MON SCÉNARIO ================= */}
        {tab === 'builder' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => handleDuplicateToDraft('A')}
                  className="px-2 py-1 text-[10px] font-semibold rounded-md bg-[#EDF2F7] dark:bg-[#1E2A36] hover:bg-[#E2E8F0] cursor-pointer"
                >
                  Dupliquer A
                </button>
                <button
                  type="button"
                  onClick={() => handleDuplicateToDraft('B')}
                  className="px-2 py-1 text-[10px] font-semibold rounded-md bg-[#EDF2F7] dark:bg-[#1E2A36] hover:bg-[#E2E8F0] cursor-pointer"
                >
                  Dupliquer B
                </button>
              </div>
              <button
                type="button"
                onClick={handleCopyParamsJson}
                className="flex items-center gap-1 px-2 py-1 text-[10px] font-semibold rounded-md bg-[#EDF2F7] dark:bg-[#1E2A36] cursor-pointer"
              >
                <Copy className="w-3 h-3" />
                <span>{copiedJson ? 'JSON copié' : 'Copier JSON'}</span>
              </button>
            </div>

            {needsRecalc && (
              <div className="px-2.5 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 text-amber-900 dark:text-amber-200 text-[11px] font-semibold flex items-center justify-between">
                <span>Résultat à recalculer</span>
                <span className="text-[10px] font-normal">Cible : Scénario {draftSlot}</span>
              </div>
            )}

            {exploratoryMsg && (
              <div className="px-2.5 py-1.5 rounded-lg bg-orange-50 dark:bg-orange-950/50 border border-orange-300 text-orange-900 dark:text-orange-200 text-[10px] flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span><b>Combinaison exploratoire :</b> {exploratoryMsg}</span>
              </div>
            )}

            {/* 1. Hausse niveau marin (cm) */}
            <div className="p-2.5 rounded-xl border border-[#E2E8F0] dark:border-[#243140] space-y-1.5">
              <div className="flex justify-between items-center">
                <span className="font-semibold">Hausse du niveau moyen (cm)</span>
                <span className="font-mono font-bold text-[#0284C7]">+{draft.slrCm} cm</span>
              </div>
              <input
                type="range"
                min={0}
                max={150}
                step={5}
                value={draft.slrCm}
                onChange={(e) => setDraft((d) => ({ ...d, slrCm: Number(e.target.value) }))}
                className="w-full accent-[#0284C7]"
              />
              <div className="flex flex-wrap gap-1">
                {SLR_REFERENCES.map((r) => (
                  <button
                    key={r.cm}
                    type="button"
                    onClick={() => setDraft((d) => ({ ...d, slrCm: r.cm, horizon: r.horizon }))}
                    className={`px-1.5 py-0.5 rounded text-[10px] cursor-pointer ${
                      draft.slrCm === r.cm ? 'bg-[#0284C7] text-white' : 'bg-[#EDF2F7] dark:bg-[#1E2A36]'
                    }`}
                  >
                    +{r.cm} cm
                  </button>
                ))}
              </div>
              <div className="text-[9px] text-[#64748B]">
                Réf. 1995–2014 · Source : BRGM / GIEC AR6 Aquitaine · Plage testée : 0 à 110 cm (115–150 cm exploratoire).
              </div>
            </div>

            {/* 2. Tempête & Décalage surcote/PM */}
            <div className="p-2.5 rounded-xl border border-[#E2E8F0] dark:border-[#243140] space-y-2">
              <label className="block space-y-1">
                <span className="font-semibold">Tempête de référence</span>
                <select
                  value={draft.stormPreset}
                  onChange={(e) => setDraft((d) => ({ ...d, stormPreset: e.target.value as StormPresetId }))}
                  className="w-full text-[11px] bg-[#F1F5F9] dark:bg-[#1E2A36] rounded-lg px-2 py-1.5"
                >
                  {(Object.keys(STORM_PRESETS) as StormPresetId[]).map((k) => (
                    <option key={k} value={k}>
                      {STORM_PRESETS[k].label}
                    </option>
                  ))}
                </select>
              </label>
              <div>
                <div className="flex justify-between">
                  <span className="font-semibold">Décalage pic surcote / PM (min)</span>
                  <span className="font-mono font-bold">
                    {draft.surgePhaseOffsetMin >= 0 ? `+${draft.surgePhaseOffsetMin}` : draft.surgePhaseOffsetMin} min
                  </span>
                </div>
                <input
                  type="range"
                  min={-180}
                  max={180}
                  step={15}
                  value={draft.surgePhaseOffsetMin}
                  onChange={(e) => setDraft((d) => ({ ...d, surgePhaseOffsetMin: Number(e.target.value) }))}
                  className="w-full accent-[#0284C7]"
                />
                <div className="text-[9px] text-[#64748B]">
                  Réf. : 0 min (pic surcote synchrone PM) · Plage testée : −120 à +120 min · Source : SHOM Arcachon-Eyrac.
                </div>
              </div>
            </div>

            {/* 3. Profil du cordon dunaire & Cote digue */}
            <div className="p-2.5 rounded-xl border border-[#E2E8F0] dark:border-[#243140] space-y-2">
              <label className="block space-y-1">
                <span className="font-semibold">Profil du cordon dunaire (MNT modifié)</span>
                <select
                  value={draft.duneProfile}
                  onChange={(e) => setDraft((d) => ({ ...d, duneProfile: e.target.value as DuneProfileId }))}
                  className="w-full text-[11px] bg-[#F1F5F9] dark:bg-[#1E2A36] rounded-lg px-2 py-1.5"
                >
                  <option value="actuel">Actuel mesuré (LiDAR HD 2022–2024)</option>
                  <option value="recul_2050">Recul projeté 2050 (crête −1,15 m, décalage 40 m)</option>
                  <option value="recul_2100">Recul projeté 2100 (crête −2,65 m, décalage 100 m)</option>
                  <option value="recul_2100_pessimiste">Recul 2100 sévère (crête −3,85 m, décalage 140 m)</option>
                </select>
              </label>
              <div>
                <div className="flex justify-between">
                  <span className="font-semibold">Cote digue Est Mimbeau / Pointe (Δ m)</span>
                  <span className="font-mono font-bold">
                    {draft.dikeElevationDeltaM >= 0 ? `+${draft.dikeElevationDeltaM.toFixed(2)}` : draft.dikeElevationDeltaM.toFixed(2)} m
                  </span>
                </div>
                <input
                  type="range"
                  min={-0.5}
                  max={1.2}
                  step={0.1}
                  value={draft.dikeElevationDeltaM}
                  onChange={(e) => setDraft((d) => ({ ...d, dikeElevationDeltaM: Number(e.target.value) }))}
                  className="w-full accent-[#0284C7]"
                />
                <div className="text-[9px] text-[#64748B]">
                  Réf. : 0,00 m (crête actuelle ~3,55 m NGF) · Plage testée : −0,50 à +0,80 m.
                </div>
              </div>
            </div>

            {/* 4. Brèche (position, largeur, seuil, heure d'ouverture) */}
            <div className="p-2.5 rounded-xl border border-[#E2E8F0] dark:border-[#243140] space-y-2">
              <label className="flex items-center justify-between cursor-pointer">
                <span className="font-semibold">Brèche d’ouvrage / dunaire</span>
                <input
                  type="checkbox"
                  checked={draft.breachEnabled}
                  onChange={(e) => setDraft((d) => ({ ...d, breachEnabled: e.target.checked }))}
                  className="accent-[#EF4444]"
                />
              </label>
              {draft.breachEnabled && (
                <div className="space-y-2 pt-1">
                  <select
                    value={draft.breachLocationId}
                    onChange={(e) => setDraft((d) => ({ ...d, breachLocationId: e.target.value as BreachLocationId }))}
                    className="w-full text-[11px] bg-[#F1F5F9] dark:bg-[#1E2A36] rounded-lg px-2 py-1.5"
                  >
                    {dataset.breachLocations.map((bl) => (
                      <option key={bl.id} value={bl.id}>
                        {bl.label}
                      </option>
                    ))}
                  </select>
                  <div>
                    <div className="flex justify-between">
                      <span>Heure d’ouverture (rel. PM)</span>
                      <span className="font-mono font-bold text-[#EF4444]">{fmtRelPm(draft.breachOpenRelPmMin)}</span>
                    </div>
                    <input
                      type="range"
                      min={-180}
                      max={120}
                      step={15}
                      value={draft.breachOpenRelPmMin}
                      onChange={(e) => setDraft((d) => ({ ...d, breachOpenRelPmMin: Number(e.target.value) }))}
                      className="w-full accent-[#EF4444]"
                    />
                    <div className="flex gap-1 mt-1">
                      <button
                        type="button"
                        onClick={() => setDraft((d) => ({ ...d, breachOpenRelPmMin: -60 }))}
                        className="px-1.5 py-0.5 text-[10px] rounded bg-[#FEE2E2] text-[#991B1B] font-semibold cursor-pointer"
                      >
                        PM − 1h
                      </button>
                      <button
                        type="button"
                        onClick={() => setDraft((d) => ({ ...d, breachOpenRelPmMin: 0 }))}
                        className="px-1.5 py-0.5 text-[10px] rounded bg-[#FEF3C7] text-[#92400E] font-semibold cursor-pointer"
                      >
                        PM (0h)
                      </button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <div className="flex justify-between text-[10px]">
                        <span>Largeur (m)</span>
                        <span className="font-mono font-bold">{draft.breachWidthM} m</span>
                      </div>
                      <input
                        type="range"
                        min={20}
                        max={120}
                        step={20}
                        value={draft.breachWidthM}
                        onChange={(e) => setDraft((d) => ({ ...d, breachWidthM: Number(e.target.value) }))}
                        className="w-full accent-[#EF4444]"
                      />
                    </div>
                    <div>
                      <div className="flex justify-between text-[10px]">
                        <span>Seuil NGF (m)</span>
                        <span className="font-mono font-bold">+{draft.breachSillM.toFixed(2)} m</span>
                      </div>
                      <input
                        type="range"
                        min={1.0}
                        max={2.6}
                        step={0.05}
                        value={draft.breachSillM}
                        onChange={(e) => setDraft((d) => ({ ...d, breachSillM: Number(e.target.value) }))}
                        className="w-full accent-[#EF4444]"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* 5. Disabled River Discharge Control (honest non-estuarine site disclosure per Req #8!) */}
            <div className="p-2.5 rounded-xl border border-dashed border-[#CBD5E1] dark:border-[#334155] bg-[#F8FAFC] dark:bg-[#0F1720] opacity-65">
              <div className="flex justify-between items-center text-[11px] font-semibold text-[#64748B]">
                <span>Débit fluvial &amp; déphasage (estuaire)</span>
                <span className="text-[9px] px-1.5 py-0.5 rounded bg-[#E2E8F0] text-[#475569]">Désactivé</span>
              </div>
              <div className="text-[9px] text-[#64748B] mt-0.5">
                Mécanisme non actif sur la presqu’île du Cap Ferret (site côtier/lagunaire hors estuaire fluvial Garonne/Dordogne).
              </div>
            </div>

            {/* Launch Calculation */}
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                disabled={computing}
                onClick={() => {
                  setDraftSlot('A');
                  onComputeScenario('A', { ...draft, name: draft.name || 'Scénario personnalisé A' });
                }}
                className="flex-1 py-2 px-3 rounded-xl bg-[#0284C7] hover:bg-[#0369A1] disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
              >
                Calculer → Scénario A
              </button>
              <button
                type="button"
                disabled={computing}
                onClick={() => {
                  setDraftSlot('B');
                  setCompareMode(true);
                  onComputeScenario('B', { ...draft, name: draft.name || 'Scénario personnalisé B' });
                }}
                className="flex-1 py-2 px-3 rounded-xl bg-[#D97706] hover:bg-[#B45309] disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
              >
                Calculer → Scénario B
              </button>
            </div>
          </div>
        )}

        {/* ================= TAB 3: FIABILITÉ (3 CHECKS SEPARÉS) ================= */}
        {tab === 'reliability' && (
          <div className="space-y-3">
            <div className="grid grid-cols-3 gap-1 bg-[#EDF2F7] dark:bg-[#1E2A36] p-1 rounded-xl text-[10px] font-semibold">
              <button
                type="button"
                onClick={() => handleRelSubChange('maquette')}
                className={`py-1.5 rounded-lg cursor-pointer ${
                  relSubTab === 'maquette' ? 'bg-white dark:bg-[#121A22] text-[#0F766E] shadow-xs' : 'text-[#526273]'
                }`}
              >
                1. Maquette 3D
              </button>
              <button
                type="button"
                onClick={() => handleRelSubChange('retreat')}
                className={`py-1.5 rounded-lg cursor-pointer ${
                  relSubTab === 'retreat' ? 'bg-white dark:bg-[#121A22] text-[#7E22CE] shadow-xs' : 'text-[#526273]'
                }`}
              >
                2. Recul rivage
              </button>
              <button
                type="button"
                onClick={() => handleRelSubChange('submersion')}
                className={`py-1.5 rounded-lg cursor-pointer ${
                  relSubTab === 'submersion' ? 'bg-white dark:bg-[#121A22] text-[#0284C7] shadow-xs' : 'text-[#526273]'
                }`}
              >
                3. Submersion
              </button>
            </div>

            {relSubTab === 'maquette' && (
              <div className="space-y-2">
                <div className="p-2 rounded-lg bg-teal-50 dark:bg-teal-950/40 border border-teal-200 text-[10px] text-teal-900 dark:text-teal-200">
                  Comparaison sur <b>{dataset.controlPoints.length} points de contrôle indépendants</b> (NGF-IGN69). Cellules sans donnée explicites (NoData) : <b>{dataset.stats.nodataCells}</b> / {dataset.stats.validCells + dataset.stats.nodataCells}.
                </div>
                <div className="space-y-1.5">
                  {dataset.controlPoints.map((cp) => {
                    const dz = cp.modelZ - cp.measuredZ;
                    return (
                      <button
                        key={cp.id}
                        type="button"
                        onClick={() => onFlyToPoint(cp.e, cp.n, 0.65)}
                        className="w-full text-left p-2 rounded-lg border border-[#E2E8F0] dark:border-[#243140] hover:bg-[#F8FAFC] dark:hover:bg-[#1E2A36] cursor-pointer"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-bold text-[11px]">{cp.id} · {cp.name}</span>
                          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 font-bold">
                            ΔZ = {dz >= 0 ? '+' : ''}{dz.toFixed(2)} m
                          </span>
                        </div>
                        <div className="text-[10px] text-[#526273] mt-0.5">
                          Mesuré : <b>+{cp.measuredZ.toFixed(2)} m</b> · Modèle 20 m : <b>+{cp.modelZ.toFixed(2)} m</b> ({cp.kind})
                        </div>
                        <div className="text-[9px] text-[#64748B]">{cp.note}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {relSubTab === 'retreat' && (
              <div className="space-y-2.5">
                <div className="p-2.5 rounded-lg bg-purple-50 dark:bg-purple-950/40 border border-purple-200 text-[10px] text-purple-950 dark:text-purple-200 space-y-1">
                  <div className="font-bold">Test aveugle sur la date récente 2022 (masquée du calage)</div>
                  <div>
                    Calage exclusif sur <b>1950, 1985, 2009 et 2014</b> → projection de 2022 (tireté violet sur la carte), comparée au tracé réellement observé en <b>2022</b> (vert émeraude).
                  </div>
                  <label className="flex items-center gap-1.5 pt-1 cursor-pointer font-semibold">
                    <input
                      type="checkbox"
                      checked={revealObs2022}
                      onChange={(e) => setRevealObs2022(e.target.checked)}
                      className="accent-[#10B981]"
                    />
                    <span>Superposer le tracé réel observé 2022 sur la carte</span>
                  </label>
                </div>

                {revealObs2022 && (
                  <div className="space-y-1.5">
                    {dataset.shorelines.hindcast2022.sectorErrors.map((se) => (
                      <div key={se.sector} className="p-2 rounded-lg border border-[#E2E8F0] dark:border-[#243140]">
                        <div className="flex justify-between font-bold text-[11px]">
                          <span>{se.sector}</span>
                          <span className="font-mono text-purple-700 dark:text-purple-300">
                            Moy. {se.meanErrM.toFixed(1)} m (max {se.maxErrM.toFixed(1)} m)
                          </span>
                        </div>
                        <div className="text-[10px] text-[#64748B]">{se.biasDir}</div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="text-[10px] text-[#526273] bg-[#F8FAFC] dark:bg-[#0F1720] p-2 rounded-lg border border-[#E2E8F0]">
                  Tendance long terme mesurée : <b>{dataset.shorelines.transectSummary.longTermRateRangeMPerYr[0]} à {dataset.shorelines.transectSummary.longTermRateRangeMPerYr[1]} m/an</b> · Recul brutal tempête (2013–2014) : <b>{dataset.shorelines.transectSummary.acuteStormRetreatM[0]} à {dataset.shorelines.transectSummary.acuteStormRetreatM[1]} m</b>.
                </div>
              </div>
            )}

            {relSubTab === 'submersion' && simA && (
              <div className="space-y-2.5">
                <div className="p-2.5 rounded-lg bg-sky-50 dark:bg-sky-950/40 border border-sky-200 text-[10px] text-sky-950 dark:text-sky-100 space-y-1">
                  <div className="font-bold">Validation Xynthia (28 fév. 2010) · Observé vs Simulé</div>
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-emerald-500" />Bien reproduit ({simA.validation.truePositiveCells})</span>
                    <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-orange-500" />Inondé à tort ({simA.validation.falsePositiveCells})</span>
                    <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-purple-500" />Manqué ({simA.validation.falseNegativeCells})</span>
                    <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-xs bg-slate-400" />Sans obs. ({simA.validation.noObsCells})</span>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 text-center">
                  <div className="p-2 rounded-lg border border-[#E2E8F0] dark:border-[#243140]">
                    <div className="text-[10px] text-[#64748B]">Taux de détection (Hit Rate)</div>
                    <div className="text-base font-mono font-bold text-emerald-700">{simA.validation.hitRatePct}%</div>
                  </div>
                  <div className="p-2 rounded-lg border border-[#E2E8F0] dark:border-[#243140]">
                    <div className="text-[10px] text-[#64748B]">Indice succès critique (CSI)</div>
                    <div className="text-base font-mono font-bold text-[#0284C7]">{simA.validation.criticalSuccessIndexPct}%</div>
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 text-[10px] text-amber-950 dark:text-amber-200 space-y-1">
                  <div className="font-bold flex items-center gap-1">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    Calage vs Test indépendant
                  </div>
                  <div>{simA.validation.calibrationNote}</div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ================= TAB 4: SOURCES & LIMITES ================= */}
        {tab === 'sources' && (
          <div className="space-y-2.5">
            {simA && (
              <div className="p-2.5 rounded-xl bg-[#F0F9FF] dark:bg-[#0C2538] border border-[#BAE6FD] text-[10px] space-y-1">
                <div className="font-bold text-[#0369A1] dark:text-[#7DD3FC]">
                  Décomposition du niveau marin au pic (sans double compte)
                </div>
                <div className="grid grid-cols-2 gap-1 font-mono">
                  <span>Marée astro PM : +{simA.peakBreakdown.astroTidePmM.toFixed(2)} m</span>
                  <span>Surcote atmo : +{simA.peakBreakdown.stormSurgeM.toFixed(2)} m</span>
                  <span>Setup houle/vent : +{simA.peakBreakdown.waveSetupM.toFixed(2)} m</span>
                  <span>Hausse SLR nette : +{simA.peakBreakdown.slrNetM.toFixed(2)} m</span>
                </div>
                <div className="font-mono font-bold pt-1 border-t border-[#BAE6FD]">
                  Total pic mer : +{simA.peakBreakdown.totalPeakSeaNgfM.toFixed(2)} m NGF-IGN69 (calcul 2D : {simA.computeMs} ms)
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              {dataset.sources.map((src) => (
                <div key={src.name} className="p-2 rounded-lg border border-[#E2E8F0] dark:border-[#243140] space-y-0.5">
                  <div className="font-bold text-[11px]">{src.name}</div>
                  <div className="text-[10px] text-[#475569] dark:text-[#94A3B8]">
                    Date : {src.date} · Résolution : {src.resolution}
                  </div>
                  <div className="text-[10px] text-[#64748B]">Référentiel : {src.datum}</div>
                  <div className="text-[10px] text-[#0F766E] font-medium">{src.role}</div>
                </div>
              ))}
            </div>

            <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#0F1720] border border-[#E2E8F0] text-[10px] text-[#475569] space-y-1">
              <div className="font-bold text-[#141C24] dark:text-white flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5 text-[#1D5B79]" />
                Limites explicites de cette première version
              </div>
              <ul className="list-disc pl-4 space-y-0.5">
                <li>Maillage hydraulique 2D inertiel (Bates et al. 2010 / classe SFINCS) à 20 m sur 3,2 × 3,2 km : les murets étroits (&lt; 3 m) et buses souterraines ne sont pas résolus individuellement.</li>
                <li>Les hauteurs intérieures bâties supposent un seuil indicatif de +0,20 m : la hauteur intérieure réelle exige un levé de cote de plancher par bâtiment.</li>
                <li>Les projections 2050/2100 du trait de côte supposent l’absence de rechargement massif ou de nouveaux ouvrages lourds.</li>
              </ul>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
