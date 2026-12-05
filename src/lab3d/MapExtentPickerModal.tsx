import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Crosshair,
  Grid2x2,
  Layers,
  Minus,
  Plus,
  Search,
  SquareDashedMousePointer,
  X,
} from 'lucide-react';
import { lambert93ToWgs84, wgs84ToLambert93 } from '../shared/lambert93';

/** Canonical 512 m × 512 m reference tile lattice anchored on the validated Lège Bourg witness tile */
export const CANONICAL_TILE_SPAN_M = 512;
export const CANONICAL_ORIGIN_E = 372224;
export const CANONICAL_ORIGIN_N = 6418816;
export const MAX_LIVE_TILES = 100;

export interface CanonicalTile512 {
  id: string;
  ix: number;
  iy: number;
  centerE: number;
  centerN: number;
}

export interface SelectedTileGrid {
  tiles: CanonicalTile512[];
  ixMin: number;
  ixMax: number;
  iyMin: number;
  iyMax: number;
  cols: number;
  rows: number;
  centerE: number;
  centerN: number;
  label?: string;
}

export function lambertToTileIndex(E: number, N: number): { ix: number; iy: number } {
  return {
    ix: Math.round((E - CANONICAL_ORIGIN_E) / CANONICAL_TILE_SPAN_M),
    iy: Math.round((N - CANONICAL_ORIGIN_N) / CANONICAL_TILE_SPAN_M),
  };
}

export function tileIndexToCenter(ix: number, iy: number): { centerE: number; centerN: number } {
  return {
    centerE: CANONICAL_ORIGIN_E + ix * CANONICAL_TILE_SPAN_M,
    centerN: CANONICAL_ORIGIN_N + iy * CANONICAL_TILE_SPAN_M,
  };
}

export function buildTileGridFromBounds(
  ixMin: number,
  ixMax: number,
  iyMin: number,
  iyMax: number,
  label?: string,
): SelectedTileGrid {
  let aX = Math.min(ixMin, ixMax);
  let bX = Math.max(ixMin, ixMax);
  let aY = Math.min(iyMin, iyMax);
  let bY = Math.max(iyMin, iyMax);

  // Enforce max live tile budget gracefully while preserving aspect ratio
  while ((bX - aX + 1) * (bY - aY + 1) > MAX_LIVE_TILES) {
    if (bX - aX >= bY - aY) bX--;
    else bY--;
  }

  const cols = bX - aX + 1;
  const rows = bY - aY + 1;
  const tiles: CanonicalTile512[] = [];
  for (let iy = bY; iy >= aY; iy--) {
    for (let ix = aX; ix <= bX; ix++) {
      const { centerE, centerN } = tileIndexToCenter(ix, iy);
      tiles.push({
        id: `T512_${centerE}_${centerN}`,
        ix,
        iy,
        centerE,
        centerN,
      });
    }
  }

  const midE = CANONICAL_ORIGIN_E + ((aX + bX) * 0.5) * CANONICAL_TILE_SPAN_M;
  const midN = CANONICAL_ORIGIN_N + ((aY + bY) * 0.5) * CANONICAL_TILE_SPAN_M;

  return {
    tiles,
    ixMin: aX,
    ixMax: bX,
    iyMin: aY,
    iyMax: bY,
    cols,
    rows,
    centerE: Math.round(midE),
    centerN: Math.round(midN),
    label,
  };
}

interface MapExtentPickerModalProps {
  initialGrid: SelectedTileGrid;
  onConfirm: (grid: SelectedTileGrid) => void;
  onClose: () => void;
}

interface GeocodeHit {
  id: string;
  label: string;
  city: string;
  postcode: string;
  lon: number;
  lat: number;
  lambertE: number;
  lambertN: number;
}

type BasemapKind = 'plan' | 'ortho';
type CornerId = 'NW' | 'NE' | 'SE' | 'SW';

const MIN_ZOOM = 9;
const MAX_ZOOM = 17.5;
const TILE_SIZE = 256;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lonToWorldX(lon: number, zoom: number): number {
  return ((lon + 180) / 360) * TILE_SIZE * Math.pow(2, zoom);
}

function latToWorldY(lat: number, zoom: number): number {
  const latRad = (clamp(lat, -85.0511, 85.0511) * Math.PI) / 180;
  return (
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) *
    TILE_SIZE *
    Math.pow(2, zoom)
  );
}

function worldXToLon(wx: number, zoom: number): number {
  return (wx / (TILE_SIZE * Math.pow(2, zoom))) * 360 - 180;
}

function worldYToLat(wy: number, zoom: number): number {
  const n = Math.PI - (2 * Math.PI * wy) / (TILE_SIZE * Math.pow(2, zoom));
  return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
}

function ignTileUrl(basemap: BasemapKind, z: number, x: number, y: number): string {
  if (basemap === 'ortho') {
    return (
      'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
      '&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg' +
      `&TILEMATRIXSET=PM&TILEMATRIX=${z}&TILEROW=${y}&TILECOL=${x}`
    );
  }
  return (
    'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
    '&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png' +
    `&TILEMATRIXSET=PM&TILEMATRIX=${z}&TILEROW=${y}&TILECOL=${x}`
  );
}

function formatKmOrM(m: number): string {
  if (m >= 1000) return `${(m / 1000).toFixed(2).replace('.', ',')} km`;
  return `${Math.round(m)} m`;
}

function pickInitialZoom(cols: number, rows: number): number {
  const maxSpan = Math.max(cols, rows) * CANONICAL_TILE_SPAN_M;
  if (maxSpan <= 600) return 14.5;
  if (maxSpan <= 1200) return 13.8;
  if (maxSpan <= 2200) return 13.0;
  if (maxSpan <= 3500) return 12.2;
  if (maxSpan <= 4600) return 11.7;
  return 11.2;
}

export function MapExtentPickerModal({
  initialGrid,
  onConfirm,
  onClose,
}: MapExtentPickerModalProps) {
  const initWgs = lambert93ToWgs84(initialGrid.centerE, initialGrid.centerN);

  const [basemap, setBasemap] = useState<BasemapKind>('plan');
  const [drawMode, setDrawMode] = useState<boolean>(false);
  const [bounds, setBounds] = useState<{ ixMin: number; ixMax: number; iyMin: number; iyMax: number }>({
    ixMin: initialGrid.ixMin,
    ixMax: initialGrid.ixMax,
    iyMin: initialGrid.iyMin,
    iyMax: initialGrid.iyMax,
  });
  const [placeLabel, setPlaceLabel] = useState<string>(initialGrid.label ?? '');

  const [query, setQuery] = useState<string>('');
  const [hits, setHits] = useState<GeocodeHit[]>([]);
  const [searching, setSearching] = useState<boolean>(false);

  const viewRef = useRef<{ lon: number; lat: number; zoom: number }>({
    lon: initWgs.lon,
    lat: initWgs.lat,
    zoom: pickInitialZoom(initialGrid.cols, initialGrid.rows),
  });
  const [zoomReadout, setZoomReadout] = useState<number>(viewRef.current.zoom);
  const [cursorStyle, setCursorStyle] = useState<string>('grab');

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const tileCacheRef = useRef<Map<string, HTMLImageElement | 'loading' | 'error'>>(new Map());

  const grid = useMemo(
    () => buildTileGridFromBounds(bounds.ixMin, bounds.ixMax, bounds.iyMin, bounds.iyMax, placeLabel || undefined),
    [bounds, placeLabel],
  );
  const gridRef = useRef(grid);
  gridRef.current = grid;
  const basemapRef = useRef(basemap);
  basemapRef.current = basemap;
  const drawModeRef = useRef(drawMode);
  drawModeRef.current = drawMode;

  const dragRef = useRef<
    | { kind: 'none' }
    | { kind: 'pan'; startX: number; startY: number; startWx: number; startWy: number; zoom: number }
    | { kind: 'move-box'; startIx: number; startIy: number; orig: { ixMin: number; ixMax: number; iyMin: number; iyMax: number } }
    | { kind: 'resize-corner'; oppIx: number; oppIy: number }
    | { kind: 'draw-new'; anchorIx: number; anchorIy: number }
  >({ kind: 'none' });

  const screenToWgs = useCallback((sx: number, sy: number, width: number, height: number) => {
    const v = viewRef.current;
    const cWx = lonToWorldX(v.lon, v.zoom);
    const cWy = latToWorldY(v.lat, v.zoom);
    return {
      lon: worldXToLon(cWx + (sx - width / 2), v.zoom),
      lat: worldYToLat(cWy + (sy - height / 2), v.zoom),
    };
  }, []);

  const lambertToScreen = useCallback((E: number, N: number, width: number, height: number) => {
    const v = viewRef.current;
    const wgs = lambert93ToWgs84(E, N);
    const cWx = lonToWorldX(v.lon, v.zoom);
    const cWy = latToWorldY(v.lat, v.zoom);
    return {
      x: width / 2 + (lonToWorldX(wgs.lon, v.zoom) - cWx),
      y: height / 2 + (latToWorldY(wgs.lat, v.zoom) - cWy),
    };
  }, []);

  const getSelectionCorners = useCallback(
    (g: SelectedTileGrid, width: number, height: number) => {
      const half = CANONICAL_TILE_SPAN_M * 0.5;
      const minE = CANONICAL_ORIGIN_E + g.ixMin * CANONICAL_TILE_SPAN_M - half;
      const maxE = CANONICAL_ORIGIN_E + g.ixMax * CANONICAL_TILE_SPAN_M + half;
      const minN = CANONICAL_ORIGIN_N + g.iyMin * CANONICAL_TILE_SPAN_M - half;
      const maxN = CANONICAL_ORIGIN_N + g.iyMax * CANONICAL_TILE_SPAN_M + half;

      const defs: Array<{ id: CornerId; E: number; N: number; oppIx: number; oppIy: number }> = [
        { id: 'NW', E: minE, N: maxN, oppIx: g.ixMax, oppIy: g.iyMin },
        { id: 'NE', E: maxE, N: maxN, oppIx: g.ixMin, oppIy: g.iyMin },
        { id: 'SE', E: maxE, N: minN, oppIx: g.ixMin, oppIy: g.iyMax },
        { id: 'SW', E: minE, N: minN, oppIx: g.ixMax, oppIy: g.iyMax },
      ];
      return defs.map((d) => {
        const p = lambertToScreen(d.E, d.N, width, height);
        return { ...d, x: p.x, y: p.y };
      });
    },
    [lambertToScreen],
  );

  const renderMap = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width < 20 || height < 20) return;

    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const bm = basemapRef.current;
    ctx.fillStyle = bm === 'ortho' ? '#1c242b' : '#e6eef2';
    ctx.fillRect(0, 0, width, height);

    // 1. IGN WMTS tiles
    const v = viewRef.current;
    const tileZ = clamp(Math.round(v.zoom), MIN_ZOOM, 18);
    const scale = Math.pow(2, v.zoom - tileZ);
    const tileDrawSize = TILE_SIZE * scale;
    const cWxTile = lonToWorldX(v.lon, tileZ);
    const cWyTile = latToWorldY(v.lat, tileZ);

    const halfW = width / (2 * scale);
    const halfH = height / (2 * scale);
    const maxIdx = Math.pow(2, tileZ) - 1;
    const xMin = clamp(Math.floor((cWxTile - halfW) / TILE_SIZE) - 1, 0, maxIdx);
    const xMax = clamp(Math.floor((cWxTile + halfW) / TILE_SIZE) + 1, 0, maxIdx);
    const yMin = clamp(Math.floor((cWyTile - halfH) / TILE_SIZE) - 1, 0, maxIdx);
    const yMax = clamp(Math.floor((cWyTile + halfH) / TILE_SIZE) + 1, 0, maxIdx);

    const cache = tileCacheRef.current;
    for (let ty = yMin; ty <= yMax; ty++) {
      for (let tx = xMin; tx <= xMax; tx++) {
        const key = `${bm}/${tileZ}/${tx}/${ty}`;
        const dx = width / 2 + (tx * TILE_SIZE - cWxTile) * scale;
        const dy = height / 2 + (ty * TILE_SIZE - cWyTile) * scale;
        const entry = cache.get(key);

        if (entry instanceof HTMLImageElement) {
          ctx.drawImage(entry, dx, dy, tileDrawSize + 0.6, tileDrawSize + 0.6);
        } else {
          if (tileZ > MIN_ZOOM) {
            const pz = tileZ - 1;
            const parent = cache.get(`${bm}/${pz}/${Math.floor(tx / 2)}/${Math.floor(ty / 2)}`);
            if (parent instanceof HTMLImageElement) {
              ctx.drawImage(
                parent,
                (tx % 2) * (TILE_SIZE / 2),
                (ty % 2) * (TILE_SIZE / 2),
                TILE_SIZE / 2,
                TILE_SIZE / 2,
                dx,
                dy,
                tileDrawSize + 0.6,
                tileDrawSize + 0.6,
              );
            }
          }
          if (!entry) {
            cache.set(key, 'loading');
            if (cache.size > 380) {
              const firstKey = cache.keys().next().value;
              if (firstKey) cache.delete(firstKey);
            }
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.onload = () => {
              cache.set(key, img);
              requestAnimationFrame(() => renderMap());
            };
            img.onerror = () => {
              cache.set(key, 'error');
            };
            img.src = ignTileUrl(bm, tileZ, tx, ty);
          }
        }
      }
    }

    // 2. Background canonical 512 m tile lattice lines (visible when zoomed in)
    if (v.zoom >= 11.4) {
      const nwWgs = screenToWgs(0, 0, width, height);
      const seWgs = screenToWgs(width, height, width, height);
      const nwL = wgs84ToLambert93(nwWgs.lon, nwWgs.lat);
      const seL = wgs84ToLambert93(seWgs.lon, seWgs.lat);
      const half = CANONICAL_TILE_SPAN_M * 0.5;
      const ixLo = Math.floor((Math.min(nwL.E, seL.E) - CANONICAL_ORIGIN_E + half) / CANONICAL_TILE_SPAN_M) - 1;
      const ixHi = Math.ceil((Math.max(nwL.E, seL.E) - CANONICAL_ORIGIN_E + half) / CANONICAL_TILE_SPAN_M) + 1;
      const iyLo = Math.floor((Math.min(nwL.N, seL.N) - CANONICAL_ORIGIN_N + half) / CANONICAL_TILE_SPAN_M) - 1;
      const iyHi = Math.ceil((Math.max(nwL.N, seL.N) - CANONICAL_ORIGIN_N + half) / CANONICAL_TILE_SPAN_M) + 1;

      if (ixHi - ixLo <= 50 && iyHi - iyLo <= 50) {
        ctx.save();
        ctx.strokeStyle = bm === 'ortho' ? 'rgba(255, 255, 255, 0.20)' : 'rgba(29, 91, 121, 0.16)';
        ctx.lineWidth = 1;
        const nMinE = CANONICAL_ORIGIN_E + ixLo * CANONICAL_TILE_SPAN_M - half;
        const nMaxE = CANONICAL_ORIGIN_E + ixHi * CANONICAL_TILE_SPAN_M - half;
        const nMinN = CANONICAL_ORIGIN_N + iyLo * CANONICAL_TILE_SPAN_M - half;
        const nMaxN = CANONICAL_ORIGIN_N + iyHi * CANONICAL_TILE_SPAN_M - half;

        ctx.beginPath();
        for (let ix = ixLo; ix <= ixHi; ix++) {
          const eLine = CANONICAL_ORIGIN_E + ix * CANONICAL_TILE_SPAN_M - half;
          const p0 = lambertToScreen(eLine, nMinN, width, height);
          const p1 = lambertToScreen(eLine, nMaxN, width, height);
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
        }
        for (let iy = iyLo; iy <= iyHi; iy++) {
          const nLine = CANONICAL_ORIGIN_N + iy * CANONICAL_TILE_SPAN_M - half;
          const p0 = lambertToScreen(nMinE, nLine, width, height);
          const p1 = lambertToScreen(nMaxE, nLine, width, height);
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
        }
        ctx.stroke();
        ctx.restore();
      }
    }

    // 3. Selected 512 m tile block with dimmed vignette outside & crisp individual tile grid inside
    const g = gridRef.current;
    const corners = getSelectionCorners(g, width, height);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let i = 1; i < corners.length; i++) ctx.lineTo(corners[i].x, corners[i].y);
    ctx.closePath();
    ctx.fillStyle = bm === 'ortho' ? 'rgba(10, 17, 25, 0.44)' : 'rgba(15, 28, 42, 0.24)';
    ctx.fill('evenodd');
    ctx.restore();

    // Draw individual 512 m tiles inside the selected block
    const half = CANONICAL_TILE_SPAN_M * 0.5;
    ctx.save();
    for (let idx = 0; idx < g.tiles.length; idx++) {
      const t = g.tiles[idx];
      const pNW = lambertToScreen(t.centerE - half, t.centerN + half, width, height);
      const pNE = lambertToScreen(t.centerE + half, t.centerN + half, width, height);
      const pSE = lambertToScreen(t.centerE + half, t.centerN - half, width, height);
      const pSW = lambertToScreen(t.centerE - half, t.centerN - half, width, height);

      ctx.beginPath();
      ctx.moveTo(pNW.x, pNW.y);
      ctx.lineTo(pNE.x, pNE.y);
      ctx.lineTo(pSE.x, pSE.y);
      ctx.lineTo(pSW.x, pSW.y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(29, 91, 121, 0.09)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.strokeStyle = 'rgba(15, 98, 132, 0.72)';
      ctx.lineWidth = 0.9;
      ctx.stroke();

      // Subtle tile index label if cell is wide enough on screen
      const cellW = Math.hypot(pNE.x - pNW.x, pNE.y - pNW.y);
      if (cellW >= 42) {
        const cx = (pNW.x + pSE.x) * 0.5;
        const cy = (pNW.y + pSE.y) * 0.5;
        ctx.font = '600 10px ui-monospace, SFMono-Regular, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = bm === 'ortho' ? 'rgba(255,255,255,0.85)' : 'rgba(15, 58, 82, 0.85)';
        ctx.fillText('512m', cx, cy);
      }
    }

    // Outer architectural frame
    ctx.beginPath();
    ctx.moveTo(corners[0].x, corners[0].y);
    for (let i = 1; i < corners.length; i++) ctx.lineTo(corners[i].x, corners[i].y);
    ctx.closePath();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 4.2;
    ctx.stroke();
    ctx.strokeStyle = '#0F6284';
    ctx.lineWidth = 2.4;
    ctx.stroke();

    // 4 Draggable corner handles
    for (const c of corners) {
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#0F6284';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(c.x, c.y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Floating tile summary badge along top edge
    const midTopX = (corners[0].x + corners[1].x) * 0.5;
    const midTopY = (corners[0].y + corners[1].y) * 0.5;
    const badgeText = `${g.cols} × ${g.rows} (${g.tiles.length} ${g.tiles.length > 1 ? 'dalles' : 'dalle'} · ${formatKmOrM(g.cols * CANONICAL_TILE_SPAN_M)} × ${formatKmOrM(g.rows * CANONICAL_TILE_SPAN_M)})`;
    ctx.font = '600 12px ui-sans-serif, system-ui, -apple-system, sans-serif';
    const tw = ctx.measureText(badgeText).width;
    const pillW = tw + 18;
    const pillH = 25;
    const pillX = clamp(midTopX - pillW / 2, 10, width - pillW - 10);
    const pillY = Math.max(12, midTopY - pillH - 10);

    ctx.fillStyle = 'rgba(15, 32, 48, 0.92)';
    ctx.beginPath();
    ctx.roundRect(pillX, pillY, pillW, pillH, 6);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(badgeText, pillX + pillW / 2, pillY + pillH / 2 + 0.5);
    ctx.restore();
  }, [getSelectionCorners, lambertToScreen, screenToWgs]);

  useEffect(() => {
    renderMap();
  }, [grid, basemap, renderMap]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const obs = new ResizeObserver(() => renderMap());
    obs.observe(el);
    return () => obs.disconnect();
  }, [renderMap]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setHits([]);
      return;
    }
    const timer = window.setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(`/api/geo/geocode?q=${encodeURIComponent(q)}`);
        if (res.ok) {
          const data = (await res.json()) as { results?: GeocodeHit[] };
          setHits(data.results ?? []);
        }
      } catch {
        setHits([]);
      } finally {
        setSearching(false);
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [query]);

  const pointInQuad = (px: number, py: number, pts: Array<{ x: number; y: number }>) => {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x;
      const yi = pts[i].y;
      const xj = pts[j].x;
      const yj = pts[j].y;
      const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.setPointerCapture(e.pointerId);
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    const pointerTile = () => {
      const wgs = screenToWgs(sx, sy, rect.width, rect.height);
      const l93 = wgs84ToLambert93(wgs.lon, wgs.lat);
      return lambertToTileIndex(l93.E, l93.N);
    };

    if (drawModeRef.current || e.shiftKey) {
      const t = pointerTile();
      dragRef.current = { kind: 'draw-new', anchorIx: t.ix, anchorIy: t.iy };
      setBounds({ ixMin: t.ix, ixMax: t.ix, iyMin: t.iy, iyMax: t.iy });
      setCursorStyle('crosshair');
      return;
    }

    const g = gridRef.current;
    const corners = getSelectionCorners(g, rect.width, rect.height);
    for (const c of corners) {
      if (Math.hypot(sx - c.x, sy - c.y) <= 14) {
        dragRef.current = { kind: 'resize-corner', oppIx: c.oppIx, oppIy: c.oppIy };
        setCursorStyle(c.id === 'NW' || c.id === 'SE' ? 'nwse-resize' : 'nesw-resize');
        return;
      }
    }

    if (pointInQuad(sx, sy, corners)) {
      const t = pointerTile();
      dragRef.current = {
        kind: 'move-box',
        startIx: t.ix,
        startIy: t.iy,
        orig: { ixMin: g.ixMin, ixMax: g.ixMax, iyMin: g.iyMin, iyMax: g.iyMax },
      };
      setCursorStyle('move');
      return;
    }

    const v = viewRef.current;
    dragRef.current = {
      kind: 'pan',
      startX: sx,
      startY: sy,
      startWx: lonToWorldX(v.lon, v.zoom),
      startWy: latToWorldY(v.lat, v.zoom),
      zoom: v.zoom,
    };
    setCursorStyle('grabbing');
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const drag = dragRef.current;

    if (drag.kind === 'none') {
      if (drawModeRef.current || e.shiftKey) {
        setCursorStyle('crosshair');
        return;
      }
      const corners = getSelectionCorners(gridRef.current, rect.width, rect.height);
      for (const c of corners) {
        if (Math.hypot(sx - c.x, sy - c.y) <= 14) {
          setCursorStyle(c.id === 'NW' || c.id === 'SE' ? 'nwse-resize' : 'nesw-resize');
          return;
        }
      }
      setCursorStyle(pointInQuad(sx, sy, corners) ? 'move' : 'grab');
      return;
    }

    if (drag.kind === 'pan') {
      const newWx = drag.startWx - (sx - drag.startX);
      const newWy = drag.startWy - (sy - drag.startY);
      viewRef.current = {
        lon: clamp(worldXToLon(newWx, drag.zoom), -6.5, 10.5),
        lat: clamp(worldYToLat(newWy, drag.zoom), 41.0, 51.5),
        zoom: drag.zoom,
      };
      renderMap();
      return;
    }

    const wgs = screenToWgs(sx, sy, rect.width, rect.height);
    const l93 = wgs84ToLambert93(wgs.lon, wgs.lat);
    const t = lambertToTileIndex(l93.E, l93.N);

    if (drag.kind === 'move-box') {
      const dx = t.ix - drag.startIx;
      const dy = t.iy - drag.startIy;
      setBounds({
        ixMin: drag.orig.ixMin + dx,
        ixMax: drag.orig.ixMax + dx,
        iyMin: drag.orig.iyMin + dy,
        iyMax: drag.orig.iyMax + dy,
      });
      return;
    }

    if (drag.kind === 'resize-corner') {
      const next = buildTileGridFromBounds(drag.oppIx, t.ix, drag.oppIy, t.iy);
      setBounds({ ixMin: next.ixMin, ixMax: next.ixMax, iyMin: next.iyMin, iyMax: next.iyMax });
      return;
    }

    if (drag.kind === 'draw-new') {
      const next = buildTileGridFromBounds(drag.anchorIx, t.ix, drag.anchorIy, t.iy);
      setBounds({ ixMin: next.ixMin, ixMax: next.ixMax, iyMin: next.iyMin, iyMax: next.iyMax });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (canvas && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    if (dragRef.current.kind === 'draw-new') setDrawMode(false);
    dragRef.current = { kind: 'none' };
    setCursorStyle(drawModeRef.current ? 'crosshair' : 'grab');
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;

    const before = screenToWgs(sx, sy, rect.width, rect.height);
    const nextZoom = clamp(viewRef.current.zoom - Math.sign(e.deltaY) * 0.45, MIN_ZOOM, MAX_ZOOM);
    const nextCenterWx = lonToWorldX(before.lon, nextZoom) - (sx - rect.width / 2);
    const nextCenterWy = latToWorldY(before.lat, nextZoom) - (sy - rect.height / 2);

    viewRef.current = {
      lon: clamp(worldXToLon(nextCenterWx, nextZoom), -6.5, 10.5),
      lat: clamp(worldYToLat(nextCenterWy, nextZoom), 41.0, 51.5),
      zoom: nextZoom,
    };
    setZoomReadout(nextZoom);
    renderMap();
  };

  const stepZoom = (delta: number) => {
    const nextZoom = clamp(viewRef.current.zoom + delta, MIN_ZOOM, MAX_ZOOM);
    viewRef.current = { ...viewRef.current, zoom: nextZoom };
    setZoomReadout(nextZoom);
    renderMap();
  };

  const handleRecenter = () => {
    const wgs = lambert93ToWgs84(grid.centerE, grid.centerN);
    const z = pickInitialZoom(grid.cols, grid.rows);
    viewRef.current = { lon: wgs.lon, lat: wgs.lat, zoom: z };
    setZoomReadout(z);
    renderMap();
  };

  const applyQuickGridSize = (side: number) => {
    const cx = Math.round((bounds.ixMin + bounds.ixMax) * 0.5);
    const cy = Math.round((bounds.iyMin + bounds.iyMax) * 0.5);
    const loOff = Math.floor((side - 1) / 2);
    const hiOff = side - 1 - loOff;
    setBounds({
      ixMin: cx - loOff,
      ixMax: cx + hiOff,
      iyMin: cy - loOff,
      iyMax: cy + hiOff,
    });
  };

  const handleSelectHit = (hit: GeocodeHit) => {
    setHits([]);
    setQuery(hit.label);
    setPlaceLabel(hit.city || hit.label.split(',')[0]);
    const t = lambertToTileIndex(hit.lambertE, hit.lambertN);
    const halfCols = Math.floor((grid.cols - 1) / 2);
    const halfRows = Math.floor((grid.rows - 1) / 2);
    setBounds({
      ixMin: t.ix - halfCols,
      ixMax: t.ix + (grid.cols - 1 - halfCols),
      iyMin: t.iy - halfRows,
      iyMax: t.iy + (grid.rows - 1 - halfRows),
    });
    const z = pickInitialZoom(grid.cols, grid.rows);
    viewRef.current = { lon: hit.lon, lat: hit.lat, zoom: z };
    setZoomReadout(z);
    renderMap();
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#0B141D]/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5">
      <div className="w-full max-w-[1060px] h-[min(86vh,760px)] bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* TOP HEADER & SEARCH */}
        <div className="px-4 py-3 border-b border-[#E2E8F0] dark:border-[#243140] flex flex-wrap items-center justify-between gap-2.5 bg-white dark:bg-[#141C24]">
          <div className="flex items-center gap-2 min-w-0">
            <Grid2x2 className="w-4 h-4 text-[#1D5B79] shrink-0" />
            <h2 className="text-sm font-semibold text-[#141C24] dark:text-[#ECF2F8] whitespace-nowrap">
              Sélection par dalles 512 m · Qualité témoin 1:1
            </h2>
          </div>

          <div className="flex items-center gap-2 flex-1 sm:flex-initial justify-end">
            <div className="relative w-full sm:w-[290px]">
              <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Bordeaux, Lacanau, Andernos, Arcachon…"
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg bg-[#F1F5F9] dark:bg-[#1E2A36] text-[#141C24] dark:text-[#ECF2F8] placeholder:text-[#64748B] border border-transparent focus:border-[#1D5B79] focus:outline-none"
              />
              {(hits.length > 0 || searching) && (
                <div className="absolute left-0 right-0 top-full mt-1 bg-white dark:bg-[#16202A] border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-xl overflow-hidden z-30">
                  {searching && hits.length === 0 ? (
                    <div className="px-3 py-2 text-xs text-[#64748B]">Recherche…</div>
                  ) : (
                    hits.map((h) => (
                      <button
                        key={h.id}
                        type="button"
                        onClick={() => handleSelectHit(h)}
                        className="w-full text-left px-3 py-2 text-xs text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] border-b last:border-b-0 border-[#F1F5F9] dark:border-[#243140] cursor-pointer"
                      >
                        <div className="font-medium truncate">{h.label}</div>
                        {(h.postcode || h.city) && (
                          <div className="text-[11px] text-[#64748B] truncate">
                            {h.postcode} {h.city}
                          </div>
                        )}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Fermer"
              className="p-1.5 rounded-lg text-[#526273] hover:text-[#141C24] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* INTERACTIVE IGN MAP VIEWPORT */}
        <div ref={containerRef} className="relative flex-1 min-h-0 overflow-hidden bg-[#dae9f2]">
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onWheel={handleWheel}
            style={{ cursor: cursorStyle }}
            className="w-full h-full block touch-none"
          />

          <div className="absolute top-3 left-3 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDrawMode((v) => !v)}
              title="Tracer directement un bloc de dalles 512 m sur la carte (ou Maj + glisser)"
              className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg shadow-sm border cursor-pointer transition-colors ${
                drawMode
                  ? 'bg-[#1D5B79] text-white border-[#1D5B79]'
                  : 'bg-white/95 dark:bg-[#141C24]/95 text-[#141C24] dark:text-[#ECF2F8] border-[#D8E0E8] dark:border-[#283544] hover:bg-white'
              }`}
            >
              <SquareDashedMousePointer className="w-3.5 h-3.5" />
              <span>{drawMode ? 'Tracez les dalles…' : 'Tracer une zone'}</span>
            </button>

            <button
              type="button"
              onClick={() => setBasemap((b) => (b === 'plan' ? 'ortho' : 'plan'))}
              title="Basculer entre Plan IGN v2 et Photo aérienne BD ORTHO®"
              className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg shadow-sm bg-white/95 dark:bg-[#141C24]/95 text-[#141C24] dark:text-[#ECF2F8] border border-[#D8E0E8] dark:border-[#283544] hover:bg-white cursor-pointer"
            >
              <Layers className="w-3.5 h-3.5 text-[#1D5B79]" />
              <span>{basemap === 'plan' ? 'Photo aérienne' : 'Plan IGN'}</span>
            </button>

            <div className="flex items-center gap-0.5 bg-white/95 dark:bg-[#141C24]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-lg p-0.5 shadow-sm">
              {[1, 2, 4, 6, 8, 10].map((side) => (
                <button
                  key={side}
                  type="button"
                  onClick={() => applyQuickGridSize(side)}
                  title={`${side}×${side} dalles (${formatKmOrM(side * CANONICAL_TILE_SPAN_M)} de côté)`}
                  className={`px-2 py-1 text-[11px] font-semibold rounded-md cursor-pointer ${
                    grid.cols === side && grid.rows === side
                      ? 'bg-[#1D5B79] text-white'
                      : 'text-[#475569] dark:text-[#CBD5E1] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36]'
                  }`}
                >
                  {side}×{side}
                </button>
              ))}
            </div>
          </div>

          <div className="absolute top-3 right-3 flex flex-col bg-white/95 dark:bg-[#141C24]/95 border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-sm overflow-hidden">
            <button
              type="button"
              onClick={() => stepZoom(1)}
              title="Zoomer"
              className="p-2 text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] border-b border-[#E2E8F0] dark:border-[#243140] cursor-pointer"
            >
              <Plus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => stepZoom(-1)}
              title="Dézoomer"
              className="p-2 text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] border-b border-[#E2E8F0] dark:border-[#243140] cursor-pointer"
            >
              <Minus className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleRecenter}
              title="Recentrer sur la sélection"
              className="p-2 text-[#1D5B79] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] cursor-pointer"
            >
              <Crosshair className="w-4 h-4" />
            </button>
          </div>

          <div className="absolute bottom-2 right-3 text-[10px] px-2 py-0.5 rounded bg-white/85 dark:bg-[#141C24]/85 text-[#475569] dark:text-[#94A3B8] pointer-events-none">
            © IGN Géoplateforme · Grille canonique 512 m · Zoom {zoomReadout.toFixed(1)}
          </div>
        </div>

        {/* FOOTER */}
        <div className="px-4 py-3 border-t border-[#E2E8F0] dark:border-[#243140] bg-white dark:bg-[#141C24] flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <div className="font-mono font-semibold text-[#141C24] dark:text-[#ECF2F8] tabular-nums">
              {grid.cols} × {grid.rows} = {grid.tiles.length}{' '}
              {grid.tiles.length > 1 ? 'dalles' : 'dalle'} de 512 m
              <span className="text-[#64748B] font-normal ml-1.5">
                ({formatKmOrM(grid.cols * CANONICAL_TILE_SPAN_M)} × {formatKmOrM(grid.rows * CANONICAL_TILE_SPAN_M)})
              </span>
            </div>
            <span className="hidden md:inline text-[11px] text-[#526273] dark:text-[#94A3B8]">
              Qualité témoin 512 m par dalle · streaming progressif du centre vers les bords (jusqu’à {MAX_LIVE_TILES} dalles / 5,1 km)
            </span>
          </div>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs font-medium text-[#526273] hover:text-[#141C24] hover:bg-[#EDF2F7] rounded-lg cursor-pointer"
            >
              Annuler
            </button>
            <button
              type="button"
              onClick={() => onConfirm(grid)}
              className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] rounded-lg shadow-xs cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
              <span>
                Assembler {grid.tiles.length} {grid.tiles.length > 1 ? 'dalles' : 'dalle'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
