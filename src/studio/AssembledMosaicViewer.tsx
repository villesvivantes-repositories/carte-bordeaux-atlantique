import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Download,
  Layers,
  Map as MapIcon,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RefreshCw,
  Ruler,
  SplitSquareHorizontal,
  Waves,
} from 'lucide-react';
import {
  buildSeamlessBlendedMosaic,
  buildViewportHdMosaic,
  type BlendedMosaicResult,
} from '../engine/mosaicSeamBlender';
import { fetchCommunalBoundaries } from '../lib/api';
import { CommunalBoundariesOverlay } from '../shared/CommunalBoundariesOverlay';
import {
  TILE_PROJECTED_SPAN_M,
  projectLambertToScreenM,
} from '../shared/lambert93';
import type { CommuneBoundary, MapOrientation } from '../shared/types';

export interface AssembledTileEntry {
  key: string;
  slot: string;
  tileId: string;
  centerE: number;
  centerN: number;
  label?: string;
  styledUrl: string;
  rebuiltUrl?: string;
  isGemini: boolean;
  overlapStepM?: number;
  buildingCount?: number;
  treeCount?: number;
}

interface AssembledMosaicViewerProps {
  tiles: AssembledTileEntry[];
  view: MapOrientation;
  showSeams: boolean;
  selectedTileId?: string;
  heightClassName?: string;
  onSelectTile?: (tile: AssembledTileEntry) => void;
  /** Freeze seam-blending while a batch generation is running so we fuse ONCE at the end */
  pauseBlending?: boolean;
  /** Toggleable click-to-select-for-repair mode right on the mosaic */
  pickMode?: boolean;
  onTogglePickMode?: () => void;
  repairSelectedIds?: Set<string>;
  flaggedTileReasons?: Map<string, string>;
  onToggleRepairTile?: (tile: AssembledTileEntry) => void;
  missingHoles?: Array<{ centerE: number; centerN: number; tileId: string }>;
  focusTileRequest?: { tileId: string; nonce: number } | null;
}

type MosaicCompareMode = 'styled' | 'rebuilt' | 'curtain';

// Base pixel size of one 256 m tile at zoom = 1.0 (1 px = 1 meter -> clean integer math, upscaled smoothly via CSS)
const BASE_TILE_PX = 256;

export function AssembledMosaicViewer({
  tiles,
  view,
  showSeams,
  selectedTileId,
  heightClassName = 'h-[620px]',
  onSelectTile,
  pauseBlending = false,
  pickMode = false,
  onTogglePickMode,
  repairSelectedIds,
  flaggedTileReasons,
  onToggleRepairTile,
  missingHoles,
  focusTileRequest,
}: AssembledMosaicViewerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [compareMode, setCompareMode] = useState<MosaicCompareMode>('styled');
  const [curtainRatio, setCurtainRatio] = useState(0.5);
  const [blendEnabled, setBlendEnabled] = useState(true);
  const [unifyOcean, setUnifyOcean] = useState(true);
  const [showCommunes, setShowCommunes] = useState(false);
  const [communes, setCommunes] = useState<CommuneBoundary[]>([]);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [blending, setBlending] = useState(false);
  const [blendedResult, setBlendedResult] = useState<BlendedMosaicResult | null>(null);
  const [hdResult, setHdResult] = useState<BlendedMosaicResult | null>(null);

  useEffect(() => {
    if (!showCommunes || communes.length > 0) return;
    let active = true;
    fetchCommunalBoundaries().then((list) => {
      if (active) setCommunes(list);
    });
    return () => {
      active = false;
    };
  }, [showCommunes, communes.length]);

  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    panX: number;
    panY: number;
  }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    panX: 0,
    panY: 0,
  });

  const hasAnyRebuilt = useMemo(() => tiles.some((t) => Boolean(t.rebuiltUrl)), [tiles]);

  // Project every tile to its exact metric (sx, syDown) screen coordinates for the active orientation
  const layout = useMemo(() => {
    if (tiles.length === 0) {
      return {
        items: [] as Array<AssembledTileEntry & { leftPx: number; topPx: number; syDown: number }>,
        holeBoxes: [] as Array<{ tileId: string; leftPx: number; topPx: number }>,
        widthPx: BASE_TILE_PX,
        heightPx: BASE_TILE_PX,
        spanXM: TILE_PROJECTED_SPAN_M,
        spanYM: TILE_PROJECTED_SPAN_M,
        originE: 0,
        originN: 0,
        minXM: 0,
        minYM: 0,
        pxPerM: BASE_TILE_PX / TILE_PROJECTED_SPAN_M,
      };
    }

    const originE = tiles[0].centerE;
    const originN = tiles[0].centerN;
    const half = TILE_PROJECTED_SPAN_M / 2;

    const projected = tiles.map((t) => {
      const { sx, syDown } = projectLambertToScreenM(
        t.centerE - originE,
        t.centerN - originN,
        view,
      );
      return { tile: t, sx, syDown };
    });

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of projected) {
      if (p.sx - half < minX) minX = p.sx - half;
      if (p.sx + half > maxX) maxX = p.sx + half;
      if (p.syDown - half < minY) minY = p.syDown - half;
      if (p.syDown + half > maxY) maxY = p.syDown + half;
    }

    // Painter's order: draw back-to-front (smaller syDown first, larger syDown on top),
    // and prefer Gemini tiles over 3D fallback if two entries overlap at identical coords.
    const sorted = [...projected].sort((a, b) => {
      const dy = a.syDown - b.syDown;
      if (Math.abs(dy) > 1) return dy;
      const dx = a.sx - b.sx;
      if (Math.abs(dx) > 1) return dx;
      return Number(a.tile.isGemini) - Number(b.tile.isGemini);
    });

    const scale = BASE_TILE_PX / TILE_PROJECTED_SPAN_M; // 1 px per meter
    const items = sorted.map((p) => ({
      ...p.tile,
      syDown: p.syDown,
      leftPx: (p.sx - half - minX) * scale,
      topPx: (p.syDown - half - minY) * scale,
    }));

    const holeBoxes = (missingHoles ?? []).map((h) => {
      const { sx, syDown } = projectLambertToScreenM(
        h.centerE - originE,
        h.centerN - originN,
        view,
      );
      return {
        tileId: h.tileId,
        leftPx: (sx - half - minX) * scale,
        topPx: (syDown - half - minY) * scale,
      };
    });

    return {
      items,
      holeBoxes,
      widthPx: Math.max(BASE_TILE_PX, (maxX - minX) * scale),
      heightPx: Math.max(BASE_TILE_PX, (maxY - minY) * scale),
      spanXM: maxX - minX,
      spanYM: maxY - minY,
      originE,
      originN,
      minXM: minX,
      minYM: minY,
      pxPerM: scale,
    };
  }, [tiles, view, missingHoles]);

  // Stable signature for caching the Level 2 multi-band & radiometric seamless blend
  const blendSignature = useMemo(
    () =>
      `${view}|${tiles.map((t) => `${t.tileId}:${t.centerE}:${t.centerN}:${t.styledUrl}`).join(';')}`,
    [tiles, view],
  );

  // Run Level 2 multi-band feathered overlap blending + global 4-corner radiometric equalization
  // Paused during batch generation so we fuse ONCE cleanly at the end and reuse memory/disk cache instantaneously!
  useEffect(() => {
    setBlendedResult(null);
    setHdResult(null);
    if (pauseBlending) return;
    if (!blendEnabled || tiles.length <= 1) {
      setBlending(false);
      return;
    }

    const controller = new AbortController();
    // Only show spinner if blending isn't served instantly from memory/disk cache (< 160 ms)
    const spinnerTimer = window.setTimeout(() => {
      if (!controller.signal.aborted) setBlending(true);
    }, 160);

    buildSeamlessBlendedMosaic(
      tiles.map((t) => ({
        key: t.key,
        tileId: t.tileId,
        centerE: t.centerE,
        centerN: t.centerN,
        imageUrl: t.styledUrl,
        isGemini: t.isGemini,
      })),
      view,
      controller.signal,
      { unifyOcean },
    )
      .then((res) => {
        window.clearTimeout(spinnerTimer);
        if (!controller.signal.aborted) {
          setBlendedResult(res);
          setBlending(false);
        }
      })
      .catch((err) => {
        window.clearTimeout(spinnerTimer);
        if (!controller.signal.aborted && err?.name !== 'AbortError') {
          setBlendedResult(null);
          setBlending(false);
        }
      });

    return () => {
      window.clearTimeout(spinnerTimer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blendEnabled, unifyOcean, blendSignature, pauseBlending]);

  // Tier 1 Native-HD Viewport Detail Layer: whenever zoomed past Tier 0 overview resolution (~4096px / spanM),
  // seamlessly fuse ONLY the visible viewport tiles at native 0.25 m/px (up to 4.0 px/m = 1024px/tile) with zero seams!
  useEffect(() => {
    if (pauseBlending || !blendEnabled || !blendedResult || blendedResult.clusters.length === 0) {
      setHdResult(null);
      return;
    }
    const overviewPxPerM = Math.min(
      ...blendedResult.clusters.map((c) => c.pixelWidth / Math.max(1, c.widthM)),
    );
    const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
    const desiredPxPerM = zoom * dpr;
    if (desiredPxPerM <= overviewPxPerM * 1.15) {
      setHdResult(null);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const el = containerRef.current;
      if (!el || controller.signal.aborted) return;
      const vw = el.clientWidth || 1200;
      const vh = el.clientHeight || 720;
      const visLeft = layout.widthPx / 2 + (-vw / 2 - pan.x) / zoom;
      const visRight = layout.widthPx / 2 + (vw / 2 - pan.x) / zoom;
      const visTop = layout.heightPx / 2 + (-vh / 2 - pan.y) / zoom;
      const visBottom = layout.heightPx / 2 + (vh / 2 - pan.y) / zoom;
      const marginPx = 140;

      const visible = layout.items.filter(
        (it) =>
          it.leftPx + BASE_TILE_PX >= visLeft - marginPx &&
          it.leftPx <= visRight + marginPx &&
          it.topPx + BASE_TILE_PX >= visTop - marginPx &&
          it.topPx <= visBottom + marginPx,
      );
      if (visible.length === 0 || visible.length > 42) {
        return;
      }

      buildViewportHdMosaic(
        visible.map((t) => ({
          key: t.key,
          tileId: t.tileId,
          centerE: t.centerE,
          centerN: t.centerN,
          imageUrl: t.styledUrl,
          isGemini: t.isGemini,
        })),
        view,
        {
          originE: layout.originE,
          originN: layout.originN,
          globalMinXM: layout.minXM,
          globalMinYM: layout.minYM,
        },
        Math.min(4.0, Math.max(2.0, desiredPxPerM)),
        controller.signal,
        { unifyOcean },
      )
        .then((res) => {
          if (!controller.signal.aborted && res && res.clusters.length > 0) {
            setHdResult(res);
          }
        })
        .catch(() => {});
    }, 140);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    zoom,
    pan.x,
    pan.y,
    blendEnabled,
    unifyOcean,
    pauseBlending,
    blendedResult,
    layout,
    view,
    isFullscreen,
  ]);

  // Fit assembled mosaic neatly on the largest contiguous cluster (avoids zooming out to 18% when 1 distant tile sits 7 km away!)
  const fitToViewport = (focusAll = false) => {
    const el = containerRef.current;
    if (!el || layout.items.length === 0) return;
    const pad = 48;
    const availW = Math.max(200, el.clientWidth - pad);
    const availH = Math.max(200, el.clientHeight - pad);

    let targetItems = layout.items;
    if (!focusAll && layout.items.length > 1) {
      const visited = new Set<number>();
      let bestCluster: typeof layout.items = [];
      for (let i = 0; i < layout.items.length; i++) {
        if (visited.has(i)) continue;
        const queue = [i];
        visited.add(i);
        const cluster: typeof layout.items = [];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          cluster.push(layout.items[cur]);
          for (let j = 0; j < layout.items.length; j++) {
            if (visited.has(j)) continue;
            const d = Math.hypot(
              layout.items[cur].leftPx - layout.items[j].leftPx,
              layout.items[cur].topPx - layout.items[j].topPx,
            );
            if (d <= BASE_TILE_PX * 3.5) {
              visited.add(j);
              queue.push(j);
            }
          }
        }
        if (cluster.length > bestCluster.length) {
          bestCluster = cluster;
        }
      }
      if (bestCluster.length > 0) targetItems = bestCluster;
    }

    let minL = Infinity;
    let maxR = -Infinity;
    let minT = Infinity;
    let maxB = -Infinity;
    for (const it of targetItems) {
      if (it.leftPx < minL) minL = it.leftPx;
      if (it.leftPx + BASE_TILE_PX > maxR) maxR = it.leftPx + BASE_TILE_PX;
      if (it.topPx < minT) minT = it.topPx;
      if (it.topPx + BASE_TILE_PX > maxB) maxB = it.topPx + BASE_TILE_PX;
    }

    const clusterW = Math.max(BASE_TILE_PX, maxR - minL);
    const clusterH = Math.max(BASE_TILE_PX, maxB - minT);
    const fitZoom = Math.max(0.04, Math.min(availW / clusterW, availH / clusterH, 2.2));
    const clusterCenterX = (minL + maxR) / 2;
    const clusterCenterY = (minT + maxB) / 2;
    const layoutCenterX = layout.widthPx / 2;
    const layoutCenterY = layout.heightPx / 2;

    setZoom(Number(fitZoom.toFixed(4)));
    setPan({
      x: Math.round((layoutCenterX - clusterCenterX) * fitZoom),
      y: Math.round((layoutCenterY - clusterCenterY) * fitZoom),
    });
  };

  const layoutFitKey = `${view}|${isFullscreen ? 1 : 0}|${Math.round(layout.widthPx / 64)}|${Math.round(layout.heightPx / 64)}`;
  useEffect(() => {
    if (tiles.length === 0) return;
    const showWholeMap = layout.widthPx <= 24000 && layout.heightPx <= 24000;
    const id = window.requestAnimationFrame(() => fitToViewport(showWholeMap));
    return () => window.cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutFitKey]);

  // Fly directly to a specific tile when targeted by ID
  useEffect(() => {
    if (!focusTileRequest) return;
    const item = layout.items.find((it) => it.tileId === focusTileRequest.tileId);
    if (!item) return;
    const targetZoom = 1.45;
    const tileCenterX = item.leftPx + BASE_TILE_PX / 2;
    const tileCenterY = item.topPx + BASE_TILE_PX / 2;
    setZoom(targetZoom);
    setPan({
      x: Math.round((layout.widthPx / 2 - tileCenterX) * targetZoom),
      y: Math.round((layout.heightPx / 2 - tileCenterY) * targetZoom),
    });
  }, [focusTileRequest, layout]);

  useEffect(() => {
    if (!hasAnyRebuilt && compareMode !== 'styled') {
      setCompareMode('styled');
    }
  }, [hasAnyRebuilt, compareMode]);

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    setZoom((z) => Math.max(0.04, Math.min(6.0, Number((z * factor).toFixed(4)))));
  };

  // Export ALL seamlessly blended clusters composited into one georeferenced high-res file
  const handleExportBlendedMosaic = async () => {
    if (!blendedResult || blendedResult.clusters.length === 0) return;
    if (blendedResult.clusters.length === 1) {
      const only = blendedResult.clusters[0];
      const ext = only.dataUrl.includes('webp')
        ? 'webp'
        : only.dataUrl.startsWith('data:image/jpeg')
          ? 'jpg'
          : 'png';
      const a = document.createElement('a');
      a.href = only.dataUrl;
      a.download = `mosaique_homogeneisee_${view}_${only.tileCount}dalles.${ext}`;
      a.click();
      return;
    }

    const maxExportPx = 4096;
    const maxSpanM = Math.max(layout.spanXM, layout.spanYM, 256);
    const pxPerM = Math.min(1.5, maxExportPx / maxSpanM);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(256, Math.round(layout.spanXM * pxPerM));
    canvas.height = Math.max(256, Math.round(layout.spanYM * pxPerM));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#16222E';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await Promise.all(
      blendedResult.clusters.map(
        (cl) =>
          new Promise<void>((resolve) => {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => {
              ctx.drawImage(
                img,
                Math.round(cl.leftM * pxPerM),
                Math.round(cl.topM * pxPerM),
                Math.round(cl.widthM * pxPerM),
                Math.round(cl.heightM * pxPerM),
              );
              resolve();
            };
            img.onerror = () => resolve();
            img.src = cl.dataUrl;
          }),
      ),
    );

    const a = document.createElement('a');
    a.href = canvas.toDataURL('image/jpeg', 0.94);
    a.download = `mosaique_complete_${view}_${blendedResult.totalTilesBlended}dalles.jpg`;
    a.click();
  };

  // Dynamic metric scale bar calibrated directly to zoom (1 m = zoom px at BASE_TILE_PX = 256)
  const scaleBarMeters =
    zoom >= 1.4
      ? 50
      : zoom >= 0.7
        ? 100
        : zoom >= 0.35
          ? 256
          : zoom >= 0.16
            ? 500
            : zoom >= 0.08
              ? 1000
              : 2000;
  const scaleBarPx = Math.round(scaleBarMeters * zoom);

  const scale = BASE_TILE_PX / TILE_PROJECTED_SPAN_M; // 1 px per meter
  const useBlendedStyledLayer =
    blendEnabled && blendedResult !== null && blendedResult.clusters.length > 0;

  const renderStyledLayer = () => {
    if (useBlendedStyledLayer && blendedResult) {
      return (
        <>
          {blendedResult.clusters.map((cluster) => (
            <img
              key={cluster.id}
              src={cluster.dataUrl}
              alt={`Mosaïque fusionnée (${cluster.tileCount} dalles)`}
              draggable={false}
              style={{
                left: `${cluster.leftM * scale}px`,
                top: `${cluster.topM * scale}px`,
                width: `${cluster.widthM * scale}px`,
                height: `${cluster.heightM * scale}px`,
              }}
              className="absolute block select-none pointer-events-none"
            />
          ))}

          {/* Tier 1 Native-HD Viewport Detail Overlay (crisp 0.25 m/px when zoomed in!) */}
          {hdResult &&
            hdResult.clusters.map((cluster) => (
              <img
                key={`hd_${cluster.id}_${cluster.pixelWidth}`}
                src={cluster.dataUrl}
                alt=""
                draggable={false}
                style={{
                  left: `${cluster.leftM * scale}px`,
                  top: `${cluster.topM * scale}px`,
                  width: `${cluster.widthM * scale}px`,
                  height: `${cluster.heightM * scale}px`,
                }}
                className="absolute block select-none pointer-events-none z-[5]"
              />
            ))}

          {/* Lightweight interactive hitboxes + repair selection + anomaly highlights + seam frames */}
          {layout.items.map((item) => {
            const isFocused = selectedTileId === item.tileId;
            const isRepairSelected = repairSelectedIds?.has(item.tileId) ?? false;
            const anomalyReason = flaggedTileReasons?.get(item.tileId);
            const hasHighlight = isRepairSelected || Boolean(anomalyReason) || (showSeams && isFocused);
            return (
              <div
                key={`hit_${item.key}`}
                title={
                  anomalyReason
                    ? `${item.tileId} — ${anomalyReason} (cliquer pour sélectionner/désélectionner)`
                    : pickMode
                      ? `Cliquer pour ajouter/retirer ${item.tileId} de la réparation`
                      : `${item.tileId} (Clic : inspecter · Shift+Clic : marquer à corriger)`
                }
                onClick={(e) => {
                  if (dragRef.current.moved) return;
                  e.stopPropagation();
                  if ((pickMode || e.shiftKey) && onToggleRepairTile) {
                    onToggleRepairTile(item);
                  } else {
                    onSelectTile?.(item);
                  }
                }}
                style={{
                  left: `${item.leftPx}px`,
                  top: `${item.topPx}px`,
                  width: `${BASE_TILE_PX}px`,
                  height: `${BASE_TILE_PX}px`,
                }}
                className={`absolute z-10 ${pickMode ? 'cursor-crosshair hover:bg-[#E04F33]/20 hover:outline hover:outline-2 hover:outline-[#E04F33]' : onSelectTile ? 'cursor-pointer' : ''} ${
                  isRepairSelected
                    ? 'outline outline-4 outline-[#E04F33] bg-[#E04F33]/22 z-30'
                    : anomalyReason
                      ? 'outline outline-3 outline-amber-400 bg-amber-400/15 z-25'
                      : isFocused
                        ? 'outline outline-2 outline-[#FF5A36] z-20'
                        : showSeams
                          ? 'outline outline-1 outline-dashed outline-white/55'
                          : ''
                }`}
              >
                {(showSeams || hasHighlight) && (
                  <div
                    className={`absolute top-1 left-1 px-1.5 py-0.5 rounded text-white text-[9px] font-mono-tabular leading-tight pointer-events-none ${
                      isRepairSelected
                        ? 'bg-[#C84B31]'
                        : anomalyReason
                          ? 'bg-amber-600'
                          : 'bg-[#141C24]/75'
                    }`}
                  >
                    {isRepairSelected
                      ? `À corriger · ${item.tileId}`
                      : anomalyReason
                        ? `Anomalie · ${item.tileId}`
                        : `${item.slot} · ${item.isGemini ? 'Gemini' : '3D'}`}
                  </div>
                )}
              </div>
            );
          })}

          {/* Subtle cyan dashed indicators for real uncovered holes waiting to be filled */}
          {layout.holeBoxes.map((hb) => (
            <div
              key={`hole_${hb.tileId}`}
              style={{
                left: `${hb.leftPx}px`,
                top: `${hb.topPx}px`,
                width: `${BASE_TILE_PX}px`,
                height: `${BASE_TILE_PX}px`,
              }}
              className="absolute pointer-events-none outline outline-2 outline-dashed outline-[#38BDF8]/80 bg-[#38BDF8]/10 z-10"
            />
          ))}
        </>
      );
    }

    return layout.items.map((item) => {
      const isFocused = selectedTileId === item.tileId;
      return (
        <div
          key={`styled_${item.key}`}
          onClick={(e) => {
            if (dragRef.current.moved) return;
            e.stopPropagation();
            onSelectTile?.(item);
          }}
          style={{
            left: `${item.leftPx}px`,
            top: `${item.topPx}px`,
            width: `${BASE_TILE_PX}px`,
            height: `${BASE_TILE_PX}px`,
          }}
          className={`absolute overflow-hidden ${onSelectTile ? 'cursor-pointer' : ''} ${
            showSeams
              ? isFocused
                ? 'outline outline-2 outline-[#FF5A36] z-20'
                : 'outline outline-1 outline-dashed outline-white/65'
              : ''
          }`}
        >
          <img
            src={item.styledUrl}
            alt={`Dalle ${item.tileId}`}
            draggable={false}
            className="w-full h-full object-cover block select-none"
          />
          {showSeams && (
            <div className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-[#141C24]/80 text-white text-[9px] font-mono-tabular leading-tight pointer-events-none">
              {item.slot} · {item.isGemini ? 'Gemini' : '3D'}
            </div>
          )}
        </div>
      );
    });
  };

  const renderRebuiltLayer = () =>
    layout.items.map((item) => {
      const src = item.rebuiltUrl || item.styledUrl;
      const isFocused = selectedTileId === item.tileId;
      return (
        <div
          key={`rebuilt_${item.key}`}
          onClick={(e) => {
            if (dragRef.current.moved) return;
            e.stopPropagation();
            onSelectTile?.(item);
          }}
          style={{
            left: `${item.leftPx}px`,
            top: `${item.topPx}px`,
            width: `${BASE_TILE_PX}px`,
            height: `${BASE_TILE_PX}px`,
          }}
          className={`absolute overflow-hidden ${onSelectTile ? 'cursor-pointer' : ''} ${
            showSeams
              ? isFocused
                ? 'outline outline-2 outline-[#FF5A36] z-20'
                : 'outline outline-1 outline-dashed outline-white/65'
              : ''
          }`}
        >
          <img
            src={src}
            alt={`Dalle 3D ${item.tileId}`}
            draggable={false}
            className="w-full h-full object-cover block select-none"
          />
        </div>
      );
    });

  return (
    <div
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 bg-white dark:bg-[#0F1720] p-4 flex flex-col gap-2.5'
          : 'space-y-2.5'
      }
    >
      {/* Compact top control bar for assembled scale, Level 2 multi-band fusion & continuity verification */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          {tiles.length > 1 && (
            <button
              type="button"
              onClick={() => setBlendEnabled((b) => !b)}
              className={`px-2.5 py-1 text-[11px] font-medium rounded-md border cursor-pointer flex items-center gap-1.5 transition-colors ${
                blendEnabled
                  ? 'bg-[#1D5B79] text-white border-[#1D5B79]'
                  : 'border-[#D8E0E8] dark:border-[#283544] text-[#526273] dark:text-[#93A5B8] hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36]'
              }`}
              title="Activer / comparer la fusion multi-bandes 3 niveaux et l’égalisation radiométrique globale"
            >
              {blending ? (
                <RefreshCw className="w-3 h-3 animate-spin" />
              ) : (
                <Layers className="w-3 h-3" />
              )}
              <span>
                {blending
                  ? 'Fusion raccords…'
                  : blendEnabled
                    ? blendedResult?.cached
                      ? 'Mosaïque en cache (instantané)'
                      : blendedResult?.hasAnyOverlap
                        ? `Fusion 3 bandes (${blendedResult.maxOverlapM} m)`
                        : 'Raccords homogénéisés'
                    : 'Dalles brutes (sans fusion)'}
              </span>
            </button>
          )}

          {onTogglePickMode && tiles.length > 0 && (
            <button
              type="button"
              onClick={onTogglePickMode}
              className={`px-2.5 py-1 text-[11px] font-semibold rounded-md border cursor-pointer flex items-center gap-1.5 transition-colors ${
                pickMode
                  ? 'bg-[#C84B31] text-white border-[#C84B31]'
                  : 'border-[#D8E0E8] dark:border-[#283544] text-[#141C24] dark:text-[#ECF2F8] hover:border-[#C84B31]'
              }`}
              title="Cliquer directement sur n’importe quelle dalle bizarre ou hors-échelle sur la carte pour la marquer à régénérer"
            >
              <Crosshair className="w-3 h-3" />
              <span>
                {pickMode
                  ? `Mode pointage actif (${repairSelectedIds?.size ?? 0})`
                  : 'Pointer des dalles à corriger'}
              </span>
            </button>
          )}

          {tiles.length > 1 && blendEnabled && (
            <button
              type="button"
              onClick={() => setUnifyOcean((u) => !u)}
              className={`px-2 py-1 text-[11px] font-medium rounded-md border cursor-pointer flex items-center gap-1 transition-colors ${
                unifyOcean
                  ? 'bg-[#0E7490] text-white border-[#0E7490]'
                  : 'border-[#D8E0E8] dark:border-[#283544] text-[#526273] dark:text-[#93A5B8] hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36]'
              }`}
              title="Unifier la houle et la bathymétrie de l’océan Atlantique sans raccords entre dalles (plage et écume conservées)"
            >
              <Waves className="w-3 h-3" />
              <span>Océan unifié</span>
            </button>
          )}

          {tiles.length > 0 && (
            <button
              type="button"
              onClick={() => setShowCommunes((s) => !s)}
              className={`px-2 py-1 text-[11px] font-medium rounded-md border cursor-pointer flex items-center gap-1 transition-colors ${
                showCommunes
                  ? 'bg-[#CA8A04] text-white border-[#CA8A04]'
                  : 'border-[#D8E0E8] dark:border-[#283544] text-[#526273] dark:text-[#93A5B8] hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36]'
              }`}
              title="Afficher / masquer les limites communales IGN (trait jaune transparent adapté aux 4 vues isométriques et au plan)"
            >
              <MapIcon className="w-3 h-3" />
              <span>Limites communales</span>
            </button>
          )}

          {useBlendedStyledLayer && !blending && (
            <button
              type="button"
              onClick={handleExportBlendedMosaic}
              className="px-2 py-1 text-[11px] border border-[#D8E0E8] dark:border-[#283544] rounded-md hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] cursor-pointer flex items-center gap-1 text-[#141C24] dark:text-[#ECF2F8]"
              title="Télécharger la mosaïque fusionnée complète sans raccords"
            >
              <Download className="w-3 h-3" />
              <span>Exporter</span>
            </button>
          )}

          {hasAnyRebuilt && (
            <div className="flex items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-md">
              {[
                { id: 'styled' as MosaicCompareMode, label: 'Rendu stylisé' },
                { id: 'rebuilt' as MosaicCompareMode, label: '3D LoD2 métrique' },
                { id: 'curtain' as MosaicCompareMode, label: 'Rideau 3D ↔ Style' },
              ].map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setCompareMode(m.id)}
                  className={`px-2 py-1 text-[11px] font-medium rounded cursor-pointer flex items-center gap-1 ${
                    compareMode === m.id
                      ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                      : 'text-[#526273] dark:text-[#93A5B8]'
                  }`}
                >
                  {m.id === 'curtain' && <SplitSquareHorizontal className="w-3 h-3" />}
                  <span>{m.label}</span>
                </button>
              ))}
            </div>
          )}

          {compareMode === 'curtain' && hasAnyRebuilt && (
            <div className="flex items-center gap-2 px-2 py-1 bg-[#F8FAFC] dark:bg-[#121A22] border border-[#D8E0E8] dark:border-[#283544] rounded-md">
              <span className="text-[10px] text-[#526273]">3D</span>
              <input
                type="range"
                min={0.05}
                max={0.95}
                step={0.01}
                value={curtainRatio}
                onChange={(e) => setCurtainRatio(Number(e.target.value))}
                className="map-slider w-24"
              />
              <span className="text-[10px] text-[#526273]">Style</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <span className="text-[11px] font-mono-tabular text-[#526273] dark:text-[#93A5B8] mr-1">
            {Math.round(layout.spanXM)} × {Math.round(layout.spanYM)} m projetés ({tiles.length}{' '}
            dalle{tiles.length > 1 ? 's' : ''})
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.04, Number((z / 1.3).toFixed(4))))}
            className="p-1.5 border border-[#D8E0E8] dark:border-[#283544] rounded hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] cursor-pointer"
            title="Dézoomer"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <span className="w-11 text-center text-[11px] font-mono-tabular">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(6.0, Number((z * 1.3).toFixed(4))))}
            className="p-1.5 border border-[#D8E0E8] dark:border-[#283544] rounded hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] cursor-pointer"
            title="Zoomer"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            className="px-2 py-1 text-[11px] font-mono-tabular border border-[#D8E0E8] dark:border-[#283544] rounded hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] cursor-pointer"
            title="Zoom 100% (1 px = 1 m)"
          >
            1:1
          </button>
          <button
            type="button"
            onClick={() => fitToViewport(true)}
            className="px-2 py-1 text-[11px] font-medium border border-[#1D5B79] text-[#1D5B79] dark:text-[#7AD0F5] dark:border-[#4DA3C9] rounded hover:bg-[#F0F6FA] dark:hover:bg-[#1E2A36] cursor-pointer flex items-center gap-1"
            title="Voir l’ensemble de toutes les dalles en une seule vue"
          >
            <Maximize2 className="w-3 h-3" />
            <span>Tout voir</span>
          </button>
          <button
            type="button"
            onClick={() => fitToViewport(false)}
            className="px-2 py-1 text-[11px] border border-[#D8E0E8] dark:border-[#283544] rounded hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] cursor-pointer"
            title="Centrer sur le bloc principal"
          >
            Bloc
          </button>
          <button
            type="button"
            onClick={() => setIsFullscreen((f) => !f)}
            className="px-2 py-1 text-[11px] border border-[#D8E0E8] dark:border-[#283544] rounded hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] cursor-pointer flex items-center gap-1"
            title={isFullscreen ? 'Quitter le plein écran' : 'Ouvrir la mosaïque en plein écran'}
          >
            {isFullscreen ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
            <span>{isFullscreen ? 'Réduire' : 'Plein écran'}</span>
          </button>
        </div>
      </div>

      {/* Interactive Pan & Zoom Georeferenced Mosaic Viewport */}
      <div
        ref={containerRef}
        onWheel={handleWheel}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = {
            active: true,
            moved: false,
            startX: e.clientX,
            startY: e.clientY,
            panX: pan.x,
            panY: pan.y,
          };
        }}
        onPointerMove={(e) => {
          if (!dragRef.current.active) return;
          const dx = e.clientX - dragRef.current.startX;
          const dy = e.clientY - dragRef.current.startY;
          if (Math.hypot(dx, dy) > 4) dragRef.current.moved = true;
          setPan({ x: dragRef.current.panX + dx, y: dragRef.current.panY + dy });
        }}
        onPointerUp={() => {
          dragRef.current.active = false;
        }}
        onPointerCancel={() => {
          dragRef.current.active = false;
        }}
        className={`relative w-full ${
          isFullscreen ? 'flex-1 min-h-0' : heightClassName
        } rounded-lg overflow-hidden border border-[#D8E0E8] dark:border-[#283544] bg-[#16222E] cursor-grab active:cursor-grabbing select-none flex items-center justify-center`}
      >
        {tiles.length === 0 ? (
          <div className="text-xs text-white/70">Aucune dalle à assembler pour cette vue.</div>
        ) : (
          <div
            style={{
              width: `${layout.widthPx}px`,
              height: `${layout.heightPx}px`,
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className="relative shrink-0 shadow-2xl"
          >
            {compareMode === 'rebuilt' ? (
              renderRebuiltLayer()
            ) : compareMode === 'curtain' && hasAnyRebuilt ? (
              <>
                <div className="absolute inset-0">{renderRebuiltLayer()}</div>
                <div
                  className="absolute inset-0 overflow-hidden"
                  style={{
                    clipPath: `inset(0 0 0 ${Math.round(curtainRatio * 1000) / 10}%)`,
                  }}
                >
                  {renderStyledLayer()}
                </div>
                <div
                  className="absolute top-0 bottom-0 w-[2px] bg-white shadow-[0_0_8px_rgba(0,0,0,0.8)] pointer-events-none z-30"
                  style={{ left: `${curtainRatio * 100}%` }}
                />
              </>
            ) : (
              renderStyledLayer()
            )}

            {showCommunes && communes.length > 0 && (
              <CommunalBoundariesOverlay
                communes={communes}
                view={view}
                originE={layout.originE}
                originN={layout.originN}
                minXM={layout.minXM}
                minYM={layout.minYM}
                pxPerM={layout.pxPerM}
                widthPx={layout.widthPx}
                heightPx={layout.heightPx}
              />
            )}
          </div>
        )}

        {/* Dynamic Calibrated Metric Scale Bar & Pan hint */}
        <div className="absolute bottom-2.5 left-2.5 px-2.5 py-1.5 rounded-md bg-[#141C24]/85 text-white text-[10px] font-mono-tabular flex items-center gap-3 pointer-events-none">
          <div className="flex items-center gap-1.5">
            <Ruler className="w-3 h-3 text-[#7AD0F5]" />
            <div className="flex flex-col items-start">
              <div
                style={{ width: `${Math.max(24, Math.min(240, scaleBarPx))}px` }}
                className="h-1.5 border-x border-b border-white/90"
              />
              <span className="mt-0.5">{scaleBarMeters} m (échelle uniforme 0,25 m/px)</span>
            </div>
          </div>
        </div>

        <div className="absolute bottom-2.5 right-2.5 px-2.5 py-1 rounded-md bg-[#141C24]/80 text-white/85 text-[10px] flex items-center gap-1.5 pointer-events-none">
          <Crosshair className="w-3 h-3 text-[#7AD0F5]" />
          <span>
            {pickMode
              ? 'Clic sur une dalle bizarre / hors échelle pour l’ajouter à la réparation · Glisser pour déplacer'
              : 'Glisser pour déplacer · Molette pour zoomer · Shift+Clic pour marquer une dalle à corriger'}
          </span>
        </div>
      </div>
    </div>
  );
}
