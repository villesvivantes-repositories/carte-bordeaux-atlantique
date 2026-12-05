import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Download,
  Focus,
  Maximize2,
  Minus,
  Moon,
  Plus,
  RefreshCw,
  Ruler,
  Search,
  SplitSquareHorizontal,
  Sun,
  Wrench,
} from 'lucide-react';
import {
  applyHomogeneousDAToCanvas,
  getRealIgnIsoRenderer,
  loadSameOriginImage,
} from '../engine/realIgnIsoRenderer';
import {
  buildSeamlessBlendedMosaic,
  buildViewportHdMosaic,
  type BlendedMosaicResult,
} from '../engine/mosaicSeamBlender';
import {
  fetchCommunalBoundaries,
  fetchIgnTileBundle,
  fetchTileCatalog,
  searchBanAddress,
} from '../lib/api';
import { CommunalBoundariesOverlay } from '../shared/CommunalBoundariesOverlay';
import { getDAProfileById } from '../shared/daProfiles';
import {
  SECTOR_PRESETS,
  TILE_NATIVE_PX,
  TILE_PROJECTED_SPAN_M,
  makeTileId,
  projectLambertToScreenM,
  selectUnifiedCoverageTiles,
  snapToSeamlessTile,
} from '../shared/lambert93';
import type {
  BanGeocodeResult,
  CommuneBoundary,
  MapOrientation,
  PublishedTileMeta,
  TileCatalogResponse,
} from '../shared/types';
import { WindRose } from './WindRose';

interface PublicMapViewerProps {
  onOpenStudio: () => void;
  darkMode: boolean;
  onToggleDarkMode: () => void;
}

export function PublicMapViewer({
  onOpenStudio,
  darkMode,
  onToggleDarkMode,
}: PublicMapViewerProps) {
  const [catalog, setCatalog] = useState<TileCatalogResponse | null>(null);
  const [view, setView] = useState<MapOrientation>('SE');
  const [centerE, setCenterE] = useState(SECTOR_PRESETS[0].witnessTiles[0].centerE);
  const [centerN, setCenterN] = useState(SECTOR_PRESETS[0].witnessTiles[0].centerN);
  const [locationLabel, setLocationLabel] = useState(SECTOR_PRESETS[0].witnessTiles[0].label);

  // Rendered tile URL (either published Gemini tile from catalog OR live real IGN 3D tile at exact 1:1 scale)
  const [activeImageUrl, setActiveImageUrl] = useState<string | null>(null);
  const [projectImageUrl, setProjectImageUrl] = useState<string | null>(null);
  const [loadingTile, setLoadingTile] = useState(true);
  const [tileSourceTag, setTileSourceTag] = useState<string>('');

  // Camera pan/zoom & tilt-shift & curtain
  const [zoom, setZoom] = useState(1.0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [tiltShiftStrength, setTiltShiftStrength] = useState(0.18);
  const [showCommunes, setShowCommunes] = useState(false);
  const [communes, setCommunes] = useState<CommuneBoundary[]>([]);
  const [blendedMosaic, setBlendedMosaic] = useState<BlendedMosaicResult | null>(null);
  const [hdMosaic, setHdMosaic] = useState<BlendedMosaicResult | null>(null);
  const [loadingBlend, setLoadingBlend] = useState(false);
  const [compareCurtain, setCompareCurtain] = useState(false);
  const [curtainRatio, setCurtainRatio] = useState(0.5);
  const [dockOpen, setDockOpen] = useState(true);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const triggerStandaloneExport = (mode: 'drive-pack' | 'shell-only' | 'full-webp') => {
    setExportMenuOpen(false);
    const label =
      mode === 'drive-pack'
        ? 'Préparation du pack autonome + 4 mosaïques HD (~18 Mo)… Le téléchargement démarre dans quelques secondes.'
        : mode === 'shell-only'
          ? 'Téléchargement de la visionneuse légère (~50 Ko) pour votre dossier Google Drive…'
          : 'Génération de l’archive complète 1:1 en WebP (~320 Mo, ~2 min)… Laissez cet onglet ouvert.';
    setExportNotice(label);
    const link = document.createElement('a');
    link.href = `/api/viewer/export-standalone?mode=${mode}`;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => setExportNotice(null), mode === 'full-webp' ? 18000 : 8000);
  };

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

  // BAN Address Search
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<BanGeocodeResult[]>([]);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ active: boolean; x: number; y: number; px: number; py: number }>({
    active: false,
    x: 0,
    y: 0,
    px: 0,
    py: 0,
  });

  // Load published catalog on mount & default to the most recently published tile if available
  useEffect(() => {
    fetchTileCatalog()
      .then((cat) => {
        setCatalog(cat);
        const list = Object.values(cat.tiles);
        if (list.length > 0) {
          const latest = [...list].sort((a, b) =>
            b.generatedAt.localeCompare(a.generatedAt),
          )[0];
          setCenterE(latest.centerE);
          setCenterN(latest.centerN);
          setView(latest.view);
          setLocationLabel(latest.label || latest.tileId);
        }
      })
      .catch(() => {});
  }, []);

  const currentTileId = makeTileId(centerE, centerN);
  const viewTileCounts = useMemo<Record<MapOrientation, number>>(() => {
    const counts: Record<MapOrientation, number> = { NO: 0, NE: 0, SO: 0, SE: 0, PLAN: 0 };
    const allBase = Object.values(catalog?.tiles ?? {}).filter((t) => t.variantId === 'base');
    (['NO', 'NE', 'SO', 'SE', 'PLAN'] as MapOrientation[]).forEach((v) => {
      const vt = allBase.filter((t) => t.view === v);
      counts[v] = selectUnifiedCoverageTiles(vt, v).length;
    });
    return counts;
  }, [catalog]);

  const publishedTilesList = useMemo(() => {
    const map = new Map<string, PublishedTileMeta>();
    for (const t of Object.values(catalog?.tiles ?? {})) {
      if (!map.has(t.tileId) || t.engine !== 'ign-3d-rebuilt') {
        map.set(t.tileId, t);
      }
    }
    return Array.from(map.values());
  }, [catalog]);

  // All published base tiles for the active orientation: full unified footprint (Level 2 208 m + all non-buried 256 m tiles!)
  const assembledLayout = useMemo(() => {
    const rawViewTiles = Object.values(catalog?.tiles ?? {}).filter(
      (t) => t.view === view && t.variantId === 'base',
    );
    const matching = selectUnifiedCoverageTiles(rawViewTiles, view);

    const tilePx = 384; // Uniform metric base size: 384 px = 256 m -> 1.5 px/m
    const pxPerM = tilePx / TILE_PROJECTED_SPAN_M;
    const halfM = TILE_PROJECTED_SPAN_M / 2;

    let minXM = Infinity;
    let maxXM = -Infinity;
    let minYM = Infinity;
    let maxYM = -Infinity;
    const projected = matching.map((t) => {
      const { sx, syDown } = projectLambertToScreenM(
        t.centerE - centerE,
        t.centerN - centerN,
        view,
      );
      if (sx - halfM < minXM) minXM = sx - halfM;
      if (sx + halfM > maxXM) maxXM = sx + halfM;
      if (syDown - halfM < minYM) minYM = syDown - halfM;
      if (syDown + halfM > maxYM) maxYM = syDown + halfM;
      return {
        ...t,
        leftPx: sx * pxPerM - tilePx / 2,
        topPx: syDown * pxPerM - tilePx / 2,
        sizePx: tilePx,
        syDown,
      };
    });

    projected.sort((a, b) => a.syDown - b.syDown);
    return {
      tiles: projected,
      rawMatching: matching,
      minXM: Number.isFinite(minXM) ? minXM : -halfM,
      maxXM: Number.isFinite(maxXM) ? maxXM : halfM,
      minYM: Number.isFinite(minYM) ? minYM : -halfM,
      maxYM: Number.isFinite(maxYM) ? maxYM : halfM,
      pxPerM,
    };
  }, [catalog, view, centerE, centerN]);

  const assembledPublishedTiles = assembledLayout.tiles;

  // When rotating the compass to another isometric orientation (SE <-> NO <-> NE <-> SO),
  // keep the assembled mosaic active and snap to the nearest published tile if the previous
  // view's exact tileId belongs to a rotated lattice (e.g. SE -> NE/SO).
  useEffect(() => {
    const raw = assembledLayout.rawMatching;
    if (raw.length === 0) return;
    if (raw.some((t) => t.tileId === currentTileId)) return;
    let best = raw[0];
    let bestDist = Infinity;
    for (const t of raw) {
      const d = Math.hypot(t.centerE - centerE, t.centerN - centerN);
      if (d < bestDist) {
        bestDist = d;
        best = t;
      }
    }
    if (best && (best.centerE !== centerE || best.centerN !== centerN)) {
      setCenterE(best.centerE);
      setCenterN(best.centerN);
      setLocationLabel(best.label || best.tileId);
      setPan({ x: 0, y: 0 });
    }
  }, [view, assembledLayout.rawMatching, currentTileId, centerE, centerN]);

  const showAssembledView = assembledPublishedTiles.length > 1 && !compareCurtain;

  const publicBlendSignature = useMemo(
    () =>
      `${view}|${assembledLayout.rawMatching.map((t) => `${t.tileId}:${t.imageUrl}`).join(';')}`,
    [assembledLayout.rawMatching, view],
  );

  // Always load/serve the fused seamless mosaic in PublicMapViewer (instant from server disk cache; never flash raw tiles!)
  useEffect(() => {
    if (assembledLayout.rawMatching.length <= 1) {
      setBlendedMosaic(null);
      setLoadingBlend(false);
      return;
    }
    const controller = new AbortController();
    setLoadingBlend(true);
    buildSeamlessBlendedMosaic(
      assembledLayout.rawMatching.map((t) => ({
        key: t.key,
        tileId: t.tileId,
        centerE: t.centerE,
        centerN: t.centerN,
        imageUrl: t.imageUrl,
        isGemini: t.engine !== 'ign-3d-rebuilt',
      })),
      view,
      controller.signal,
      { unifyOcean: true },
    )
      .then((res) => {
        if (!controller.signal.aborted) {
          setBlendedMosaic(res);
          setLoadingBlend(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setBlendedMosaic(null);
          setLoadingBlend(false);
        }
      });
    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [publicBlendSignature]);

  // Tier 1 Native-HD Viewport Detail Layer: snaps zoomed-in viewport to full 0.25 m/px (1024px/tile) seamlessly!
  useEffect(() => {
    if (!showAssembledView || loadingBlend || !blendedMosaic || blendedMosaic.clusters.length === 0) {
      setHdMosaic(null);
      return;
    }
    const overviewPxPerM = Math.min(
      ...blendedMosaic.clusters.map((c) => c.pixelWidth / Math.max(1, c.widthM)),
    );
    const dpr = Math.min(2, typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1);
    const desiredPxPerM = assembledLayout.pxPerM * zoom * dpr;
    if (desiredPxPerM <= overviewPxPerM * 1.15) {
      setHdMosaic(null);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const el = viewportRef.current;
      if (!el || controller.signal.aborted) return;
      const vw = el.clientWidth || 1280;
      const vh = el.clientHeight || 800;
      const visLeft = (-vw / 2 - pan.x) / zoom;
      const visRight = (vw / 2 - pan.x) / zoom;
      const visTop = (-vh / 2 - pan.y) / zoom;
      const visBottom = (vh / 2 - pan.y) / zoom;
      const marginPx = 210;

      const visible = assembledLayout.tiles.filter(
        (t) =>
          t.leftPx + t.sizePx >= visLeft - marginPx &&
          t.leftPx <= visRight + marginPx &&
          t.topPx + t.sizePx >= visTop - marginPx &&
          t.topPx <= visBottom + marginPx,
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
          imageUrl: t.imageUrl,
          isGemini: t.engine !== 'ign-3d-rebuilt',
        })),
        view,
        {
          originE: centerE,
          originN: centerN,
          globalMinXM: assembledLayout.minXM,
          globalMinYM: assembledLayout.minYM,
        },
        Math.min(4.0, Math.max(2.0, desiredPxPerM)),
        controller.signal,
        { unifyOcean: true },
      )
        .then((res) => {
          if (!controller.signal.aborted && res && res.clusters.length > 0) {
            setHdMosaic(res);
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
    showAssembledView,
    loadingBlend,
    blendedMosaic,
    assembledLayout,
    view,
    centerE,
    centerN,
  ]);

  // Load the active 256m tile (prefers published Gemini/Studio tile; falls back to live 3D LoD2 reconstruction)
  useEffect(() => {
    let cancelled = false;
    const baseKey = `${currentTileId}_${view}_base`;
    const projKey = `${currentTileId}_${view}_projet`;
    const pubBase = catalog?.tiles[baseKey];
    const pubProj = catalog?.tiles[projKey];

    setProjectImageUrl(pubProj ? pubProj.imageUrl : null);
    if (!pubProj) setCompareCurtain(false);

    if (pubBase) {
      setActiveImageUrl(pubBase.imageUrl);
      setTileSourceTag(
        pubBase.engine === 'ign-3d-rebuilt'
          ? 'Dalle publiée (3D LoD2)'
          : `Dalle publiée (${pubBase.engine})`,
      );
      setLoadingTile(false);
      return;
    }

    setLoadingTile(true);
    fetchIgnTileBundle(centerE, centerN)
      .then(async (b) => {
        if (cancelled) return;
        const ortho = await loadSameOriginImage(b.orthoUrl);
        if (cancelled) return;
        const out = getRealIgnIsoRenderer().renderTile({
          bundle: b,
          orthoImage: ortho,
          view,
          resolutionPx: TILE_NATIVE_PX,
          frustumSpanM: TILE_PROJECTED_SPAN_M,
          renderLayer: 'rebuilt-3d',
        });
        const da = getDAProfileById(catalog?.activeDaProfileId ?? 'ligne-claire-bordeaux');
        const graded = applyHomogeneousDAToCanvas(out.canvas, da, TILE_NATIVE_PX, true);
        setActiveImageUrl(graded.toDataURL('image/jpeg', 0.94));
        setTileSourceTag('Reconstruction 3D LoD2 (non encore stylisée Gemini)');
        setLoadingTile(false);
      })
      .catch(() => {
        if (!cancelled) setLoadingTile(false);
      });

    return () => {
      cancelled = true;
    };
  }, [centerE, centerN, view, catalog, currentTileId]);

  const handleSearch = async (val: string) => {
    setSearchQuery(val);
    if (val.trim().length < 2) {
      setSearchResults([]);
      return;
    }
    const results = await searchBanAddress(val);
    setSearchResults(results);
  };

  // Auto-attenuate tilt-shift at high zoom so pixel-level inspection stays 100% sharp
  const effectiveBlurPx = useMemo(() => {
    const atten = Math.max(0, 1 - Math.max(0, zoom - 1.2) / 1.4);
    return Number((tiltShiftStrength * 6.5 * atten).toFixed(2));
  }, [tiltShiftStrength, zoom]);

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    setZoom((z) => Math.max(0.05, Math.min(4.5, Number((z * factor).toFixed(4)))));
  };

  const handleFitAllPublished = () => {
    const el = viewportRef.current;
    if (!el || assembledPublishedTiles.length === 0) return;
    let minL = Infinity;
    let maxR = -Infinity;
    let minT = Infinity;
    let maxB = -Infinity;
    for (const t of assembledPublishedTiles) {
      if (t.leftPx < minL) minL = t.leftPx;
      if (t.leftPx + t.sizePx > maxR) maxR = t.leftPx + t.sizePx;
      if (t.topPx < minT) minT = t.topPx;
      if (t.topPx + t.sizePx > maxB) maxB = t.topPx + t.sizePx;
    }
    const spanW = Math.max(384, maxR - minL);
    const spanH = Math.max(384, maxB - minT);
    const availW = Math.max(300, el.clientWidth - 80);
    const availH = Math.max(300, el.clientHeight - 80);
    const fitZoom = Math.max(0.05, Math.min(availW / spanW, availH / spanH, 1.5));
    const cx = (minL + maxR) / 2;
    const cy = (minT + maxB) / 2;
    setZoom(Number(fitZoom.toFixed(4)));
    setPan({ x: Math.round(-cx * fitZoom), y: Math.round(-cy * fitZoom) });
  };

  // When switching views: reset zoom to 100% for single-tile live 3D views (never stuck at 7% postage stamp!),
  // and cleanly fit the full mosaic when entering a view with published assembled tiles.
  useEffect(() => {
    if (assembledPublishedTiles.length > 1) {
      const id = window.requestAnimationFrame(() => handleFitAllPublished());
      return () => window.cancelAnimationFrame(id);
    }
    setZoom(1.0);
    setPan({ x: 0, y: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, assembledPublishedTiles.length]);

  return (
    <div className="relative w-screen h-screen overflow-hidden bg-[#16222E] text-[#141C24] dark:text-[#ECF2F8] select-none">
      {/* FULL-BLEED 1:1 METRIC CARTOGRAPHIC VIEWPORT */}
      <div
        ref={viewportRef}
        onWheel={handleWheel}
        onPointerDown={(e) => {
          dragRef.current = { active: true, x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
        }}
        onPointerMove={(e) => {
          if (!dragRef.current.active) return;
          setPan({
            x: dragRef.current.px + (e.clientX - dragRef.current.x),
            y: dragRef.current.py + (e.clientY - dragRef.current.y),
          });
        }}
        onPointerUp={() => {
          dragRef.current.active = false;
        }}
        onPointerLeave={() => {
          dragRef.current.active = false;
        }}
        className="w-full h-full flex items-center justify-center cursor-grab active:cursor-grabbing relative"
      >
        {(loadingTile || (showAssembledView && (loadingBlend || !blendedMosaic))) && (
          <div className="flex flex-col items-center gap-3 text-white/85 text-xs">
            <RefreshCw className="w-6 h-6 animate-spin text-[#4DA3C9]" />
            <span>
              {showAssembledView
                ? `Chargement de la carte fusionnée (${view})…`
                : `Chargement de la dalle 256 m (${locationLabel} · ${view})…`}
            </span>
          </div>
        )}

        {!loadingTile && showAssembledView && !loadingBlend && blendedMosaic && blendedMosaic.clusters.length > 0 && (
          <div
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: 'center center',
            }}
            className="relative w-0 h-0"
          >
            {blendedMosaic.clusters.map((cluster) => (
              <img
                key={cluster.id}
                src={cluster.dataUrl}
                alt={`Carte fusionnée (${cluster.tileCount} dalles)`}
                draggable={false}
                style={{
                  left: `${(assembledLayout.minXM + cluster.leftM) * assembledLayout.pxPerM}px`,
                  top: `${(assembledLayout.minYM + cluster.topM) * assembledLayout.pxPerM}px`,
                  width: `${cluster.widthM * assembledLayout.pxPerM}px`,
                  height: `${cluster.heightM * assembledLayout.pxPerM}px`,
                }}
                className="absolute block select-none pointer-events-none"
              />
            ))}

            {/* Tier 1 Native-HD Viewport Detail Overlay (crisp 0.25 m/px when zoomed in!) */}
            {hdMosaic &&
              hdMosaic.clusters.map((cluster) => (
                <img
                  key={`pub_hd_${cluster.id}_${cluster.pixelWidth}`}
                  src={cluster.dataUrl}
                  alt=""
                  draggable={false}
                  style={{
                    left: `${(assembledLayout.minXM + cluster.leftM) * assembledLayout.pxPerM}px`,
                    top: `${(assembledLayout.minYM + cluster.topM) * assembledLayout.pxPerM}px`,
                    width: `${cluster.widthM * assembledLayout.pxPerM}px`,
                    height: `${cluster.heightM * assembledLayout.pxPerM}px`,
                  }}
                  className="absolute block select-none pointer-events-none z-[5]"
                />
              ))}

            {showCommunes && communes.length > 0 && (
              <CommunalBoundariesOverlay
                communes={communes}
                view={view}
                originE={centerE}
                originN={centerN}
                minXM={assembledLayout.minXM}
                minYM={assembledLayout.minYM}
                pxPerM={assembledLayout.pxPerM}
                widthPx={Math.max(1, (assembledLayout.maxXM - assembledLayout.minXM) * assembledLayout.pxPerM)}
                heightPx={Math.max(1, (assembledLayout.maxYM - assembledLayout.minYM) * assembledLayout.pxPerM)}
                style={{
                  left: `${assembledLayout.minXM * assembledLayout.pxPerM}px`,
                  top: `${assembledLayout.minYM * assembledLayout.pxPerM}px`,
                }}
                className="absolute pointer-events-none z-25"
              />
            )}
          </div>
        )}

        {!loadingTile && !showAssembledView && activeImageUrl && (
          <div
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              width: 'min(90vh, 90vw)',
              height: 'min(90vh, 90vw)',
            }}
            className="relative rounded-lg overflow-hidden shadow-2xl border border-white/15"
          >
            <img
              src={activeImageUrl}
              alt={`${locationLabel} · ${view}`}
              draggable={false}
              className="w-full h-full object-cover block"
            />

            {compareCurtain && projectImageUrl && (
              <>
                <div
                  className="absolute inset-0 overflow-hidden"
                  style={{ clipPath: `inset(0 0 0 ${Math.round(curtainRatio * 1000) / 10}%)` }}
                >
                  <img
                    src={projectImageUrl}
                    alt="Variante Projet"
                    draggable={false}
                    className="w-full h-full object-cover block"
                  />
                </div>
                <div
                  className="absolute top-0 bottom-0 w-0.5 bg-white shadow"
                  style={{ left: `${curtainRatio * 100}%` }}
                />
              </>
            )}

            {showCommunes && communes.length > 0 && (
              <CommunalBoundariesOverlay
                communes={communes}
                view={view}
                originE={centerE}
                originN={centerN}
                minXM={-TILE_PROJECTED_SPAN_M / 2}
                minYM={-TILE_PROJECTED_SPAN_M / 2}
                pxPerM={1}
                widthPx={TILE_PROJECTED_SPAN_M}
                heightPx={TILE_PROJECTED_SPAN_M}
                className="absolute inset-0 w-full h-full pointer-events-none z-25"
              />
            )}
          </div>
        )}

        {/* Optical Tilt-Shift Overlay (strictly top/bottom edge bands, never blurs UI controls) */}
        {effectiveBlurPx > 0.2 && (
          <>
            <div
              className="pointer-events-none fixed top-0 inset-x-0 h-[16vh] z-10"
              style={{
                backdropFilter: `blur(${effectiveBlurPx}px)`,
                maskImage: 'linear-gradient(to bottom, black 0%, transparent 100%)',
                WebkitMaskImage: 'linear-gradient(to bottom, black 0%, transparent 100%)',
              }}
            />
            <div
              className="pointer-events-none fixed bottom-0 inset-x-0 h-[16vh] z-10"
              style={{
                backdropFilter: `blur(${effectiveBlurPx}px)`,
                maskImage: 'linear-gradient(to top, black 0%, transparent 100%)',
                WebkitMaskImage: 'linear-gradient(to top, black 0%, transparent 100%)',
              }}
            />
          </>
        )}
      </div>

      {/* TOP-LEFT COMPACT BAN ADDRESS SEARCH + LOCATION BADGE */}
      <div className="fixed top-4 left-4 z-30 w-80 max-w-[calc(100vw-2rem)] space-y-2">
        <div className="bg-white/95 dark:bg-[#161F29]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-md px-3 py-2 flex items-center gap-2">
          <Search className="w-4 h-4 text-[#526273] shrink-0" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => handleSearch(e.target.value)}
            placeholder="Rechercher une adresse (BAN IGN)…"
            className="w-full bg-transparent text-xs outline-none placeholder:text-[#7E8F9F]"
          />
        </div>

        {searchResults.length > 0 && (
          <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-lg overflow-hidden">
            {searchResults.map((res) => (
              <button
                key={res.id}
                type="button"
                onClick={() => {
                  const snapped = snapToSeamlessTile(res.lambertE, res.lambertN, view);
                  setCenterE(snapped.centerE);
                  setCenterN(snapped.centerN);
                  setLocationLabel(res.label);
                  setPan({ x: 0, y: 0 });
                  setSearchQuery(res.label);
                  setSearchResults([]);
                }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-[#F0F6F9] dark:hover:bg-[#1E2A36] border-b last:border-b-0 border-[#EEF2F6] dark:border-[#243140] cursor-pointer"
              >
                <div className="font-medium truncate">{res.label}</div>
                <div className="text-[10px] font-mono-tabular text-[#526273]">
                  E {res.lambertE} · N {res.lambertN}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* TOP-RIGHT WIND ROSE (NE, SE, SO, NO + PLAN) + EXPORT + STUDIO SWITCH */}
      <div className="fixed top-4 right-4 z-30 flex flex-col items-end gap-2">
        <div className="flex items-center gap-2 relative">
          <button
            type="button"
            onClick={onToggleDarkMode}
            className="p-2 bg-white/95 dark:bg-[#161F29]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-lg shadow-md hover:bg-white cursor-pointer"
            title="Mode clair / sombre"
          >
            {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setExportMenuOpen((v) => !v)}
              className="px-3 py-2 bg-[#1D5B79] hover:bg-[#174a63] text-white border border-[#1D5B79] rounded-lg shadow-md text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              title="Exporter une visionneuse statique autonome hors AI Studio"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Exporter (.zip)</span>
            </button>

            {exportMenuOpen && (
              <div className="absolute right-0 mt-2 w-80 bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-xl p-2 space-y-1.5 z-40">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-[#526273] dark:text-[#9AB0C4]">
                  Visionneuse autonome hors AI Studio
                </div>
                <button
                  type="button"
                  onClick={() => triggerStandaloneExport('drive-pack')}
                  className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#F0F6F9] dark:hover:bg-[#1E2A36] cursor-pointer"
                >
                  <div className="text-xs font-semibold text-[#1D5B79] dark:text-[#7AD0F5]">
                    Pack autonome + 4 mosaïques HD (~18 Mo)
                  </div>
                  <div className="text-[11px] text-[#526273] dark:text-[#9AB0C4] leading-snug mt-0.5">
                    Recommandé · Prêt pour Netlify Drop / Vercel, et compatible plug-and-play avec votre dossier <code className="font-mono">tiles/</code> Google Drive pour le zoom 1:1.
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => triggerStandaloneExport('shell-only')}
                  className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#F0F6F9] dark:hover:bg-[#1E2A36] cursor-pointer"
                >
                  <div className="text-xs font-semibold">
                    Visionneuse seule pour Google Drive (~50 Ko)
                  </div>
                  <div className="text-[11px] text-[#526273] dark:text-[#9AB0C4] leading-snug mt-0.5">
                    Instantané · <code className="font-mono">index.html</code> + <code className="font-mono">catalog.json</code> à glisser dans votre dossier Drive téléchargé.
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => triggerStandaloneExport('full-webp')}
                  className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-[#F0F6F9] dark:hover:bg-[#1E2A36] cursor-pointer"
                >
                  <div className="text-xs font-semibold">
                    Archive complète 1:1 WebP (~320 Mo)
                  </div>
                  <div className="text-[11px] text-[#526273] dark:text-[#9AB0C4] leading-snug mt-0.5">
                    Tout-en-un (~2 min) · 4 mosaïques HD + toutes les dalles 1024×1024 réencodées en WebP.
                  </div>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onOpenStudio}
            className="px-3 py-2 bg-white/95 dark:bg-[#161F29]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-lg shadow-md text-xs font-semibold flex items-center gap-1.5 hover:bg-white cursor-pointer"
          >
            <Wrench className="w-3.5 h-3.5 text-[#1D5B79]" />
            <span>Atelier Dalles & DA</span>
          </button>
        </div>

        {exportNotice && (
          <div className="max-w-xs px-3 py-2 rounded-lg bg-[#141C24]/92 text-white text-[11px] shadow-lg border border-white/10 leading-snug">
            {exportNotice}
          </div>
        )}

        <WindRose view={view} onChangeView={setView} viewTileCounts={viewTileCounts} />
      </div>

      {/* COLLAPSIBLE BOTTOM-LEFT DOCK: PUBLISHED TILES + TILT-SHIFT + PROJECT CURTAIN */}
      <div className="fixed bottom-4 left-4 z-30 flex items-end gap-2">
        {dockOpen ? (
          <div className="w-80 bg-white/95 dark:bg-[#161F29]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-lg p-3.5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold truncate">{locationLabel}</div>
                <div className="text-[10px] font-mono-tabular text-[#526273]">
                  E {Math.round(centerE)} · N {Math.round(centerN)} · {tileSourceTag}
                </div>
                {viewTileCounts[view] === 0 && viewTileCounts.SE > 0 && (
                  <button
                    type="button"
                    onClick={() => setView('SE')}
                    className="mt-1 text-[10px] text-[#1D5B79] dark:text-[#7AD0F5] hover:underline cursor-pointer"
                  >
                    Vue {view} en aperçu 3D · Revenir à la mosaïque SE ({viewTileCounts.SE} dalles)
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => setDockOpen(false)}
                className="p-1 text-[#526273] hover:text-[#141C24] cursor-pointer"
                title="Replier le panneau"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
            </div>

            {/* Project Curtain Toggle if available */}
            {projectImageUrl && (
              <div className="space-y-1.5 pt-2 border-t border-[#EEF2F6] dark:border-[#243140]">
                <button
                  type="button"
                  onClick={() => setCompareCurtain((c) => !c)}
                  className={`w-full px-2.5 py-1.5 text-xs font-medium rounded-lg border flex items-center justify-center gap-1.5 cursor-pointer ${
                    compareCurtain
                      ? 'bg-[#1D5B79] text-white border-[#1D5B79]'
                      : 'border-[#D8E0E8] dark:border-[#283544]'
                  }`}
                >
                  <SplitSquareHorizontal className="w-3.5 h-3.5" />
                  <span>Comparer Existant / Projet</span>
                </button>
                {compareCurtain && (
                  <input
                    type="range"
                    min={0.05}
                    max={0.95}
                    step={0.01}
                    value={curtainRatio}
                    onChange={(e) => setCurtainRatio(Number(e.target.value))}
                    className="map-slider w-full"
                  />
                )}
              </div>
            )}

            {/* Optical Tilt-Shift & Seam Check Controls */}
            <div className="space-y-1.5 pt-2 border-t border-[#EEF2F6] dark:border-[#243140]">
              <div className="flex items-center justify-between text-[11px]">
                <span className="flex items-center gap-1 text-[#526273]">
                  <Focus className="w-3 h-3" />
                  <span>Tilt-shift optique</span>
                </span>
                <span className="font-mono-tabular">{Math.round(tiltShiftStrength * 100)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={tiltShiftStrength}
                onChange={(e) => setTiltShiftStrength(Number(e.target.value))}
                className="map-slider w-full"
              />
              <div className="space-y-1 pt-1">
                <label className="flex items-center gap-1.5 text-[11px] text-[#526273] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showCommunes}
                    onChange={(e) => setShowCommunes(e.target.checked)}
                  />
                  <span>Limites communales (trait jaune)</span>
                </label>
              </div>
            </div>

            {/* Published Tiles Quick Jump */}
            <div className="space-y-1.5 pt-2 border-t border-[#EEF2F6] dark:border-[#243140]">
              <div className="text-[11px] font-medium text-[#526273]">
                {publishedTilesList.length > 0
                  ? `Dalles publiées (${publishedTilesList.length})`
                  : 'Témoins Emprise 1 (256 m)'}
              </div>
              <div className="max-h-28 overflow-y-auto space-y-1">
                {(publishedTilesList.length > 0
                  ? publishedTilesList.map((t) => ({
                      key: t.tileId,
                      label: t.label || t.tileId,
                      e: t.centerE,
                      n: t.centerN,
                    }))
                  : SECTOR_PRESETS[0].witnessTiles.map((w) => ({
                      key: w.id,
                      label: w.label,
                      e: w.centerE,
                      n: w.centerN,
                    }))
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => {
                      setCenterE(item.e);
                      setCenterN(item.n);
                      setLocationLabel(item.label);
                      setPan({ x: 0, y: 0 });
                    }}
                    className={`w-full text-left px-2.5 py-1.5 rounded-md text-xs truncate cursor-pointer ${
                      Math.abs(item.e - centerE) < 128 && Math.abs(item.n - centerN) < 128
                        ? 'bg-[#1D5B79] text-white font-medium'
                        : 'hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36]'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setDockOpen(true)}
            className="px-3 py-2 bg-white/95 dark:bg-[#161F29]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-md text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          >
            <ChevronRight className="w-4 h-4" />
            <span>Panneau carte</span>
          </button>
        )}
      </div>

      {/* BOTTOM-RIGHT ZOOM & EXACT METRIC SCALE BAR */}
      <div className="fixed bottom-4 right-4 z-30 flex flex-col items-end gap-2">
        <div className="flex items-center gap-1 bg-white/95 dark:bg-[#161F29]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-lg shadow-md p-1">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.05, Number((z / 1.3).toFixed(4))))}
            className="p-1.5 hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] rounded cursor-pointer"
            title="Dézoomer"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <span className="px-2 text-[11px] font-mono-tabular">{Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(3.5, Number((z * 1.3).toFixed(4))))}
            className="p-1.5 hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] rounded cursor-pointer"
            title="Zoomer"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
          {assembledPublishedTiles.length > 1 && (
            <button
              type="button"
              onClick={handleFitAllPublished}
              className="px-2 py-1 text-[11px] font-medium hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] rounded cursor-pointer flex items-center gap-1"
              title="Voir l’ensemble de toutes les dalles assemblées"
            >
              <Maximize2 className="w-3 h-3" />
              <span>Tout</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setZoom(1);
              setPan({ x: 0, y: 0 });
            }}
            className="p-1.5 hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] rounded cursor-pointer"
            title="Recentrer 100%"
          >
            <Crosshair className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="px-3 py-1.5 rounded-lg bg-[#141C24]/85 text-white text-[10px] font-mono-tabular flex items-center gap-2">
          <Ruler className="w-3 h-3 text-[#7AD0F5]" />
          <span>Dalle 256 m × 256 m · 0,25 m/px · Données IGN BD ORTHO / LiDAR / BD TOPO</span>
        </div>
      </div>
    </div>
  );
}
