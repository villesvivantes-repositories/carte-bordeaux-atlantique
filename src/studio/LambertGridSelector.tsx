import React, { useMemo, useRef, useState } from 'react';
import { BoxSelect, Crosshair, MapPin, MousePointer, Search, X } from 'lucide-react';
import { getIgnOverviewMapUrl, searchBanAddress } from '../lib/api';
import {
  TILE_OVERLAP_STEP_M,
  TILE_PROJECTED_SPAN_M,
  computeSeamlessZoneGrid,
  getTileGroundFootprintCorners,
  isTileFootprintCovered,
  makeTileId,
  selectUnifiedCoverageTiles,
  snapToSeamlessTile,
  type SectorPreset,
} from '../shared/lambert93';
import type { BanGeocodeResult, MapOrientation, PublishedTileMeta } from '../shared/types';

export interface SelectedTileItem {
  tileId: string;
  centerE: number;
  centerN: number;
  label: string;
  col?: number;
  row?: number;
}

interface LambertGridSelectorProps {
  sector: SectorPreset;
  view: MapOrientation;
  overlapEnabled?: boolean;
  selectedE: number;
  selectedN: number;
  selectedZoneTiles: SelectedTileItem[];
  publishedTiles: PublishedTileMeta[];
  onSelectTile: (centerE: number, centerN: number, label?: string) => void;
  onSelectZoneTiles: (tiles: SelectedTileItem[], cols: number, rows: number) => void;
}

const MAX_ZONE_DIM = 18; // Max 18x18 = 324 tiles per interactive seamless zone selection

export function LambertGridSelector({
  sector,
  view,
  overlapEnabled = false,
  selectedE,
  selectedN,
  selectedZoneTiles,
  publishedTiles,
  onSelectTile,
  onSelectZoneTiles,
}: LambertGridSelectorProps) {
  const stepM = overlapEnabled ? TILE_OVERLAP_STEP_M : TILE_PROJECTED_SPAN_M;
  const [mapLayer, setMapLayer] = useState<'ortho' | 'plan'>('ortho');
  const [selectMode, setSelectMode] = useState<'single' | 'zone'>('zone');
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<BanGeocodeResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [hoverEN, setHoverEN] = useState<{ E: number; N: number } | null>(null);
  const [dragStart, setDragStart] = useState<{ rx: number; ry: number; E: number; N: number } | null>(
    null,
  );
  const [dragCurr, setDragCurr] = useState<{ rx: number; ry: number; E: number; N: number } | null>(
    null,
  );
  const [zoneTruncated, setZoneTruncated] = useState(false);
  const mapRef = useRef<HTMLDivElement | null>(null);

  const { minE, minN, maxE, maxN } = sector.bbox;
  const spanE = maxE - minE;
  const spanN = maxN - minN;
  const aspectRatio = spanE / spanN;

  const overviewUrl = useMemo(
    () =>
      getIgnOverviewMapUrl({
        minE,
        minN,
        maxE,
        maxN,
        layer: mapLayer,
        width: 960,
        height: Math.round(960 / aspectRatio),
      }),
    [minE, minN, maxE, maxN, mapLayer, aspectRatio],
  );

  // Convert Lambert-93 coordinate to % position in the overview container
  const toPct = (E: number, N: number) => ({
    xPct: ((E - minE) / spanE) * 100,
    yPct: ((maxN - N) / spanN) * 100,
  });

  const tileWidthPct = (TILE_PROJECTED_SPAN_M / spanE) * 100;
  const tileHeightPct = (TILE_PROJECTED_SPAN_M / spanN) * 100;

  // Compute grid line spacing: show 256m grid when <= 24 cols, or 1024m (4x4) macro-grid on wide emprises
  const cols256 = Math.round(spanE / TILE_PROJECTED_SPAN_M);
  const gridStepM = cols256 <= 20 ? TILE_PROJECTED_SPAN_M : TILE_PROJECTED_SPAN_M * 4;

  const gridLines = useMemo(() => {
    const vLines: number[] = [];
    const hLines: number[] = [];
    const startE = Math.ceil(minE / gridStepM) * gridStepM;
    for (let e = startE; e < maxE; e += gridStepM) {
      vLines.push(((e - minE) / spanE) * 100);
    }
    const startN = Math.ceil(minN / gridStepM) * gridStepM;
    for (let n = startN; n < maxN; n += gridStepM) {
      hLines.push(((maxN - n) / spanN) * 100);
    }
    return { vLines, hLines };
  }, [minE, maxE, minN, maxN, spanE, spanN, gridStepM]);

  const pointerToMapCoords = (clientX: number, clientY: number) => {
    if (!mapRef.current) return null;
    const rect = mapRef.current.getBoundingClientRect();
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    return {
      rx,
      ry,
      E: minE + rx * spanE,
      N: maxN - ry * spanN,
    };
  };

  // Convert a tile center into exact SVG polygon points string (0..100 viewBox) matching its true ground footprint for `view`
  const tileFootprintSvgPoints = (centerE: number, centerN: number) => {
    const corners = getTileGroundFootprintCorners(centerE, centerN, view);
    return corners
      .map((c) => {
        const p = toPct(c.E, c.N);
        return `${p.xPct.toFixed(2)},${p.yPct.toFixed(2)}`;
      })
      .join(' ');
  };

  // Live preview of seamless screen-space tiles while dragging a zone rectangle
  const dragPreview = useMemo(() => {
    if (!dragStart || !dragCurr) return null;
    const moved = Math.hypot(dragCurr.rx - dragStart.rx, dragCurr.ry - dragStart.ry) > 0.012;
    if (!moved) return null;
    const rectLeft = Math.min(dragStart.rx, dragCurr.rx) * 100;
    const rectTop = Math.min(dragStart.ry, dragCurr.ry) * 100;
    const rectW = Math.abs(dragCurr.rx - dragStart.rx) * 100;
    const rectH = Math.abs(dragCurr.ry - dragStart.ry) * 100;
    const result = computeSeamlessZoneGrid(dragStart, dragCurr, view, MAX_ZONE_DIM, stepM);
    return { rectLeft, rectTop, rectW, rectH, ...result };
  }, [dragStart, dragCurr, view, stepM]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const pt = pointerToMapCoords(e.clientX, e.clientY);
    if (!pt) return;
    setZoneTruncated(false);
    if (selectMode === 'zone' || e.shiftKey) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragStart(pt);
      setDragCurr(pt);
    } else {
      const snapped = snapToSeamlessTile(pt.E, pt.N, view, stepM);
      onSelectTile(snapped.centerE, snapped.centerN, `Dalle ${snapped.centerE} / ${snapped.centerN}`);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pt = pointerToMapCoords(e.clientX, e.clientY);
    if (!pt) return;
    const snapped = snapToSeamlessTile(pt.E, pt.N, view, stepM);
    setHoverEN({ E: snapped.centerE, N: snapped.centerN });
    if (dragStart) {
      setDragCurr(pt);
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStart) return;
    const pt = pointerToMapCoords(e.clientX, e.clientY) ?? dragCurr ?? dragStart;
    const moved = Math.hypot(pt.rx - dragStart.rx, pt.ry - dragStart.ry) > 0.012;

    if (moved) {
      const { tiles, cols, rows, truncated } = computeSeamlessZoneGrid(
        dragStart,
        pt,
        view,
        MAX_ZONE_DIM,
        stepM,
      );
      setZoneTruncated(truncated);
      onSelectZoneTiles(tiles, cols, rows);
      if (tiles.length > 0) {
        const mid = tiles[Math.floor(tiles.length / 2)];
        onSelectTile(mid.centerE, mid.centerN, mid.label);
      }
    } else {
      // Simple click in zone mode: toggle seamless tile in/out of selection
      const snapped = snapToSeamlessTile(pt.E, pt.N, view, stepM);
      const id = makeTileId(snapped.centerE, snapped.centerN);
      const exists = selectedZoneTiles.some((t) => t.tileId === id);
      if (exists && selectedZoneTiles.length > 1) {
        const next = selectedZoneTiles.filter((t) => t.tileId !== id);
        onSelectZoneTiles(next, 0, 0);
      } else if (!exists) {
        const nextItem: SelectedTileItem = {
          tileId: id,
          centerE: snapped.centerE,
          centerN: snapped.centerN,
          label: `Dalle ${snapped.centerE} / ${snapped.centerN}`,
        };
        const next =
          selectedZoneTiles.length >= MAX_ZONE_DIM * MAX_ZONE_DIM
            ? selectedZoneTiles
            : [...selectedZoneTiles, nextItem];
        onSelectZoneTiles(next, 0, 0);
        onSelectTile(snapped.centerE, snapped.centerN, nextItem.label);
      } else {
        onSelectTile(snapped.centerE, snapped.centerN, `Dalle ${snapped.centerE} / ${snapped.centerN}`);
      }
    }

    setDragStart(null);
    setDragCurr(null);
  };

  const handleSearch = async (value: string) => {
    setSearchQ(value);
    if (value.trim().length < 2) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    try {
      const results = await searchBanAddress(value);
      setSearchResults(results);
    } finally {
      setSearching(false);
    }
  };

  const selectedInBbox =
    selectedE >= minE && selectedE <= maxE && selectedN >= minN && selectedN <= maxN;
  const selPos = toPct(selectedE, selectedN);

  // Filter published base tiles to the active orientation so other rotated lattices (e.g. NE/SO) never look like shifted duplicates
  const activeViewGeminiTiles = useMemo(
    () =>
      publishedTiles.filter(
        (t) => t.view === view && t.variantId === 'base' && t.engine !== 'ign-3d-rebuilt',
      ),
    [publishedTiles, view],
  );

  // Deduplicate published tiles via selectUnifiedCoverageTiles so overview map matches the unified mosaic cleanly
  const publishedFootprints = useMemo(() => {
    const forView = publishedTiles.filter((t) => t.view === view && t.variantId === 'base');
    const unified = selectUnifiedCoverageTiles(forView, view);
    const map = new Map<string, { centerE: number; centerN: number; hasGemini: boolean }>();
    for (const t of unified) {
      if (t.centerE < minE || t.centerE > maxE || t.centerN < minN || t.centerN > maxN) continue;
      const existing = map.get(t.tileId);
      const isGemini = t.engine !== 'ign-3d-rebuilt';
      if (!existing) {
        map.set(t.tileId, { centerE: t.centerE, centerN: t.centerN, hasGemini: isGemini });
      } else if (isGemini) {
        existing.hasGemini = true;
      }
    }
    return Array.from(map.values());
  }, [publishedTiles, view, minE, maxE, minN, maxN]);

  const displayedZoneTiles = dragPreview ? dragPreview.tiles : selectedZoneTiles;

  const displayedZoneCoverage = useMemo(() => {
    const coveredIds = new Set<string>();
    for (const t of displayedZoneTiles) {
      if (isTileFootprintCovered(t, activeViewGeminiTiles, view)) {
        coveredIds.add(t.tileId);
      }
    }
    return {
      coveredIds,
      coveredCount: coveredIds.size,
      newCount: Math.max(0, displayedZoneTiles.length - coveredIds.size),
    };
  }, [displayedZoneTiles, activeViewGeminiTiles, view]);

  return (
    <div className="space-y-3">
      {/* Live BAN Address Search to snap any French location to a 256m Lambert-93 tile */}
      <div className="relative">
        <div className="flex items-center gap-2 px-3 py-2 bg-[#F8FAFC] dark:bg-[#121A22] border border-[#D8E0E8] dark:border-[#283544] rounded-lg">
          <Search className="w-3.5 h-3.5 text-[#526273] shrink-0" />
          <input
            type="text"
            value={searchQ}
            onChange={(e) => handleSearch(e.target.value)}
            placeholder="Aller à une adresse BAN (ex. Mairie Lège, Grand Crohot…)"
            className="w-full bg-transparent text-xs outline-none placeholder:text-[#7E8F9F]"
          />
          {searching && (
            <span className="text-[10px] font-mono-tabular text-[#526273]">…</span>
          )}
        </div>
        {searchResults.length > 0 && (
          <div className="absolute left-0 right-0 top-full mt-1 z-30 bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-lg shadow-lg overflow-hidden">
            {searchResults.map((res) => (
              <button
                key={res.id}
                type="button"
                onClick={() => {
                  const snapped = snapToSeamlessTile(res.lambertE, res.lambertN, view, stepM);
                  onSelectTile(snapped.centerE, snapped.centerN, res.label);
                  setSearchQ(res.label);
                  setSearchResults([]);
                }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-[#F0F6F9] dark:hover:bg-[#1E2A36] border-b last:border-b-0 border-[#EEF2F6] dark:border-[#243140] flex items-center justify-between gap-2 cursor-pointer"
              >
                <span className="truncate font-medium">{res.label}</span>
                <span className="text-[10px] font-mono-tabular text-[#526273] shrink-0">
                  E {res.lambertE}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Selection mode toggle (Zone drag vs Single click) + Layer toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-md">
          <button
            type="button"
            onClick={() => setSelectMode('zone')}
            className={`px-2 py-0.5 text-[11px] font-medium rounded cursor-pointer flex items-center gap-1 ${
              selectMode === 'zone'
                ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                : 'text-[#526273] dark:text-[#93A5B8]'
            }`}
          >
            <BoxSelect className="w-3 h-3" />
            <span>Zone (glisser)</span>
          </button>
          <button
            type="button"
            onClick={() => setSelectMode('single')}
            className={`px-2 py-0.5 text-[11px] font-medium rounded cursor-pointer flex items-center gap-1 ${
              selectMode === 'single'
                ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                : 'text-[#526273] dark:text-[#93A5B8]'
            }`}
          >
            <MousePointer className="w-3 h-3" />
            <span>1 dalle</span>
          </button>
        </div>

        <div className="flex items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-md">
          <button
            type="button"
            onClick={() => setMapLayer('ortho')}
            className={`px-2 py-0.5 text-[11px] font-medium rounded cursor-pointer ${
              mapLayer === 'ortho'
                ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                : 'text-[#526273] dark:text-[#93A5B8]'
            }`}
          >
            IGN Ortho
          </button>
          <button
            type="button"
            onClick={() => setMapLayer('plan')}
            className={`px-2 py-0.5 text-[11px] font-medium rounded cursor-pointer ${
              mapLayer === 'plan'
                ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                : 'text-[#526273] dark:text-[#93A5B8]'
            }`}
          >
            Plan IGN
          </button>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 text-[11px] text-[#526273] dark:text-[#93A5B8]">
        <span>
          {selectMode === 'zone'
            ? 'Glissez un rectangle pour sélectionner plusieurs dalles (ou cliquez pour ajouter/retirer).'
            : 'Cliquez une dalle 256 m × 256 m (Maj + glisser pour une zone).'}
        </span>
        {selectedZoneTiles.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setZoneTruncated(false);
              onSelectZoneTiles([], 0, 0);
            }}
            className="inline-flex items-center gap-0.5 text-[#1D5B79] dark:text-[#4DA3C9] hover:underline shrink-0 cursor-pointer"
          >
            <X className="w-3 h-3" />
            <span>Vider ({selectedZoneTiles.length})</span>
          </button>
        )}
      </div>

      {/* Interactive Real IGN Lambert-93 Map with Exact 256m Multi-Tile Zone Selection */}
      <div
        ref={mapRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={() => {
          setDragStart(null);
          setDragCurr(null);
        }}
        onPointerLeave={() => {
          if (!dragStart) setHoverEN(null);
        }}
        style={{ aspectRatio: `${aspectRatio}`, touchAction: 'none' }}
        className="relative w-full rounded-lg overflow-hidden border border-[#C6D2DD] dark:border-[#2C3A49] bg-[#1D3549] cursor-crosshair select-none"
      >
        <img
          src={overviewUrl}
          alt={`Carte IGN réelle — ${sector.name}`}
          draggable={false}
          className="w-full h-full object-cover block"
        />

        {/* Metric Lambert-93 Grid + Exact True-Footprint Tile Polygons (rotated isometric parallelograms in SE/NE/SO/NO, squares in PLAN) */}
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none z-10"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
        >
          {gridLines.vLines.map((x) => (
            <line
              key={`v-${x}`}
              x1={x}
              y1={0}
              x2={x}
              y2={100}
              stroke="rgba(255,255,255,0.24)"
              strokeWidth="0.2"
            />
          ))}
          {gridLines.hLines.map((y) => (
            <line
              key={`h-${y}`}
              x1={0}
              y1={y}
              x2={100}
              y2={y}
              stroke="rgba(255,255,255,0.24)"
              strokeWidth="0.2"
            />
          ))}

          {/* Published tiles true ground footprints */}
          {publishedFootprints.map((fp) => (
            <polygon
              key={`pub_${fp.centerE}_${fp.centerN}`}
              points={tileFootprintSvgPoints(fp.centerE, fp.centerN)}
              fill={fp.hasGemini ? 'rgba(46, 125, 91, 0.35)' : 'rgba(29, 91, 121, 0.32)'}
              stroke={fp.hasGemini ? '#5CE0A4' : '#7AD0F5'}
              strokeWidth="0.28"
            />
          ))}

          {/* Seamless selected zone tiles true ground footprints (green dashed = already covered & skipped, orange = new) */}
          {displayedZoneTiles.map((t) => {
            if (t.centerE < minE - 400 || t.centerE > maxE + 400 || t.centerN < minN - 400 || t.centerN > maxN + 400) {
              return null;
            }
            const alreadyCovered = displayedZoneCoverage.coveredIds.has(t.tileId);
            return (
              <polygon
                key={`zone_${t.tileId}`}
                points={tileFootprintSvgPoints(t.centerE, t.centerN)}
                fill={alreadyCovered ? 'rgba(92, 224, 164, 0.14)' : 'rgba(255, 176, 32, 0.30)'}
                stroke={alreadyCovered ? '#5CE0A4' : '#FFB020'}
                strokeWidth={alreadyCovered ? '0.26' : '0.34'}
                strokeDasharray={alreadyCovered ? '0.7 0.5' : undefined}
              />
            );
          })}

          {/* Hover tile preview footprint */}
          {hoverEN && !dragPreview && (
            <polygon
              points={tileFootprintSvgPoints(hoverEN.E, hoverEN.N)}
              fill="rgba(255, 255, 255, 0.14)"
              stroke="rgba(255, 255, 255, 0.9)"
              strokeWidth="0.3"
              strokeDasharray="0.9 0.6"
            />
          )}

          {/* Active focused tile true footprint */}
          {selectedInBbox && (
            <polygon
              points={tileFootprintSvgPoints(selectedE, selectedN)}
              fill="rgba(255, 90, 54, 0.24)"
              stroke="#FF5A36"
              strokeWidth="0.55"
            />
          )}
        </svg>

        {/* Active Drag Selection Marquee */}
        {dragPreview && (
          <div
            style={{
              left: `${dragPreview.rectLeft}%`,
              top: `${dragPreview.rectTop}%`,
              width: `${dragPreview.rectW}%`,
              height: `${dragPreview.rectH}%`,
            }}
            className="absolute z-25 border-2 border-dashed border-white bg-[#FF5A36]/12 pointer-events-none"
          />
        )}

        {/* Witness pins */}
        {sector.witnessTiles.map((w) => {
          const p = toPct(w.centerE, w.centerN);
          const isCurrent =
            Math.abs(w.centerE - selectedE) < 128 && Math.abs(w.centerN - selectedN) < 128;
          return (
            <button
              key={w.id}
              type="button"
              onPointerDown={(ev) => ev.stopPropagation()}
              onClick={(ev) => {
                ev.stopPropagation();
                onSelectTile(w.centerE, w.centerN, w.label);
              }}
              style={{ left: `${p.xPct}%`, top: `${p.yPct}%` }}
              title={`${w.label} (E ${w.centerE}, N ${w.centerN})`}
              className="absolute -translate-x-1/2 -translate-y-1/2 z-20 group cursor-pointer"
            >
              <span
                className={`block w-2.5 h-2.5 rounded-full border-2 border-white shadow ${
                  isCurrent ? 'bg-[#C4533B] scale-125' : 'bg-[#1D5B79] group-hover:scale-125'
                }`}
              />
            </button>
          );
        })}

        {/* Bottom coordinate & live zone count strip */}
        <div className="absolute bottom-1.5 left-1.5 right-1.5 flex items-center justify-between gap-2 px-2 py-1 rounded bg-[#141C24]/85 text-white text-[10px] font-mono-tabular pointer-events-none">
          <span className="flex items-center gap-1 truncate">
            <Crosshair className="w-3 h-3 text-[#FF8A6B] shrink-0" />
            {dragPreview
              ? `Zone : ${dragPreview.cols}×${dragPreview.rows} = ${dragPreview.tiles.length} dalles (${(((dragPreview.cols * stepM + (TILE_PROJECTED_SPAN_M - stepM)) * (dragPreview.rows * stepM + (TILE_PROJECTED_SPAN_M - stepM))) / 1_000_000).toFixed(2)} km²${overlapEnabled ? ' · recouv. 48 m' : ''})`
              : hoverEN
                ? `E ${hoverEN.E} · N ${hoverEN.N}`
                : `E ${Math.round(selectedE)} · N ${Math.round(selectedN)}`}
          </span>
          <span className="shrink-0">
            {displayedZoneTiles.length > 1
              ? displayedZoneCoverage.coveredCount > 0
                ? `${displayedZoneCoverage.newCount} nouv. · ${displayedZoneCoverage.coveredCount} déjà couv.`
                : `${displayedZoneTiles.length} dalles`
              : overlapEnabled
                ? 'Pas 208 m (Niv. 2)'
                : `Grille ${gridStepM} m`}
          </span>
        </div>
      </div>

      {zoneTruncated && (
        <div className="text-[11px] text-[#A15C1B] dark:text-[#F0B46E]">
          Zone limitée à {MAX_ZONE_DIM}×{MAX_ZONE_DIM} ({MAX_ZONE_DIM * MAX_ZONE_DIM} dalles max par lot interactif).
        </div>
      )}

      {/* Witness Quick-Jump Buttons */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-medium text-[#526273] dark:text-[#93A5B8]">
          Témoins calibrés 256 m × 256 m ({sector.areaKm2} km² ≈ {sector.tileCount256m} dalles) :
        </div>
        <div className="grid grid-cols-1 gap-1.5">
          {sector.witnessTiles.map((w) => {
            const active =
              Math.abs(w.centerE - selectedE) < 128 && Math.abs(w.centerN - selectedN) < 128;
            return (
              <button
                key={w.id}
                type="button"
                onClick={() => onSelectTile(w.centerE, w.centerN, w.label)}
                className={`text-left px-3 py-2 rounded-lg border transition-colors cursor-pointer flex items-start gap-2 ${
                  active
                    ? 'border-[#1D5B79] bg-[#F0F6F9] dark:bg-[#192836] dark:border-[#4DA3C9]'
                    : 'border-[#E6ECF1] dark:border-[#243140] hover:bg-[#F8FAFC] dark:hover:bg-[#1A2430]'
                }`}
              >
                <MapPin
                  className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${
                    active ? 'text-[#C4533B]' : 'text-[#526273]'
                  }`}
                />
                <div className="min-w-0">
                  <div className="text-xs font-semibold truncate">{w.label}</div>
                  <div className="text-[11px] text-[#526273] dark:text-[#93A5B8] truncate">
                    {w.subtitle}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
