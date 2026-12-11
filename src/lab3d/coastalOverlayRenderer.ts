/**
 * Synchronized 60 FPS Canvas2D isometric/plan cartographic renderer for:
 * - Dynamic 2D shallow-water flood depth h(x, y, t) with unified A/B color scale
 * - Synchronized A/B vertical split-screen comparator
 * - Animated velocity flow arrows & water entry point / breach markers
 * - Historical & projected (2050/2100) shoreline retreat envelopes with uncertainty bands
 * - Exposed BD TOPO buildings & cut-off access roads
 * - Reliability overlays (control points, 2022 blind hindcast superposition, Xynthia TP/FP/FN/NoObs map)
 * - Interactive sea-to-neighborhood cross-section line
 */
import type { MapOrientation } from '../shared/types';
import { CANONICAL_HD_SPAN_M, GIRONDE_BOUNDS } from './tileDataSource';
import type { CoastalPilotDataset, CoastalSimulationResult } from './coastalFloodEngine';

const ORIENT_AZ_RAD: Record<MapOrientation, number> = {
  SE: (45 * Math.PI) / 180,
  NE: (135 * Math.PI) / 180,
  SO: (-45 * Math.PI) / 180,
  NO: (-135 * Math.PI) / 180,
  PLAN: 0,
};

export interface AffineMapProjection {
  ax: number;
  bx: number;
  cx: number;
  ay: number;
  by: number;
  cy: number;
  toScreen: (e: number, n: number) => [number, number];
  toWorld: (sx: number, sy: number) => [number, number];
}

export function buildCoastalAffineProjection(
  orientation: MapOrientation,
  zoom: number,
  panX: number,
  panY: number,
  vw: number,
  vh: number,
): AffineMapProjection {
  const aspect = vw / Math.max(1, vh);
  const isPlan = orientation === 'PLAN';
  const az = ORIENT_AZ_RAD[orientation] ?? 0;
  const rx = isPlan ? 1 : Math.cos(az);
  const rz = isPlan ? 0 : -Math.sin(az);
  const fx = isPlan ? 0 : -Math.sin(az);
  const fz = isPlan ? -1 : -Math.cos(az);
  const sinIso = isPlan ? 1.0 : Math.sin((35.264 * Math.PI) / 180);
  const scalePerM = isPlan ? 0.94 / CANONICAL_HD_SPAN_M : 0.95 / (CANONICAL_HD_SPAN_M * 1.4142);

  const kx = (aspect >= 1 ? zoom / aspect : zoom) * vw;
  const ky = (aspect >= 1 ? zoom : zoom * aspect) * vh;

  const ax = rx * scalePerM * kx;
  const bx = -rz * scalePerM * kx;
  const cx = 0.5 * vw - panX * kx;

  const ay = -fx * sinIso * scalePerM * ky;
  const by = fz * sinIso * scalePerM * ky;
  const cy = 0.5 * vh + panY * ky;

  const oE = GIRONDE_BOUNDS.originE;
  const oN = GIRONDE_BOUNDS.originN;
  const det = ax * by - bx * ay;

  return {
    ax,
    bx,
    cx,
    ay,
    by,
    cy,
    toScreen: (e: number, n: number) => {
      const dE = e - oE;
      const dN = n - oN;
      return [ax * dE + bx * dN + cx, ay * dE + by * dN + cy];
    },
    toWorld: (sx: number, sy: number) => {
      if (Math.abs(det) < 1e-12) return [oE, oN];
      const dx = sx - cx;
      const dy = sy - cy;
      const dE = (dx * by - bx * dy) / det;
      const dN = (ax * dy - dx * ay) / det;
      return [oE + dE, oN + dN];
    },
  };
}

export type ReliabilityMapMode = 'none' | 'maquette' | 'retreat_hindcast' | 'submersion_validation';

export interface DrawCoastalOverlayParams {
  canvas: HTMLCanvasElement;
  dataset: CoastalPilotDataset | null;
  simA: CoastalSimulationResult | null;
  simB: CoastalSimulationResult | null;
  compareMode: boolean;
  /** Split position in [0.1..0.9] of viewport width */
  splitRatio: number;
  frameIdx: number;
  showFlood: boolean;
  showFlowArrows: boolean;
  showShorelines: boolean;
  showShorelineUncertainty: boolean;
  showExposedAssets: boolean;
  reliabilityMode: ReliabilityMapMode;
  selectedBuildingId: string | null;
  selectedRoadId: string | null;
  crossSectionPts: Array<[number, number]>;
  orientation: MapOrientation;
  zoom: number;
  panX: number;
  panY: number;
  viewportW: number;
  viewportH: number;
}

/** Unified, perceptually clear flood-depth palette (strictly identical across Scenario A & B!) */
function floodDepthColor(depthM: number): string {
  if (depthM < 0.3) return 'rgba(56, 189, 248, 0.52)'; // 0.05..0.30 m : faible
  if (depthM < 0.6) return 'rgba(2, 132, 199, 0.68)'; // 0.30..0.60 m : coupure véhicules
  if (depthM < 1.2) return 'rgba(29, 78, 216, 0.78)'; // 0.60..1.20 m : danger
  return 'rgba(49, 46, 129, 0.86)'; // > 1.20 m : sévère
}

function drawPolyline(
  ctx: CanvasRenderingContext2D,
  proj: AffineMapProjection,
  pts: Array<[number, number]>,
  strokeStyle: string,
  lineWidth: number,
  dash: number[] = [],
): void {
  if (pts.length < 2) return;
  ctx.save();
  ctx.beginPath();
  const [x0, y0] = proj.toScreen(pts[0][0], pts[0][1]);
  ctx.moveTo(x0, y0);
  for (let i = 1; i < pts.length; i++) {
    const [x, y] = proj.toScreen(pts[i][0], pts[i][1]);
    ctx.lineTo(x, y);
  }
  ctx.setLineDash(dash);
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.restore();
}

function drawUncertaintyRibbon(
  ctx: CanvasRenderingContext2D,
  proj: AffineMapProjection,
  minPts: Array<[number, number]>,
  maxPts: Array<[number, number]>,
  fillStyle: string,
): void {
  if (minPts.length < 2 || maxPts.length < 2) return;
  ctx.save();
  ctx.beginPath();
  const [x0, y0] = proj.toScreen(minPts[0][0], minPts[0][1]);
  ctx.moveTo(x0, y0);
  for (let i = 1; i < minPts.length; i++) {
    const [x, y] = proj.toScreen(minPts[i][0], minPts[i][1]);
    ctx.lineTo(x, y);
  }
  for (let i = maxPts.length - 1; i >= 0; i--) {
    const [x, y] = proj.toScreen(maxPts[i][0], maxPts[i][1]);
    ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();
  ctx.restore();
}

function drawSimLayer(
  ctx: CanvasRenderingContext2D,
  proj: AffineMapProjection,
  dataset: CoastalPilotDataset,
  sim: CoastalSimulationResult,
  frameIdx: number,
  opts: {
    showFlood: boolean;
    showFlowArrows: boolean;
    showExposedAssets: boolean;
    selectedBuildingId: string | null;
    selectedRoadId: string | null;
    vw: number;
    vh: number;
  },
): void {
  const { gridN, cellM, eMin, nMax } = dataset.calcDomain;
  const fIdx = Math.max(0, Math.min(sim.frameCount - 1, frameIdx));
  const depthCm = sim.framesDepthCm[fIdx];

  // 1. Dynamic 2D flood depth cells (strictly land cells connected by real 2D shallow-water physics!)
  if (opts.showFlood && depthCm) {
    // Batch by 4 depth buckets for ultra-fast single-path GPU fill per bucket!
    const buckets: Array<Array<[number, number]>> = [[], [], [], []];
    for (let r = 0; r < gridN; r++) {
      const rOff = r * gridN;
      const nTop = nMax - r * cellM;
      for (let c = 0; c < gridN; c++) {
        const idx = rOff + c;
        if (dataset.seaBoundaryRle[idx]) continue;
        const dCm = depthCm[idx];
        if (dCm < 5) continue;
        const dm = dCm / 100;
        const b = dm < 0.3 ? 0 : dm < 0.6 ? 1 : dm < 1.2 ? 2 : 3;
        buckets[b].push([eMin + c * cellM, nTop]);
      }
    }

    const bucketColors = [
      floodDepthColor(0.15),
      floodDepthColor(0.45),
      floodDepthColor(0.9),
      floodDepthColor(1.5),
    ];
    // Precompute screen-space cell edge vectors (identical for every cell in affine projection!)
    const [p00x, p00y] = proj.toScreen(eMin, nMax);
    const [p10x, p10y] = proj.toScreen(eMin + cellM, nMax);
    const [p01x, p01y] = proj.toScreen(eMin, nMax - cellM);
    const ux = (p10x - p00x) * 1.04;
    const uy = (p10y - p00y) * 1.04;
    const vx = (p01x - p00x) * 1.04;
    const vy = (p01y - p00y) * 1.04;

    for (let b = 0; b < 4; b++) {
      const list = buckets[b];
      if (list.length === 0) continue;
      ctx.beginPath();
      for (let i = 0; i < list.length; i++) {
        const [sx, sy] = proj.toScreen(list[i][0], list[i][1]);
        if (sx < -60 || sx > opts.vw + 60 || sy < -60 || sy > opts.vh + 60) continue;
        ctx.moveTo(sx, sy);
        ctx.lineTo(sx + ux, sy + uy);
        ctx.lineTo(sx + ux + vx, sy + uy + vy);
        ctx.lineTo(sx + vx, sy + vy);
        ctx.closePath();
      }
      ctx.fillStyle = bucketColors[b];
      ctx.fill();
    }
  }

  // 2. Flow velocity vectors showing water entry & propagation pathways
  if (opts.showFlood && opts.showFlowArrows) {
    const vecs = sim.frameFlowVectors[fIdx];
    if (vecs && vecs.length >= 4) {
      ctx.save();
      ctx.strokeStyle = 'rgba(240, 249, 255, 0.92)';
      ctx.fillStyle = 'rgba(240, 249, 255, 0.92)';
      ctx.lineWidth = 1.6;
      for (let i = 0; i < vecs.length; i += 4) {
        const col = vecs[i];
        const row = vecs[i + 1];
        const fvx = vecs[i + 2];
        const fvy = vecs[i + 3];
        const e = eMin + (col + 0.5) * cellM;
        const n = nMax - (row + 0.5) * cellM;
        const [x0, y0] = proj.toScreen(e, n);
        if (x0 < -20 || x0 > opts.vw + 20 || y0 < -20 || y0 > opts.vh + 20) continue;
        // Map world velocity (East = +fvx, South = +fvy -> North = -fvy) into screen direction
        const [x1Raw, y1Raw] = proj.toScreen(e + fvx * 36, n - fvy * 36);
        const dx = x1Raw - x0;
        const dy = y1Raw - y0;
        const len = Math.hypot(dx, dy);
        if (len < 3) continue;
        const clamped = Math.min(18, Math.max(7, len));
        const ux = dx / len;
        const uy = dy / len;
        const x1 = x0 + ux * clamped;
        const y1 = y0 + uy * clamped;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
        // Arrowhead
        const head = 4.2;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x1 - ux * head - uy * head * 0.55, y1 - uy * head + ux * head * 0.55);
        ctx.lineTo(x1 - ux * head + uy * head * 0.55, y1 - uy * head - ux * head * 0.55);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
  }

  // 3. Cut-off / flooded roads & exposed/isolated BD TOPO buildings
  if (opts.showExposedAssets) {
    // Draw cut roads first
    for (const r of dataset.roads) {
      const rRes = sim.roads.get(r.id);
      const isSelected = r.id === opts.selectedRoadId;
      if (!isSelected && (!rRes || !rRes.isCut)) continue;
      const curDepth = rRes ? rRes.depthSeriesM[fIdx] ?? 0 : 0;
      const cutNow = curDepth >= sim.params.roadCutoffThresholdM;
      const color = isSelected
        ? '#FACC15'
        : cutNow
          ? rRes!.hasAlternateDryRoute
            ? '#F97316'
            : '#EF4444'
          : 'rgba(239, 68, 68, 0.52)';
      const width = isSelected ? 4.2 : cutNow ? 3.2 : 2.1;

      ctx.save();
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.65)';
      ctx.lineWidth = width + 2;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (const seg of r.segments) {
        if (seg.length < 6) continue;
        const [x0, y0] = proj.toScreen(seg[0], seg[1]);
        ctx.moveTo(x0, y0);
        for (let k = 3; k < seg.length; k += 3) {
          const [xk, yk] = proj.toScreen(seg[k], seg[k + 1]);
          ctx.lineTo(xk, yk);
        }
      }
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.stroke();
      ctx.restore();
    }

    // Highlight exposed (>5cm) and isolated buildings
    for (const b of dataset.buildings) {
      const bRes = sim.buildings.get(b.id);
      const isSelected = b.id === opts.selectedBuildingId;
      if (!isSelected && (!bRes || (!bRes.exposed && !bRes.isolated))) continue;
      const [bx, by] = proj.toScreen(b.e, b.n);
      if (bx < -20 || bx > opts.vw + 20 || by < -20 || by > opts.vh + 20) continue;

      if (b.ring.length >= 6) {
        ctx.beginPath();
        const [rx0, ry0] = proj.toScreen(b.ring[0], b.ring[1]);
        ctx.moveTo(rx0, ry0);
        for (let k = 2; k < b.ring.length; k += 2) {
          const [rx, ry] = proj.toScreen(b.ring[k], b.ring[k + 1]);
          ctx.lineTo(rx, ry);
        }
        ctx.closePath();
        ctx.fillStyle = isSelected
          ? 'rgba(250, 204, 21, 0.78)'
          : bRes?.exposed
            ? bRes.maxExtDepthM >= 0.5
              ? 'rgba(220, 38, 38, 0.75)'
              : 'rgba(249, 115, 22, 0.68)'
            : 'rgba(168, 85, 247, 0.58)'; // Isolated dry building
        ctx.fill();
        ctx.strokeStyle = isSelected ? '#FEF08A' : 'rgba(15, 23, 42, 0.72)';
        ctx.lineWidth = isSelected ? 2.4 : 0.9;
        ctx.stroke();
      }
    }
  }

  // 4. Breach marker & primary entry point badge
  if (sim.params.breachEnabled) {
    const bSpec = dataset.breachLocations.find((bl) => bl.id === sim.params.breachLocationId);
    if (bSpec) {
      const [bx, by] = proj.toScreen(bSpec.e, bSpec.n);
      const curTMin = sim.startRelPmMin + fIdx * sim.frameStepMin;
      const isOpen = curTMin >= sim.params.breachOpenRelPmMin;
      ctx.save();
      ctx.beginPath();
      ctx.arc(bx, by, isOpen ? 10 : 7, 0, Math.PI * 2);
      ctx.fillStyle = isOpen ? 'rgba(220, 38, 38, 0.88)' : 'rgba(245, 158, 11, 0.78)';
      ctx.fill();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#FFFFFF';
      ctx.font = 'bold 10px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(isOpen ? '!' : '◷', bx, by + 0.5);
      ctx.restore();
    }
  }
}

export function drawCoastalOverlay(params: DrawCoastalOverlayParams): void {
  const {
    canvas,
    dataset,
    simA,
    simB,
    compareMode,
    splitRatio,
    frameIdx,
    showFlood,
    showFlowArrows,
    showShorelines,
    showShorelineUncertainty,
    showExposedAssets,
    reliabilityMode,
    selectedBuildingId,
    selectedRoadId,
    crossSectionPts,
    orientation,
    zoom,
    panX,
    panY,
    viewportW,
    viewportH,
  } = params;

  const vw = Math.max(1, Math.round(viewportW));
  const vh = Math.max(1, Math.round(viewportH));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetW = Math.round(vw * dpr);
  const targetH = Math.round(vh * dpr);
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, targetW, targetH);

  if (!dataset) return;

  const proj = buildCoastalAffineProjection(orientation, zoom, panX, panY, vw, vh);
  ctx.save();
  ctx.scale(dpr, dpr);

  // Calculation domain subtle dashed boundary vs focus sector outline (explicitly distinguishes calculation vs visible extent!)
  const cDom = dataset.calcDomain;
  drawPolyline(
    ctx,
    proj,
    [
      [cDom.eMin, cDom.nMin],
      [cDom.eMax, cDom.nMin],
      [cDom.eMax, cDom.nMax],
      [cDom.eMin, cDom.nMax],
      [cDom.eMin, cDom.nMin],
    ],
    'rgba(15, 23, 42, 0.32)',
    1.2,
    [6, 6],
  );

  // A. Reliability map overrides when active
  if (reliabilityMode === 'submersion_validation' && simA) {
    const { gridN, cellM, eMin, nMax } = dataset.calcDomain;
    const cls = simA.validation.cellClass;
    const [p00x, p00y] = proj.toScreen(eMin, nMax);
    const [p10x, p10y] = proj.toScreen(eMin + cellM, nMax);
    const [p01x, p01y] = proj.toScreen(eMin, nMax - cellM);
    const ux = (p10x - p00x) * 1.04;
    const uy = (p10y - p00y) * 1.04;
    const vx = (p01x - p00x) * 1.04;
    const vy = (p01y - p00y) * 1.04;
    const colors: Record<number, string> = {
      1: 'rgba(16, 185, 129, 0.65)', // TP: bien reproduit
      2: 'rgba(249, 115, 22, 0.68)', // FP: inondé à tort
      3: 'rgba(168, 85, 247, 0.72)', // FN: manqué
      4: 'rgba(100, 116, 139, 0.45)', // Sans observation
    };
    for (const code of [1, 2, 3, 4]) {
      ctx.beginPath();
      for (let r = 0; r < gridN; r++) {
        const rOff = r * gridN;
        const nTop = nMax - r * cellM;
        for (let c = 0; c < gridN; c++) {
          if (cls[rOff + c] !== code) continue;
          const [sx, sy] = proj.toScreen(eMin + c * cellM, nTop);
          ctx.moveTo(sx, sy);
          ctx.lineTo(sx + ux, sy + uy);
          ctx.lineTo(sx + ux + vx, sy + uy + vy);
          ctx.lineTo(sx + vx, sy + vy);
          ctx.closePath();
        }
      }
      ctx.fillStyle = colors[code];
      ctx.fill();
    }
  } else if (simA) {
    // Normal or A/B Synchronized Split-Screen rendering!
    if (compareMode && simB) {
      const splitX = Math.round(vw * Math.max(0.12, Math.min(0.88, splitRatio)));
      // Left half: Scenario A
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitX, vh);
      ctx.clip();
      drawSimLayer(ctx, proj, dataset, simA, frameIdx, {
        showFlood,
        showFlowArrows,
        showExposedAssets,
        selectedBuildingId,
        selectedRoadId,
        vw,
        vh,
      });
      ctx.restore();

      // Right half: Scenario B
      ctx.save();
      ctx.beginPath();
      ctx.rect(splitX, 0, vw - splitX, vh);
      ctx.clip();
      drawSimLayer(ctx, proj, dataset, simB, frameIdx, {
        showFlood,
        showFlowArrows,
        showExposedAssets,
        selectedBuildingId,
        selectedRoadId,
        vw,
        vh,
      });
      ctx.restore();

      // Crisp split divider line
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(splitX, 0);
      ctx.lineTo(splitX, vh);
      ctx.stroke();
      ctx.restore();
    } else {
      drawSimLayer(ctx, proj, dataset, simA, frameIdx, {
        showFlood,
        showFlowArrows,
        showExposedAssets,
        selectedBuildingId,
        selectedRoadId,
        vw,
        vh,
      });
    }
  }

  // B. Shoreline retreat envelopes (historical + 2050 + 2100 + uncertainty) OR blind 2022 hindcast superposition
  if (reliabilityMode === 'retreat_hindcast') {
    const obs2022 = dataset.shorelines.historical.find((h) => h.year === 2022);
    if (obs2022) {
      drawPolyline(ctx, proj, obs2022.points, '#10B981', 3.0);
    }
    drawPolyline(ctx, proj, dataset.shorelines.hindcast2022.points, '#A855F7', 2.8, [7, 5]);
  } else if (showShorelines) {
    // Historical (1950 & 2014 subtle dashed references)
    const hist1950 = dataset.shorelines.historical.find((h) => h.year === 1950);
    const hist2022 = dataset.shorelines.historical.find((h) => h.year === 2022);
    if (hist1950) drawPolyline(ctx, proj, hist1950.points, 'rgba(226, 232, 240, 0.72)', 1.5, [4, 4]);
    if (hist2022) drawPolyline(ctx, proj, hist2022.points, 'rgba(255, 255, 255, 0.92)', 2.0);

    // 2050 envelope + median
    if (showShorelineUncertainty) {
      drawUncertaintyRibbon(
        ctx,
        proj,
        dataset.shorelines.projections.h2050.min,
        dataset.shorelines.projections.h2050.max,
        'rgba(245, 158, 11, 0.24)',
      );
      drawUncertaintyRibbon(
        ctx,
        proj,
        dataset.shorelines.projections.h2100.min,
        dataset.shorelines.projections.h2100.max,
        'rgba(239, 68, 68, 0.24)',
      );
    }
    drawPolyline(ctx, proj, dataset.shorelines.projections.h2050.median, '#F59E0B', 2.5);
    drawPolyline(ctx, proj, dataset.shorelines.projections.h2100.median, '#EF4444', 2.8);
  }

  // C. Independent 3D Maquette control points (in Fiabilité -> Maquette 3D mode)
  if (reliabilityMode === 'maquette') {
    for (const cp of dataset.controlPoints) {
      const [cx, cy] = proj.toScreen(cp.e, cp.n);
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, 7, 0, Math.PI * 2);
      ctx.fillStyle = '#0F766E';
      ctx.fill();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#0F172A';
      ctx.fillRect(cx + 10, cy - 10, 44, 18);
      ctx.fillStyle = '#F8FAFC';
      ctx.font = 'bold 10px monospace';
      ctx.fillText(cp.id, cx + 14, cy + 3);
      ctx.restore();
    }
  }

  // D. Interactive cross-section line (sea -> neighborhood)
  if (crossSectionPts.length >= 1) {
    const [x0, y0] = proj.toScreen(crossSectionPts[0][0], crossSectionPts[0][1]);
    ctx.save();
    if (crossSectionPts.length >= 2) {
      const [x1, y1] = proj.toScreen(crossSectionPts[1][0], crossSectionPts[1][1]);
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.lineWidth = 4.5;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
      ctx.strokeStyle = '#FDE047';
      ctx.lineWidth = 2.4;
      ctx.setLineDash([7, 4]);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const [px, py, lbl] of [
        [x0, y0, 'A'],
        [x1, y1, 'B'],
      ] as const) {
        ctx.beginPath();
        ctx.arc(px, py, 9, 0, Math.PI * 2);
        ctx.fillStyle = '#141C24';
        ctx.fill();
        ctx.strokeStyle = '#FDE047';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = '#FDE047';
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(lbl, px, py + 0.5);
      }
    } else {
      ctx.beginPath();
      ctx.arc(x0, y0, 9, 0, Math.PI * 2);
      ctx.fillStyle = '#141C24';
      ctx.fill();
      ctx.strokeStyle = '#FDE047';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#FDE047';
      ctx.font = 'bold 11px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('A', x0, y0 + 0.5);
    }
    ctx.restore();
  }

  ctx.restore();
}
