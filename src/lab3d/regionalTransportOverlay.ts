/**
 * High-FPS Retina Canvas2D vector overlay for Gironde regional roads & railways.
 * Synchronized 1:1 with the WebGL2 isometric / plan camera (0 px drift across SE/NE/SO/NO/PLAN),
 * using a sober editorial palette (muted terracotta motorways, sandstone trunks, parchment primaries,
 * and classic slate-charcoal dashed architectural rail lines) that fades out gracefully at LOD 2/3.
 */
import type { MapOrientation } from '../shared/types';
import { CANONICAL_HD_SPAN_M } from './tileDataSource';

export type RegionalWayKind = 'motorway' | 'trunk' | 'primary' | 'secondary' | 'rail';

export interface GirondeRoadsPack {
  version: number;
  generatedAt: string;
  originE: number;
  originN: number;
  bounds: { eMin: number; eMax: number; nMin: number; nMax: number };
  layers: Record<RegionalWayKind, number[][]>;
}

const ORIENT_AZ_RAD: Record<MapOrientation, number> = {
  SE: (45 * Math.PI) / 180,
  NE: (135 * Math.PI) / 180,
  SO: (-45 * Math.PI) / 180,
  NO: (-135 * Math.PI) / 180,
  PLAN: 0,
};

let cachedRoadsPromise: Promise<GirondeRoadsPack | null> | null = null;

export function loadGirondeRoadsPack(): Promise<GirondeRoadsPack | null> {
  if (!cachedRoadsPromise) {
    const base = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
    cachedRoadsPromise = fetch(`${base}data/gironde-roads.json`, { cache: 'force-cache' })
      .then((r) => (r.ok ? (r.json() as Promise<GirondeRoadsPack>) : null))
      .catch(() => null);
  }
  return cachedRoadsPromise;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export interface DrawRegionalTransportParams {
  canvas: HTMLCanvasElement;
  pack: GirondeRoadsPack | null;
  enabled: boolean;
  orientation: MapOrientation;
  zoom: number;
  panX: number;
  panY: number;
  viewportW: number;
  viewportH: number;
  /** 0 = full day, 1 = full night */
  nightFactor: number;
}

export function drawRegionalTransportOverlay(params: DrawRegionalTransportParams): void {
  const { canvas, pack, enabled, orientation, zoom, panX, panY, viewportW, viewportH, nightFactor } = params;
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

  // Fade out smoothly as LOD 2 / LOD 3 3D streets & bridges take over (zero clutter in close-ups!)
  const fadeOut = 1 - smoothstep(0.19, 0.42, zoom);
  if (!enabled || !pack || fadeOut <= 0.01) return;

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

  // Affine projection coefficients: (dE, dN) -> CSS pixel (sx, sy)
  const ax = rx * scalePerM * kx;
  const bx = -rz * scalePerM * kx;
  const cx = 0.5 * vw - panX * kx;

  const ay = -fx * sinIso * scalePerM * ky;
  const by = fz * sinIso * scalePerM * ky;
  const cy = 0.5 * vh + panY * ky;

  // Subtle thickness growth from LOD 0 (z ~ 0.011) to LOD 1 (z ~ 0.14)
  const zT = smoothstep(0.010, 0.15, zoom);
  const secAlpha = smoothstep(0.022, 0.070, zoom);
  const dayFactor = 1 - Math.max(0, Math.min(1, nightFactor));
  const nightDim = 0.58 + 0.42 * dayFactor;
  const masterAlpha = fadeOut * nightDim;

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const pad = 40;
  const traceLayer = (lines: number[][]) => {
    ctx.beginPath();
    for (let li = 0; li < lines.length; li++) {
      const flat = lines[li];
      const n = flat.length;
      if (n < 4) continue;
      // Fast screen-space bounding check to skip completely off-screen polylines at LOD 1
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < n; i += 2) {
        const sx = ax * flat[i] + bx * flat[i + 1] + cx;
        const sy = ay * flat[i] + by * flat[i + 1] + cy;
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
      }
      if (maxX < -pad || minX > vw + pad || maxY < -pad || minY > vh + pad) continue;

      const x0 = ax * flat[0] + bx * flat[1] + cx;
      const y0 = ay * flat[0] + by * flat[1] + cy;
      ctx.moveTo(x0, y0);
      for (let i = 2; i < n; i += 2) {
        ctx.lineTo(ax * flat[i] + bx * flat[i + 1] + cx, ay * flat[i] + by * flat[i + 1] + cy);
      }
    }
  };

  // 1. Secondary departmental roads (discreet parchment hairlines, fade in softly past overview zoom)
  if (secAlpha > 0.02 && pack.layers.secondary.length > 0) {
    traceLayer(pack.layers.secondary);
    ctx.globalAlpha = masterAlpha * secAlpha;
    ctx.strokeStyle = 'rgba(34, 30, 26, 0.24)';
    ctx.lineWidth = 1.45 + zT * 0.55;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(242, 236, 224, 0.54)';
    ctx.lineWidth = 0.78 + zT * 0.34;
    ctx.stroke();
  }

  // 2. Primary departmental & national axes (D106, D1215, D1010, D113, D936...) — refined parchment-ivory
  if (pack.layers.primary.length > 0) {
    traceLayer(pack.layers.primary);
    ctx.globalAlpha = masterAlpha;
    ctx.strokeStyle = 'rgba(38, 33, 28, 0.34)';
    ctx.lineWidth = 1.65 + zT * 0.80;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(244, 237, 222, 0.72)';
    ctx.lineWidth = 0.90 + zT * 0.52;
    ctx.stroke();
  }

  // 3. Railways (SNCF LGV, Arcachon, Médoc/Le Verdon, Libourne, Langon, Ceinture)
  // Classic sober architectural rail motif: delicate ivory halo + slate-charcoal track + crisp parchment dashes
  if (pack.layers.rail.length > 0) {
    traceLayer(pack.layers.rail);
    ctx.globalAlpha = masterAlpha * 0.94;
    ctx.setLineDash([]);
    ctx.strokeStyle = 'rgba(246, 242, 234, 0.40)';
    ctx.lineWidth = 2.45 + zT * 0.85;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(42, 50, 60, 0.88)';
    ctx.lineWidth = 1.35 + zT * 0.50;
    ctx.stroke();

    const dashLen = 4.2 + zT * 2.2;
    ctx.setLineDash([dashLen, dashLen]);
    ctx.strokeStyle = 'rgba(246, 243, 236, 0.90)';
    ctx.lineWidth = 0.82 + zT * 0.30;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 4. Trunk expressways (N215, N89, N230...) — sober warm sandstone-ochre (never neon yellow)
  if (pack.layers.trunk.length > 0) {
    traceLayer(pack.layers.trunk);
    ctx.globalAlpha = masterAlpha;
    ctx.strokeStyle = 'rgba(42, 34, 28, 0.44)';
    ctx.lineWidth = 2.25 + zT * 0.95;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(218, 190, 134, 0.84)';
    ctx.lineWidth = 1.25 + zT * 0.65;
    ctx.stroke();
  }

  // 5. Motorways & Bordeaux Rocade (A630, A10, A62, A63, A660) — muted architectural terracotta + fine ivory median
  if (pack.layers.motorway.length > 0) {
    traceLayer(pack.layers.motorway);
    ctx.globalAlpha = masterAlpha;
    ctx.strokeStyle = 'rgba(38, 29, 24, 0.54)';
    ctx.lineWidth = 2.85 + zT * 1.15;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(198, 126, 84, 0.88)';
    ctx.lineWidth = 1.75 + zT * 0.80;
    ctx.stroke();

    ctx.strokeStyle = 'rgba(250, 244, 234, 0.52)';
    ctx.lineWidth = 0.52 + zT * 0.24;
    ctx.stroke();
  }

  ctx.restore();
}
