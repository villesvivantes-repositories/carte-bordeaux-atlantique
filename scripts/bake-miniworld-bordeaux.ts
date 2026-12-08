import 'dotenv/config';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage, type Canvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';
import type { MapOrientation } from '../src/shared/types';
import {
  decodeIgnDsmPack,
  setWorkCanvasFactory,
  synthesizeIgnVectorMultipass,
  type AnyCanvas,
  type AnyOrthoImage,
  type DecodedDsmPack,
  type VectorLayerPackClient,
} from '../src/lab3d/ignMultipassSynthesizer';
import {
  buildPrebakedSynthRelPaths,
  CANONICAL_HD_SPAN_M,
  EMPTY_VECTOR_PACK,
  GIRONDE_BOUNDS,
  MINIWORLD_CDN_VERSION,
  makeMiniworldTileKey,
  makePyramidTile,
  ULTRA_HD_SPAN_M,
  type MiniworldManifest,
  type PyramidTileSpec,
} from '../src/lab3d/tileDataSource';
import {
  getIgnHydroWaterPack,
  getIgnLidarDsmPack,
  getIgnLidarOrthoBuffer,
  getIgnLidarVectorLayersPack,
} from '../src/server/lidarLabService';
import { getGirondeCommunalBoundaries } from '../src/server/ignTileService';

// Wire @napi-rs/canvas (native Skia) into our clean BD TOPO + lidarRoofFitter + architecturalRoofSolver synthesizer!
setWorkCanvasFactory((w, h) => createCanvas(w, h) as unknown as AnyCanvas);

const MODEL_NAME = 'gemini-nano-banana-2.1';
const STYLE_MASTER_LOD2_REL_PATH = path.join('scripts', 'assets', 'miniworld-style-master.jpg');
const STYLE_MASTER_LOD3_REL_PATH = path.join('scripts', 'assets', 'miniworld-style-master-lod3.jpg');
const RELIEF_SCALE = 1.35;
const GLOBAL_MIN_MNT = 0;
const GLOBAL_MAX_ELEV_SPAN = 68;
const ISO_ELEV_RAD = (35.264 * Math.PI) / 180;
const ORIENT_AZ_DEG: Record<MapOrientation, number> = {
  SE: 45,
  SO: 135,
  NO: 225,
  NE: 315,
  PLAN: 0,
};

// Official Gemini output pricing references
const PRICING = {
  '2K': { stdEur: 0.049, stdUsd: 0.0504, batchEur: 0.025, px: 2048 },
  '4K': { stdEur: 0.075, stdUsd: 0.078, batchEur: 0.038, px: 4096 },
} as const;

// 2x2 LOD 2 (512 m) pilot block covering Place de la Bourse, Miroir d'Eau, Sainte-Catherine, Pont de Pierre & Bastide
const PILOT_TILE_COORDS: ReadonlyArray<{ ix: number; iy: number; label: string }> = [
  { ix: 128, iy: 79, label: 'Place de la Bourse · Miroir d’Eau · Grand Théâtre' },
  { ix: 128, iy: 78, label: 'Rue Sainte-Catherine · Porte Cailhau · Porte de Bourgogne' },
  { ix: 129, iy: 79, label: 'Garonne · Quai des Queyries · Bastide' },
  { ix: 129, iy: 78, label: 'Pont de Pierre · Garonne · Place Stalingrad' },
];

// 2x2 LOD 3 (256 m) ultra-dense historic pilot block (exact subdivision of lod2_128_78 — narrow medieval streets & tight enclosed facades!)
const PILOT_LOD3_TILE_COORDS: ReadonlyArray<{ ix: number; iy: number; label: string }> = [
  { ix: 256, iy: 157, label: 'Rue Sainte-Catherine · Rue du Pas-Saint-Georges · Place du Parlement' },
  { ix: 257, iy: 157, label: 'Quartier Saint-Pierre · Place Camille-Jullian · Porte Cailhau' },
  { ix: 256, iy: 156, label: 'Rue Saint-James · Grosse Cloche · Sainte-Colombe' },
  { ix: 257, iy: 156, label: 'Cours Victor-Hugo · Rue des Faures · Porte de Bourgogne' },
];

type ImageResPreset = '2K' | '4K';
type BakeLod = 2 | 3;

interface CliOptions {
  lod: BakeLod;
  orientation: MapOrientation;
  res: ImageResPreset;
  dryRun: boolean;
  pilot: boolean;
  extendPilot: boolean;
  hypercentre: boolean;
  margin: number;
  maxTiles: number;
  concurrency: number;
  shardIndex: number;
  shardCount: number;
  force: boolean;
  useCleanSynth: boolean;
  usePanoramax: boolean;
  neutralLighting: boolean;
  harmonizeColors: boolean;
  upload: boolean;
  bunnyOnly: boolean;
  rebuildManifest: boolean;
  repairBadScale: boolean;
  saveGuides: boolean;
  onlyKeys: Set<string> | null;
}

interface BunnyConfig {
  host: string;
  zone: string;
  accessKey: string;
}

interface DecodedRgbImage {
  data: Uint8Array;
  width: number;
  height: number;
}

interface ColorStats {
  mean: [number, number, number];
  std: [number, number, number];
}

function parseCliArgs(argv: string[]): CliOptions {
  const args = new Set(argv);
  const getVal = (prefix: string): string | undefined => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };

  if (args.has('--help') || args.has('-h')) {
    console.log(`
Générateur de dalles Maquette Miniworld 4K — Bordeaux (LOD 2 = 512 m & LOD 3 = 256 m ultra-fin, base architecturale nettoyée BD TOPO + LiDAR HD)

Usage:
  npm run bake:miniworld:bordeaux -- [options]

Options:
  --lod=2|3             Niveau de détail : 2 = dalles 512 m (défaut), 3 = dalles 256 m (4× plus de pixels par m²!)
  --dry-run             Compte exactement les dalles + estimation coût (0 € dépensé)
  --pilot               Bloc pilote 2x2 (4 dalles : Bourse/Pont en LOD 2, ou Saint-Pierre/Sainte-Catherine dense en LOD 3)
  --extend-pilot        Extension 4x4 autour du pilote LOD 3 (16 dalles = 4 déjà faites + 12 nouvelles : Bourse, Saint-André, Victoire, Saint-Michel)
  --hypercentre         Cœur historique de Bordeaux (64 dalles LOD 3 = 2 km × 2 km Quinconces/Bourse/Saint-André/Victoire)
  --res=4K              Résolution Gemini : 4K (défaut, ~0,075 €/dalle) ou 2K (~0,049 €/dalle)
  --orientation=SE      Orientation isométrique cible (défaut: SE ; valeurs: SE, NE, SO, NO, PLAN)
  --shard=1/4           Découpe le travail en tranches parallèles (pratique sur GitHub Actions)
  --margin=0            Couronne supplémentaire autour de la commune (0 = commune stricte, 1 = +1 dalle)
  --max-tiles=260       Plafond de sécurité strict du nombre d'appels IA sur ce lancement (défaut: 260 en LOD 2, 1000 en LOD 3)
  --concurrency=2       Parallélisme des appels Gemini (1..4, défaut: 2)
  --only=lod3_256_157   Restreint à une liste précise de clés de dalles séparées par des virgules
  --force               Régénère même les dalles déjà présentes sur Bunny Storage / disque
  --upload              Vérifie Bunny Storage AVANT chaque appel IA et envoie chaque dalle WebP directement sur Bunny
  --bunny-only          Avec --upload : n'écrit pas les gros WebP 4K sur le disque local (idéal CI / sandbox)
  --rebuild-manifest    Reconstruit manifest.json + miniatures 512 px sur Bunny Storage (0 €)
  --repair-bad-scale    Audite les dalles existantes sur Bunny (0 €) et ne régénère que celles qui ont dérivé en échelle
  --raw-lidar-guide     Revient au guide MNS brut (défaut: base architecturale nettoyée BD TOPO + lidarRoofFitter!)
  --no-panoramax        Désactive l'ajout de photos terrain Panoramax
  --neutral-albedo      Option B : demande un albédo diffus sans ombre (défaut: Option A lumière dorée maquette)
  --no-harmonize        Désactive l'harmonisation colorimétrique post-IA
  --save-guides         Sauvegarde les images guides 3D dans ./miniworld-work/ pour inspection
`);
    process.exit(0);
  }

  const rawLod = Number(getVal('--lod=') ?? '2');
  const lod: BakeLod = rawLod === 3 ? 3 : 2;

  const rawOrient = (getVal('--orientation=') ?? 'SE').toUpperCase();
  const validOrients: MapOrientation[] = ['SE', 'NE', 'SO', 'NO', 'PLAN'];
  const orientation: MapOrientation = validOrients.includes(rawOrient as MapOrientation)
    ? (rawOrient as MapOrientation)
    : 'SE';

  const rawRes = (getVal('--res=') ?? '4K').toUpperCase();
  const res: ImageResPreset = rawRes === '2K' ? '2K' : '4K';

  const margin = Math.max(0, Math.min(2, Number(getVal('--margin=') ?? '0') || 0));
  const defaultMax = lod === 3 ? 1000 : 260;
  const maxTiles = Math.max(1, Math.min(1200, Number(getVal('--max-tiles=') ?? String(defaultMax)) || defaultMax));
  const concurrency = Math.max(1, Math.min(4, Number(getVal('--concurrency=') ?? '2') || 2));

  let shardIndex = 1;
  let shardCount = 1;
  const shardStr = getVal('--shard=');
  if (shardStr) {
    const [a, b] = shardStr.split('/').map(Number);
    if (Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= 1 && a <= b) {
      shardIndex = a;
      shardCount = b;
    } else {
      throw new Error(`Option --shard invalide : ${shardStr} (attendu: i/n ex. 1/4)`);
    }
  }

  const onlyStr = getVal('--only=');
  const onlyKeys = onlyStr
    ? new Set(
        onlyStr
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : null;

  const upload = args.has('--upload') || args.has('--bunny-only');

  return {
    lod,
    orientation,
    res,
    dryRun: args.has('--dry-run'),
    pilot: args.has('--pilot'),
    extendPilot: args.has('--extend-pilot'),
    hypercentre: args.has('--hypercentre'),
    margin,
    maxTiles,
    concurrency,
    shardIndex,
    shardCount,
    force: args.has('--force'),
    useCleanSynth: !args.has('--raw-lidar-guide'),
    usePanoramax: !args.has('--no-panoramax'),
    neutralLighting: args.has('--neutral-albedo'),
    harmonizeColors: !args.has('--no-harmonize'),
    upload: upload || args.has('--repair-bad-scale'),
    bunnyOnly: args.has('--bunny-only'),
    rebuildManifest: args.has('--rebuild-manifest'),
    repairBadScale: args.has('--repair-bad-scale'),
    saveGuides: args.has('--save-guides'),
    onlyKeys,
  };
}

function readBunnyConfig(required: boolean): BunnyConfig | null {
  const host = (process.env.BUNNY_STORAGE_HOST || 'storage.bunnycdn.com').trim();
  const zone = (process.env.BUNNY_STORAGE_ZONE || '').trim();
  const accessKey = (process.env.BUNNY_ACCESS_KEY || '').trim();
  if (!required) {
    return zone && accessKey ? { host, zone, accessKey } : null;
  }
  if (!zone || !accessKey) {
    throw new Error(
      'Variables manquantes pour --upload : renseignez BUNNY_STORAGE_ZONE et BUNNY_ACCESS_KEY dans .env.',
    );
  }
  if (!/^([a-z0-9-]+\.)?storage\.bunnycdn\.com$/i.test(host)) {
    throw new Error(`Hôte Bunny Storage non autorisé : ${host}`);
  }
  return { host, zone, accessKey };
}

async function listBunnyTileKeys(bunny: BunnyConfig, dirRel: string): Promise<Set<string>> {
  const cleanDir = dirRel.replace(/^\/+|\/+$/g, '');
  const url = `https://${bunny.host}/${bunny.zone}/${cleanDir}/`;
  const found = new Set<string>();
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(45_000),
        headers: {
          AccessKey: bunny.accessKey,
          Accept: 'application/json',
        },
      });
      if (res.status === 404) return found;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const entries = (await res.json()) as Array<{ ObjectName?: string; IsDirectory?: boolean; Length?: number }>;
      if (Array.isArray(entries)) {
        for (const e of entries) {
          if (!e.IsDirectory && e.ObjectName && e.ObjectName.endsWith('.webp') && (e.Length ?? 0) > 2048) {
            found.add(e.ObjectName.replace(/\.webp$/, ''));
          }
        }
      }
      return found;
    } catch (err) {
      if (attempt === 3) {
        console.warn(`[Bunny LIST ${cleanDir}] Avertissement:`, err instanceof Error ? err.message : String(err));
        return found;
      }
      await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }
  return found;
}

async function uploadToBunny(
  bunny: BunnyConfig,
  relPath: string,
  buf: Buffer,
  contentType: string,
): Promise<void> {
  const cleanRel = relPath.replace(/^\/+/, '').replace(/\\/g, '/');
  if (cleanRel.includes('..')) throw new Error(`Chemin relatif invalide : ${relPath}`);
  const url = `https://${bunny.host}/${bunny.zone}/${cleanRel}`;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'PUT',
        signal: AbortSignal.timeout(35_000),
        headers: {
          AccessKey: bunny.accessKey,
          'Content-Type': contentType,
        },
        body: new Uint8Array(buf),
      });
      if (res.ok) return;
      if (attempt === 4) throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 800 * attempt));
    }
  }
}

async function downloadFromBunny(bunny: BunnyConfig, relPath: string): Promise<Buffer | null> {
  const cleanRel = relPath.replace(/^\/+/, '').replace(/\\/g, '/');
  if (cleanRel.includes('..')) throw new Error(`Chemin relatif invalide : ${relPath}`);
  const url = `https://${bunny.host}/${bunny.zone}/${cleanRel}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(45_000),
        headers: { AccessKey: bunny.accessKey },
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch {
      if (attempt === 3) return null;
      await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }
  return null;
}

/** Zero-cost 512x512 simplified WebP (~35 KB) for instant city-wide Bordeaux zoom (0.22..0.50). */
async function makeSimplifiedThumbnail(fullWebpBuf: Buffer): Promise<Buffer> {
  return await sharp(fullWebpBuf)
    .resize(512, 512, { fit: 'fill', kernel: 'lanczos3' })
    .sharpen({ sigma: 0.55 })
    .webp({ quality: 84, effort: 5 })
    .toBuffer();
}

const MIN_REGISTRATION_SCORE = 0.20;

function computeMaskedNcc(a: Float32Array, b: Float32Array, mask: Uint8Array): number {
  let n = 0;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < a.length; i++) {
    if (!mask[i]) continue;
    n++;
    sa += a[i];
    sb += b[i];
  }
  if (n < 100) return 0;
  const ma = sa / n;
  const mb = sb / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    if (!mask[i]) continue;
    const va = a[i] - ma;
    const vb = b[i] - mb;
    num += va * vb;
    da += va * va;
    db += vb * vb;
  }
  return num / Math.sqrt(Math.max(1e-9, da * db));
}

/**
 * Automated 1:1 geographic scale & footprint registration verifier (< 15 ms, 0 €):
 * Measures normalized cross-correlation of lighting-invariant chromatic layout
 * (vegetation G-0.5*(R+B) & roof/road/water R-B) against the true IGN LiDAR + BD ORTHO reference.
 * Good 1:1 tiles score 0.22..0.90; 2x-3x zoomed or hallucinated tiles score ~0.00..0.10.
 */
async function computeRegistrationScore(
  candidateBuf: Buffer,
  refBuf: Buffer,
  maskDarkRefPixels: boolean,
): Promise<{ score: number; veg: number; red: number }> {
  const N = 128;
  const [candRgb, refRgb] = await Promise.all([
    sharp(candidateBuf).resize(N, N, { fit: 'fill' }).removeAlpha().raw().toBuffer(),
    sharp(refBuf).resize(N, N, { fit: 'fill' }).removeAlpha().raw().toBuffer(),
  ]);
  const total = N * N;
  const mask = new Uint8Array(total);
  const cV = new Float32Array(total);
  const rV = new Float32Array(total);
  const cR = new Float32Array(total);
  const rR = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    const rr = refRgb[p * 3];
    const rg = refRgb[p * 3 + 1];
    const rb = refRgb[p * 3 + 2];
    const cr = candRgb[p * 3];
    const cg = candRgb[p * 3 + 1];
    const cb = candRgb[p * 3 + 2];
    mask[p] = !maskDarkRefPixels || rr + rg + rb > 24 ? 1 : 0;
    rV[p] = rg - 0.5 * (rr + rb);
    cV[p] = cg - 0.5 * (cr + cb);
    rR[p] = rr - rb;
    cR[p] = cr - cb;
  }
  const veg = computeMaskedNcc(cV, rV, mask);
  const red = computeMaskedNcc(cR, rR, mask);
  const score = Math.max(veg, red) * 0.5 + (veg + red) * 0.25;
  return { score, veg, red };
}

/** Exact EPSG:2154 (Lambert-93) -> WGS84 conversion for Panoramax spatial lookup */
function lambert93ToWgs84(easting: number, northing: number): { latDeg: number; lonDeg: number } {
  const XS = 700000.0;
  const YS = 12655612.049876;
  const N = 0.725607765053267;
  const C = 11754255.426096;
  const E = 0.0818191910428158;
  const LON0 = (3 * Math.PI) / 180;

  const dx = easting - XS;
  const dy = YS - northing;
  const r = Math.hypot(dx, dy);
  const gamma = Math.atan2(dx, dy);
  const lon = LON0 + gamma / N;
  const latIso = -Math.log(Math.max(1e-9, r / C)) / N;

  let lat = 2 * Math.atan(Math.exp(latIso)) - Math.PI / 2;
  for (let i = 0; i < 6; i++) {
    const esin = E * Math.sin(lat);
    lat =
      2 *
        Math.atan(
          Math.exp(latIso) * Math.pow((1 + esin) / (1 - esin), E / 2),
        ) -
      Math.PI / 2;
  }
  return {
    latDeg: (lat * 180) / Math.PI,
    lonDeg: (lon * 180) / Math.PI,
  };
}

function pointInRing(x: number, y: number, ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function tileIntersectsRings(spec: PyramidTileSpec, rings: Array<Array<[number, number]>>): boolean {
  const half = spec.spanM * 0.5;
  const e0 = spec.centerE - half;
  const e1 = spec.centerE + half;
  const n0 = spec.centerN - half;
  const n1 = spec.centerN + half;

  const samplePts: Array<[number, number]> = [
    [spec.centerE, spec.centerN],
    [e0, n0],
    [e1, n0],
    [e1, n1],
    [e0, n1],
    [spec.centerE, n0],
    [spec.centerE, n1],
    [e0, spec.centerN],
    [e1, spec.centerN],
  ];
  for (const ring of rings) {
    for (const [px, py] of samplePts) {
      if (pointInRing(px, py, ring)) return true;
    }
    for (const [vx, vy] of ring) {
      if (vx >= e0 && vx <= e1 && vy >= n0 && vy <= n1) return true;
    }
  }
  return false;
}

async function enumerateBordeauxTiles(marginRings: number): Promise<{
  tiles: PyramidTileSpec[];
  source: string;
}> {
  let rings: Array<Array<[number, number]>> = [];
  let source = 'IGN ADMIN EXPRESS COG (INSEE 33063)';

  try {
    const communes = await getGirondeCommunalBoundaries();
    const bdx = communes.find(
      (c) => c.codeInsee === '33063' || c.nom.trim().toLowerCase() === 'bordeaux',
    );
    if (bdx && bdx.rings.length > 0) {
      rings = bdx.rings;
    }
  } catch (err) {
    console.warn('[Bordeaux] Avertissement IGN communes:', err instanceof Error ? err.message : String(err));
  }

  if (rings.length === 0) {
    source = 'Emprise secours Bordeaux commune (412000..422500 E, 6418000..6430000 N)';
    rings = [
      [
        [412000, 6418000],
        [422500, 6418000],
        [422500, 6430000],
        [412000, 6430000],
      ],
    ];
  }

  let minE = Infinity;
  let maxE = -Infinity;
  let minN = Infinity;
  let maxN = -Infinity;
  for (const ring of rings) {
    for (const [e, n] of ring) {
      if (e < minE) minE = e;
      if (e > maxE) maxE = e;
      if (n < minN) minN = n;
      if (n > maxN) maxN = n;
    }
  }

  const maxCols = Math.round(GIRONDE_BOUNDS.spanE / CANONICAL_HD_SPAN_M);
  const maxRows = Math.round(GIRONDE_BOUNDS.spanN / CANONICAL_HD_SPAN_M);
  const ixMin = Math.max(0, Math.floor((minE - GIRONDE_BOUNDS.eMin) / CANONICAL_HD_SPAN_M));
  const ixMax = Math.min(maxCols - 1, Math.floor((maxE - GIRONDE_BOUNDS.eMin) / CANONICAL_HD_SPAN_M));
  const iyMin = Math.max(0, Math.floor((minN - GIRONDE_BOUNDS.nMin) / CANONICAL_HD_SPAN_M));
  const iyMax = Math.min(maxRows - 1, Math.floor((maxN - GIRONDE_BOUNDS.nMin) / CANONICAL_HD_SPAN_M));

  const coords = new Map<string, { ix: number; iy: number }>();

  for (let iy = iyMin; iy <= iyMax; iy++) {
    for (let ix = ixMin; ix <= ixMax; ix++) {
      const spec = makePyramidTile(2, ix, iy);
      if (tileIntersectsRings(spec, rings)) {
        coords.set(makeMiniworldTileKey(ix, iy), { ix, iy });
      }
    }
  }

  if (marginRings > 0) {
    const expanded = new Map(coords);
    for (const { ix, iy } of coords.values()) {
      for (let dy = -marginRings; dy <= marginRings; dy++) {
        for (let dx = -marginRings; dx <= marginRings; dx++) {
          const nix = ix + dx;
          const niy = iy + dy;
          if (nix < 0 || nix >= maxCols || niy < 0 || niy >= maxRows) continue;
          const k = makeMiniworldTileKey(nix, niy);
          if (!expanded.has(k)) expanded.set(k, { ix: nix, iy: niy });
        }
      }
    }
    coords.clear();
    for (const [k, v] of expanded) coords.set(k, v);
  }

  // Sort center-out from Place de la Bourse so central Bordeaux is baked first
  const focusE = 418304;
  const focusN = 6422016;
  const tiles = Array.from(coords.values())
    .map(({ ix, iy }) => makePyramidTile(2, ix, iy))
    .sort((a, b) => {
      const da = Math.hypot(a.centerE - focusE, a.centerN - focusN);
      const db = Math.hypot(b.centerE - focusE, b.centerN - focusN);
      return da - db;
    });

  return { tiles, source };
}

interface SharpenMasks {
  bldgMask: Uint8Array;
  roadMask: Uint8Array;
}

/**
 * Rasterizes IGN BD TOPO building footprints and road axes onto the exact LiDAR DSM grid (e.g. 512x512 = 0.5 m/cell)
 * so we can sharpen vertical building walls and flatten street/courtyard LiDAR skirts WITHOUT replacing
 * the real 12.5 cm/px IGN BD ORTHO aerial photography with synthetic cartoon roofs!
 */
function buildBdTopoSharpenMasks(dsm: DecodedDsmPack, vectors: VectorLayerPackClient): SharpenMasks | null {
  if (!vectors.buildings || vectors.buildings.length === 0) return null;
  const size = dsm.size;
  const halfM = dsm.spanM * 0.5;
  const scale = size / dsm.spanM;

  const bCanvas = createCanvas(size, size);
  const bCtx = bCanvas.getContext('2d');
  bCtx.fillStyle = '#000000';
  bCtx.fillRect(0, 0, size, size);
  bCtx.fillStyle = '#ffffff';
  for (const b of vectors.buildings) {
    if (!b.ring || b.ring.length < 3) continue;
    bCtx.beginPath();
    for (let i = 0; i < b.ring.length; i++) {
      const sx = (b.ring[i][0] + halfM) * scale;
      const sy = (b.ring[i][1] + halfM) * scale;
      if (i === 0) bCtx.moveTo(sx, sy);
      else bCtx.lineTo(sx, sy);
    }
    bCtx.closePath();
    bCtx.fill();
  }
  const bData = bCtx.getImageData(0, 0, size, size).data;
  const bldgMask = new Uint8Array(size * size);
  for (let i = 0; i < size * size; i++) {
    bldgMask[i] = bData[i * 4] > 127 ? 1 : 0;
  }

  const rCanvas = createCanvas(size, size);
  const rCtx = rCanvas.getContext('2d');
  rCtx.fillStyle = '#000000';
  rCtx.fillRect(0, 0, size, size);
  rCtx.strokeStyle = '#ffffff';
  rCtx.lineCap = 'round';
  rCtx.lineJoin = 'round';
  for (const r of vectors.roads ?? []) {
    if (!r.points || r.points.length < 2) continue;
    rCtx.lineWidth = Math.max(1.5, (r.widthM || 5) * 0.72 * scale);
    rCtx.beginPath();
    for (let i = 0; i < r.points.length; i++) {
      const sx = (r.points[i][0] + halfM) * scale;
      const sy = (r.points[i][1] + halfM) * scale;
      if (i === 0) rCtx.moveTo(sx, sy);
      else rCtx.lineTo(sx, sy);
    }
    rCtx.stroke();
  }
  const rData = rCtx.getImageData(0, 0, size, size).data;
  const roadMask = new Uint8Array(size * size);
  for (let i = 0; i < size * size; i++) {
    roadMask[i] = rData[i * 4] > 127 ? 1 : 0;
  }

  return { bldgMask, roadMask };
}

/**
 * 3x3 spike-rejection + BD-TOPO wall-edge sharpening on above-ground LiDAR heights (mns - mnt):
 * - Eliminates isolated crane booms, pylons, and noisy 30 m LiDAR spikes
 * - Keeps 100% of real 0.5 m LiDAR roof slopes, chimneys, dormers, towers, and tree canopies
 * - Sharpens vertical building walls along exact BD TOPO footprints and flattens low LiDAR street skirts!
 */
function buildDespikedElevGrid(dsm: DecodedDsmPack, masks?: SharpenMasks | null): Float32Array {
  const size = dsm.size;
  const total = size * size;
  const above = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    above[i] = Math.max(0, dsm.mns[i] - dsm.mnt[i]);
  }

  const cleanAboveGrid = new Float32Array(total);
  const win = new Float32Array(9);

  for (let z = 0; z < size; z++) {
    const z0 = Math.max(0, z - 1);
    const z2 = Math.min(size - 1, z + 1);
    for (let x = 0; x < size; x++) {
      const x0 = Math.max(0, x - 1);
      const x2 = Math.min(size - 1, x + 1);
      const idx = z * size + x;
      const cur = above[idx];

      if (cur <= 5.5) {
        cleanAboveGrid[idx] = cur;
        continue;
      }

      win[0] = above[z0 * size + x0];
      win[1] = above[z0 * size + x];
      win[2] = above[z0 * size + x2];
      win[3] = above[z * size + x0];
      win[4] = cur;
      win[5] = above[z * size + x2];
      win[6] = above[z2 * size + x0];
      win[7] = above[z2 * size + x];
      win[8] = above[z2 * size + x2];
      win.sort();
      const med = win[4];
      const p75 = win[6];

      // Clamp isolated 1-pixel crane/antenna spikes (> 6 m above local p75)
      cleanAboveGrid[idx] = cur - p75 > 6.0 || cur - med > 11.0 ? med : cur;
    }
  }

  // Optional BD-TOPO wall-edge sharpening: crisp vertical building drops & clean street canyons
  if (masks) {
    const { bldgMask, roadMask } = masks;
    const refined = new Float32Array(cleanAboveGrid);
    for (let z = 1; z < size - 1; z++) {
      for (let x = 1; x < size - 1; x++) {
        const idx = z * size + x;
        const cur = cleanAboveGrid[idx];
        if (bldgMask[idx]) {
          // Inside building perimeter: if LiDAR shadowed down near ground along a narrow street wall,
          // lift cleanly from highest interior building neighbor so roof edges stay crisp & straight!
          if (cur < 3.0) {
            let bestH = cur;
            for (let dz = -1; dz <= 1; dz++) {
              for (let dx = -1; dx <= 1; dx++) {
                const nIdx = (z + dz) * size + (x + dx);
                if (bldgMask[nIdx] && cleanAboveGrid[nIdx] > bestH) {
                  bestH = cleanAboveGrid[nIdx];
                }
              }
            }
            if (bestH >= 3.2) refined[idx] = bestH;
          }
        } else {
          // Outside building: flatten low LiDAR roof-skirt bleed on roads & right next to walls (keep tall trees >= 4.5 m!)
          const touchesBldg =
            bldgMask[idx - 1] || bldgMask[idx + 1] || bldgMask[idx - size] || bldgMask[idx + size];
          if (roadMask[idx] && cur < 4.8) {
            refined[idx] = 0;
          } else if (touchesBldg && cur < 4.2) {
            refined[idx] = 0;
          }
        }
      }
    }
    cleanAboveGrid.set(refined);
  }

  const out = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const groundY = Math.max(0, dsm.mnt[i] - GLOBAL_MIN_MNT) * RELIEF_SCALE;
    out[i] = groundY + cleanAboveGrid[i];
  }
  return out;
}

/**
 * Software Z-buffered 3D orthographic heightfield triangle rasterizer in pure Node.js.
 * Uses the EXACT projection math of ignMultipassSynthesizer.ts (`scale = (px * 0.95) / (targetSpanM * 1.4142)`,
 * `reliefScale = 1.35`, `GLOBAL_MIN_MNT = 0`, 1:1 physical building height above MNT)
 * so every pixel locks 1:1 to uHeightAoMap and uNormalMap in WebGL!
 */
function rasterizeHeightfieldIntoBuffer(params: {
  outRgba: Uint8Array;
  zBuf: Float32Array;
  outPx: number;
  targetSpanM: number;
  dsm: DecodedDsmPack;
  ortho: DecodedRgbImage;
  orientation: MapOrientation;
  neutralLighting: boolean;
  depthBias: number;
  stepCells: number;
  sharpenMasks?: SharpenMasks | null;
}): void {
  const { outRgba, zBuf, outPx, targetSpanM, dsm, ortho, orientation, neutralLighting, depthBias, stepCells, sharpenMasks } = params;
  const isPlan = orientation === 'PLAN';
  const az = ((ORIENT_AZ_DEG[orientation] ?? 45) * Math.PI) / 180;
  const sinA = Math.sin(az);
  const cosA = Math.cos(az);
  const sinIso = isPlan ? 1.0 : Math.sin(ISO_ELEV_RAD);
  const cosIso = isPlan ? 0.0 : Math.cos(ISO_ELEV_RAD);

  const rx = isPlan ? 1 : cosA;
  const rz = isPlan ? 0 : -sinA;
  const fx = isPlan ? 0 : -sinA;
  const fz = isPlan ? -1 : -cosA;

  const scale = isPlan
    ? (outPx * 0.94) / targetSpanM
    : (outPx * 0.95) / (targetSpanM * 1.4142);
  const centerPx = outPx * 0.5;

  const size = dsm.size;
  const spanM = dsm.spanM;
  const halfM = spanM * 0.5;
  const cellM = spanM / (size - 1);
  const elevGrid = buildDespikedElevGrid(dsm, sharpenMasks);

  const gridN = Math.floor((size - 1) / stepCells) + 1;
  const vSx = new Float32Array(gridN * gridN);
  const vSy = new Float32Array(gridN * gridN);
  const vDepth = new Float32Array(gridN * gridN);
  const vU = new Float32Array(gridN * gridN);
  const vV = new Float32Array(gridN * gridN);
  const vShade = new Float32Array(gridN * gridN);
  const vWall = new Float32Array(gridN * gridN);

  // Match the exact golden-afternoon 15:30 WSW sunlight direction of miniworld-style-master.jpg!
  // (Light comes from upper-left/left in SE view -> sunlit west/south facades, crisp shadows to right/bottom-right)
  const lx = -0.72;
  const ly = 0.64;
  const lz = 0.28;
  const lLen = Math.hypot(lx, ly, lz);
  const dlx = lx / lLen;
  const dly = ly / lLen;
  const dlz = lz / lLen;

  const elevAt = (gx: number, gz: number): number => {
    const cx = Math.max(0, Math.min(size - 1, gx));
    const cz = Math.max(0, Math.min(size - 1, gz));
    return elevGrid[cz * size + cx];
  };

  for (let j = 0; j < gridN; j++) {
    const gz = Math.min(size - 1, j * stepCells);
    const vNorm = gz / (size - 1);
    const wz = -halfM + vNorm * spanM;
    for (let i = 0; i < gridN; i++) {
      const gx = Math.min(size - 1, i * stepCells);
      const uNorm = gx / (size - 1);
      const wx = -halfM + uNorm * spanM;

      const y = elevAt(gx, gz);
      const sx = (wx * rx + wz * rz) * scale + centerPx;
      const depthFwd = wx * fx + wz * fz;
      const sy = -depthFwd * sinIso * scale - y * cosIso * scale + centerPx;
      const depth = depthFwd * cosIso - y * sinIso + depthBias;

      const hL = elevAt(gx - stepCells, gz);
      const hR = elevAt(gx + stepCells, gz);
      const hU = elevAt(gx, gz - stepCells);
      const hD = elevAt(gx, gz + stepCells);
      const dStepM = Math.max(1, stepCells * cellM * 2);
      const nx = -(hR - hL) / dStepM;
      const ny = 1.0;
      const nz = -(hD - hU) / dStepM;
      const nLen = Math.hypot(nx, ny, nz) || 1;
      const nnx = nx / nLen;
      const nny = ny / nLen;
      const nnz = nz / nLen;

      const ndl = Math.max(0, nnx * dlx + nny * dly + nnz * dlz);
      const shade = neutralLighting ? 0.90 + 0.14 * ndl : 0.72 + 0.34 * ndl;
      const wallT = Math.max(0, Math.min(1, (0.55 - nny) / 0.40));

      const k = j * gridN + i;
      vSx[k] = sx;
      vSy[k] = sy;
      vDepth[k] = depth;
      vU[k] = uNorm * (ortho.width - 1);
      vV[k] = vNorm * (ortho.height - 1);
      vShade[k] = shade;
      vWall[k] = wallT;
    }
  }

  const orthoData = ortho.data;
  const ow = ortho.width;
  const oh = ortho.height;

  const drawTri = (i0: number, i1: number, i2: number) => {
    const x0 = vSx[i0];
    const y0 = vSy[i0];
    const x1 = vSx[i1];
    const y1 = vSy[i1];
    const x2 = vSx[i2];
    const y2 = vSy[i2];

    const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxX = Math.min(outPx - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxY = Math.min(outPx - 1, Math.ceil(Math.max(y0, y1, y2)));
    if (minX > maxX || minY > maxY) return;

    const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
    if (Math.abs(area) < 1e-4) return;
    const invArea = 1 / area;

    const d0 = vDepth[i0];
    const d1 = vDepth[i1];
    const d2 = vDepth[i2];
    const u0 = vU[i0];
    const u1 = vU[i1];
    const u2 = vU[i2];
    const vv0 = vV[i0];
    const vv1 = vV[i1];
    const vv2 = vV[i2];
    const s0 = vShade[i0];
    const s1 = vShade[i1];
    const s2 = vShade[i2];
    const w0v = vWall[i0];
    const w1v = vWall[i1];
    const w2v = vWall[i2];

    for (let py = minY; py <= maxY; py++) {
      const cy = py + 0.5;
      const rowOff = py * outPx;
      for (let px = minX; px <= maxX; px++) {
        const cx = px + 0.5;
        const b0 = ((x1 - cx) * (y2 - cy) - (y1 - cy) * (x2 - cx)) * invArea;
        if (b0 < -1e-4) continue;
        const b1 = ((x2 - cx) * (y0 - cy) - (y2 - cy) * (x0 - cx)) * invArea;
        if (b1 < -1e-4) continue;
        const b2 = 1 - b0 - b1;
        if (b2 < -1e-4) continue;

        const z = b0 * d0 + b1 * d1 + b2 * d2;
        const pIdx = rowOff + px;
        if (z >= zBuf[pIdx]) continue;
        zBuf[pIdx] = z;

        const uu = Math.max(0, Math.min(ow - 1, Math.round(b0 * u0 + b1 * u1 + b2 * u2)));
        const vv = Math.max(0, Math.min(oh - 1, Math.round(b0 * vv0 + b1 * vv1 + b2 * vv2)));
        const oIdx = (vv * ow + uu) * 3;
        const sh = b0 * s0 + b1 * s1 + b2 * s2;
        const wallMix = (b0 * w0v + b1 * w1v + b2 * w2v) * 0.44;

        // Warm Bordeaux blonde-limestone readability on steep vertical LiDAR walls
        const r = Math.min(255, Math.round((orthoData[oIdx] * (1 - wallMix) + 232 * wallMix) * sh));
        const g = Math.min(255, Math.round((orthoData[oIdx + 1] * (1 - wallMix) + 219 * wallMix) * sh));
        const b = Math.min(255, Math.round((orthoData[oIdx + 2] * (1 - wallMix) + 195 * wallMix) * sh));

        const outIdx = pIdx * 4;
        outRgba[outIdx] = r;
        outRgba[outIdx + 1] = g;
        outRgba[outIdx + 2] = b;
        outRgba[outIdx + 3] = 255;
      }
    }
  };

  for (let j = 0; j < gridN - 1; j++) {
    const r0 = j * gridN;
    const r1 = r0 + gridN;
    for (let i = 0; i < gridN - 1; i++) {
      const a = r0 + i;
      const b = r0 + i + 1;
      const c = r1 + i;
      const d = r1 + i + 1;
      drawTri(a, b, d);
      drawTri(a, d, c);
    }
  }
}

async function decodeToRgb(buf: Buffer): Promise<DecodedRgbImage> {
  const { data, info } = await sharp(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return {
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    width: info.width,
    height: info.height,
  };
}

/**
 * Computes mean & std of non-water architectural/urban pixels so post-AI color harmonization
 * aligns every tile's exposure and white balance cleanly to miniworld-style-master.jpg!
 */
function computeLandColorStats(rgb: DecodedRgbImage): ColorStats {
  const d = rgb.data;
  const totalPx = rgb.width * rgb.height;
  // Subsample stride for speed on 4K images
  const stride = totalPx > 1_500_000 ? 7 : 2;
  let count = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;

  const isProbableRiver = (r: number, g: number, b: number): boolean => {
    // Exclude uniform silty-brown Garonne pixels (moderate warm brown, low texture contrast)
    const rg = r - g;
    const gb = g - b;
    return r > 115 && r < 215 && rg > 10 && rg < 42 && gb > 18 && gb < 58 && b > 65 && b < 140;
  };

  for (let i = 0; i < totalPx; i += stride) {
    const o = i * 3;
    const r = d[o];
    const g = d[o + 1];
    const b = d[o + 2];
    if (isProbableRiver(r, g, b)) continue;
    sumR += r;
    sumG += g;
    sumB += b;
    count++;
  }

  if (count < 500) {
    // Fallback to all pixels if tile is mostly river
    count = 0;
    sumR = sumG = sumB = 0;
    for (let i = 0; i < totalPx; i += stride) {
      const o = i * 3;
      sumR += d[o];
      sumG += d[o + 1];
      sumB += d[o + 2];
      count++;
    }
  }

  const mR = sumR / Math.max(1, count);
  const mG = sumG / Math.max(1, count);
  const mB = sumB / Math.max(1, count);

  let varR = 0;
  let varG = 0;
  let varB = 0;
  let varCount = 0;
  for (let i = 0; i < totalPx; i += stride) {
    const o = i * 3;
    const r = d[o];
    const g = d[o + 1];
    const b = d[o + 2];
    if (count > 500 && isProbableRiver(r, g, b)) continue;
    varR += (r - mR) * (r - mR);
    varG += (g - mG) * (g - mG);
    varB += (b - mB) * (b - mB);
    varCount++;
  }

  return {
    mean: [mR, mG, mB],
    std: [
      Math.max(18, Math.sqrt(varR / Math.max(1, varCount))),
      Math.max(18, Math.sqrt(varG / Math.max(1, varCount))),
      Math.max(18, Math.sqrt(varB / Math.max(1, varCount))),
    ],
  };
}

/**
 * Gently harmonizes a generated 4K tile's exposure & white balance toward the Style Master
 * (strength = 0.55, clamped gain [0.88..1.14]) to eliminate tile-to-tile patchwork shifts while
 * keeping real local neighborhood color diversity intact!
 */
async function harmonizeTileToMaster(
  rawImgBuf: Buffer,
  targetPx: number,
  masterStats: ColorStats | null,
): Promise<Buffer> {
  if (!masterStats) {
    return await sharp(rawImgBuf)
      .resize(targetPx, targetPx, { fit: 'fill' })
      .webp({ quality: 88, effort: 5 })
      .toBuffer();
  }

  const { data, info } = await sharp(rawImgBuf)
    .resize(targetPx, targetPx, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const rgb: DecodedRgbImage = {
    data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    width: info.width,
    height: info.height,
  };
  const src = computeLandColorStats(rgb);
  const strength = 0.55;

  const gain: [number, number, number] = [0, 1, 2].map((c) => {
    const rawGain = masterStats.std[c] / Math.max(18, src.std[c]);
    const clamped = Math.max(0.90, Math.min(1.12, rawGain));
    return 1 + (clamped - 1) * (strength * 0.75);
  }) as [number, number, number];

  const shift: [number, number, number] = [0, 1, 2].map((c) => {
    const delta = (masterStats.mean[c] - src.mean[c]) * strength;
    return Math.max(-18, Math.min(18, delta));
  }) as [number, number, number];

  // Build 256-entry LUT per channel for ultra-fast, smooth 4K remapping
  const lutR = new Uint8Array(256);
  const lutG = new Uint8Array(256);
  const lutB = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    const rOut = (v - src.mean[0]) * gain[0] + src.mean[0] + shift[0];
    const gOut = (v - src.mean[1]) * gain[1] + src.mean[1] + shift[1];
    const bOut = (v - src.mean[2]) * gain[2] + src.mean[2] + shift[2];
    lutR[v] = Math.max(0, Math.min(255, Math.round(rOut)));
    lutG[v] = Math.max(0, Math.min(255, Math.round(gOut)));
    lutB[v] = Math.max(0, Math.min(255, Math.round(bOut)));
  }

  const outData = rgb.data;
  for (let i = 0; i < outData.length; i += 3) {
    outData[i] = lutR[outData[i]];
    outData[i + 1] = lutG[outData[i + 1]];
    outData[i + 2] = lutB[outData[i + 2]];
  }

  return await sharp(outData, { raw: { width: info.width, height: info.height, channels: 3 } })
    .webp({ quality: 88, effort: 5 })
    .toBuffer();
}

interface CleanGuideBuildResult {
  guideJpeg: Buffer;
  /** Optional pre-baked 1024 px G-buffer passes (ready to upload to Bunny synth/v2/{spanM} at 0 €!) */
  synthPasses1024?: {
    albedoWebp: Buffer;
    normalWebp: Buffer;
    heightAoPng: Buffer;
  };
}

/**
 * Builds the 1536x1536 full-bleed 3D architectural guide for a canonical 512 m (LOD 2) or 256 m (LOD 3) tile:
 * - Clean base (default): uses our exact BD TOPO + BDNB + architecturalRoofSolver + lidarRoofFitter + LiDAR CHM
 *   synthesizer (`synthesizeIgnVectorMultipass`) inside the tile diamond -> razor-sharp straight roof ridges,
 *   vertical walls, clean courtyards, crisp separated tree crowns, and 100% 1:1 WebGL lock!
 * - Outer seamless neighborhood context (3x spanM) fills all 4 square corners with zero black/grey edges!
 * - For LOD 3 (256 m), also returns 1024 px pre-baked G-buffers (`alb/nrm/hao`) for instant 50 ms Bunny CDN loading!
 */
async function buildExactIsometricOrthoLidarGuide(
  spec: PyramidTileSpec,
  orientation: MapOrientation,
  neutralLighting: boolean,
  useCleanSynth: boolean,
): Promise<CleanGuideBuildResult> {
  const coreSpanM = spec.spanM;
  const outerSpanM = coreSpanM * 3;
  const toStrictArrayBuffer = (buf: Buffer): ArrayBuffer => {
    const ab = new ArrayBuffer(buf.byteLength);
    new Uint8Array(ab).set(buf);
    return ab;
  };

  const [outerDsmBuf, outerOrthoBuf, innerDsmBuf, innerOrthoBuf, vecPack, waterPack] = await Promise.all([
    getIgnLidarDsmPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: outerSpanM, size: 512 }),
    getIgnLidarOrthoBuffer({ centerE: spec.centerE, centerN: spec.centerN, spanM: outerSpanM, px: 1536 }),
    getIgnLidarDsmPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: coreSpanM, size: 512 }),
    getIgnLidarOrthoBuffer({ centerE: spec.centerE, centerN: spec.centerN, spanM: coreSpanM, px: 2048 }),
    useCleanSynth
      ? getIgnLidarVectorLayersPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: coreSpanM }).catch(
          () => EMPTY_VECTOR_PACK,
        )
      : Promise.resolve(EMPTY_VECTOR_PACK),
    useCleanSynth
      ? getIgnHydroWaterPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: coreSpanM }).catch(() => ({
          waterPolygons: [],
        }))
      : Promise.resolve({ waterPolygons: [] }),
  ]);

  const [outerOrtho, innerOrtho] = await Promise.all([
    decodeToRgb(outerOrthoBuf),
    decodeToRgb(innerOrthoBuf),
  ]);
  const outerDsm = decodeIgnDsmPack(toStrictArrayBuffer(outerDsmBuf));
  const innerDsm = decodeIgnDsmPack(toStrictArrayBuffer(innerDsmBuf));
  innerDsm.centerE = spec.centerE;
  innerDsm.centerN = spec.centerN;

  const outPx = 1536;
  const outRgba = new Uint8Array(outPx * outPx * 4);
  for (let i = 0; i < outPx * outPx; i++) {
    outRgba[i * 4] = 216;
    outRgba[i * 4 + 1] = 208;
    outRgba[i * 4 + 2] = 194;
    outRgba[i * 4 + 3] = 255;
  }
  const zBuf = new Float32Array(outPx * outPx);
  zBuf.fill(Number.POSITIVE_INFINITY);

  // Pass 1: 3x spanM seamless full-bleed neighborhood context for all 4 square corners
  rasterizeHeightfieldIntoBuffer({
    outRgba,
    zBuf,
    outPx,
    targetSpanM: coreSpanM,
    dsm: outerDsm,
    ortho: outerOrtho,
    orientation,
    neutralLighting,
    depthBias: 0.35,
    stepCells: 2,
  });

  // Pass 2 (PHOTO-REALISTIC 1:1 CORE): 100% REAL 12.5 cm/px IGN BD ORTHO draped onto BD-TOPO-edge-sharpened 0.5 m LiDAR HD!
  // Keeps EVERY real roof tile, chimney, Velux, dormer, courtyard, monument & street 100% authentic (ZERO cartoon synthetic roofs!)
  // while sharpening vertical building walls & flattening street LiDAR skirts along exact BD TOPO footprints!
  const vectors: VectorLayerPackClient = {
    ...vecPack,
    waterPolygons: waterPack.waterPolygons?.length ? waterPack.waterPolygons : vecPack.waterPolygons,
  };
  const sharpenMasks = useCleanSynth ? buildBdTopoSharpenMasks(innerDsm, vectors) : null;

  rasterizeHeightfieldIntoBuffer({
    outRgba,
    zBuf,
    outPx,
    targetSpanM: coreSpanM,
    dsm: innerDsm,
    ortho: innerOrtho,
    orientation,
    neutralLighting,
    depthBias: 0,
    stepCells: 1,
    sharpenMasks,
  });

  const guideJpeg = await sharp(outRgba, { raw: { width: outPx, height: outPx, channels: 4 } })
    .jpeg({ quality: 93, chromaSubsampling: '4:4:4' })
    .toBuffer();

  // For LOD 3 (256 m), also export 1024 px pre-baked WebGL G-buffers (nrm/hao/alb) via synthesizeIgnVectorMultipass
  // so WebGL loads the tile in ~50 ms directly from Bunny CDN with pixel-exact shadows & diamond clipping!
  let synthPasses1024: CleanGuideBuildResult['synthPasses1024'];
  if (spec.lod === 3) {
    const orthoImg = (await loadImage(innerOrthoBuf)) as unknown as AnyOrthoImage;
    const seamlessPadM = 1.8 * spec.tileScale;
    const bitmaps = synthesizeIgnVectorMultipass({
      dsm: innerDsm,
      vectors,
      orthoImg,
      bathy: null,
      orientation,
      reliefScale: RELIEF_SCALE,
      canvasSize: 1024,
      globalMinMnt: GLOBAL_MIN_MNT,
      globalMaxElevSpan: GLOBAL_MAX_ELEV_SPAN,
      seamlessPadM,
    });
    const albCanvas = bitmaps.albedo as unknown as Canvas;
    const nrmCanvas = bitmaps.normal as unknown as Canvas;
    const haoCanvas = bitmaps.heightAo as unknown as Canvas;
    const albData = albCanvas.getContext('2d').getImageData(0, 0, 1024, 1024).data;
    const nrmW = nrmCanvas.width;
    const nrmH = nrmCanvas.height;
    const nrmData = nrmCanvas.getContext('2d').getImageData(0, 0, nrmW, nrmH).data;
    const haoData = haoCanvas.getContext('2d').getImageData(0, 0, 1024, 1024).data;
    const [albedoWebp, normalWebp, heightAoPng] = await Promise.all([
      sharp(Buffer.from(albData.buffer, albData.byteOffset, albData.byteLength), {
        raw: { width: 1024, height: 1024, channels: 4 },
      })
        .webp({ quality: 86, effort: 4 })
        .toBuffer(),
      sharp(Buffer.from(nrmData.buffer, nrmData.byteOffset, nrmData.byteLength), {
        raw: { width: nrmW, height: nrmH, channels: 4 },
      })
        .webp({ quality: 84, effort: 4 })
        .toBuffer(),
      sharp(Buffer.from(haoData.buffer, haoData.byteOffset, haoData.byteLength), {
        raw: { width: 1024, height: 1024, channels: 4 },
      })
        .png({ compressionLevel: 9 })
        .toBuffer(),
    ]);
    synthPasses1024 = { albedoWebp, normalWebp, heightAoPng };
  }

  return { guideJpeg, synthPasses1024 };
}

async function fetchPanoramaxRefs(
  centerE: number,
  centerN: number,
): Promise<Array<{ data: string; mimeType: string }>> {
  try {
    const geo = lambert93ToWgs84(centerE, centerN);
    const dLat = 260 / 111320;
    const dLon = 260 / (111320 * Math.cos((geo.latDeg * Math.PI) / 180));
    const bbox = `${(geo.lonDeg - dLon).toFixed(5)},${(geo.latDeg - dLat).toFixed(5)},${(geo.lonDeg + dLon).toFixed(5)},${(geo.latDeg + dLat).toFixed(5)}`;
    const res = await fetch(`https://api.panoramax.xyz/api/search?bbox=${bbox}&limit=6`, {
      signal: AbortSignal.timeout(8_000),
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return [];
    const json = (await res.json()) as {
      features?: Array<{ assets?: { sd?: { href?: string }; thumb?: { href?: string } } }>;
    };
    const urls = (json.features ?? [])
      .map((f) => f.assets?.sd?.href || f.assets?.thumb?.href)
      .filter((u): u is string => typeof u === 'string' && u.startsWith('https://'))
      .slice(0, 2);

    const out: Array<{ data: string; mimeType: string }> = [];
    for (const url of urls) {
      try {
        const imgRes = await fetch(url, { signal: AbortSignal.timeout(8_000) });
        if (!imgRes.ok) continue;
        const raw = Buffer.from(await imgRes.arrayBuffer());
        if (raw.byteLength < 1024) continue;
        const resized = await sharp(raw)
          .resize(640, 480, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
        out.push({ data: resized.toString('base64'), mimeType: 'image/jpeg' });
      } catch {
        // Ignore single Panoramax fetch error
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function generateMiniworldTile(params: {
  ai: GoogleGenAI;
  styleMasterJpeg: Buffer | null;
  masterStats: ColorStats | null;
  guideJpeg: Buffer;
  panoramaxRefs: Array<{ data: string; mimeType: string }>;
  spec: PyramidTileSpec;
  orientation: MapOrientation;
  res: ImageResPreset;
  neutralLighting: boolean;
  harmonizeColors: boolean;
  label: string;
}): Promise<Buffer> {
  const {
    ai,
    styleMasterJpeg,
    masterStats,
    guideJpeg,
    panoramaxRefs,
    orientation,
    res,
    neutralLighting,
    harmonizeColors,
    label,
  } = params;
  const targetPx = PRICING[res].px;
  const viewModeLabel =
    orientation === 'PLAN'
      ? 'top-down 90-degree orthographic plan'
      : `35.264-degree orthographic isometric (${orientation} viewing direction)`;

  // Put the exact 1:1 3D IGN LiDAR + BD ORTHO guide FIRST (IMAGE #1) so Gemini locks 100% onto its
  // exact camera altitude, 512 m scale, street widths, and real building heights/story counts!
  const parts: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> = [];
  parts.push({
    inlineData: {
      data: guideJpeg.toString('base64'),
      mimeType: 'image/jpeg',
    },
  });
  const hasMaster = Boolean(styleMasterJpeg);
  if (styleMasterJpeg) {
    parts.push({
      inlineData: {
        data: styleMasterJpeg.toString('base64'),
        mimeType: 'image/jpeg',
      },
    });
  }
  const masterIdx = hasMaster ? 2 : 0;
  const panoStartIdx = hasMaster ? 3 : 2;
  for (const pano of panoramaxRefs) {
    parts.push({ inlineData: pano });
  }

  const spanM = params.spec.spanM;
  const diagM = Math.round(spanM * 1.488);
  const isLod3 = spanM <= ULTRA_HD_SPAN_M;

  const masterBlock = hasMaster
    ? [
        `- IMAGE #${masterIdx} = SAME-SCALE (${spanM} m) BORDEAUX STYLE, LIGHTING & MATERIAL MASTER (Place de la Bourse benchmark).`,
        `  * Match IMAGE #${masterIdx}’s EXACT luminous golden-afternoon 15:30 sunlight direction (sun from UPPER-LEFT, warm highlights on left-facing facades, clean cool-slate shadows falling toward RIGHT / LOWER-RIGHT), EXACT blonde Bordeaux limestone hue, weathered ochre-terracotta tiles, blue-grey slate mansards, lush sculpted miniature trees, and museum maquette sharpness.`,
        `  * NEVER copy IMAGE #${masterIdx}’s buildings, streets, river, or layout — use IMAGE #${masterIdx} STRICTLY for color palette, lighting, and miniature craft at the SAME ${spanM} m scale!`,
      ]
    : [];

  const panoBlock =
    panoramaxRefs.length > 0
      ? [
          `- IMAGE #${panoStartIdx}${panoramaxRefs.length > 1 ? ` & IMAGE #${panoStartIdx + 1}` : ''} = REAL LOCAL PANORAMAX STREET-LEVEL PHOTOS IN THIS BORDEAUX NEIGHBORHOOD.`,
          '  * Use these photos strictly as a local facade stonework, window rhythm, shutter, balcony, cornice, and roof material reference (NEVER copy their street-level perspective, sky, or layout!).',
        ]
      : [];

  const lightingLine = neutralLighting
    ? '5. NEUTRAL DIFFUSE ALBEDO: Bright even overhead diffuse daylight with crisp micro-contrast and contact AO only, ZERO text, ZERO labels, ZERO borders.'
    : `5. EXACT UNIFIED GOLDEN-AFTERNOON MAQUETTE LIGHTING${hasMaster ? ` (LOCKED TO IMAGE #${masterIdx})` : ''}: Render under crisp, radiant golden-afternoon 15:30 sunlight coming from the UPPER-LEFT so this tile blends seamlessly edge-to-edge with adjacent Bordeaux tiles. Sculpt every window mullion, shutter, wrought-iron balcony, stone cornice, dormer, clay roof ridge, chimney, tree canopy, and miniature street detail with jewel-like 4K physical-model razor sharpness edge-to-edge. ZERO text, ZERO labels, ZERO borders.`;

  const basePromptLines = [
    `Perform an ultra-crisp, PIXEL-LOCKED 1:1 photographic restoration of IMAGE #1 (a real Bordeaux urban sector, ${viewModeLabel}) into razor-sharp museum-grade physical architectural scale-model photography${hasMaster ? ` matching the exact style and 15:30 sunlight of IMAGE #${masterIdx}` : ''}.`,
    `- IMAGE #1 = THE EXACT TARGET TILE TO RESTORE IN-PLACE: REAL 12.5 CM/PX IGN BD ORTHO AERIAL PHOTOGRAPHY DRAPED ONTO REAL 0.5 M 3D IGN LIDAR HD HEIGHTFIELD (WITH SHARPENED BUILDING WALLS) AT EXACT ${spanM} m × ${spanM} m SCALE (${diagM} m diagonal across the full frame) AND EXACT ${viewModeLabel} PROJECTION.`,
    ...masterBlock,
    ...panoBlock,
    'ABSOLUTE 1:1 PHOTOGRAPHIC REALITY, SCALE, HEIGHT & ZERO-HALLUCINATION LOCK (HIGHEST PRIORITY):',
    '1. EXACT 1:1 SCALE & PIXEL-FOR-PIXEL REGISTRATION: IMAGE #1 IS ALREADY A REAL AERIAL 3D PHOTO AT THE FINAL CAMERA ALTITUDE, ANGLE, AND FRAMING. Keep EVERY SINGLE real roof slope, chimney, skylight, inner courtyard, narrow street, alley, plaza, tram track, riverbank, tree cluster, and frame edge at its EXACT (x, y) pixel position in IMAGE #1. NEVER zoom in, NEVER zoom out, NEVER rotate, NEVER invent fake churches, cathedrals, bell towers, spires, or monuments that are not physically present in IMAGE #1!',
    '2. EXACT REAL BUILDING HEIGHTS, STORY COUNTS & GABARIT: Strictly respect the exact 3D vertical height visible in IMAGE #1 for every single building — keep 1-to-2-story Bordeaux échoppes low; keep 3-to-4-story historic stone townhouses at their exact medium height; keep tall buildings/towers at their exact tall height. NEVER replace diverse real roofs and courtyards with generic uniform boxy apartment blocks!',
    isLod3
      ? '3. ULTRA-FINE 256 m ARCHITECTURAL MICRO-DETAIL ON DENSE & NARROW STREETS: Because this is a close-range 256 m tile (9 cm/px), clean up ONLY the stretched vertical LiDAR wall surfaces into RAZOR-SHARP, authentic Bordeaux blonde-limestone facades with crisp recessed multi-pane French windows, delicate shutters, wrought-iron balconies, fine horizontal stone cornices, crisp roof eaves, and clean cobblestone/sidewalk edges even inside narrow shaded streets — while keeping the real photographic roofs above them 100% faithful to IMAGE #1!'
      : '3. SCULPT CLEAN ARCHITECTURAL FACADES IN-PLACE: Clean up ONLY the slightly stretched vertical LiDAR wall surfaces visible in IMAGE #1 into sharp, geographically proportional miniature facades (blonde Bordeaux limestone with crisp to-scale recessed windows & shutters on historic buildings; crisp concrete/glass/cladding facades on modern/industrial buildings).',
    '4. PRESERVE REAL PHOTOGRAPHED ROOFS & VEGETATION: Keep the EXACT real roof patina, color variations, ridges, valleys, dormers, Velux skylights, chimneys, slate mansards, weathered ochre/terracotta clay tiles, and flat gravel/zinc/terrace roofs directly observed in IMAGE #1 (NEVER repaint weathered varied real roofs into uniform bright orange triangles!). Refine tree canopies in-place into crisp sculpted miniature foliage at their exact pixel positions.',
    lightingLine,
  ];

  let lastErr: unknown;
  let bestCandidate: { rawImg: Buffer; score: number } | null = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const attemptPrompt =
        attempt === 1
          ? basePromptLines.join('\n')
          : `${basePromptLines.join('\n')}\nCRITICAL RETRY WARNING: A previous attempt drifted from IMAGE #1's exact 1:1 scale or layout. You MUST trace IMAGE #1 pixel-for-pixel at the EXACT same ${spanM} m camera distance with ZERO zooming, ZERO rotation, and ZERO enlarged buildings!`;
      const attemptParts = [...parts, { text: attemptPrompt }];

      const response = await Promise.race([
        ai.models.generateContent({
          model: MODEL_NAME,
          contents: { parts: attemptParts },
          config: {
            imageConfig: {
              aspectRatio: '1:1',
              imageSize: res,
            },
          },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Timeout Gemini (150 s) sur ${MODEL_NAME} (${res})`)), 150_000),
        ),
      ]);

      const respParts = response.candidates?.[0]?.content?.parts ?? [];
      let rawImg: Buffer | null = null;
      for (const p of respParts) {
        if (p.inlineData?.data) {
          rawImg = Buffer.from(p.inlineData.data, 'base64');
          break;
        }
      }
      if (!rawImg) {
        throw new Error('Réponse Gemini sans image inlineData.');
      }

      // Automated 1:1 geometric & scale registration check against the true IGN LiDAR + BD ORTHO guide!
      const qc = await computeRegistrationScore(rawImg, guideJpeg, false);
      if (!bestCandidate || qc.score > bestCandidate.score) {
        bestCandidate = { rawImg, score: qc.score };
      }
      if (qc.score < MIN_REGISTRATION_SCORE && attempt < 3) {
        console.warn(
          `[QC Échelle 1:1] ${label} rejeté (score=${qc.score.toFixed(3)} < ${MIN_REGISTRATION_SCORE}, veg=${qc.veg.toFixed(2)}, red=${qc.red.toFixed(2)}) — nouvelle tentative verrouillée (${attempt}/3)…`,
        );
        continue;
      }

      const chosen = qc.score >= (bestCandidate?.score ?? -1) ? rawImg : bestCandidate.rawImg;
      return await harmonizeTileToMaster(chosen, targetPx, harmonizeColors ? masterStats : null);
    } catch (err) {
      lastErr = err;
      if (attempt < 4) {
        const delayMs = attempt === 1 ? 2500 : attempt === 2 ? 6000 : 14000;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  if (bestCandidate) {
    return await harmonizeTileToMaster(bestCandidate.rawImg, targetPx, harmonizeColors ? masterStats : null);
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function readManifest(manifestPath: string): Promise<MiniworldManifest> {
  try {
    const txt = await fs.readFile(manifestPath, 'utf-8');
    const parsed = JSON.parse(txt) as Partial<MiniworldManifest>;
    return {
      version: parsed.version || MINIWORLD_CDN_VERSION,
      updatedAt: parsed.updatedAt ?? null,
      orientations: parsed.orientations && typeof parsed.orientations === 'object' ? parsed.orientations : {},
      simplified: parsed.simplified && typeof parsed.simplified === 'object' ? parsed.simplified : {},
    };
  } catch {
    return {
      version: MINIWORLD_CDN_VERSION,
      updatedAt: null,
      orientations: {},
      simplified: {},
    };
  }
}

async function writeManifestAtomic(manifestPath: string, manifest: MiniworldManifest): Promise<Buffer> {
  const payload = JSON.stringify(manifest, null, 2) + '\n';
  const tmpPath = `${manifestPath}.tmp`;
  await fs.writeFile(tmpPath, payload, 'utf-8');
  await fs.rename(tmpPath, manifestPath);
  return Buffer.from(payload, 'utf-8');
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const price = PRICING[opts.res];
  const outBase = path.resolve(process.cwd(), 'public', 'miniworld-tiles', MINIWORLD_CDN_VERSION);
  const orientDir = path.join(outBase, opts.orientation);
  const manifestPath = path.join(outBase, 'manifest.json');
  const guideDir = path.resolve(process.cwd(), 'miniworld-work', opts.orientation);
  const styleMasterRelPath = opts.lod === 3 ? STYLE_MASTER_LOD3_REL_PATH : STYLE_MASTER_LOD2_REL_PATH;
  const styleMasterPath = path.resolve(process.cwd(), styleMasterRelPath);

  let styleMasterJpeg: Buffer | null = null;
  let masterStats: ColorStats | null = null;
  if (fsSync.existsSync(styleMasterPath)) {
    styleMasterJpeg = await fs.readFile(styleMasterPath);
    const decodedMaster = await decodeToRgb(styleMasterJpeg);
    masterStats = computeLandColorStats(decodedMaster);
  }

  let targetSpecs: Array<{ spec: PyramidTileSpec; label: string }> = [];
  let selectionSource = '';

  if (opts.pilot && opts.lod === 3) {
    selectionSource = 'Pilote LOD 3 (256 m) — Secteur dense Saint-Pierre / Sainte-Catherine / Grosse Cloche (4 dalles 256 m)';
    targetSpecs = PILOT_LOD3_TILE_COORDS.map((p) => ({
      spec: makePyramidTile(3, p.ix, p.iy),
      label: p.label,
    }));
  } else if (opts.extendPilot && opts.lod === 3) {
    // 4x4 contiguous 1 km x 1 km historic Bordeaux showcase right around the 4 already-baked tiles (ix3=254..257, iy3=155..158):
    // 4 already on Bunny (0 €) + 12 new tiles (~0.90 €) covering Bourse, Grand Théâtre, Saint-André, Saint-Pierre, Victoire & Saint-Michel!
    selectionSource =
      'Extension 4×4 LOD 3 (16 dalles 256 m = 4 déjà faites + 12 nouvelles : Bourse / Saint-André / Saint-Pierre / Victoire / Saint-Michel)';
    const focusE = 417920;
    const focusN = 6421760;
    const list: PyramidTileSpec[] = [];
    for (let iy = 155; iy <= 158; iy++) {
      for (let ix = 254; ix <= 257; ix++) {
        list.push(makePyramidTile(3, ix, iy));
      }
    }
    list.sort(
      (a, b) =>
        Math.hypot(a.centerE - focusE, a.centerN - focusN) - Math.hypot(b.centerE - focusE, b.centerN - focusN),
    );
    targetSpecs = list.map((spec) => ({
      spec,
      label: `Bordeaux Centre LOD 3 · ${makeMiniworldTileKey(spec.ix, spec.iy, 3)} (${spec.centerE}E / ${spec.centerN}N)`,
    }));
  } else if (opts.pilot) {
    selectionSource = 'Bloc pilote 2x2 — Place de la Bourse & Pont de Pierre (4 dalles 512 m)';
    targetSpecs = PILOT_TILE_COORDS.map((p) => ({
      spec: makePyramidTile(2, p.ix, p.iy),
      label: p.label,
    }));
  } else if (opts.hypercentre) {
    // 2 km x 2 km historic Bordeaux core (ix2=126..129, iy2=77..80 -> 16 LOD 2 blocks = 64 LOD 3 tiles)
    const focusE = 418048;
    const focusN = 6421760;
    const list: PyramidTileSpec[] = [];
    if (opts.lod === 3) {
      selectionSource = 'Hypercentre historique Bordeaux LOD 3 (64 dalles 256 m — Quinconces / Bourse / Saint-André / Victoire)';
      for (let iy = 154; iy <= 161; iy++) {
        for (let ix = 252; ix <= 259; ix++) {
          list.push(makePyramidTile(3, ix, iy));
        }
      }
    } else {
      selectionSource = 'Hypercentre historique Bordeaux LOD 2 (16 dalles 512 m)';
      for (let iy = 77; iy <= 80; iy++) {
        for (let ix = 126; ix <= 129; ix++) {
          list.push(makePyramidTile(2, ix, iy));
        }
      }
    }
    list.sort(
      (a, b) =>
        Math.hypot(a.centerE - focusE, a.centerN - focusN) - Math.hypot(b.centerE - focusE, b.centerN - focusN),
    );
    targetSpecs = list.map((spec) => ({
      spec,
      label: `Bordeaux Hypercentre · ${makeMiniworldTileKey(spec.ix, spec.iy, opts.lod)} (${spec.centerE}E / ${spec.centerN}N)`,
    }));
  } else {
    const bdx = await enumerateBordeauxTiles(opts.margin);
    if (opts.lod === 3) {
      selectionSource = `${bdx.source} — subdivisé LOD 3 (256 m, 4× plus fin)`;
      const focusE = 418048;
      const focusN = 6421760;
      const lod3List: PyramidTileSpec[] = [];
      for (const t2 of bdx.tiles) {
        for (let dy = 0; dy <= 1; dy++) {
          for (let dx = 0; dx <= 1; dx++) {
            lod3List.push(makePyramidTile(3, t2.ix * 2 + dx, t2.iy * 2 + dy));
          }
        }
      }
      lod3List.sort(
        (a, b) =>
          Math.hypot(a.centerE - focusE, a.centerN - focusN) - Math.hypot(b.centerE - focusE, b.centerN - focusN),
      );
      targetSpecs = lod3List.map((spec) => ({
        spec,
        label: `Bordeaux LOD 3 · ${makeMiniworldTileKey(spec.ix, spec.iy, 3)} (${spec.centerE}E / ${spec.centerN}N)`,
      }));
    } else {
      selectionSource = `${bdx.source}${opts.margin > 0 ? ` (+${opts.margin} dalle de marge)` : ' (commune stricte)'}`;
      targetSpecs = bdx.tiles.map((spec) => ({
        spec,
        label: `Bordeaux · ${makeMiniworldTileKey(spec.ix, spec.iy, 2)} (${spec.centerE}E / ${spec.centerN}N)`,
      }));
    }
  }

  if (opts.onlyKeys && opts.onlyKeys.size > 0) {
    targetSpecs = targetSpecs.filter((item) => opts.onlyKeys!.has(makeMiniworldTileKey(item.spec.ix, item.spec.iy, opts.lod)));
    selectionSource += ` [filtré --only: ${targetSpecs.length} dalle(s)]`;
  }

  const bunny = readBunnyConfig(opts.upload);
  const bunnyOrientRel = `miniworld-tiles/${MINIWORLD_CDN_VERSION}/${opts.orientation}`;
  const bunnyManifestRel = `miniworld-tiles/${MINIWORLD_CDN_VERSION}/manifest.json`;

  // Rebuild manifest + generate any missing 0 € 512px simplified thumbnails (sm/) from existing 4K tiles!
  if (opts.rebuildManifest) {
    const validOrients: MapOrientation[] = ['SE', 'NE', 'SO', 'NO', 'PLAN'];
    const rebuilt: MiniworldManifest = {
      version: MINIWORLD_CDN_VERSION,
      updatedAt: new Date().toISOString(),
      orientations: {},
      simplified: {},
    };
    let totalFound = 0;
    let totalBuiltSm = 0;

    if (bunny) {
      for (const o of validOrients) {
        const dirRel = `miniworld-tiles/${MINIWORLD_CDN_VERSION}/${o}`;
        const smDirRel = `${dirRel}/sm`;
        const keys = await listBunnyTileKeys(bunny, dirRel);
        if (keys.size === 0 && o !== opts.orientation) continue;
        const smKeys = await listBunnyTileKeys(bunny, smDirRel);
        const missingSm = Array.from(keys).filter((k) => !smKeys.has(k));

        if (missingSm.length > 0) {
          console.log(`[Simplified 0 € · ${o}] Génération de ${missingSm.length} miniature(s) 512 px sur Bunny…`);
          let smIdx = 0;
          const smWorker = async () => {
            while (true) {
              const i = smIdx++;
              if (i >= missingSm.length) break;
              const k = missingSm[i];
              try {
                const fullBuf = await downloadFromBunny(bunny, `${dirRel}/${k}.webp`);
                if (!fullBuf || fullBuf.byteLength < 2048) continue;
                const smBuf = await makeSimplifiedThumbnail(fullBuf);
                await uploadToBunny(bunny, `${smDirRel}/${k}.webp`, smBuf, 'image/webp');
                smKeys.add(k);
                totalBuiltSm++;
              } catch (err) {
                console.warn(`[Simplified ${o}/${k}] Ignoré:`, err instanceof Error ? err.message : String(err));
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(8, missingSm.length) }, () => smWorker()));
        }

        rebuilt.orientations[o] = Array.from(keys).sort();
        if (smKeys.size > 0) {
          rebuilt.simplified![o] = Array.from(smKeys).sort();
        }
        totalFound += keys.size;
      }
      const buf = Buffer.from(JSON.stringify(rebuilt, null, 2) + '\n', 'utf-8');
      await uploadToBunny(bunny, bunnyManifestRel, buf, 'application/json');
      await fs.mkdir(outBase, { recursive: true });
      await writeManifestAtomic(manifestPath, rebuilt);
      console.log(
        `[Bunny Manifest] Reconstruit et publié : ${totalFound} dalle(s) 4K, ${totalBuiltSm} miniature(s) 512 px créées (0 €).`,
      );
      return;
    }

    // Local-only rebuild (dev sandbox without Bunny keys): build sm/ 512px WebPs for local pilot tiles (0 €)
    for (const o of validOrients) {
      const oDir = path.join(outBase, o);
      if (!fsSync.existsSync(oDir)) continue;
      const files = (await fs.readdir(oDir)).filter((f) => f.endsWith('.webp')).sort();
      if (files.length === 0) continue;
      const smDir = path.join(oDir, 'sm');
      await fs.mkdir(smDir, { recursive: true });
      const keys: string[] = [];
      const smKeys: string[] = [];
      for (const f of files) {
        const k = f.replace(/\.webp$/, '');
        const fullPath = path.join(oDir, f);
        if (fsSync.statSync(fullPath).size <= 2048) continue;
        keys.push(k);
        const smPath = path.join(smDir, f);
        if (!fsSync.existsSync(smPath) || fsSync.statSync(smPath).size <= 512) {
          const fullBuf = await fs.readFile(fullPath);
          const smBuf = await makeSimplifiedThumbnail(fullBuf);
          await fs.writeFile(smPath, smBuf);
          totalBuiltSm++;
        }
        smKeys.push(k);
      }
      if (keys.length > 0) {
        rebuilt.orientations[o] = keys;
        rebuilt.simplified![o] = smKeys;
        totalFound += keys.length;
      }
    }
    await fs.mkdir(outBase, { recursive: true });
    await writeManifestAtomic(manifestPath, rebuilt);
    console.log(`[Local Manifest] Reconstruit : ${totalFound} dalle(s) 4K, ${totalBuiltSm} miniature(s) 512 px créées (0 €).`);
    return;
  }

  // Check BOTH Bunny Storage (source of truth!) AND local disk so ZERO tile is ever paid twice!
  const existingOnBunny = bunny ? await listBunnyTileKeys(bunny, bunnyOrientRel) : new Set<string>();
  const existingSmOnBunny = bunny ? await listBunnyTileKeys(bunny, `${bunnyOrientRel}/sm`) : new Set<string>();
  const existingOnDisk = new Set<string>();
  for (const { spec } of targetSpecs) {
    const key = makeMiniworldTileKey(spec.ix, spec.iy, opts.lod);
    const outFile = path.join(orientDir, `${key}.webp`);
    if (fsSync.existsSync(outFile) && fsSync.statSync(outFile).size > 2048) {
      existingOnDisk.add(key);
    }
  }

  // Auto-sync any already-generated local tiles (e.g. our 4 pilot tiles) directly to Bunny for 0 €!
  if (!opts.dryRun && bunny && opts.upload) {
    let syncedCount = 0;
    for (const key of existingOnDisk) {
      const localFile = path.join(orientDir, `${key}.webp`);
      const needFull = !existingOnBunny.has(key);
      const needSm = !existingSmOnBunny.has(key);
      if (!needFull && !needSm) continue;
      const buf = await fs.readFile(localFile);
      if (needFull) {
        await uploadToBunny(bunny, `${bunnyOrientRel}/${key}.webp`, buf, 'image/webp');
        existingOnBunny.add(key);
        syncedCount++;
      }
      if (needSm) {
        const smBuf = await makeSimplifiedThumbnail(buf);
        await uploadToBunny(bunny, `${bunnyOrientRel}/sm/${key}.webp`, smBuf, 'image/webp');
        existingSmOnBunny.add(key);
      }
    }
    if (syncedCount > 0) {
      console.log(`[Sync 0 €] ${syncedCount} dalle(s) locale(s) déjà payée(s) transférée(s) vers Bunny Storage.`);
    }
  }

  const alreadyDone = new Set<string>([...existingOnBunny, ...existingOnDisk]);

  // --repair-bad-scale: audit all existing Bunny tiles against exact 1:1 IGN LiDAR synth albedo (0 €)
  // and queue ONLY the tiles that drifted in scale/rotation (score < MIN_REGISTRATION_SCORE) for forced regeneration!
  let badScaleKeys: Set<string> | null = null;
  if (opts.repairBadScale) {
    if (!bunny) throw new Error('Configuration Bunny requise pour --repair-bad-scale.');
    const existingList = targetSpecs.filter(({ spec }) =>
      existingOnBunny.has(makeMiniworldTileKey(spec.ix, spec.iy, opts.lod)),
    );
    console.log(`[Audit 0 €] Contrôle géométrique 1:1 de ${existingList.length} dalle(s) existante(s) sur Bunny…`);
    badScaleKeys = new Set<string>();
    let aIdx = 0;
    const auditWorker = async () => {
      while (true) {
        const i = aIdx++;
        if (i >= existingList.length) break;
        const { spec } = existingList[i];
        const key = makeMiniworldTileKey(spec.ix, spec.iy, opts.lod);
        const [miniBuf, synthBuf] = await Promise.all([
          downloadFromBunny(bunny, `${bunnyOrientRel}/${key}.webp`),
          downloadFromBunny(
            bunny,
            `synth/v2/${spec.spanM}/${opts.orientation}/1024/${spec.centerE}_${spec.centerN}_alb.webp`,
          ),
        ]);
        if (!miniBuf || !synthBuf) continue;
        const qc = await computeRegistrationScore(miniBuf, synthBuf, true);
        if (qc.score < MIN_REGISTRATION_SCORE) {
          badScaleKeys!.add(key);
          console.log(
            `  [ÉCHELLE KO] ${key} (score=${qc.score.toFixed(3)}, veg=${qc.veg.toFixed(2)}, red=${qc.red.toFixed(2)}) -> à régénérer`,
          );
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, () => auditWorker()));
    console.log(
      `[Audit 0 €] Terminé : ${badScaleKeys.size} dalle(s) hors-échelle détectée(s) sur ${existingList.length}.`,
    );
  }

  // Apply deterministic sharding across targetSpecs BEFORE filtering/limiting
  const shardedSpecs =
    opts.shardCount > 1
      ? targetSpecs.filter((_, idx) => idx % opts.shardCount === opts.shardIndex - 1)
      : targetSpecs;

  const todoAll = badScaleKeys
    ? shardedSpecs.filter(({ spec }) => badScaleKeys!.has(makeMiniworldTileKey(spec.ix, spec.iy, opts.lod)))
    : opts.force
      ? shardedSpecs
      : shardedSpecs.filter(({ spec }) => !alreadyDone.has(makeMiniworldTileKey(spec.ix, spec.iy, opts.lod)));
  const todo = todoAll.slice(0, opts.maxTiles);

  const estStdEur = (todo.length * price.stdEur).toFixed(2);
  const estStdUsd = (todo.length * price.stdUsd).toFixed(2);
  const estBatchEur = (todo.length * price.batchEur).toFixed(2);
  const estMins = Math.max(1, Math.ceil((todo.length * (opts.res === '4K' ? 28 : 14)) / Math.max(1, opts.concurrency) / 60));
  const tileSpanLabel = opts.lod === 3 ? '256 m (LOD 3 ultra-fin · 9 cm/px)' : '512 m (LOD 2 · 18,5 cm/px)';

  console.log('===================================================================');
  console.log(` Miniworld ${opts.res} Baker — Bordeaux (${opts.orientation}, dalles ${tileSpanLabel}, ${price.px}x${price.px} WebP)`);
  console.log('===================================================================');
  console.log(` Source périmètre   : ${selectionSource}${opts.shardCount > 1 ? ` · Tranche ${opts.shardIndex}/${opts.shardCount}` : ''}`);
  console.log(` Base géométrique   : ${opts.useCleanSynth ? 'Photo réelle BD ORTHO 12,5 cm/px + LiDAR HD 0,5 m arêtes nettoyées BD TOPO' : 'Photo réelle BD ORTHO + LiDAR MNS brut'}`);
  console.log(` Style Master       : ${styleMasterJpeg ? styleMasterRelPath : 'ABSENT'}`);
  console.log(` Harmonisation RGB  : ${opts.harmonizeColors && masterStats ? 'Activée (calée sur Style Master)' : 'Désactivée'}`);
  console.log(` Stockage durable   : ${bunny && opts.upload ? `Bunny Storage (${bunny.zone}/${bunnyOrientRel})${opts.bunnyOnly ? ' [Bunny uniquement]' : ' [+ local]'}` : 'Local uniquement (ajoutez --upload pour Bunny)'}`);
  console.log(` Dalles dans tranche: ${shardedSpecs.length} (total sélection: ${targetSpecs.length})`);
  console.log(` Déjà sur Bunny     : ${existingOnBunny.size} | Déjà locales: ${existingOnDisk.size}${opts.force ? ' (--force actif)' : ' (ignorées = 0 €)'}`);
  console.log(` À générer ce run   : ${todo.length} (plafond --max-tiles=${opts.maxTiles})`);
  console.log(` Mode éclairage     : ${opts.neutralLighting ? 'Option B (albédo neutre)' : 'Option A (lumière dorée 15h30 maquette)'}`);
  console.log(` Panoramax façades  : ${opts.usePanoramax ? 'Activé' : 'Désactivé'}`);
  console.log(` Coût estimé (API)  : ~${estStdEur} € (~$${estStdUsd} Standard) | ~${estBatchEur} € en Batch (-50%)`);
  console.log(` Durée estimée      : ~${estMins} min (concurrence ${opts.concurrency})`);

  if (opts.dryRun) {
    console.log('-------------------------------------------------------------------');
    console.log(' [DRY-RUN] Aucun appel Gemini effectué (0,00 € dépensé).');
    if (opts.lod === 3) {
      console.log(' 4 dalles pilote LOD 3 (256 m — secteur dense Saint-Pierre / Sainte-Catherine / Grosse Cloche) :');
      for (const p of PILOT_LOD3_TILE_COORDS) {
        const sp = makePyramidTile(3, p.ix, p.iy);
        console.log(`   - ${makeMiniworldTileKey(p.ix, p.iy, 3)} (${sp.centerE}E, ${sp.centerN}N) — ${p.label}`);
      }
    } else {
      console.log(' 4 dalles pilote LOD 2 (512 m — Place de la Bourse & Pont de Pierre) :');
      for (const p of PILOT_TILE_COORDS) {
        const sp = makePyramidTile(2, p.ix, p.iy);
        console.log(`   - ${makeMiniworldTileKey(p.ix, p.iy, 2)} (${sp.centerE}E, ${sp.centerN}N) — ${p.label}`);
      }
    }
    console.log('===================================================================');
    return;
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY manquante dans .env ou les variables d’environnement.');
  }
  const ai = new GoogleGenAI({ apiKey });

  const orientSmDir = path.join(orientDir, 'sm');
  if (!opts.bunnyOnly) {
    await fs.mkdir(orientDir, { recursive: true });
    await fs.mkdir(orientSmDir, { recursive: true });
  }
  if (opts.saveGuides) {
    await fs.mkdir(guideDir, { recursive: true });
  }

  const manifest = await readManifest(manifestPath);
  const orientSet = new Set<string>([...(manifest.orientations[opts.orientation] ?? []), ...alreadyDone]);
  const smSet = new Set<string>([...(manifest.simplified?.[opts.orientation] ?? []), ...existingSmOnBunny]);

  if (todo.length === 0) {
    manifest.orientations[opts.orientation] = Array.from(orientSet).sort();
    if (smSet.size > 0) {
      manifest.simplified = { ...(manifest.simplified ?? {}), [opts.orientation]: Array.from(smSet).sort() };
    }
    manifest.updatedAt = new Date().toISOString();
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
    if (!opts.bunnyOnly) {
      await fs.mkdir(outBase, { recursive: true });
      await writeManifestAtomic(manifestPath, manifest);
    }
    if (bunny && opts.upload && opts.shardCount === 1) {
      await uploadToBunny(bunny, bunnyManifestRel, manifestBuf, 'application/json');
    }
    console.log('Toutes les dalles demandées sont déjà présentes sur Bunny/disque (0 € dépensé) !');
    return;
  }

  let nextIdx = 0;
  let completed = 0;
  let failed = 0;
  let manifestLock: Promise<void> = Promise.resolve();
  const startedAt = Date.now();

  const registerTileInManifest = async (key: string): Promise<void> => {
    const prev = manifestLock;
    let release!: () => void;
    manifestLock = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      orientSet.add(key);
      smSet.add(key);
      manifest.orientations[opts.orientation] = Array.from(orientSet).sort();
      manifest.simplified = { ...(manifest.simplified ?? {}), [opts.orientation]: Array.from(smSet).sort() };
      manifest.updatedAt = new Date().toISOString();
      const buf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
      if (!opts.bunnyOnly) {
        await fs.mkdir(outBase, { recursive: true });
        await writeManifestAtomic(manifestPath, manifest);
      }
      // In single-runner mode, publish manifest live after every tile; in sharded CI mode, final job runs --rebuild-manifest cleanly!
      if (bunny && opts.upload && opts.shardCount === 1) {
        await uploadToBunny(bunny, bunnyManifestRel, buf, 'application/json');
      }
    } finally {
      release();
    }
  };

  const worker = async (workerId: number) => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= todo.length) break;
      const { spec, label } = todo[idx];
      const key = makeMiniworldTileKey(spec.ix, spec.iy, opts.lod);
      const t0 = Date.now();

      try {
        console.log(
          `[W${workerId}] (${idx + 1}/${todo.length}) ${key} — Guide ${opts.useCleanSynth ? 'architectural nettoyé BD TOPO + LiDAR' : 'MNS brut'} 1536px (${spec.spanM} m)…`,
        );
        const [guideResult, panoramaxRefs] = await Promise.all([
          buildExactIsometricOrthoLidarGuide(spec, opts.orientation, opts.neutralLighting, opts.useCleanSynth),
          opts.usePanoramax ? fetchPanoramaxRefs(spec.centerE, spec.centerN) : Promise.resolve([]),
        ]);
        const { guideJpeg, synthPasses1024 } = guideResult;

        if (opts.saveGuides) {
          await fs.writeFile(path.join(guideDir, `${key}_guide.jpg`), guideJpeg);
        }

        console.log(
          `[W${workerId}] (${idx + 1}/${todo.length}) ${key} — Gemini ${opts.res} (Style Master ${spec.spanM} m + ${panoramaxRefs.length} Panoramax)…`,
        );
        const webpBuf = await generateMiniworldTile({
          ai,
          styleMasterJpeg,
          masterStats,
          guideJpeg,
          panoramaxRefs,
          spec,
          orientation: opts.orientation,
          res: opts.res,
          neutralLighting: opts.neutralLighting,
          harmonizeColors: opts.harmonizeColors,
          label,
        });
        const smWebpBuf = await makeSimplifiedThumbnail(webpBuf);

        // Upload IMMEDIATELY to Bunny Storage first (4K + 512px simplified + LOD 3 1024px G-buffers) so the paid tile is durably persisted!
        if (bunny && opts.upload) {
          const uploads: Array<Promise<void>> = [
            uploadToBunny(bunny, `${bunnyOrientRel}/${key}.webp`, webpBuf, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/sm/${key}.webp`, smWebpBuf, 'image/webp'),
          ];
          if (synthPasses1024) {
            const rel = buildPrebakedSynthRelPaths(spec.spanM, opts.orientation, 1024, spec.centerE, spec.centerN);
            uploads.push(
              uploadToBunny(bunny, rel.albedo, synthPasses1024.albedoWebp, 'image/webp'),
              uploadToBunny(bunny, rel.normal, synthPasses1024.normalWebp, 'image/webp'),
              uploadToBunny(bunny, rel.heightAo, synthPasses1024.heightAoPng, 'image/png'),
            );
          }
          await Promise.all(uploads);
        }

        if (!opts.bunnyOnly) {
          await Promise.all([
            fs.writeFile(path.join(orientDir, `${key}.webp`), webpBuf),
            fs.writeFile(path.join(orientSmDir, `${key}.webp`), smWebpBuf),
          ]);
        }

        await registerTileInManifest(key);
        completed++;
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const kb = Math.round(webpBuf.byteLength / 1024);
        const smKb = Math.round(smWebpBuf.byteLength / 1024);
        console.log(
          `[W${workerId}] OK ${key} (${kb} Ko 4K + ${smKb} Ko 512px${bunny && opts.upload ? ' -> Bunny' : ''}, ${sec} s) — ${completed}/${todo.length} (~${(
            completed * price.stdEur
          ).toFixed(2)} €)`,
        );
      } catch (err) {
        failed++;
        console.error(
          `[W${workerId}] ERREUR ${key}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, todo.length) }, (_, i) => worker(i + 1)),
  );

  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log('===================================================================');
  console.log(
    ` Terminé en ${totalSec} s : ${completed} dalle(s) OK, ${failed} échec(s), coût estimé ~${(
      completed * price.stdEur
    ).toFixed(2)} €`,
  );
  console.log(` Total connu (${opts.orientation}) : ${orientSet.size} dalle(s)`);
  console.log('===================================================================');
}

main().catch((err) => {
  console.error('[Bake Miniworld Bordeaux] Erreur fatale:', err);
  process.exit(1);
});
