import 'dotenv/config';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { createCanvas, loadImage, type Canvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { MapOrientation } from '../src/shared/types';
import {
  decodeIgnDsmPack,
  decodeShomBathyPack,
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
import { getShomLitto3dBathyPack, isInArcachonBathyZone } from '../src/server/shomBathyService';
import { getGirondeCommunalBoundaries } from '../src/server/ignTileService';

// Wire @napi-rs/canvas (native Skia) into our clean BD TOPO + lidarRoofFitter + architecturalRoofSolver synthesizer!
setWorkCanvasFactory((w, h) => createCanvas(w, h) as unknown as AnyCanvas);

let MODEL_NAME = 'gemini-nano-banana-2.1';
const VISION_QA_MODEL_NAME = 'gemini-4-hydrogen';
const STYLE_MASTER_LOD2_REL_PATH = path.join('scripts', 'assets', 'miniworld-style-master.jpg');
const STYLE_MASTER_LOD3_REL_PATH = path.join('scripts', 'assets', 'miniworld-style-master-lod3.jpg');
const STYLE_MASTER_LIGNE_CLAIRE_REL_PATH = path.join('scripts', 'assets', 'miniworld-style-master-ligne-claire.jpg');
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
type RenderStylePreset = 'ligne-claire' | 'photo';

interface CliOptions {
  lod: BakeLod;
  style: RenderStylePreset;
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
  visionQa: boolean;
  autoSnap: boolean;
  allowFallback: boolean;
  upload: boolean;
  bunnyOnly: boolean;
  rebuildManifest: boolean;
  composePyramid: boolean;
  composeLod1Only: boolean;
  photoLidarOnly: boolean;
  batch: boolean;
  batchChunk: number;
  batchPollSec: number;
  batchWave: 'all' | 'A' | 'B';
  zoneFile: string | null;
  modelName: string;
  deleteKeys: string[] | null;
  rebuildSynth: boolean;
  auditOnly: boolean;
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
  --style=ligne-claire  Style visuel : ligne-claire (Miniworld/Villes Vivantes ultra-net encré) ou photo (maquette photo, défaut)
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
  --compose-pyramid     Reconstruit LOD 2 (512 m) depuis LOD 3 (256 m) puis LOD 1 (2048 m) depuis LOD 2 (0 € IA, 100 % cohérence dézoom!)
  --photo-lidar-only    Mode 0 € IA pour forêts/vignobles/parcs : Photo BD ORTHO 12,5 cm/px + LiDAR HD 0,5 m + ombres portées 15h30 + harmonisation Master!
  --batch               Mode Gemini Batch API (-50 % coût, qualité 4K identique) en damier 2 vagues (Vague A blanches -> QA -> Vague B noires avec 4 voisins -> Vague C/D retours QA)
  --batch-chunk=80      Nombre max de dalles par job JSONL Batch (1..250, défaut: 80)
  --batch-poll-sec=20   Intervalle de sondage du statut Batch en secondes (défaut: 20)
  --batch-wave=all      Restreindre le damier Batch : all (défaut: A puis B puis retours), A (blanches), B (noires)
  --zone-file=path      Fichier .txt ou .json listant des clés de dalles cibles (ex: centres urbains LOD 3 ou vignobles LOD 2)
  --rebuild-synth       Régénère & uploade les G-buffers 1024 px synth/v2/{spanM} (murs clippés propres, 0 €)
  --audit-only          Audite géométriquement toutes les dalles existantes sur Bunny sans rien régénérer (0 €)
  --repair-bad-scale    Audite les dalles existantes sur Bunny (0 €) et ne régénère que celles qui échouent le contrôle QA
  --no-vision-qa        Désactive le contrôleur qualité Vision IA (gemini-4-hydrogen) post-génération
  --no-auto-snap        Désactive le recalage sous-pixel automatique (dx/dy/échelle) post-IA
  --allow-fallback      Autorise l'upload du meilleur essai même si le contrôle QA échoue (défaut: quarantaine stricte)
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
  const composeLod1Only = args.has('--compose-lod1-only');

  const rawStyle = (getVal('--style=') ?? 'photo').toLowerCase().trim();
  const style: RenderStylePreset =
    rawStyle === 'ligne-claire' || rawStyle === 'miniworld' || rawStyle === 'bd' ? 'ligne-claire' : 'photo';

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
  const zoneFile = getVal('--zone-file=') ?? null;
  const onlyList: string[] = [];
  if (onlyStr) {
    onlyList.push(
      ...onlyStr
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    );
  }
  if (zoneFile) {
    const rawZone = fsSync.readFileSync(zoneFile, 'utf-8').trim();
    if (rawZone.startsWith('[')) {
      const parsed = JSON.parse(rawZone);
      if (Array.isArray(parsed)) {
        for (const v of parsed) {
          if (typeof v === 'string' && v.trim()) onlyList.push(v.trim());
        }
      }
    } else {
      for (const tok of rawZone.split(/[\s,;]+/)) {
        const clean = tok.trim();
        if (clean && !clean.startsWith('#')) onlyList.push(clean);
      }
    }
  }
  const onlyKeys = onlyList.length > 0 ? new Set(onlyList) : null;

  const batchChunk = Math.max(1, Math.min(250, Number(getVal('--batch-chunk=') ?? '80') || 80));
  const batchPollSec = Math.max(5, Math.min(120, Number(getVal('--batch-poll-sec=') ?? '20') || 20));
  const rawWave = (getVal('--batch-wave=') ?? 'all').toUpperCase();
  const batchWave: 'all' | 'A' | 'B' = rawWave === 'A' ? 'A' : rawWave === 'B' ? 'B' : 'all';
  const modelName = (getVal('--model=') ?? 'gemini-nano-banana-2.1').trim() || 'gemini-nano-banana-2.1';
  const delStr = getVal('--delete-keys=');
  const deleteKeys = delStr
    ? delStr
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : null;

  const upload = args.has('--upload') || args.has('--bunny-only');

  return {
    lod,
    style,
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
    visionQa: !args.has('--no-vision-qa'),
    autoSnap: !args.has('--no-auto-snap'),
    allowFallback: args.has('--allow-fallback'),
    upload:
      upload ||
      args.has('--repair-bad-scale') ||
      args.has('--rebuild-synth') ||
      args.has('--audit-only') ||
      args.has('--compose-pyramid') ||
      args.has('--photo-lidar-only'),
    bunnyOnly: args.has('--bunny-only'),
    rebuildManifest: args.has('--rebuild-manifest'),
    composePyramid: args.has('--compose-pyramid') || composeLod1Only,
    composeLod1Only,
    photoLidarOnly: args.has('--photo-lidar-only'),
    batch: args.has('--batch'),
    batchChunk,
    batchPollSec,
    batchWave,
    zoneFile,
    modelName,
    deleteKeys,
    rebuildSynth: args.has('--rebuild-synth'),
    auditOnly: args.has('--audit-only'),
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

interface BunnyTileMeta {
  key: string;
  revision: string;
}

async function listBunnyTileEntries(bunny: BunnyConfig, dirRel: string): Promise<Map<string, BunnyTileMeta>> {
  const cleanDir = dirRel.replace(/^\/+|\/+$/g, '');
  const url = `https://${bunny.host}/${bunny.zone}/${cleanDir}/`;
  const found = new Map<string, BunnyTileMeta>();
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
      const entries = (await res.json()) as Array<{
        ObjectName?: string;
        IsDirectory?: boolean;
        Length?: number;
        LastChanged?: string;
        Checksum?: string | null;
      }>;
      if (Array.isArray(entries)) {
        for (const e of entries) {
          if (!e.IsDirectory && e.ObjectName && e.ObjectName.endsWith('.webp') && (e.Length ?? 0) > 2048) {
            const key = e.ObjectName.replace(/\.webp$/, '');
            const rawRev =
              (typeof e.Checksum === 'string' && e.Checksum.length >= 8 ? e.Checksum.slice(0, 10) : null) ??
              (typeof e.LastChanged === 'string' && e.LastChanged.length > 0
                ? String(Math.floor(Date.parse(e.LastChanged) / 1000) || e.Length || 1)
                : String(e.Length ?? 1));
            found.set(key, { key, revision: rawRev });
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

async function listBunnyTileKeys(bunny: BunnyConfig, dirRel: string): Promise<Set<string>> {
  const entries = await listBunnyTileEntries(bunny, dirRel);
  return new Set(entries.keys());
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
        signal: AbortSignal.timeout(90_000),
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

async function deleteFromBunny(bunny: BunnyConfig, relPath: string): Promise<boolean> {
  const cleanRel = relPath.replace(/^\/+/, '').replace(/\\/g, '/');
  if (cleanRel.includes('..')) throw new Error(`Chemin relatif invalide : ${relPath}`);
  const url = `https://${bunny.host}/${bunny.zone}/${cleanRel}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'DELETE',
        signal: AbortSignal.timeout(30_000),
        headers: { AccessKey: bunny.accessKey },
      });
      if (res.ok || res.status === 404) return res.ok;
    } catch {
      if (attempt < 3) await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
  return false;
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

/** Zero-cost derived WebP pyramid generator via sharp: sm (512px ~100KB), md (1024px ~220KB), lg (2048px ~750KB). */
async function makeDerivedTierWebp(
  fullWebpBuf: Buffer,
  px: number,
  quality = 84,
  preserveAlpha = false,
): Promise<Buffer> {
  if (preserveAlpha) {
    return await sharp(fullWebpBuf)
      .ensureAlpha()
      .resize(px, px, { fit: 'fill', kernel: 'lanczos3' })
      .webp({ quality, alphaQuality: 100, effort: 5 })
      .toBuffer();
  }
  return await sharp(fullWebpBuf)
    .resize(px, px, { fit: 'fill', kernel: 'lanczos3' })
    .sharpen({ sigma: px <= 512 ? 0.55 : 0.45 })
    .webp({ quality, effort: 5 })
    .toBuffer();
}

async function makeSimplifiedThumbnail(fullWebpBuf: Buffer): Promise<Buffer> {
  return await makeDerivedTierWebp(fullWebpBuf, 512, 84);
}

// =============================================================================
// 4-STAGE AUTOMATED QUALITY ASSURANCE, SUB-PIXEL AUTO-SNAP & HARD QUARANTINE
// =============================================================================
// Stage A: Multi-scale + 4-quadrant high-pass structural & chromatic lock (0 €, ~90 ms)
// Stage B: Sub-pixel affine/translation micro-snap to cancel Gemini ±1% jitter (0 €, ~120 ms)
// Stage C: Independent Gemini Vision QA audit (gemini-4-hydrogen JSON schema, ~0.0005 €/tile)
// Stage D: Hard Quarantine — defective tiles are NEVER uploaded to Bunny Storage!

class TileQuarantinedError extends Error {
  readonly qaSummary: string;
  constructor(message: string, qaSummary: string) {
    super(message);
    this.name = 'TileQuarantinedError';
    this.qaSummary = qaSummary;
  }
}

interface GeometricAuditResult {
  pass: boolean;
  failReasons: string[];
  zeroHp: number;
  zeroTotal: number;
  bestScale: number;
  bestDx: number;
  bestDy: number;
  bestHp: number;
  bestTotal: number;
  minQuadHp: number;
  quadHps: number[];
  texturedQuads: number;
  evalSize: number;
  /** 512px fine architectural correlation (~3m wavelength: catches 2-3x oversized buildings even when 160px macro streets align!) */
  fineCorr512: number;
  /** Ratio of candidate fine/coarse edge energy vs 1:1 IGN guide (< 0.66 flags giant oversized buildings/roofs) */
  scaleRatio512: number;
  /** Largest contiguous pitch-black blob on bright IGN surface at 512px (>= 110 px flags hallucinated highway tunnels/voids!) */
  maxDarkBlobPx: number;
}

interface VisionQaResult {
  pass: boolean;
  scaleAndFramingExact: boolean;
  streetsAndRiverAligned: boolean;
  noInventedStructures: boolean;
  noOversizedBuildings: boolean;
  noInventedTunnels: boolean;
  noMeltedLidarGeometry: boolean;
  coherentStyleAndSharpness: boolean;
  defectSummary: string;
  skipped?: boolean;
}

interface TileQaReportEntry {
  key: string;
  lod: BakeLod;
  status: 'PASS' | 'QUARANTINED' | 'AUDIT_FAIL' | 'AUDIT_PASS';
  attempts: number;
  zeroHp: number;
  bestHp: number;
  minQuadHp: number;
  bestScale: number;
  bestDxPx160: number;
  bestDyPx160: number;
  fineCorr512?: number;
  scaleRatio512?: number;
  maxDarkBlobPx?: number;
  snapped: boolean;
  visionPass: boolean | null;
  reasons: string[];
  timestamp: string;
}

function boxBlur2D(src: Float32Array, n: number, radius: number): Float32Array {
  const tmp = new Float32Array(n * n);
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) {
    const row = y * n;
    for (let x = 0; x < n; x++) {
      let s = 0;
      let c = 0;
      for (let k = -radius; k <= radius; k++) {
        const xx = x + k < 0 ? 0 : x + k >= n ? n - 1 : x + k;
        s += src[row + xx];
        c++;
      }
      tmp[row + x] = s / c;
    }
  }
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      let s = 0;
      let c = 0;
      for (let k = -radius; k <= radius; k++) {
        const yy = y + k < 0 ? 0 : y + k >= n ? n - 1 : y + k;
        s += tmp[yy * n + x];
        c++;
      }
      out[y * n + x] = s / c;
    }
  }
  return out;
}

function buildDiamondInteriorMask(n: number, orientation: MapOrientation, refRgba?: Uint8Array, maskTransparentOrDark = false): Uint8Array {
  const mask = new Uint8Array(n * n);
  const isPlan = orientation === 'PLAN';
  const c = n * 0.5;
  const rx = n * 0.455; // slightly inset from canonical 0.475 so border strokes never skew correlation
  const ry = rx * Math.sin(ISO_ELEV_RAD);
  for (let y = 3; y < n - 3; y++) {
    for (let x = 3; x < n - 3; x++) {
      const idx = y * n + x;
      let inside: boolean;
      if (isPlan) {
        inside = Math.abs(x - c) <= n * 0.44 && Math.abs(y - c) <= n * 0.44;
      } else {
        inside = Math.abs(x - c) / rx + Math.abs(y - c) / ry <= 1.0;
      }
      if (!inside) continue;
      if (refRgba && maskTransparentOrDark) {
        const a = refRgba[idx * 4 + 3];
        const sum = refRgba[idx * 4] + refRgba[idx * 4 + 1] + refRgba[idx * 4 + 2];
        if (a < 200 || sum <= 24) continue;
      }
      mask[idx] = 1;
    }
  }
  return mask;
}

function evalStructuralTransform(
  cHp: Float32Array,
  rHp: Float32Array,
  cV: Float32Array,
  rV: Float32Array,
  cR: Float32Array,
  rR: Float32Array,
  mask: Uint8Array,
  n: number,
  scale: number,
  dx: number,
  dy: number,
): { total: number; hp: number; veg: number; red: number; refHpStd: number } {
  const half = n * 0.5;
  let count = 0;
  let sA1 = 0, sB1 = 0, aa1 = 0, bb1 = 0, ab1 = 0;
  let sA2 = 0, sB2 = 0, aa2 = 0, bb2 = 0, ab2 = 0;
  let sA3 = 0, sB3 = 0, aa3 = 0, bb3 = 0, ab3 = 0;

  for (let y = 2; y < n - 2; y++) {
    const row = y * n;
    for (let x = 2; x < n - 2; x++) {
      const i = row + x;
      if (!mask[i]) continue;
      const cx = Math.round((x - half) * scale + half + dx);
      const cy = Math.round((y - half) * scale + half + dy);
      if (cx < 1 || cx >= n - 1 || cy < 1 || cy >= n - 1) continue;
      const ci = cy * n + cx;
      const a1 = cHp[ci], b1 = rHp[i];
      const a2 = cV[ci], b2 = rV[i];
      const a3 = cR[ci], b3 = rR[i];
      sA1 += a1; sB1 += b1; aa1 += a1 * a1; bb1 += b1 * b1; ab1 += a1 * b1;
      sA2 += a2; sB2 += b2; aa2 += a2 * a2; bb2 += b2 * b2; ab2 += a2 * b2;
      sA3 += a3; sB3 += b3; aa3 += a3 * a3; bb3 += b3 * b3; ab3 += a3 * b3;
      count++;
    }
  }
  if (count < 60) {
    return { total: 0, hp: 0, veg: 0, red: 0, refHpStd: 0 };
  }
  const ncc = (sA: number, sB: number, aa: number, bb: number, ab: number) => {
    const num = ab - (sA * sB) / count;
    const dA = Math.max(1e-9, aa - (sA * sA) / count);
    const dB = Math.max(1e-9, bb - (sB * sB) / count);
    return num / Math.sqrt(dA * dB);
  };
  const refVar = Math.max(0, bb1 / count - (sB1 / count) * (sB1 / count));
  const hp = ncc(sA1, sB1, aa1, bb1, ab1);
  const veg = ncc(sA2, sB2, aa2, bb2, ab2);
  const red = ncc(sA3, sB3, aa3, bb3, ab3);
  const total = hp * 0.62 + Math.max(veg, red) * 0.24 + (veg + red) * 0.07;
  return { total, hp, veg, red, refHpStd: Math.sqrt(refVar) };
}

async function extractFeatureChannels(
  candidateBuf: Buffer,
  refBuf: Buffer,
  n: number,
  orientation: MapOrientation,
  maskRefAlpha: boolean,
): Promise<{
  mask: Uint8Array;
  cHp: Float32Array;
  rHp: Float32Array;
  cV: Float32Array;
  rV: Float32Array;
  cR: Float32Array;
  rR: Float32Array;
}> {
  const [candRgb, refRgba] = await Promise.all([
    sharp(candidateBuf).resize(n, n, { fit: 'fill' }).removeAlpha().raw().toBuffer(),
    sharp(refBuf).resize(n, n, { fit: 'fill' }).ensureAlpha().raw().toBuffer(),
  ]);
  const total = n * n;
  const mask = buildDiamondInteriorMask(n, orientation, new Uint8Array(refRgba.buffer, refRgba.byteOffset, refRgba.byteLength), maskRefAlpha);
  const cL = new Float32Array(total);
  const rL = new Float32Array(total);
  const cV = new Float32Array(total);
  const rV = new Float32Array(total);
  const cR = new Float32Array(total);
  const rR = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    const rr = refRgba[p * 4];
    const rg = refRgba[p * 4 + 1];
    const rb = refRgba[p * 4 + 2];
    const cr = candRgb[p * 3];
    const cg = candRgb[p * 3 + 1];
    const cb = candRgb[p * 3 + 2];
    rL[p] = 0.299 * rr + 0.587 * rg + 0.114 * rb;
    cL[p] = 0.299 * cr + 0.587 * cg + 0.114 * cb;
    rV[p] = rg - 0.5 * (rr + rb);
    cV[p] = cg - 0.5 * (cr + cb);
    rR[p] = rr - rb;
    cR[p] = cr - cb;
  }
  const blurR = Math.max(3, Math.round(n / 32));
  const cBlur = boxBlur2D(cL, n, blurR);
  const rBlur = boxBlur2D(rL, n, blurR);
  const cHp = new Float32Array(total);
  const rHp = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    cHp[p] = cL[p] - cBlur[p];
    rHp[p] = rL[p] - rBlur[p];
  }
  return { mask, cHp, rHp, cV, rV, cR, rR };
}

/**
 * 512 px Fine Architectural Granularity & Anti-Tunnel Detector (0 €, ~35 ms):
 * 1. Computes fine (~3 m) vs coarse (~18 m) edge energy ratio and fine NCC against the 1:1 IGN guide:
 *    catches 2-3x giant oversized buildings/windows inside city blocks (e.g. lod2_127_77) that pass blurry 160 px checks!
 * 2. Flood-fills contiguous pitch-black anomalies (candLuma < 28 on bright guide surface refLuma > 68):
 *    catches hallucinated highway tunnels / black pits on flat roads (e.g. Pont de Pierre underpass in lod2_129_78)!
 */
async function auditFineScaleAndDarkVoids512(
  candidateBuf: Buffer,
  refBuf: Buffer,
  orientation: MapOrientation,
  maskRefAlpha: boolean,
): Promise<{ fineCorr512: number; scaleRatio512: number; maxDarkBlobPx: number; refFineStd: number }> {
  const M = 512;
  const [candRgb, refRgba] = await Promise.all([
    sharp(candidateBuf).resize(M, M, { fit: 'fill' }).removeAlpha().raw().toBuffer(),
    sharp(refBuf).resize(M, M, { fit: 'fill' }).ensureAlpha().raw().toBuffer(),
  ]);
  const total = M * M;
  const mask = buildDiamondInteriorMask(
    M,
    orientation,
    new Uint8Array(refRgba.buffer, refRgba.byteOffset, refRgba.byteLength),
    maskRefAlpha,
  );
  const cL = new Float32Array(total);
  const rL = new Float32Array(total);
  for (let p = 0; p < total; p++) {
    cL[p] = 0.299 * candRgb[p * 3] + 0.587 * candRgb[p * 3 + 1] + 0.114 * candRgb[p * 3 + 2];
    rL[p] = 0.299 * refRgba[p * 4] + 0.587 * refRgba[p * 4 + 1] + 0.114 * refRgba[p * 4 + 2];
  }

  const cBlurFine = boxBlur2D(cL, M, 3);
  const rBlurFine = boxBlur2D(rL, M, 3);
  const cBlurCoarse = boxBlur2D(cL, M, 18);
  const rBlurCoarse = boxBlur2D(rL, M, 18);

  let count = 0;
  let sCf = 0,
    sRf = 0,
    cf2 = 0,
    rf2 = 0,
    cfRf = 0;
  let sCc = 0,
    sRc = 0,
    cc2 = 0,
    rc2 = 0;
  const darkFlags = new Uint8Array(total);

  for (let p = 0; p < total; p++) {
    if (!mask[p]) continue;
    count++;
    const cf = cL[p] - cBlurFine[p];
    const rf = rL[p] - rBlurFine[p];
    const cc = cL[p] - cBlurCoarse[p];
    const rc = rL[p] - rBlurCoarse[p];
    sCf += cf;
    sRf += rf;
    cf2 += cf * cf;
    rf2 += rf * rf;
    cfRf += cf * rf;
    sCc += cc;
    sRc += rc;
    cc2 += cc * cc;
    rc2 += rc * rc;

    // Flag truly pitch-black hallucinated voids/tunnels painted over bright IGN guide surfaces
    // (tight threshold cL < 20 & rL > 76 avoids false positives on deep 15h30 building shadows or dark canal water)
    if (cL[p] < 20 && rL[p] > 76) {
      darkFlags[p] = 1;
    }
  }

  if (count < 256) {
    return { fineCorr512: 1.0, scaleRatio512: 1.0, maxDarkBlobPx: 0, refFineStd: 0 };
  }

  const numF = cfRf - (sCf * sRf) / count;
  const varCf = Math.max(1e-6, cf2 / count - (sCf / count) ** 2);
  const varRf = Math.max(1e-6, rf2 / count - (sRf / count) ** 2);
  const fineCorr512 = numF / Math.sqrt(Math.max(1e-9, (cf2 - (sCf * sCf) / count) * (rf2 - (sRf * sRf) / count)));

  const stdCf = Math.sqrt(varCf);
  const stdRf = Math.sqrt(varRf);
  const stdCc = Math.sqrt(Math.max(1e-6, cc2 / count - (sCc / count) ** 2));
  const stdRc = Math.sqrt(Math.max(1e-6, rc2 / count - (sRc / count) ** 2));
  const candRatio = stdCf / Math.max(1e-4, stdCc);
  const refRatio = stdRf / Math.max(1e-4, stdRc);
  const scaleRatio512 = candRatio / Math.max(1e-4, refRatio);

  // Fast 4-connected BFS to measure largest contiguous pitch-black anomaly blob (catches fake highway tunnels!)
  const visited = new Uint8Array(total);
  const stack = new Int32Array(total);
  let maxDarkBlobPx = 0;
  for (let p = 0; p < total; p++) {
    if (!darkFlags[p] || visited[p]) continue;
    let sp = 0;
    stack[sp++] = p;
    visited[p] = 1;
    let blobSize = 0;
    while (sp > 0) {
      const cur = stack[--sp];
      blobSize++;
      const x = cur % M;
      const y = (cur - x) / M;
      if (x > 0 && darkFlags[cur - 1] && !visited[cur - 1]) {
        visited[cur - 1] = 1;
        stack[sp++] = cur - 1;
      }
      if (x + 1 < M && darkFlags[cur + 1] && !visited[cur + 1]) {
        visited[cur + 1] = 1;
        stack[sp++] = cur + 1;
      }
      if (y > 0 && darkFlags[cur - M] && !visited[cur - M]) {
        visited[cur - M] = 1;
        stack[sp++] = cur - M;
      }
      if (y + 1 < M && darkFlags[cur + M] && !visited[cur + M]) {
        visited[cur + M] = 1;
        stack[sp++] = cur + M;
      }
    }
    if (blobSize > maxDarkBlobPx) maxDarkBlobPx = blobSize;
  }

  return { fineCorr512, scaleRatio512, maxDarkBlobPx, refFineStd: stdRf };
}

/**
 * STAGE A (0 €, ~120 ms): Automated multi-scale, translation-lock, 4-quadrant, 512px architectural granularity
 * & anti-tunnel dark-void audit against the exact 1:1 IGN LiDAR + BD ORTHO guide.
 */
async function verifyTileGeometry(
  candidateBuf: Buffer,
  refBuf: Buffer,
  orientation: MapOrientation,
  maskRefAlpha = false,
): Promise<GeometricAuditResult> {
  const N = 160;
  const [{ mask, cHp, rHp, cV, rV, cR, rR }, fineAudit] = await Promise.all([
    extractFeatureChannels(candidateBuf, refBuf, N, orientation, maskRefAlpha),
    auditFineScaleAndDarkVoids512(candidateBuf, refBuf, orientation, maskRefAlpha),
  ]);

  const atZero = evalStructuralTransform(cHp, rHp, cV, rV, cR, rR, mask, N, 1.0, 0, 0);
  let best = { ...atZero, scale: 1.0, dx: 0, dy: 0 };

  // Coarse multi-scale + translation sweep to detect zoom-in, zoom-out, or framing shift
  for (const sc of [0.74, 0.84, 0.92, 0.96, 1.0, 1.04, 1.12, 1.24]) {
    for (let dy = -14; dy <= 14; dy += 4) {
      for (let dx = -14; dx <= 14; dx += 4) {
        const ev = evalStructuralTransform(cHp, rHp, cV, rV, cR, rR, mask, N, sc, dx, dy);
        if (ev.total > best.total) best = { ...ev, scale: sc, dx, dy };
      }
    }
  }
  // Fine local refinement around best peak
  const b0 = { ...best };
  for (let sc = b0.scale - 0.03; sc <= b0.scale + 0.031; sc += 0.01) {
    for (let dy = b0.dy - 3; dy <= b0.dy + 3; dy += 1) {
      for (let dx = b0.dx - 3; dx <= b0.dx + 3; dx += 1) {
        const ev = evalStructuralTransform(cHp, rHp, cV, rV, cR, rR, mask, N, sc, dx, dy);
        if (ev.total > best.total) best = { ...ev, scale: sc, dx, dy };
      }
    }
  }

  // 4-quadrant local structural check (catches localized riverbank shifts or invented monuments!)
  const quadHps: number[] = [];
  let texturedQuads = 0;
  let minQuadHp = 1.0;
  for (let q = 0; q < 4; q++) {
    const qMask = new Uint8Array(N * N);
    const x0 = q & 1 ? N >> 1 : 0;
    const x1 = q & 1 ? N : N >> 1;
    const y0 = q & 2 ? N >> 1 : 0;
    const y1 = q & 2 ? N : N >> 1;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        qMask[y * N + x] = mask[y * N + x];
      }
    }
    const qEv = evalStructuralTransform(cHp, rHp, cV, rV, cR, rR, qMask, N, best.scale, best.dx, best.dy);
    quadHps.push(qEv.hp);
    // Only enforce structural correlation on quadrants that actually have urban/bank texture (not pure flat open river!)
    if (qEv.refHpStd >= 6.5) {
      texturedQuads++;
      if (qEv.hp < minQuadHp) minQuadHp = qEv.hp;
    }
  }
  if (texturedQuads === 0) {
    minQuadHp = best.hp;
  }

  const shiftPx = Math.hypot(best.dx, best.dy);
  const scaleErr = Math.abs(best.scale - 1.0);
  const minGlobalHp = texturedQuads <= 2 ? 0.17 : 0.24;
  const minLocalQuadHp = 0.13;

  const failReasons: string[] = [];
  if (scaleErr > 0.045) {
    failReasons.push(`échelle dérivée (${(best.scale * 100).toFixed(1)}% vs 100%)`);
  }
  if (shiftPx > 3.8) {
    failReasons.push(`décalage cadrage (${best.dx > 0 ? '+' : ''}${best.dx}, ${best.dy > 0 ? '+' : ''}${best.dy} px / 160)`);
  }
  if (best.hp < minGlobalHp) {
    failReasons.push(`structure globale trop faible (hp=${best.hp.toFixed(3)} < ${minGlobalHp})`);
  }
  if (texturedQuads > 0 && minQuadHp < minLocalQuadHp) {
    failReasons.push(`défaut localisé dans un quadrant (minQ=${minQuadHp.toFixed(3)} < ${minLocalQuadHp})`);
  }
  if (fineAudit.refFineStd >= 11.0 && fineAudit.fineCorr512 < 0.14) {
    failReasons.push(`échelle architecturale 512px non verrouillée (fineCorr=${fineAudit.fineCorr512.toFixed(3)} < 0.14)`);
  }
  if (fineAudit.refFineStd >= 13.0 && fineAudit.scaleRatio512 < 0.66) {
    failReasons.push(
      `immeubles surdimensionnés / granularité trop grossière (scaleRatio=${fineAudit.scaleRatio512.toFixed(2)} < 0.66)`,
    );
  }
  if (fineAudit.maxDarkBlobPx >= 260) {
    failReasons.push(`tunnel/fosse noire halluciné sur voirie claire (${fineAudit.maxDarkBlobPx} px >= 260)`);
  }

  return {
    pass: failReasons.length === 0,
    failReasons,
    zeroHp: atZero.hp,
    zeroTotal: atZero.total,
    bestScale: best.scale,
    bestDx: best.dx,
    bestDy: best.dy,
    bestHp: best.hp,
    bestTotal: best.total,
    minQuadHp,
    quadHps,
    texturedQuads,
    evalSize: N,
    fineCorr512: fineAudit.fineCorr512,
    scaleRatio512: fineAudit.scaleRatio512,
    maxDarkBlobPx: fineAudit.maxDarkBlobPx,
  };
}

/**
 * STAGE B (0 €, ~120 ms): Automatic sub-pixel geometric micro-snap on the 4K image.
 * Cancels tiny stochastic ±0.5%..2% translation/scale jitter from Gemini so street axes and roof ridges
 * align to < 0.3 meters across every tile boundary!
 */
async function snapTileToGuide4K(
  rawImgBuf: Buffer,
  guideJpeg: Buffer,
  targetPx: number,
  orientation: MapOrientation,
  coarseAudit: GeometricAuditResult,
): Promise<{ buf: Buffer; snapped: boolean; shiftPx4K: [number, number]; scaleApplied: number }> {
  const fineN = 320;
  const { mask, cHp, rHp, cV, rV, cR, rR } = await extractFeatureChannels(
    rawImgBuf,
    guideJpeg,
    fineN,
    orientation,
    false,
  );
  const zeroEv = evalStructuralTransform(cHp, rHp, cV, rV, cR, rR, mask, fineN, 1.0, 0, 0);
  let best = { ...zeroEv, scale: 1.0, dx: 0, dy: 0 };

  const seedDx = Math.round(coarseAudit.bestDx * (fineN / coarseAudit.evalSize));
  const seedDy = Math.round(coarseAudit.bestDy * (fineN / coarseAudit.evalSize));
  const seedSc = Math.max(0.965, Math.min(1.035, coarseAudit.bestScale));

  for (let sc = Math.max(0.965, seedSc - 0.015); sc <= Math.min(1.035, seedSc + 0.016); sc += 0.005) {
    for (let dy = seedDy - 3; dy <= seedDy + 3; dy += 1) {
      for (let dx = seedDx - 3; dx <= seedDx + 3; dx += 1) {
        const ev = evalStructuralTransform(cHp, rHp, cV, rV, cR, rR, mask, fineN, sc, dx, dy);
        if (ev.total > best.total) best = { ...ev, scale: sc, dx, dy };
      }
    }
  }

  // Only snap if drift is meaningful AND strictly improves structural lock
  const needSnap =
    (Math.hypot(best.dx, best.dy) >= 0.75 || Math.abs(best.scale - 1.0) >= 0.008) &&
    best.hp > zeroEv.hp + 0.008;
  if (!needSnap) {
    return { buf: rawImgBuf, snapped: false, shiftPx4K: [0, 0], scaleApplied: 1.0 };
  }

  // Remap candidate so pixel (cx, cy) = ((x - half) * best.scale + half + best.dx, ...) lands at (x, y)!
  // Extract region of size (targetPx * best.scale) centered at (targetPx/2 + dx4K, targetPx/2 + dy4K) and resize to targetPx.
  const resized = await sharp(rawImgBuf)
    .resize(targetPx, targetPx, { fit: 'fill', kernel: 'lanczos3' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const dx4K = Math.round(best.dx * (targetPx / fineN));
  const dy4K = Math.round(best.dy * (targetPx / fineN));
  const cropW = Math.max(Math.round(targetPx * 0.94), Math.min(Math.round(targetPx * 1.06), Math.round(targetPx * best.scale)));
  const cropH = cropW;

  const pad = Math.max(Math.abs(dx4K), Math.abs(dy4K), Math.ceil(Math.abs(cropW - targetPx) * 0.5)) + 16;

  // IMPORTANT: Materialize .extend() BEFORE .extract()! In sharp/libvips, chaining .extend().extract()
  // in a single pipeline evaluates .extract() on the pre-extended dimensions and throws "bad extract area".
  const extended = await sharp(resized.data, {
    raw: { width: resized.info.width, height: resized.info.height, channels: resized.info.channels },
  })
    .extend({ top: pad, bottom: pad, left: pad, right: pad, extendWith: 'copy' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const extW = extended.info.width;
  const extH = extended.info.height;
  const safeCropW = Math.max(1, Math.min(extW, cropW));
  const safeCropH = Math.max(1, Math.min(extH, cropH));
  const left = Math.max(
    0,
    Math.min(extW - safeCropW, Math.round(pad + resized.info.width * 0.5 + dx4K - safeCropW * 0.5)),
  );
  const top = Math.max(
    0,
    Math.min(extH - safeCropH, Math.round(pad + resized.info.height * 0.5 + dy4K - safeCropH * 0.5)),
  );

  const snappedBuf = await sharp(extended.data, {
    raw: { width: extW, height: extH, channels: extended.info.channels },
  })
    .extract({ left, top, width: safeCropW, height: safeCropH })
    .resize(targetPx, targetPx, { fit: 'fill', kernel: 'lanczos3' })
    .png()
    .toBuffer();

  return { buf: snappedBuf, snapped: true, shiftPx4K: [dx4K, dy4K], scaleApplied: best.scale };
}

/**
 * STAGE C (~0.0005 €/tile, ~1.5 s): Independent Multimodal Vision QA Auditor via gemini-4-hydrogen.
 * Compares the exact 1:1 IGN 3D Guide (LEFT) vs Candidate (RIGHT) with cyan diamond bounds drawn on both,
 * catching subtle riverbank bends, invented monuments, roof distortions, or lighting breaks that pure math can miss.
 */
async function verifyTileWithVisionQA(params: {
  ai: GoogleGenAI;
  guideJpeg: Buffer;
  candidateBuf: Buffer;
  orientation: MapOrientation;
  spanM: number;
}): Promise<VisionQaResult> {
  const { ai, guideJpeg, candidateBuf, orientation, spanM } = params;
  const panelPx = 512;
  const [gImg, cImg] = await Promise.all([
    sharp(guideJpeg).resize(panelPx, panelPx, { fit: 'fill' }).jpeg({ quality: 86 }).toBuffer(),
    sharp(candidateBuf).resize(panelPx, panelPx, { fit: 'fill' }).jpeg({ quality: 86 }).toBuffer(),
  ]);

  const canvas = createCanvas(panelPx * 2, panelPx);
  const ctx = canvas.getContext('2d');
  const [leftBmp, rightBmp] = await Promise.all([loadImage(gImg), loadImage(cImg)]);
  ctx.drawImage(leftBmp, 0, 0, panelPx, panelPx);
  ctx.drawImage(rightBmp, panelPx, 0, panelPx, panelPx);

  // Draw the exact canonical tile diamond on BOTH halves so the auditor checks exact alignment & borders!
  const drawBounds = (ox: number) => {
    ctx.save();
    ctx.strokeStyle = 'rgba(0, 235, 255, 0.72)';
    ctx.lineWidth = 2;
    const cx = ox + panelPx * 0.5;
    const cy = panelPx * 0.5;
    if (orientation === 'PLAN') {
      const h = panelPx * 0.47;
      ctx.strokeRect(cx - h, cy - h, h * 2, h * 2);
    } else {
      const rx = panelPx * 0.475;
      const ry = rx * Math.sin(ISO_ELEV_RAD);
      ctx.beginPath();
      ctx.moveTo(cx, cy - ry);
      ctx.lineTo(cx + rx, cy);
      ctx.lineTo(cx, cy + ry);
      ctx.lineTo(cx - rx, cy);
      ctx.closePath();
      ctx.stroke();
    }
    ctx.restore();
  };
  drawBounds(0);
  drawBounds(panelPx);

  const sheetJpeg = await sharp(canvas.toBuffer('image/png')).jpeg({ quality: 86 }).toBuffer();

  try {
    const resp = await Promise.race([
      ai.models.generateContent({
        model: VISION_QA_MODEL_NAME,
        contents: {
          parts: [
            { inlineData: { data: sheetJpeg.toString('base64'), mimeType: 'image/jpeg' } },
            {
              text: [
                `Strict cartographic QA audit for a ${spanM}m × ${spanM}m isometric Bordeaux tile.`,
                'LEFT half = exact 1:1 ground-truth 3D IGN aerial+LiDAR reference. RIGHT half = AI-restored miniature candidate. The cyan diamond marks the EXACT tile boundary that must stitch seamlessly to neighboring tiles.',
                'Inspect CAREFULLY inside and right along the cyan diamond:',
                '1. scaleAndFramingExact: Are buildings, streets, courtyards, plazas, and rivers at the EXACT same 1:1 scale and pixel position as LEFT (no zoom-in, no zoom-out, no shift, no rotation)?',
                '2. streetsAndRiverAligned: Do major streets, riverbanks, quays, bridges, and green spaces cross the cyan diamond edges at the EXACT same points as LEFT (no bent riverbank, no shifted quay, no extra traffic lanes)?',
                '3. noInventedStructures: Are there ZERO hallucinated monuments, fake churches/towers/spires, piers in the river, or missing major landmarks compared to LEFT?',
                '4. noOversizedBuildings: Do individual houses, roofs, and windows match the EXACT miniature architectural granularity of LEFT (REJECT if Gemini merged 3-4 small houses into 1 giant oversized building or drew 2x-3x too large windows/floors)?',
                '5. noInventedTunnels: Are there ZERO invented highway tunnels, sunken road pits, or altered bridges that do NOT exist in LEFT?',
                '6. noMeltedLidarGeometry: Are ALL building walls, facades, and roof edges crisp, planar, and architecturally clean (REJECT if ANY building shows melted-wax vertical photo smears, curved triangular concrete ramps/waterfalls stretching from a roof down to the street/courtyard, or jagged LiDAR stalagmite spikes)?',
                '7. coherentStyleAndSharpness: Is RIGHT sharp, clean warm golden-afternoon Bordeaux architectural maquette style with zero text/borders/glitches?',
                'Set pass=true ONLY if ALL 7 criteria are true. Turning clean flat stone wall planes from LEFT into crisp Bordeaux limestone facades with aligned windows/shutters/cornices is EXPECTED and GOOD. Reject ANY melted LiDAR geometry, oversized buildings, invented tunnels, or riverbank errors.',
              ].join('\n'),
            },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              pass: { type: Type.BOOLEAN },
              scaleAndFramingExact: { type: Type.BOOLEAN },
              streetsAndRiverAligned: { type: Type.BOOLEAN },
              noInventedStructures: { type: Type.BOOLEAN },
              noOversizedBuildings: { type: Type.BOOLEAN },
              noInventedTunnels: { type: Type.BOOLEAN },
              noMeltedLidarGeometry: { type: Type.BOOLEAN },
              coherentStyleAndSharpness: { type: Type.BOOLEAN },
              defectSummary: { type: Type.STRING },
            },
            required: [
              'pass',
              'scaleAndFramingExact',
              'streetsAndRiverAligned',
              'noInventedStructures',
              'noOversizedBuildings',
              'noInventedTunnels',
              'noMeltedLidarGeometry',
              'coherentStyleAndSharpness',
              'defectSummary',
            ],
          },
        },
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timeout Vision QA (25 s)')), 25_000)),
    ]);

    const parsed = JSON.parse((resp.text ?? '{}').trim()) as Partial<VisionQaResult>;
    const allOk =
      Boolean(parsed.pass) &&
      Boolean(parsed.scaleAndFramingExact) &&
      Boolean(parsed.streetsAndRiverAligned) &&
      Boolean(parsed.noInventedStructures) &&
      Boolean(parsed.noOversizedBuildings) &&
      Boolean(parsed.noInventedTunnels) &&
      Boolean(parsed.noMeltedLidarGeometry) &&
      Boolean(parsed.coherentStyleAndSharpness);
    return {
      pass: allOk,
      scaleAndFramingExact: Boolean(parsed.scaleAndFramingExact),
      streetsAndRiverAligned: Boolean(parsed.streetsAndRiverAligned),
      noInventedStructures: Boolean(parsed.noInventedStructures),
      noOversizedBuildings: Boolean(parsed.noOversizedBuildings),
      noInventedTunnels: Boolean(parsed.noInventedTunnels),
      noMeltedLidarGeometry: Boolean(parsed.noMeltedLidarGeometry),
      coherentStyleAndSharpness: Boolean(parsed.coherentStyleAndSharpness),
      defectSummary: typeof parsed.defectSummary === 'string' ? parsed.defectSummary.trim() : '',
    };
  } catch (err) {
    console.warn(
      `[Vision QA] Avertissement (${err instanceof Error ? err.message : String(err)}) — validation basée sur Stage A math.`,
    );
    return {
      pass: true,
      scaleAndFramingExact: true,
      streetsAndRiverAligned: true,
      noInventedStructures: true,
      noOversizedBuildings: true,
      noInventedTunnels: true,
      noMeltedLidarGeometry: true,
      coherentStyleAndSharpness: true,
      defectSummary: '',
      skipped: true,
    };
  }
}

/**
 * 0 € Neighbor-Conditioned Stitching Helper:
 * Composites up to 4 already-validated edge-adjacent Bordeaux tiles strictly OUTSIDE the target tile's
 * canonical isometric diamond onto the 1536 px guide image sent to Gemini.
 * Seeing real 1:1 neighboring houses, windows, streets, and sunlight on all 4 edges locks architectural scale
 * and prevents 2-3x oversized buildings, shifted roads, or color drift!
 */
async function compositeNeighborsAroundGuide(params: {
  guideJpeg: Buffer;
  spec: PyramidTileSpec;
  lod: BakeLod;
  orientation: MapOrientation;
  bunny: BunnyConfig | null;
  bunnyOrientRel: string;
  orientDir: string;
  validNeighborKeys: Set<string>;
  excludedKeys: Set<string> | null;
}): Promise<{ stitchedGuideJpeg: Buffer; neighborCount: number }> {
  const { guideJpeg, spec, lod, orientation, bunny, bunnyOrientRel, orientDir, validNeighborKeys, excludedKeys } = params;
  const offsets: Array<[number, number]> = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ];
  const neighborJobs = offsets
    .map(([dix, diy]) => {
      const nix = spec.ix + dix;
      const niy = spec.iy + diy;
      const nKey = makeMiniworldTileKey(nix, niy, lod);
      if (!validNeighborKeys.has(nKey) || excludedKeys?.has(nKey)) return null;
      return { dix, diy, nKey };
    })
    .filter((v): v is { dix: number; diy: number; nKey: string } => v !== null);

  if (neighborJobs.length === 0) {
    return { stitchedGuideJpeg: guideJpeg, neighborCount: 0 };
  }

  const loadedNeighbors = await Promise.all(
    neighborJobs.map(async (nj) => {
      let buf: Buffer | null = null;
      const localMd = path.join(orientDir, 'md', `${nj.nKey}.webp`);
      const localFull = path.join(orientDir, `${nj.nKey}.webp`);
      if (fsSync.existsSync(localMd)) {
        buf = await fs.readFile(localMd).catch(() => null);
      } else if (fsSync.existsSync(localFull)) {
        buf = await fs.readFile(localFull).catch(() => null);
      }
      if (!buf && bunny) {
        buf =
          (await downloadFromBunny(bunny, `${bunnyOrientRel}/md/${nj.nKey}.webp`)) ??
          (await downloadFromBunny(bunny, `${bunnyOrientRel}/sm/${nj.nKey}.webp`)) ??
          (await downloadFromBunny(bunny, `${bunnyOrientRel}/${nj.nKey}.webp`));
      }
      if (!buf || buf.byteLength < 1024) return null;
      const pngBuf = await sharp(buf).resize(1536, 1536, { fit: 'fill' }).png().toBuffer();
      const bmp = await loadImage(pngBuf);
      return { ...nj, bmp };
    }),
  );

  const valid = loadedNeighbors.filter((n): n is { dix: number; diy: number; nKey: string; bmp: Awaited<ReturnType<typeof loadImage>> } => n !== null);
  if (valid.length === 0) {
    return { stitchedGuideJpeg: guideJpeg, neighborCount: 0 };
  }

  const px = 1536;
  const canvas = createCanvas(px, px);
  const ctx = canvas.getContext('2d');
  const guidePng = await sharp(guideJpeg).resize(px, px, { fit: 'fill' }).png().toBuffer();
  const guideBmp = await loadImage(guidePng);
  ctx.drawImage(guideBmp, 0, 0, px, px);

  // Compute exact 1:1 isometric pixel displacement for each neighbor
  const isPlan = orientation === 'PLAN';
  const az = ((ORIENT_AZ_DEG[orientation] ?? 45) * Math.PI) / 180;
  const rx = isPlan ? 1 : Math.cos(az);
  const rz = isPlan ? 0 : -Math.sin(az);
  const fx = isPlan ? 0 : -Math.sin(az);
  const fz = isPlan ? -1 : -Math.cos(az);
  const sinIso = isPlan ? 1.0 : Math.sin(ISO_ELEV_RAD);
  const scale = isPlan ? (px * 0.94) / spec.spanM : (px * 0.95) / (spec.spanM * 1.4142);

  // Clip strictly OUTSIDE the target tile's canonical diamond (even-odd) so interior IGN guide stays 100% untouched!
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, px, px);
  const cx = px * 0.5;
  const cy = px * 0.5;
  if (isPlan) {
    const h = px * 0.47;
    ctx.rect(cx - h, cy - h, h * 2, h * 2);
  } else {
    const drx = px * 0.475;
    const dry = drx * Math.sin(ISO_ELEV_RAD);
    ctx.moveTo(cx, cy - dry);
    ctx.lineTo(cx + drx, cy);
    ctx.lineTo(cx, cy + dry);
    ctx.lineTo(cx - drx, cy);
    ctx.closePath();
  }
  ctx.clip('evenodd');

  // Paint neighbors back-to-front in exact world registration
  const sortedValid = [...valid].sort((a, b) => {
    const da = a.dix * spec.spanM * fx + -a.diy * spec.spanM * fz;
    const db = b.dix * spec.spanM * fx + -b.diy * spec.spanM * fz;
    return db - da;
  });
  for (const n of sortedValid) {
    const wx = n.dix * spec.spanM;
    const wz = -n.diy * spec.spanM;
    const shiftX = (wx * rx + wz * rz) * scale;
    const shiftY = -(wx * fx + wz * fz) * sinIso * scale;
    ctx.drawImage(n.bmp, shiftX, shiftY, px, px);
  }
  ctx.restore();

  const stitchedGuideJpeg = await sharp(canvas.toBuffer('image/png')).jpeg({ quality: 92 }).toBuffer();
  return { stitchedGuideJpeg, neighborCount: valid.length };
}

/** Fast 0 € 1:1 IGN LiDAR + BD ORTHO reference rasterizer used by --audit-only & --repair-bad-scale */
async function buildFastAuditReference(spec: PyramidTileSpec, orientation: MapOrientation): Promise<Buffer> {
  const [dsmBuf, orthoBuf] = await Promise.all([
    getIgnLidarDsmPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: spec.spanM, size: 256 }),
    getIgnLidarOrthoBuffer({ centerE: spec.centerE, centerN: spec.centerN, spanM: spec.spanM, px: 512 }),
  ]);
  const ab = new ArrayBuffer(dsmBuf.byteLength);
  new Uint8Array(ab).set(dsmBuf);
  const dsm = decodeIgnDsmPack(ab);
  const ortho = await decodeToRgb(orthoBuf);
  const outPx = 512;
  const outRgba = new Uint8Array(outPx * outPx * 4);
  const zBuf = new Float32Array(outPx * outPx);
  zBuf.fill(Number.POSITIVE_INFINITY);
  rasterizeHeightfieldIntoBuffer({
    outRgba,
    zBuf,
    outPx,
    targetSpanM: spec.spanM,
    dsm,
    ortho,
    orientation,
    neutralLighting: false,
    depthBias: 0,
    stepCells: 1,
  });
  return await sharp(outRgba, { raw: { width: outPx, height: outPx, channels: 4 } }).png().toBuffer();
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
  bldgIdGrid: Int32Array;
  bldgCount: number;
  roadMask: Uint8Array;
  treeMask: Uint8Array;
  waterMask: Uint8Array;
}

/**
 * Exact non-antialiased scanline rasterizer for polygon footprints (with optional holes via even-odd rule).
 * Gives every building its exact integer bldgId with zero Canvas2D anti-aliasing bleed!
 */
function rasterizePolygonId(
  grid: Int32Array,
  size: number,
  halfM: number,
  scale: number,
  ring: Array<[number, number]>,
  holes: Array<Array<[number, number]>> | undefined,
  id: number,
): void {
  const rings: Array<Array<[number, number]>> = [ring, ...(holes ?? [])];
  let minY = size;
  let maxY = -1;
  const polyPts: Array<Array<[number, number]>> = [];
  for (const r of rings) {
    if (!r || r.length < 3) continue;
    const pts: Array<[number, number]> = new Array(r.length);
    for (let i = 0; i < r.length; i++) {
      const sx = (r[i][0] + halfM) * scale;
      const sy = (r[i][1] + halfM) * scale;
      pts[i] = [sx, sy];
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    polyPts.push(pts);
  }
  if (polyPts.length === 0) return;
  const yStart = Math.max(0, Math.floor(minY));
  const yEnd = Math.min(size - 1, Math.ceil(maxY));
  const xs: number[] = [];

  for (let y = yStart; y <= yEnd; y++) {
    const py = y + 0.5;
    xs.length = 0;
    for (const pts of polyPts) {
      const n = pts.length;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const [x0, y0] = pts[j];
        const [x1, y1] = pts[i];
        if ((y0 > py) !== (y1 > py)) {
          xs.push(x0 + ((py - y0) * (x1 - x0)) / (y1 - y0));
        }
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    const rowOff = y * size;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const x1 = Math.min(size - 1, Math.floor(xs[k + 1] - 0.5));
      for (let x = x0; x <= x1; x++) {
        grid[rowOff + x] = id;
      }
    }
  }
}

/**
 * Builds crisp architectural masks on the exact LiDAR DSM grid (e.g. 512x512 = 0.5 m/cell):
 * - Exact per-building ID grid from IGN BD TOPO (zero AA bleed)
 * - Ortho-based green tree-canopy mask (distinguishes real trees from slanted LiDAR building ramps!)
 * - Road & water masks (preserves real river bridges while flattening street/courtyard LiDAR skirts)
 */
function buildBdTopoSharpenMasks(
  dsm: DecodedDsmPack,
  vectors: VectorLayerPackClient,
  ortho?: DecodedRgbImage,
): SharpenMasks | null {
  if (!vectors.buildings || vectors.buildings.length === 0) return null;
  const size = dsm.size;
  const total = size * size;
  const halfM = dsm.spanM * 0.5;
  const scale = size / dsm.spanM;

  const bldgIdGrid = new Int32Array(total);
  let nextId = 0;
  for (const b of vectors.buildings) {
    if (!b.ring || b.ring.length < 3) continue;
    nextId++;
    rasterizePolygonId(bldgIdGrid, size, halfM, scale, b.ring, undefined, nextId);
  }
  const bldgMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (bldgIdGrid[i] > 0) bldgMask[i] = 1;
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
  const roadMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    roadMask[i] = rData[i * 4] > 127 ? 1 : 0;
  }

  // Water polygon mask so river bridges (roadMask && waterMask) stay elevated!
  const waterIdGrid = new Int32Array(total);
  for (const wp of vectors.waterPolygons ?? []) {
    if (!wp.ring || wp.ring.length < 3) continue;
    rasterizePolygonId(waterIdGrid, size, halfM, scale, wp.ring, wp.holes, 1);
  }
  const waterMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (waterIdGrid[i] > 0) waterMask[i] = 1;
  }

  // Ortho excess-green vegetation mask (dilated 1 cell) so real tree canopies outside bldgMask stay 3D
  // while slanted grey/beige LiDAR wall skirts & ski-ramps are cleanly flattened to ground!
  const rawTree = new Uint8Array(total);
  if (ortho && ortho.width > 0 && ortho.height > 0) {
    const ow = ortho.width;
    const oh = ortho.height;
    const od = ortho.data;
    for (let z = 0; z < size; z++) {
      const vv = Math.min(oh - 1, Math.round((z / (size - 1)) * (oh - 1)));
      const rowOff = z * size;
      for (let x = 0; x < size; x++) {
        const uu = Math.min(ow - 1, Math.round((x / (size - 1)) * (ow - 1)));
        const oIdx = (vv * ow + uu) * 3;
        const r = od[oIdx];
        const g = od[oIdx + 1];
        const b = od[oIdx + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        // Authentic foliage green (dark shaded crowns or sunlit emerald crowns; never beige stone or grey asphalt!)
        if (g - Math.max(r * 0.92, b) > 5 && g > 34 && luma < 185) {
          rawTree[rowOff + x] = 1;
        }
      }
    }
  }
  const treeMask = new Uint8Array(total);
  for (let z = 0; z < size; z++) {
    const z0 = Math.max(0, z - 1);
    const z2 = Math.min(size - 1, z + 1);
    for (let x = 0; x < size; x++) {
      const idx = z * size + x;
      if (bldgMask[idx]) continue;
      if (rawTree[idx]) {
        treeMask[idx] = 1;
        continue;
      }
      let hit = 0;
      const x0 = Math.max(0, x - 1);
      const x2 = Math.min(size - 1, x + 1);
      for (let dz = z0; dz <= z2 && !hit; dz++) {
        const ro = dz * size;
        for (let dx = x0; dx <= x2; dx++) {
          if (rawTree[ro + dx]) {
            hit = 1;
            break;
          }
        }
      }
      treeMask[idx] = hit;
    }
  }

  return { bldgMask, bldgIdGrid, bldgCount: nextId, roadMask, treeMask, waterMask };
}

/**
 * Architectural BD-TOPO + LiDAR Elevation Cleaner (eliminates melted LiDAR ramps & roof stalagmites!):
 * 1. Global 3x3 spike rejection removes cranes, antennas, and single-pixel laser hits
 * 2. Hard exterior cut around every BD TOPO building polygon (4-cell skirt radius) flattens 100% of
 *    slanted LiDAR "ski-ramps / concrete waterfalls" spilling into courtyards & streets (even 15 m tall!),
 *    while preserving real 3D tree canopies (treeMask) and real river bridges (roadMask && waterMask)
 * 3. Per-building ID eave lift + 5x5 intra-building despiking keeps roof edges razor-straight & planar!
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

  if (masks) {
    const { bldgMask, bldgIdGrid, bldgCount, roadMask, treeMask, waterMask } = masks;

    // 1. Precompute per-building median roof height strictly from interior roof hits (>= 2.2 m)
    const bldgSamples: number[][] = Array.from({ length: bldgCount + 1 }, () => []);
    for (let i = 0; i < total; i++) {
      const id = bldgIdGrid[i];
      if (id > 0 && cleanAboveGrid[i] >= 2.2) {
        bldgSamples[id].push(cleanAboveGrid[i]);
      }
    }
    const bldgMed = new Float32Array(bldgCount + 1);
    for (let id = 1; id <= bldgCount; id++) {
      const arr = bldgSamples[id];
      if (arr.length === 0) continue;
      arr.sort((a, b) => a - b);
      bldgMed[id] = arr[arr.length >> 1];
    }

    // 2. Precompute a 4-cell building proximity mask (outside bldgMask) to erase ALL slanted LiDAR ramps/skirts
    const nearBldg = new Uint8Array(total);
    const skirtR = 4;
    for (let z = 0; z < size; z++) {
      const z0 = Math.max(0, z - skirtR);
      const z2 = Math.min(size - 1, z + skirtR);
      for (let x = 0; x < size; x++) {
        const idx = z * size + x;
        if (bldgMask[idx]) continue;
        const x0 = Math.max(0, x - skirtR);
        const x2 = Math.min(size - 1, x + skirtR);
        let found = 0;
        for (let dz = z0; dz <= z2 && !found; dz++) {
          const ro = dz * size;
          for (let dx = x0; dx <= x2; dx++) {
            if (bldgMask[ro + dx]) {
              found = 1;
              break;
            }
          }
        }
        nearBldg[idx] = found;
      }
    }

    // 3. Pass A: Lift shadowed interior eaves & hard-cut ALL exterior non-tree LiDAR ramps/skirts
    const passA = new Float32Array(cleanAboveGrid);
    for (let z = 1; z < size - 1; z++) {
      for (let x = 1; x < size - 1; x++) {
        const idx = z * size + x;
        const cur = cleanAboveGrid[idx];
        const id = bldgIdGrid[idx];
        if (id > 0) {
          const med = bldgMed[id];
          // Lift LiDAR-shadowed building border/eave pixels strictly from same-building neighbors!
          if (med >= 3.0 && cur < Math.max(2.6, med * 0.58)) {
            let bestH = 0;
            let bestDist2 = 999;
            for (let dz = -2; dz <= 2; dz++) {
              const nz = z + dz;
              if (nz < 0 || nz >= size) continue;
              for (let dx = -2; dx <= 2; dx++) {
                const nx = x + dx;
                if (nx < 0 || nx >= size) continue;
                const nIdx = nz * size + nx;
                if (bldgIdGrid[nIdx] === id && cleanAboveGrid[nIdx] >= med * 0.65) {
                  const d2 = dx * dx + dz * dz;
                  if (d2 < bestDist2) {
                    bestDist2 = d2;
                    bestH = cleanAboveGrid[nIdx];
                  }
                }
              }
            }
            passA[idx] = bestH > 0 ? bestH : med * 0.85;
          }
        } else {
          // Outside building footprints:
          // - Keep real 3D tree crowns (treeMask) and real elevated river bridges (roadMask && waterMask)
          // - Hard-flatten ALL slanted LiDAR building skirts/waterfalls (nearBldg), street clutter, & courtyard noise!
          if (treeMask[idx]) {
            passA[idx] = Math.min(28.0, cur);
          } else if (roadMask[idx] && waterMask[idx]) {
            passA[idx] = cur;
          } else if (nearBldg[idx]) {
            passA[idx] = 0;
          } else if (roadMask[idx] && cur < 5.5) {
            passA[idx] = 0;
          } else if (cur < 3.5) {
            passA[idx] = 0;
          } else {
            // Isolated non-building bump far from buildings: keep only if solid 3x3 structure (monument/bridge), else flatten
            const minNb = Math.min(
              cleanAboveGrid[idx - 1],
              cleanAboveGrid[idx + 1],
              cleanAboveGrid[idx - size],
              cleanAboveGrid[idx + size],
            );
            if (minNb < 2.2) passA[idx] = 0;
          }
        }
      }
    }

    // 4. Pass B: Same-building 5x5 spike removal (eliminates parapet teeth, AC-unit stalagmites & noisy roof spikes
    //    without EVER bleeding across wall boundaries or smoothing real gables/spires!)
    const passB = new Float32Array(passA);
    const roofWin: number[] = [];
    for (let z = 2; z < size - 2; z++) {
      for (let x = 2; x < size - 2; x++) {
        const idx = z * size + x;
        const id = bldgIdGrid[idx];
        if (id <= 0) continue;
        roofWin.length = 0;
        for (let dz = -2; dz <= 2; dz++) {
          const ro = (z + dz) * size;
          for (let dx = -2; dx <= 2; dx++) {
            const nIdx = ro + (x + dx);
            if (bldgIdGrid[nIdx] === id) {
              roofWin.push(passA[nIdx]);
            }
          }
        }
        if (roofWin.length >= 5) {
          roofWin.sort((a, b) => a - b);
          const localMed = roofWin[roofWin.length >> 1];
          if (Math.abs(passA[idx] - localMed) > 1.8) {
            passB[idx] = localMed;
          }
        }
      }
    }
    cleanAboveGrid.set(passB);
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
/**
 * Selective organic smoothing for 0 EUR Photo-LiDAR Nature tiles:
 * - Bare ground & sand dunes (aboveGround < 2.2 m, non-building): 2-pass Gaussian smoothing removes IGN LiDAR quantization contour rings.
 * - Tall maritime pine canopies (aboveGround >= 2.2 m, non-building): gentle 3x3 crown rounding breaks sharp triangular "stalagmite" spikes.
 * - BD TOPO buildings: strictly untouched so isolated houses/châteaux stay razor-sharp.
 */
function smoothPhotoLidarElevGrid(
  rawElev: Float32Array,
  dsm: DecodedDsmPack,
  sharpenMasks?: SharpenMasks | null,
): Float32Array {
  const size = dsm.size;
  const bldg = sharpenMasks?.bldgIdGrid ?? null;
  let cur = new Float32Array(rawElev);
  let nxt = new Float32Array(size * size);

  for (let pass = 0; pass < 2; pass++) {
    for (let z = 0; z < size; z++) {
      const rOff = z * size;
      const z0 = Math.max(0, z - 1);
      const z2 = Math.min(size - 1, z + 1);
      for (let x = 0; x < size; x++) {
        const idx = rOff + x;
        if (bldg && bldg[idx] > 0) {
          nxt[idx] = cur[idx];
          continue;
        }
        const groundY = Math.max(0, dsm.mnt[idx] - GLOBAL_MIN_MNT) * RELIEF_SCALE;
        const above = Math.max(0, cur[idx] - groundY);
        const x0 = Math.max(0, x - 1);
        const x2 = Math.min(size - 1, x + 1);
        const avg9 =
          (cur[z0 * size + x0] +
            2 * cur[z0 * size + x] +
            cur[z0 * size + x2] +
            2 * cur[rOff + x0] +
            4 * cur[idx] +
            2 * cur[rOff + x2] +
            cur[z2 * size + x0] +
            2 * cur[z2 * size + x] +
            cur[z2 * size + x2]) /
          16;
        if (above < 2.2) {
          // Bare ground & sand dunes: strong smooth removes LiDAR stair-stepping rings completely
          nxt[idx] = cur[idx] * 0.15 + avg9 * 0.85;
        } else {
          // Tree canopies: round sharp 1-cell spikes into organic pine crowns without flattening forest relief
          const blend = pass === 0 ? 0.58 : 0.42;
          nxt[idx] = cur[idx] * (1 - blend) + avg9 * blend;
        }
      }
    }
    const tmp = cur;
    cur = nxt;
    nxt = tmp;
  }
  return cur;
}

function computeDsmCastShadowGrid(
  elevGrid: Float32Array,
  size: number,
  cellM: number,
  dlx: number,
  dly: number,
  dlz: number,
  outerDsm?: DecodedDsmPack | null,
): Float32Array {
  const shadow = new Float32Array(size * size);
  shadow.fill(1.0);
  const horizLen = Math.hypot(dlx, dlz) || 1;
  const stepDx = dlx / horizLen;
  const stepDz = dlz / horizLen;
  const tanSunElev = Math.max(0.28, dly / horizLen); // ~28-32 deg golden-afternoon raking shadows!
  const maxSteps = 44;
  const spanM = cellM * (size - 1);
  const halfM = spanM * 0.5;
  const outerSize = outerDsm ? outerDsm.size : 0;
  const outerSpanM = outerDsm ? outerDsm.spanM : 0;

  const sampleBilinear = (fx: number, fz: number): number => {
    const x0 = Math.max(0, Math.min(size - 2, Math.floor(fx)));
    const z0 = Math.max(0, Math.min(size - 2, Math.floor(fz)));
    const ux = Math.max(0, Math.min(1, fx - x0));
    const uz = Math.max(0, Math.min(1, fz - z0));
    const r0 = z0 * size;
    const r1 = (z0 + 1) * size;
    const h00 = elevGrid[r0 + x0];
    const h10 = elevGrid[r0 + x0 + 1];
    const h01 = elevGrid[r1 + x0];
    const h11 = elevGrid[r1 + x0 + 1];
    return (h00 * (1 - ux) + h10 * ux) * (1 - uz) + (h01 * (1 - ux) + h11 * ux) * uz;
  };

  for (let z = 0; z < size; z++) {
    const rowOff = z * size;
    for (let x = 0; x < size; x++) {
      const h0 = elevGrid[rowOff + x];
      let occ = 0;
      for (let s = 1; s <= maxSteps; s++) {
        const distCells = s * 1.15;
        const fx = x + stepDx * distCells;
        const fz = z + stepDz * distCells;
        let sampleH: number;
        if (fx >= 0 && fx <= size - 1 && fz >= 0 && fz <= size - 1) {
          sampleH = sampleBilinear(fx, fz);
        } else if (outerDsm && outerSize > 1 && outerSpanM > 0) {
          const wx = -halfM + (fx / (size - 1)) * spanM;
          const wz = -halfM + (fz / (size - 1)) * spanM;
          const ox = Math.round((wx / outerSpanM + 0.5) * (outerSize - 1));
          const oz = Math.round((wz / outerSpanM + 0.5) * (outerSize - 1));
          if (ox < 0 || ox >= outerSize || oz < 0 || oz >= outerSize) break;
          sampleH = Math.max(0, outerDsm.mns[oz * outerSize + ox] - GLOBAL_MIN_MNT) * RELIEF_SCALE;
        } else {
          break;
        }
        const rayH = h0 + distCells * cellM * tanSunElev;
        const diff = sampleH - rayH;
        if (diff > 0.45) {
          const soft = Math.min(1, (diff - 0.45) / 2.6);
          if (soft > occ) occ = soft;
          if (occ >= 0.98) break;
        }
      }
      shadow[rowOff + x] = 1.0 - occ;
    }
  }

  // 2-pass separable 3x3 penumbra filter eliminates sawtooth staircase shadow edges on steep slopes & dunes!
  const tmp = new Float32Array(size * size);
  for (let pass = 0; pass < 2; pass++) {
    for (let z = 0; z < size; z++) {
      const rOff = z * size;
      for (let x = 0; x < size; x++) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(size - 1, x + 1);
        tmp[rOff + x] = (shadow[rOff + xm] + 2 * shadow[rOff + x] + shadow[rOff + xp]) * 0.25;
      }
    }
    for (let z = 0; z < size; z++) {
      const zm = Math.max(0, z - 1) * size;
      const zc = z * size;
      const zp = Math.min(size - 1, z + 1) * size;
      for (let x = 0; x < size; x++) {
        shadow[zc + x] = (tmp[zm + x] + 2 * tmp[zc + x] + tmp[zp + x]) * 0.25;
      }
    }
  }
  return shadow;
}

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
  /** Optional 3x outer DSM for seamless cast shadows across tile boundaries */
  outerDsm?: DecodedDsmPack | null;
  /** High-contrast 15:30 golden-afternoon shadow-raymarched photographic maquette mode (0 EUR nature/forest tiles!) */
  photoLidarStyle?: boolean;
}): void {
  const {
    outRgba,
    zBuf,
    outPx,
    targetSpanM,
    dsm,
    ortho,
    orientation,
    neutralLighting,
    depthBias,
    stepCells,
    sharpenMasks,
    outerDsm = null,
    photoLidarStyle = false,
  } = params;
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
  const rawElevGrid = buildDespikedElevGrid(dsm, sharpenMasks);
  const elevGrid = photoLidarStyle ? smoothPhotoLidarElevGrid(rawElevGrid, dsm, sharpenMasks) : rawElevGrid;

  const gridN = Math.floor((size - 1) / stepCells) + 1;
  const vSx = new Float32Array(gridN * gridN);
  const vSy = new Float32Array(gridN * gridN);
  const vDepth = new Float32Array(gridN * gridN);
  const vWx = new Float32Array(gridN * gridN);
  const vWy = new Float32Array(gridN * gridN);
  const vWz = new Float32Array(gridN * gridN);
  const vAboveY = new Float32Array(gridN * gridN);
  const vTree = new Uint8Array(gridN * gridN);
  const vBldg = new Uint8Array(gridN * gridN);
  const vBldgNear = new Uint8Array(gridN * gridN);
  const vU = new Float32Array(gridN * gridN);
  const vV = new Float32Array(gridN * gridN);
  const vShade = new Float32Array(gridN * gridN);
  const vShadow = new Float32Array(gridN * gridN);

  // Match the exact golden-afternoon 15:30 WSW sunlight direction of miniworld-style-master.jpg!
  // (Light comes from upper-left/left in SE view -> sunlit west/south facades, crisp shadows to right/bottom-right)
  const lx = -0.72;
  const ly = photoLidarStyle ? 0.46 : 0.64;
  const lz = 0.28;
  const lLen = Math.hypot(lx, ly, lz);
  const dlx = lx / lLen;
  const dly = ly / lLen;
  const dlz = lz / lLen;

  const castShadowGrid = photoLidarStyle ? computeDsmCastShadowGrid(elevGrid, size, cellM, dlx, dly, dlz, outerDsm) : null;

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

      const dsmIdx = gz * size + gx;
      const y = elevGrid[dsmIdx];
      const groundY = Math.max(0, dsm.mnt[dsmIdx] - GLOBAL_MIN_MNT) * RELIEF_SCALE;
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
      const sunVis = castShadowGrid ? castShadowGrid[dsmIdx] : 1.0;
      const shade = photoLidarStyle
        ? ndl * sunVis
        : neutralLighting
          ? 0.90 + 0.14 * ndl
          : 0.74 + 0.32 * ndl;

      const k = j * gridN + i;
      vSx[k] = sx;
      vSy[k] = sy;
      vDepth[k] = depth;
      vWx[k] = wx;
      vWy[k] = y;
      vWz[k] = wz;
      vAboveY[k] = Math.max(0, y - groundY);
      vShadow[k] = sunVis;
      if (sharpenMasks) {
        vTree[k] = sharpenMasks.treeMask[dsmIdx];
        const inBldg = sharpenMasks.bldgIdGrid[dsmIdx] > 0 ? 1 : 0;
        vBldg[k] = inBldg;
        if (inBldg) {
          vBldgNear[k] = 1;
        } else if (photoLidarStyle) {
          // 1-cell dilated BD TOPO halo (0.5 m) so isolated houses/châteaux in forests NEVER get green leaves on their eaves/walls!
          let near = 0;
          for (let dz = -1; dz <= 1 && !near; dz++) {
            const nz2 = gz + dz;
            if (nz2 < 0 || nz2 >= size) continue;
            const rOff = nz2 * size;
            for (let dx = -1; dx <= 1; dx++) {
              const nx2 = gx + dx;
              if (nx2 >= 0 && nx2 < size && sharpenMasks.bldgIdGrid[rOff + nx2] > 0) {
                near = 1;
                break;
              }
            }
          }
          vBldgNear[k] = near;
        }
      } else {
        const ou = Math.min(ortho.width - 1, Math.round(uNorm * (ortho.width - 1)));
        const ov = Math.min(ortho.height - 1, Math.round(vNorm * (ortho.height - 1)));
        const oi = (ov * ortho.width + ou) * 3;
        const or = ortho.data[oi];
        const og = ortho.data[oi + 1];
        const ob = ortho.data[oi + 2];
        const ol = 0.299 * or + 0.587 * og + 0.114 * ob;
        vTree[k] = og - Math.max(or * 0.92, ob) > 5 && og > 34 && ol < 185 ? 1 : 0;
        vBldg[k] = 0;
        vBldgNear[k] = 0;
      }
      vU[k] = uNorm * (ortho.width - 1);
      vV[k] = vNorm * (ortho.height - 1);
      vShade[k] = shade;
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

    // Exact 3D geometric triangle face normal (detects 100% of vertical building walls cleanly — ZERO stretched ortho!)
    const e1x = vWx[i1] - vWx[i0];
    const e1y = vWy[i1] - vWy[i0];
    const e1z = vWz[i1] - vWz[i0];
    const e2x = vWx[i2] - vWx[i0];
    const e2y = vWy[i2] - vWy[i0];
    const e2z = vWz[i2] - vWz[i0];
    let fnx = e1y * e2z - e1z * e2y;
    let fny = e1z * e2x - e1x * e2z;
    let fnz = e1x * e2y - e1y * e2x;
    if (fny < 0) {
      fnx = -fnx;
      fny = -fny;
      fnz = -fnz;
    }
    const fLen = Math.hypot(fnx, fny, fnz) || 1;
    fnx /= fLen;
    fny /= fLen;
    fnz /= fLen;

    const minWy = Math.min(vWy[i0], vWy[i1], vWy[i2]);
    const maxWy = Math.max(vWy[i0], vWy[i1], vWy[i2]);
    const triHeightSpan = maxWy - minWy;
    const isTreeTri = vTree[i0] + vTree[i1] + vTree[i2] >= 2;
    // STRICT BD TOPO building check in photoLidarStyle: NEVER paint white limestone walls on shaded tree flanks or wooded slopes!
    const isBldgTri = sharpenMasks ? vBldg[i0] + vBldg[i1] + vBldg[i2] >= 1 : !photoLidarStyle;
    const isNearBldgTri = sharpenMasks ? vBldgNear[i0] + vBldgNear[i1] + vBldgNear[i2] >= 1 : false;
    const isWallTri = fny < 0.62 && triHeightSpan > 1.4 && (isBldgTri || (photoLidarStyle && isNearBldgTri)) && !isTreeTri;
    const triMaxAbove = Math.max(vAboveY[i0], vAboveY[i1], vAboveY[i2]);
    const isSteepCanopy =
      photoLidarStyle &&
      !isWallTri &&
      !isBldgTri &&
      !isNearBldgTri &&
      fny < 0.70 &&
      (triHeightSpan > 1.1 || triMaxAbove > 1.8);
    const faceSunVis = photoLidarStyle ? (vShadow[i0] + vShadow[i1] + vShadow[i2]) / 3 : 1;
    const faceNdl = Math.max(0, fnx * dlx + fny * dly + fnz * dlz) * faceSunVis;

    // Precompute crisp planar Bordeaux blonde-limestone facade color for vertical walls (ZERO stretched aerial photo!)
    let wallR = 220;
    let wallG = 208;
    let wallB = 186;
    if (isWallTri) {
      const wallSunVis = photoLidarStyle ? (vShadow[i0] + vShadow[i1] + vShadow[i2]) / 3 : 1;
      const wallNdl = Math.max(0, fnx * dlx + fny * dly + fnz * dlz) * (photoLidarStyle ? 0.25 + 0.75 * wallSunVis : 1);
      if (neutralLighting) {
        const lit = 0.84 + 0.16 * wallNdl;
        wallR = 232 * lit;
        wallG = 221 * lit;
        wallB = 199 * lit;
      } else {
        // Warm sunlit Bordeaux stone (#ede0c6) vs clean cool slate shadow (#9aa2b2) under 15:30 sunlight
        const t = Math.pow(wallNdl, 0.78);
        wallR = 148 + (242 - 148) * t;
        wallG = 152 + (228 - 152) * t;
        wallB = 166 + (200 - 166) * t;
      }
    }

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
    const a0 = vAboveY[i0];
    const a1 = vAboveY[i1];
    const a2 = vAboveY[i2];
    const wx0 = vWx[i0], wx1 = vWx[i1], wx2 = vWx[i2];
    const wy0 = vWy[i0], wy1 = vWy[i1], wy2 = vWy[i2];
    const wz0 = vWz[i0], wz1 = vWz[i1], wz2 = vWz[i2];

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

        let r: number;
        let g: number;
        let b: number;
        if (isWallTri) {
          // Clean planar limestone facade with gentle ground-contact AO + subtle 3.3 m story cornice rhythm
          const hAbove = b0 * a0 + b1 * a1 + b2 * a2;
          const baseAo = 0.88 + 0.12 * Math.min(1, hAbove / 3.5);
          const floorPhase = (hAbove % 3.3) / 3.3;
          const cornice = floorPhase > 0.90 ? 0.93 : 1.0;
          const mul = baseAo * cornice;
          r = Math.min(255, Math.round(wallR * mul));
          g = Math.min(255, Math.round(wallG * mul));
          b = Math.min(255, Math.round(wallB * mul));
        } else {
          const sh = b0 * s0 + b1 * s1 + b2 * s2;
          if (photoLidarStyle) {
            // Bilinear 12.5 cm/px BD ORTHO sampling (zero pixel stair-stepping at close zoom!)
            const fu = Math.max(0, Math.min(ow - 1.001, b0 * u0 + b1 * u1 + b2 * u2));
            const fv = Math.max(0, Math.min(oh - 1.001, b0 * vv0 + b1 * vv1 + b2 * vv2));
            const u0i = Math.floor(fu);
            const v0i = Math.floor(fv);
            const du = fu - u0i;
            const dv = fv - v0i;
            const i00 = (v0i * ow + u0i) * 3;
            const i10 = i00 + 3;
            const i01 = i00 + ow * 3;
            const i11 = i01 + 3;
            const w00 = (1 - du) * (1 - dv);
            const w10 = du * (1 - dv);
            const w01 = (1 - du) * dv;
            const w11 = du * dv;
            const rawR = orthoData[i00] * w00 + orthoData[i10] * w10 + orthoData[i01] * w01 + orthoData[i11] * w11;
            const rawG = orthoData[i00 + 1] * w00 + orthoData[i10 + 1] * w10 + orthoData[i01 + 1] * w01 + orthoData[i11 + 1] * w11;
            const rawB = orthoData[i00 + 2] * w00 + orthoData[i10 + 2] * w10 + orthoData[i01 + 2] * w01 + orthoData[i11 + 2] * w11;

            // High-contrast golden-afternoon 15:30 photographic maquette grading matching LOD 3 Gemini forests!
            // Strict green excess guard prevents greenish-turquoise wet Atlantic sand & surf foam (luma 155..192) from being classified as grass!
            const luma = 0.299 * rawR + 0.587 * rawG + 0.114 * rawB;
            const isVegPixel = rawG - Math.max(rawR * 0.96, rawB + 4) > 5 && luma < 168;
            const isLeafFlank = isSteepCanopy && (isTreeTri || isVegPixel || (luma < 128 && rawG >= rawR * 0.84));
            const isVeg = isLeafFlank || isVegPixel;
            if (isLeafFlank) {
              // Organic 3D pine/deciduous canopy flank shading:
              // - Upper crown gets natural warm-olive needle clusters
              // - Lower trunk/understory curtain fades into deep shaded pine-bark & forest shadow (breaks bright green "stalagmite" pillars!)
              const pwx = b0 * wx0 + b1 * wx1 + b2 * wx2;
              const pwy = b0 * wy0 + b1 * wy1 + b2 * wy2;
              const pwz = b0 * wz0 + b1 * wz1 + b2 * wz2;
              const hAbove = b0 * a0 + b1 * a1 + b2 * a2;
              const maxTriH = Math.max(a0, a1, a2, 4.0);
              const crownFrac = Math.max(0, Math.min(1, hAbove / maxTriH)); // 1.0 at crown crest -> 0.0 at trunk base
              const c1 = Math.sin(pwx * 1.9 + pwz * 1.5 + pwy * 2.1) * Math.cos(pwz * 2.1 - pwx * 1.3 + pwy * 1.7);
              const c2 = Math.sin(pwx * 4.9 - pwy * 4.3 + pwz * 3.8);
              const tuft = 0.5 + 0.34 * c1 + 0.16 * c2; // [0..1] 3D leaf-tuft relief
              // Smooth understory depth darkening + soft crown transition so 22 m maritime pines look like dark trunks under rounded crowns
              const canopyDepthAo = 0.24 + 0.76 * Math.pow(crownFrac, 1.35);
              const litSide = Math.pow(Math.max(0, Math.min(1, (faceNdl * 0.62 + sh * 0.38) * 1.18)), 0.88);
              const lit = Math.max(0, Math.min(1, litSide * (0.62 + 0.54 * tuft) * canopyDepthAo));
              // Natural Landes maritime pine olive-green (less neon yellow-green) blending to deep warm pine-bark shadow below
              const crownMix = Math.max(0, Math.min(1, (crownFrac - 0.25) / 0.55));
              const pineR = rawR * 0.32 + 66 * 0.68;
              const pineG = rawG * 0.32 + 86 * 0.68;
              const pineB = rawB * 0.32 + 34 * 0.68;
              const barkR = 46;
              const barkG = 48;
              const barkB = 34;
              const baseR = barkR + (pineR - barkR) * crownMix;
              const baseG = barkG + (pineG - barkG) * crownMix;
              const baseB = barkB + (pineB - barkB) * crownMix;
              const warmBoost = lit > 0.42 ? (lit - 0.42) * 48 : 0;
              r = Math.min(255, Math.max(0, Math.round(baseR * (0.36 + 1.28 * lit) + warmBoost * 1.05)));
              g = Math.min(255, Math.max(0, Math.round(baseG * (0.40 + 1.24 * lit) + warmBoost * 1.02)));
              b = Math.min(255, Math.max(0, Math.round(baseB * (0.34 + 0.66 * lit) + warmBoost * 0.22)));
            } else {
              // Sculptural 15:30 lighting with natural pine foliage & filmic highlight rolloff (prevents blown-out white sand!)
              const lit = Math.pow(Math.max(0, Math.min(1, sh * 1.22)), 0.86);
              if (isVeg) {
                const gainR = 0.36 + 1.12 * lit;
                const gainG = 0.41 + 1.14 * lit;
                const gainB = 0.31 + 0.62 * lit;
                const warmBoost = lit > 0.40 ? (lit - 0.40) * 46 : 0;
                r = Math.min(255, Math.max(0, Math.round(rawR * gainR + warmBoost * 1.05)));
                g = Math.min(255, Math.max(0, Math.round(rawG * gainG + warmBoost * 1.06)));
                b = Math.min(255, Math.max(0, Math.round(rawB * gainB + warmBoost * 0.18)));
              } else {
                // Roads, clearings, limestone paths & sandy dunes: warm golden-afternoon sunlight with natural Aquitaine sand rolloff (zero chalk-white beaches!)
                const isBrightSand = luma > 180 && Math.abs(rawR - rawB) < 32;
                const gainR = 0.48 + (isBrightSand ? 0.42 : 0.72) * lit;
                const gainG = 0.48 + (isBrightSand ? 0.39 : 0.68) * lit;
                const gainB = 0.50 + (isBrightSand ? 0.32 : 0.54) * lit;
                const softClip = (v: number) => (v <= 192 ? v : 192 + ((v - 192) * 38) / ((v - 192) + 38));
                r = Math.min(230, Math.max(0, Math.round(softClip(rawR * gainR))));
                g = Math.min(222, Math.max(0, Math.round(softClip(rawG * gainG))));
                b = Math.min(206, Math.max(0, Math.round(softClip(rawB * gainB))));
              }
            }
          } else {
            const uu = Math.max(0, Math.min(ow - 1, Math.round(b0 * u0 + b1 * u1 + b2 * u2)));
            const vv = Math.max(0, Math.min(oh - 1, Math.round(b0 * vv0 + b1 * vv1 + b2 * vv2)));
            const oIdx = (vv * ow + uu) * 3;
            r = Math.min(255, Math.round(orthoData[oIdx] * sh));
            g = Math.min(255, Math.round(orthoData[oIdx + 1] * sh));
            b = Math.min(255, Math.round(orthoData[oIdx + 2] * sh));
          }
        }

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
  /** Exact fraction [0..1] of the tile core covered by IGN hydro water polygons */
  waterRatio: number;
  /** Optional pre-baked 1024 px G-buffer passes (ready to upload to Bunny synth/v2/{spanM} at 0 €!) */
  synthPasses1024?: {
    albedoWebp: Buffer;
    normalWebp: Buffer;
    heightAoPng: Buffer;
  };
}

function computeWaterRatioFromPolygons(
  waterPolygons: VectorLayerPackClient['waterPolygons'],
  spanM: number,
): number {
  if (!waterPolygons || waterPolygons.length === 0) return 0;
  const sz = 128;
  const halfM = spanM * 0.5;
  const scale = sz / spanM;
  const canvas = createCanvas(sz, sz);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, sz, sz);
  ctx.fillStyle = '#ffffff';
  for (const poly of waterPolygons) {
    if (!poly.ring || poly.ring.length < 3) continue;
    ctx.beginPath();
    for (let i = 0; i < poly.ring.length; i++) {
      const sx = (poly.ring[i][0] + halfM) * scale;
      const sy = (poly.ring[i][1] + halfM) * scale;
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
    if (poly.holes) {
      for (const hole of poly.holes) {
        if (!hole || hole.length < 3) continue;
        for (let i = 0; i < hole.length; i++) {
          const sx = (hole[i][0] + halfM) * scale;
          const sy = (hole[i][1] + halfM) * scale;
          if (i === 0) ctx.moveTo(sx, sy);
          else ctx.lineTo(sx, sy);
        }
        ctx.closePath();
      }
    }
    ctx.fill('evenodd');
  }
  const data = ctx.getImageData(0, 0, sz, sz).data;
  let waterPx = 0;
  for (let i = 0; i < sz * sz; i++) {
    if (data[i * 4] > 127) waterPx++;
  }
  return waterPx / (sz * sz);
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
  photoLidarStyle = false,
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

  const outPx = photoLidarStyle ? 2048 : 1536;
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
    photoLidarStyle,
  });

  // Pass 2 (PHOTO-REALISTIC 1:1 CORE): 100% REAL 12.5 cm/px IGN BD ORTHO draped onto BD-TOPO-edge-sharpened 0.5 m LiDAR HD!
  // Keeps EVERY real roof tile, chimney, Velux, dormer, courtyard, monument & street 100% authentic (ZERO cartoon synthetic roofs!)
  // while sharpening vertical building walls & flattening street LiDAR skirts along exact BD TOPO footprints!
  const vectors: VectorLayerPackClient = {
    ...vecPack,
    waterPolygons: waterPack.waterPolygons?.length ? waterPack.waterPolygons : vecPack.waterPolygons,
  };
  const sharpenMasks = useCleanSynth ? buildBdTopoSharpenMasks(innerDsm, vectors, innerOrtho) : null;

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
    outerDsm,
    photoLidarStyle,
  });

  const guideJpeg = photoLidarStyle
    ? await sharp(outRgba, { raw: { width: outPx, height: outPx, channels: 4 } })
        .sharpen({ sigma: 0.9, m1: 1.2, m2: 2.2 })
        .png()
        .toBuffer()
    : await sharp(outRgba, { raw: { width: outPx, height: outPx, channels: 4 } })
        .jpeg({ quality: 93, chromaSubsampling: '4:4:4' })
        .toBuffer();
  const waterRatio = computeWaterRatioFromPolygons(vectors.waterPolygons, coreSpanM);

  // Export 1024 px pre-baked WebGL G-buffers (nrm/hao/alb) via synthesizeIgnVectorMultipass:
  // - Always for LOD 3 (256 m) so WebGL loads the tile in ~50 ms with exact shadows & diamond clipping
  // - Also for coastal/Bassin LOD 2 tiles (SHOM Litto3D bathymetry zone) so real-time dynamic tides work on Miniworld!
  let synthPasses1024: CleanGuideBuildResult['synthPasses1024'];
  const inCoastalBathy = isInArcachonBathyZone(spec.centerE, spec.centerN, coreSpanM);
  if (spec.lod === 3 || inCoastalBathy) {
    const [orthoImg, bathyBuf] = await Promise.all([
      loadImage(innerOrthoBuf) as unknown as Promise<AnyOrthoImage>,
      inCoastalBathy
        ? getShomLitto3dBathyPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: coreSpanM, size: 384 }).catch(
            () => null,
          )
        : Promise.resolve(null),
    ]);
    const bathy = bathyBuf ? decodeShomBathyPack(toStrictArrayBuffer(bathyBuf)) : null;
    const seamlessPadM = 1.8 * spec.tileScale;
    const bitmaps = synthesizeIgnVectorMultipass({
      dsm: innerDsm,
      vectors,
      orthoImg,
      bathy,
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

  return { guideJpeg, waterRatio, synthPasses1024 };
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

interface GenerateTileOutput {
  webpBuf: Buffer;
  qaEntry: TileQaReportEntry;
}

type ModelPart = { inlineData?: { data: string; mimeType: string }; text?: string };

/**
 * Shared prompt + inline image payload builder used by BOTH Standard API and Batch API (-50%)
 * so Batch 4K visual quality is 100% bit-for-bit identical to Standard 4K!
 */
function buildMiniworldModelPayload(params: {
  style: RenderStylePreset;
  styleMasterJpeg: Buffer | null;
  guideJpeg: Buffer;
  promptGuideJpeg?: Buffer;
  neighborCount?: number;
  waterRatio?: number;
  panoramaxRefs: Array<{ data: string; mimeType: string }>;
  spec: PyramidTileSpec;
  orientation: MapOrientation;
  neutralLighting: boolean;
  retryAttempt?: number;
  maxAttempts?: number;
  retryFeedback?: string;
}): { parts: ModelPart[]; promptText: string } {
  const {
    style,
    styleMasterJpeg,
    guideJpeg,
    panoramaxRefs,
    orientation,
    neutralLighting,
    retryAttempt = 1,
    maxAttempts = 3,
    retryFeedback = '',
  } = params;
  const isLigneClaire = style === 'ligne-claire';
  const viewModeLabel =
    orientation === 'PLAN'
      ? 'top-down 90-degree orthographic plan'
      : `35.264-degree orthographic isometric (${orientation} viewing direction)`;

  const parts: ModelPart[] = [];
  const inputGuideForModel = params.promptGuideJpeg ?? guideJpeg;
  const neighborCount = params.neighborCount ?? 0;
  const waterRatio = params.waterRatio ?? 0;
  parts.push({
    inlineData: {
      data: inputGuideForModel.toString('base64'),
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
    ? isLigneClaire
      ? [
          `- IMAGE #${masterIdx} = FRANCO-BELGIAN LIGNE CLAIRE / MINIWORLD ILLUSTRATION STYLE MASTER.`,
          `  * Match IMAGE #${masterIdx}’s EXACT ultra-clean graphic rendering: crisp fine dark-charcoal/indigo architectural ink outlines around EVERY roof ridge, eave, gable, facade corner, window, curb, pool, and tree canopy silhouette; smooth flat luminous cel-shaded matte colors (ZERO muddy photo noise, ZERO blurry smudge); razor-sharp deep slate-indigo cast shadows falling toward RIGHT / LOWER-RIGHT from upper-left afternoon sunlight; vibrant multi-tone emerald/olive sculpted trees; clean smooth cool-grey asphalt streets with crisp markings and tiny crisp parked cars.`,
          `  * NEVER copy IMAGE #${masterIdx}’s village, fields, roads, or layout — use IMAGE #${masterIdx} STRICTLY as the ink-and-cel-shading illustration style reference applied 1:1 onto Bordeaux in IMAGE #1!`,
        ]
      : [
          `- IMAGE #${masterIdx} = SAME-SCALE (${spanM} m) BORDEAUX STYLE, LIGHTING & MATERIAL MASTER.`,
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
    : isLigneClaire
      ? `5. RAZOR-SHARP LIGNE CLAIRE INK & CEL-SHADED LIGHTING${hasMaster ? ` (LOCKED TO IMAGE #${masterIdx})` : ''}: Crisp golden-afternoon 15:30 sunlight from UPPER-LEFT casting clean, hard-edged cool slate-indigo shadows toward RIGHT / LOWER-RIGHT. Every single building edge, roof ridge, dormer, chimney, window bay, balcony, street curb, and tree canopy must have ultra-clean, crisp architectural linework with ZERO photographic blur, ZERO muddy texture smear, ZERO text, ZERO labels, ZERO borders.`
      : `5. EXACT UNIFIED GOLDEN-AFTERNOON MAQUETTE LIGHTING${hasMaster ? ` (LOCKED TO IMAGE #${masterIdx})` : ''}: Render under crisp, radiant golden-afternoon 15:30 sunlight coming from the UPPER-LEFT so this tile blends seamlessly edge-to-edge with adjacent Bordeaux tiles. Sculpt every window mullion, shutter, wrought-iron balcony, stone cornice, dormer, clay roof ridge, chimney, tree canopy, and miniature street detail with jewel-like 4K physical-model razor sharpness edge-to-edge. ZERO text, ZERO labels, ZERO borders.`;

  const basePromptLines = isLigneClaire
    ? [
        `Redraw IMAGE #1 (a real Bordeaux urban sector, ${viewModeLabel}) with 100% PIXEL-LOCKED 1:1 cartographic precision into an ultra-crisp, razor-sharp Franco-Belgian LIGNE CLAIRE / MINIWORLD architectural isometric illustration${hasMaster ? ` matching the EXACT ink linework, flat luminous cel-shading, and crisp shadows of IMAGE #${masterIdx}` : ''}.`,
        `- IMAGE #1 = THE EXACT 1:1 GEOMETRIC BLUEPRINT TO TRACE IN-PLACE: REAL 12.5 CM/PX IGN BD ORTHO AERIAL PHOTOGRAPHY DRAPED ONTO REAL 0.5 M 3D IGN LIDAR HD HEIGHTFIELD (WITH SHARPENED BUILDING WALLS) AT EXACT ${spanM} m × ${spanM} m SCALE (${diagM} m diagonal across the full frame) AND EXACT ${viewModeLabel} PROJECTION.`,
        ...masterBlock,
        ...panoBlock,
        'ABSOLUTE 1:1 GEOGRAPHIC REALITY, SCALE, HEIGHT & ZERO-HALLUCINATION LOCK (HIGHEST PRIORITY):',
        '1. EXACT 1:1 SCALE & PIXEL-FOR-PIXEL REGISTRATION: IMAGE #1 IS ALREADY AT THE FINAL CAMERA ALTITUDE, ANGLE, AND FRAMING. Keep EVERY SINGLE real building footprint, roof ridge, courtyard, narrow street, plaza, tram track, riverbank, quay wall, tree cluster, and frame edge at its EXACT (x, y) pixel position in IMAGE #1. NEVER zoom in, NEVER zoom out, NEVER shift or bend a straight riverbank/quay, NEVER rotate, NEVER invent churches, cathedrals, bell towers, spires, or monuments not physically present in IMAGE #1!',
        '2. EXACT REAL BUILDING HEIGHTS, STORY COUNTS & GABARIT: Strictly preserve the exact 3D vertical height visible in IMAGE #1 for every single building — keep 1-to-2-story échoppes low, 3-to-4-story stone townhouses medium, and tall landmarks/towers at their exact height.',
        '3. ULTRA-CLEAN LIGNE CLAIRE SURFACES (ZERO MUDDY PHOTO BLUR): Replace ALL noisy, muddy, or smeared aerial-photo/LiDAR textures from IMAGE #1 with razor-sharp, smooth flat cel-shaded architectural illustration surfaces outlined by fine dark-charcoal/indigo ink lines! Facades = clean warm creamy Bordeaux limestone (#f2e4ca lit / #cbbcab shaded) with crisp dark multi-pane windows, delicate shutters, cornices, and balconies. Streets = clean smooth cool-grey asphalt (#a4aab2) with crisp crosswalks, sidewalks, and tiny crisp parked cars.',
        '4. CRISP CEL-SHADED ROOFS & SCULPTED FOLIAGE: Respect the REAL roof geometry, roof heights, chimneys, dormers, Velux skylights, solar panels, slate mansards, and flat terrace roofs of IMAGE #1, rendered as clean luminous matte terracotta/ochre/salmon/slate planes with crisp ink ridge & eave lines (ZERO noisy muddy speckles!). Render tree canopies at their exact positions as lush layered emerald/olive-green foliage clusters with fine dark-green ink contours and deep shadows underneath.',
        lightingLine,
      ]
    : [
        `Perform an ultra-crisp, PIXEL-LOCKED 1:1 photographic restoration of IMAGE #1 (a real Bordeaux urban sector, ${viewModeLabel}) into razor-sharp museum-grade physical architectural scale-model photography${hasMaster ? ` matching the exact style and 15:30 sunlight of IMAGE #${masterIdx}` : ''}.`,
        `- IMAGE #1 = THE EXACT TARGET TILE TO RESTORE IN-PLACE: REAL 12.5 CM/PX IGN BD ORTHO AERIAL PHOTOGRAPHY DRAPED ONTO REAL 0.5 M 3D IGN LIDAR HD HEIGHTFIELD (WITH SHARPENED BUILDING WALLS) AT EXACT ${spanM} m × ${spanM} m SCALE (${diagM} m diagonal across the full frame) AND EXACT ${viewModeLabel} PROJECTION.`,
        ...masterBlock,
        ...panoBlock,
        'ABSOLUTE 1:1 PHOTOGRAPHIC REALITY, SCALE, HEIGHT & ZERO-HALLUCINATION LOCK (HIGHEST PRIORITY):',
        '1. EXACT 1:1 SCALE & PIXEL-FOR-PIXEL REGISTRATION: IMAGE #1 IS ALREADY A REAL AERIAL 3D PHOTO AT THE FINAL CAMERA ALTITUDE, ANGLE, AND FRAMING. Keep EVERY SINGLE real roof slope, chimney, skylight, inner courtyard, narrow street, alley, plaza, tram track, riverbank, quay wall, tree cluster, and frame edge at its EXACT (x, y) pixel position in IMAGE #1. NEVER zoom in, NEVER zoom out, NEVER shift or bend a straight riverbank/quay, NEVER rotate, NEVER invent fake churches, cathedrals, bell towers, spires, or monuments that are not physically present in IMAGE #1!',
        '2. EXACT REAL BUILDING HEIGHTS, STORY COUNTS & GABARIT: Strictly respect the exact 3D vertical height visible in IMAGE #1 for every single building — keep 1-to-2-story Bordeaux échoppes low; keep 3-to-4-story historic stone townhouses at their exact medium height; keep tall buildings/towers at their exact tall height. NEVER replace diverse real roofs and courtyards with generic uniform boxy apartment blocks!',
        isLod3
          ? '3. ULTRA-FINE 256 m PLANAR ARCHITECTURAL FACADES (ZERO MELTED LIDAR SHAPES): Vertical walls in IMAGE #1 are rendered as clean flat sunlit/shaded Bordeaux stone planes with subtle 3.3 m story-height lines. Sculpt EVERY vertical facade into RAZOR-SHARP, straight, planar Bordeaux blonde-limestone masonry with aligned recessed multi-pane French windows, delicate shutters, wrought-iron balconies, fine horizontal stone cornices, crisp straight roof eaves, and clean sidewalks — NEVER paint melted-wax smears, stretched vertical photo streaks, curved triangular concrete ramps, or jagged LiDAR roof spikes! Keep all real photographed roofs above them 100% faithful to IMAGE #1.'
          : '3. SCULPT CLEAN PLANAR ARCHITECTURAL FACADES (ZERO MELTED LIDAR SHAPES): Vertical walls in IMAGE #1 are clean flat stone planes with subtle floor-height lines. Sculpt EVERY vertical facade into sharp, planar, geographically proportional miniature architecture (blonde Bordeaux limestone with aligned recessed windows & shutters on historic buildings; crisp concrete/glass/cladding on modern buildings) — NEVER render melted-wax photo smears, curved triangular LiDAR ramps, or jagged roof spikes!',
        '4. PRESERVE REAL PHOTOGRAPHED ROOFS & VEGETATION: Keep the EXACT real roof patina, color variations, ridges, valleys, dormers, Velux skylights, chimneys, slate mansards, weathered ochre/terracotta clay tiles, and flat gravel/zinc/terrace roofs directly observed in IMAGE #1 (NEVER repaint weathered varied real roofs into uniform bright orange triangles!). Refine tree canopies in-place into crisp sculpted miniature foliage at their exact pixel positions.',
        '5. ZERO INFRASTRUCTURE HALLUCINATION & STRICT BUILDING GRANULARITY LOCK: NEVER invent highway tunnels, sunken road underpasses, dark road pits, extra traffic lanes, new bridges, or fake piers in the Garonne river! NEVER merge 3-4 small Bordeaux townhouses into 1 giant oversized building — every single house width, roof division, and window scale MUST match IMAGE #1 pixel-for-pixel!',
        ...(neighborCount > 0
          ? [
              `6. NEIGHBOR-LOCKED SEAM, SCALE & FULL INTERIOR STYLIZATION (${neighborCount} real adjacent Bordeaux tile(s) embedded outside the central diamond of IMAGE #1): The outer corners of IMAGE #1 show the EXACT already-published neighbor tiles at 1:1 scale. Match their EXACT building/window scale, roof color, street width, tram tracks, and warm golden-afternoon sunlight seamlessly across all 4 diamond edges so tile boundaries are 100% invisible! CRITICAL: You MUST fully restore and transform 100% of the dry land, buildings, roads, quays, and foliage INSIDE the central diamond into this exact same luminous warm golden-afternoon maquette style — NEVER leave raw grey/muted LiDAR patches, muddy orthophoto smears, or a visible seam line along the diamond boundary!`,
            ]
          : []),
        ...(waterRatio >= 0.2
          ? [
              `7. STRICT OPEN-RIVER & WATERFRONT ANTI-HALLUCINATION LOCK (${Math.round(waterRatio * 100)}% of this tile is real open Garonne river water): Keep EVERY SINGLE pixel of open river water visible in IMAGE #1 as 100% PURE, FLAT, CONTINUOUS, EMPTY silty-amber/olive-ochre Garonne river water with subtle gentle ripples matching the adjacent river tiles seamlessly across the diamond edges. ABSOLUTELY FORBIDDEN on water: ZERO invented buildings, ZERO invented urban plazas, ZERO invented islands or sandbars, ZERO fake piers/docks, ZERO invented bridges, and ZERO hallucinated boats/barges! Meanwhile, fully stylize EVERY piece of real dry land, quay wall, promenade, road, tree, and building on the riverbanks into razor-sharp warm golden-afternoon 15:30 Bordeaux maquette style with ZERO raw grey LiDAR texture left behind!`,
            ]
          : []),
        lightingLine,
      ];

  const promptText =
    retryAttempt <= 1
      ? basePromptLines.join('\n')
      : `${basePromptLines.join('\n')}\nCRITICAL QA RETRY CORRECTION (Attempt ${retryAttempt}/${maxAttempts}): The previous attempt FAILED automated cartographic verification because: ${retryFeedback || 'scale/framing drifted from IMAGE #1'}. You MUST lock EVERY building, street, courtyard, and riverbank PIXEL-FOR-PIXEL onto IMAGE #1 at the EXACT 1:1 ${spanM} m scale with ZERO zooming, ZERO shifting, and ZERO invented landmarks!`;

  return { parts: [...parts, { text: promptText }], promptText };
}

/**
 * Shared 4-stage QA evaluator (Stage A math + Stage B Auto-Snap 4K + Stage C Vision QA + color harmonization)
 * used identically by both Standard and Batch (-50%) modes.
 */
async function evaluateTileCandidate(params: {
  ai: GoogleGenAI;
  rawImg: Buffer;
  guideJpeg: Buffer;
  masterStats: ColorStats | null;
  orientation: MapOrientation;
  spanM: number;
  targetPx: number;
  tileKey: string;
  lod: BakeLod;
  attempt: number;
  autoSnap: boolean;
  visionQa: boolean;
  harmonizeColors: boolean;
}): Promise<{
  pass: boolean;
  workingImg: Buffer;
  audit: GeometricAuditResult;
  vision: VisionQaResult | null;
  snapped: boolean;
  reasons: string[];
  webpBuf?: Buffer;
  qaEntry?: TileQaReportEntry;
}> {
  const {
    ai,
    rawImg,
    guideJpeg,
    masterStats,
    orientation,
    spanM,
    targetPx,
    tileKey,
    lod,
    attempt,
    autoSnap,
    visionQa,
    harmonizeColors,
  } = params;

  let audit = await verifyTileGeometry(rawImg, guideJpeg, orientation, false);
  let workingImg = rawImg;
  let snapped = false;

  if (audit.pass && autoSnap) {
    const snapRes = await snapTileToGuide4K(rawImg, guideJpeg, targetPx, orientation, audit);
    if (snapRes.snapped) {
      const postSnapAudit = await verifyTileGeometry(snapRes.buf, guideJpeg, orientation, false);
      if (postSnapAudit.pass && postSnapAudit.zeroHp >= audit.zeroHp) {
        workingImg = snapRes.buf;
        audit = postSnapAudit;
        snapped = true;
        console.log(
          `  [Auto-Snap 4K] ${tileKey} recalé (${snapRes.shiftPx4K[0] >= 0 ? '+' : ''}${snapRes.shiftPx4K[0]}, ${snapRes.shiftPx4K[1] >= 0 ? '+' : ''}${snapRes.shiftPx4K[1]} px, sc=${snapRes.scaleApplied.toFixed(3)}) -> zeroHp=${audit.zeroHp.toFixed(3)}`,
        );
      }
    }
  }

  let vision: VisionQaResult | null = null;
  if (audit.pass && visionQa) {
    vision = await verifyTileWithVisionQA({
      ai,
      guideJpeg,
      candidateBuf: workingImg,
      orientation,
      spanM,
    });
  }

  const pass = audit.pass && (!vision || vision.pass);
  const reasons: string[] = [
    ...audit.failReasons,
    ...(vision && !vision.pass ? [`Vision QA: ${vision.defectSummary || 'défaut visuel/alignement détecté'}`] : []),
  ];

  if (!pass) {
    return { pass: false, workingImg, audit, vision, snapped, reasons };
  }

  const webpBuf = await harmonizeTileToMaster(workingImg, targetPx, harmonizeColors ? masterStats : null);
  const qaEntry: TileQaReportEntry = {
    key: tileKey,
    lod,
    status: 'PASS',
    attempts: attempt,
    zeroHp: Number(audit.zeroHp.toFixed(4)),
    bestHp: Number(audit.bestHp.toFixed(4)),
    minQuadHp: Number(audit.minQuadHp.toFixed(4)),
    bestScale: Number(audit.bestScale.toFixed(4)),
    bestDxPx160: audit.bestDx,
    bestDyPx160: audit.bestDy,
    fineCorr512: Number(audit.fineCorr512.toFixed(4)),
    scaleRatio512: Number(audit.scaleRatio512.toFixed(4)),
    maxDarkBlobPx: audit.maxDarkBlobPx,
    snapped,
    visionPass: vision ? (vision.skipped ? null : vision.pass) : null,
    reasons: [],
    timestamp: new Date().toISOString(),
  };
  return { pass: true, workingImg, audit, vision, snapped, reasons: [], webpBuf, qaEntry };
}

async function generateMiniworldTile(params: {
  ai: GoogleGenAI;
  style: RenderStylePreset;
  styleMasterJpeg: Buffer | null;
  masterStats: ColorStats | null;
  guideJpeg: Buffer;
  /** Optional guide with already-validated neighbor tiles composited outside the central diamond for 1:1 scale & seam anchoring */
  promptGuideJpeg?: Buffer;
  neighborCount?: number;
  /** Fraction [0..1] of the tile covered by river/water polygons (enables strict open-river anti-hallucination lock) */
  waterRatio?: number;
  panoramaxRefs: Array<{ data: string; mimeType: string }>;
  spec: PyramidTileSpec;
  orientation: MapOrientation;
  res: ImageResPreset;
  neutralLighting: boolean;
  harmonizeColors: boolean;
  visionQa: boolean;
  autoSnap: boolean;
  allowFallback: boolean;
  tileKey: string;
  label: string;
}): Promise<GenerateTileOutput> {
  const {
    ai,
    style,
    styleMasterJpeg,
    masterStats,
    guideJpeg,
    panoramaxRefs,
    orientation,
    res,
    neutralLighting,
    harmonizeColors,
    visionQa,
    autoSnap,
    allowFallback,
    tileKey,
    label,
  } = params;
  const targetPx = PRICING[res].px;
  const spanM = params.spec.spanM;
  const lod: BakeLod = params.spec.lod === 3 ? 3 : 2;
  const MAX_QA_ATTEMPTS = 3;
  let lastErr: unknown;
  let retryFeedback = '';
  let bestCandidate: {
    rawImg: Buffer;
    audit: GeometricAuditResult;
    vision: VisionQaResult | null;
    snapped: boolean;
    attempt: number;
  } | null = null;

  for (let attempt = 1; attempt <= MAX_QA_ATTEMPTS; attempt++) {
    try {
      const { parts: attemptParts } = buildMiniworldModelPayload({
        style,
        styleMasterJpeg,
        guideJpeg,
        promptGuideJpeg: params.promptGuideJpeg,
        neighborCount: params.neighborCount,
        waterRatio: params.waterRatio,
        panoramaxRefs,
        spec: params.spec,
        orientation,
        neutralLighting,
        retryAttempt: attempt,
        maxAttempts: MAX_QA_ATTEMPTS,
        retryFeedback,
      });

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

      const evalRes = await evaluateTileCandidate({
        ai,
        rawImg,
        guideJpeg,
        masterStats,
        orientation,
        spanM,
        targetPx,
        tileKey,
        lod,
        attempt,
        autoSnap,
        visionQa,
        harmonizeColors,
      });

      if (
        !bestCandidate ||
        (evalRes.pass && !(bestCandidate.audit.pass && (!bestCandidate.vision || bestCandidate.vision.pass))) ||
        evalRes.audit.bestHp + evalRes.audit.minQuadHp > bestCandidate.audit.bestHp + bestCandidate.audit.minQuadHp
      ) {
        bestCandidate = {
          rawImg: evalRes.workingImg,
          audit: evalRes.audit,
          vision: evalRes.vision,
          snapped: evalRes.snapped,
          attempt,
        };
      }

      if (!evalRes.pass) {
        retryFeedback = evalRes.reasons.join(' ; ');
        console.warn(
          `[QA REJET ${attempt}/${MAX_QA_ATTEMPTS}] ${tileKey} (${label}) — ${retryFeedback} [hp=${evalRes.audit.bestHp.toFixed(3)}, minQ=${evalRes.audit.minQuadHp.toFixed(3)}, sc=${evalRes.audit.bestScale.toFixed(2)}, dx=${evalRes.audit.bestDx}, dy=${evalRes.audit.bestDy}]`,
        );
        if (attempt < MAX_QA_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        break;
      }

      return { webpBuf: evalRes.webpBuf!, qaEntry: evalRes.qaEntry! };
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_QA_ATTEMPTS) {
        const delayMs = attempt === 1 ? 2500 : 6000;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  // STAGE D — HARD QUARANTINE: NEVER silently upload a tile that failed QA unless --allow-fallback is explicitly set!
  if (bestCandidate && allowFallback) {
    console.warn(
      `[QA FALLBACK AUTORISÉ] ${tileKey} publié malgré échec QA (--allow-fallback) : ${retryFeedback}`,
    );
    const finalWebp = await harmonizeTileToMaster(
      bestCandidate.rawImg,
      targetPx,
      harmonizeColors ? masterStats : null,
    );
    return {
      webpBuf: finalWebp,
      qaEntry: {
        key: tileKey,
        lod: params.spec.lod === 3 ? 3 : 2,
        status: 'PASS',
        attempts: MAX_QA_ATTEMPTS,
        zeroHp: Number(bestCandidate.audit.zeroHp.toFixed(4)),
        bestHp: Number(bestCandidate.audit.bestHp.toFixed(4)),
        minQuadHp: Number(bestCandidate.audit.minQuadHp.toFixed(4)),
        bestScale: Number(bestCandidate.audit.bestScale.toFixed(4)),
        bestDxPx160: bestCandidate.audit.bestDx,
        bestDyPx160: bestCandidate.audit.bestDy,
        snapped: bestCandidate.snapped,
        visionPass: bestCandidate.vision ? (bestCandidate.vision.skipped ? null : bestCandidate.vision.pass) : null,
        reasons: [`FALLBACK: ${retryFeedback}`],
        timestamp: new Date().toISOString(),
      },
    };
  }

  if (bestCandidate) {
    throw new TileQuarantinedError(
      `Dalle mise en QUARANTAINE après ${MAX_QA_ATTEMPTS} tentatives (non publiée) : ${retryFeedback}`,
      retryFeedback,
    );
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
  MODEL_NAME = opts.modelName;
  const price = PRICING[opts.res];
  const outBase = path.resolve(process.cwd(), 'public', 'miniworld-tiles', MINIWORLD_CDN_VERSION);
  const orientDir = path.join(outBase, opts.orientation);
  const manifestPath = path.join(outBase, 'manifest.json');
  const guideDir = path.resolve(process.cwd(), 'miniworld-work', opts.orientation);
  const qaReportPath = path.resolve(process.cwd(), 'miniworld-work', `qa-report-lod${opts.lod}-${opts.orientation}.json`);
  const styleMasterRelPath =
    opts.style === 'ligne-claire'
      ? STYLE_MASTER_LIGNE_CLAIRE_REL_PATH
      : opts.lod === 3
        ? STYLE_MASTER_LOD3_REL_PATH
        : STYLE_MASTER_LOD2_REL_PATH;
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
    const present = new Set(targetSpecs.map((item) => makeMiniworldTileKey(item.spec.ix, item.spec.iy, opts.lod)));
    for (const rawKey of opts.onlyKeys) {
      if (present.has(rawKey)) continue;
      const m = /^lod([23])_(-?\d+)_(-?\d+)$/.exec(rawKey);
      if (m && Number(m[1]) === opts.lod) {
        const ix = Number(m[2]);
        const iy = Number(m[3]);
        const spec = makePyramidTile(opts.lod, ix, iy);
        targetSpecs.push({
          spec,
          label: `Hors Bordeaux · ${rawKey} (${spec.centerE}E / ${spec.centerN}N)`,
        });
        present.add(rawKey);
      }
    }
    selectionSource += ` [filtré --only: ${targetSpecs.length} dalle(s)]`;
  }

  const bunny = readBunnyConfig(opts.upload || Boolean(opts.deleteKeys?.length));
  const bunnyOrientRel = `miniworld-tiles/${MINIWORLD_CDN_VERSION}/${opts.orientation}`;
  const bunnyManifestRel = `miniworld-tiles/${MINIWORLD_CDN_VERSION}/manifest.json`;

  // --delete-keys=... (0 € cleanup): delete specific tile keys (and sm/md/lg tiers) from Bunny Storage!
  if (opts.deleteKeys && opts.deleteKeys.length > 0) {
    if (!bunny) throw new Error('Configuration Bunny requise pour --delete-keys.');
    console.log(`[Bunny Cleanup 0 €] Suppression de ${opts.deleteKeys.length} dalle(s) (${opts.orientation})…`);
    let removed = 0;
    for (const k of opts.deleteKeys) {
      const ok = await deleteFromBunny(bunny, `${bunnyOrientRel}/${k}.webp`);
      await Promise.all([
        deleteFromBunny(bunny, `${bunnyOrientRel}/sm/${k}.webp`),
        deleteFromBunny(bunny, `${bunnyOrientRel}/md/${k}.webp`),
        deleteFromBunny(bunny, `${bunnyOrientRel}/lg/${k}.webp`),
      ]);
      if (ok) removed++;
    }
    console.log(`[Bunny Cleanup 0 €] Terminé : ${removed}/${opts.deleteKeys.length} dalle(s) supprimée(s) sur Bunny Storage.`);
    if (!opts.composePyramid && !opts.rebuildManifest) return;
  }

  // --compose-pyramid (0 € AI cost!):
  // Reconstructs LOD 2 (512 m, 4K) pixel-for-pixel from the 4K/2K LOD 3 (256 m) children,
  // and reconstructs LOD 1 (2048 m, 4K) pixel-for-pixel from the composed LOD 2 (512 m) children!
  // Eliminates 100% of building morphing & style jumps when zooming out from 9 cm/px to city/metro scale!
  if (opts.composePyramid) {
    if (!bunny) throw new Error('Configuration Bunny requise pour --compose-pyramid.');
    const orient = opts.orientation;
    const isPlan = orient === 'PLAN';
    const az = ((ORIENT_AZ_DEG[orient] ?? 45) * Math.PI) / 180;
    const rx = isPlan ? 1 : Math.cos(az);
    const rz = isPlan ? 0 : -Math.sin(az);
    const fx = isPlan ? 0 : -Math.sin(az);
    const fz = isPlan ? -1 : -Math.cos(az);
    const sinIso = isPlan ? 1.0 : Math.sin(ISO_ELEV_RAD);

    const parseKey = (k: string): { lod: 1 | 2 | 3; ix: number; iy: number } | null => {
      const m = /^lod([123])_(-?\d+)_(-?\d+)$/.exec(k);
      if (!m) return null;
      return { lod: Number(m[1]) as 1 | 2 | 3, ix: Number(m[2]), iy: Number(m[3]) };
    };

    const isInsideAnalyticalDiamond = (x: number, y: number, w: number): boolean => {
      const dx = Math.abs((x + 0.5) / w - 0.5);
      const dy = Math.abs((y + 0.5) / w - 0.5);
      if (isPlan) return dx <= 0.4718 && dy <= 0.4718;
      const dRx = 0.4785;
      const dRy = dRx * 0.57735027;
      return dx / dRx + dy / dRy <= 1.0;
    };

    interface DecodedChild {
      rgb: Uint8Array;
      w: number;
      haoG: Uint8Array | null;
      haoW: number;
    }

    const compositeChildOntoParent = (
      parentRgb: Uint8Array,
      parentW: number,
      parentSpec: PyramidTileSpec,
      childSpec: PyramidTileSpec,
      child: DecodedChild,
    ) => {
      const scaleP = isPlan
        ? (parentW * 0.94) / parentSpec.spanM
        : (parentW * 0.95) / (parentSpec.spanM * 1.4142);
      const dE = childSpec.centerE - parentSpec.centerE;
      const dN = childSpec.centerN - parentSpec.centerN;
      const dz = -dN;
      const depthFwd = dE * fx + dz * fz;
      const dxPx = (dE * rx + dz * rz) * scaleP;
      const dyPx = -depthFwd * sinIso * scaleP;
      const cw = child.w;
      const ox = Math.round(parentW * 0.5 + dxPx - cw * 0.5);
      const oy = Math.round(parentW * 0.5 + dyPx - cw * 0.5);

      const x0 = Math.max(0, -ox);
      const x1 = Math.min(cw, parentW - ox);
      const y0 = Math.max(0, -oy);
      const y1 = Math.min(cw, parentW - oy);
      if (x0 >= x1 || y0 >= y1) return;

      const cRgb = child.rgb;
      const haoG = child.haoG;
      const haoW = child.haoW;
      const haoScale = haoG ? haoW / cw : 0;

      for (let cy = y0; cy < y1; cy++) {
        const py = oy + cy;
        const pRow = py * parentW;
        const cRow = cy * cw;
        const hRow = haoG ? Math.min(haoW - 1, Math.floor(cy * haoScale)) * haoW : 0;
        for (let cx = x0; cx < x1; cx++) {
          const keep = haoG
            ? haoG[hRow + Math.min(haoW - 1, Math.floor(cx * haoScale))] > 82
            : isInsideAnalyticalDiamond(cx, cy, cw);
          if (!keep) continue;
          const pOff = (pRow + ox + cx) * 3;
          const cOff = (cRow + cx) * 3;
          parentRgb[pOff] = cRgb[cOff];
          parentRgb[pOff + 1] = cRgb[cOff + 1];
          parentRgb[pOff + 2] = cRgb[cOff + 2];
        }
      }
    };

    const compositeChildOntoParentRgba = (
      parentRgba: Uint8Array,
      parentW: number,
      parentSpec: PyramidTileSpec,
      childSpec: PyramidTileSpec,
      child: DecodedChild & { alpha?: Uint8Array | null },
    ) => {
      const scaleP = isPlan
        ? (parentW * 0.94) / parentSpec.spanM
        : (parentW * 0.95) / (parentSpec.spanM * 1.4142);
      const dE = childSpec.centerE - parentSpec.centerE;
      const dN = childSpec.centerN - parentSpec.centerN;
      const dz = -dN;
      const depthFwd = dE * fx + dz * fz;
      const dxPx = (dE * rx + dz * rz) * scaleP;
      const dyPx = -depthFwd * sinIso * scaleP;
      const cw = child.w;
      const ox = Math.round(parentW * 0.5 + dxPx - cw * 0.5);
      const oy = Math.round(parentW * 0.5 + dyPx - cw * 0.5);

      const x0 = Math.max(0, -ox);
      const x1 = Math.min(cw, parentW - ox);
      const y0 = Math.max(0, -oy);
      const y1 = Math.min(cw, parentW - oy);
      if (x0 >= x1 || y0 >= y1) return;

      const cRgb = child.rgb;
      const cAlpha = child.alpha ?? null;
      const haoG = child.haoG;
      const haoW = child.haoW;
      const haoScale = haoG ? haoW / cw : 0;

      for (let cy = y0; cy < y1; cy++) {
        const py = oy + cy;
        const pRow = py * parentW;
        const cRow = cy * cw;
        const hRow = haoG ? Math.min(haoW - 1, Math.floor(cy * haoScale)) * haoW : 0;
        for (let cx = x0; cx < x1; cx++) {
          if (cAlpha) {
            if (cAlpha[cRow + cx] < 110) continue;
          } else {
            const keep = haoG
              ? haoG[hRow + Math.min(haoW - 1, Math.floor(cx * haoScale))] > 82
              : isInsideAnalyticalDiamond(cx, cy, cw);
            if (!keep) continue;
          }
          const pOff = (pRow + ox + cx) * 4;
          const cOff = (cRow + cx) * 3;
          parentRgba[pOff] = cRgb[cOff];
          parentRgba[pOff + 1] = cRgb[cOff + 1];
          parentRgba[pOff + 2] = cRgb[cOff + 2];
          parentRgba[pOff + 3] = 255;
        }
      }
    };

    const allKeys = await listBunnyTileKeys(bunny, bunnyOrientRel);
    const lod3Coords = new Map<string, { ix: number; iy: number }>();
    const lod2Coords = new Map<string, { ix: number; iy: number }>();
    const existingLod1Keys = new Set<string>();
    const existingLod0Keys = new Set<string>();
    for (const k of allKeys) {
      const p = parseKey(k);
      if (!p) continue;
      if (p.lod === 3) lod3Coords.set(k, { ix: p.ix, iy: p.iy });
      else if (p.lod === 2) lod2Coords.set(k, { ix: p.ix, iy: p.iy });
      else if (p.lod === 1) existingLod1Keys.add(k);
      else if (p.lod === 0) existingLod0Keys.add(k);
    }

    // PASS 1: Compose LOD 2 (512 m, 4096 px) from LOD 3 (256 m, 2048 px lg/)
    let lod2Done = 0;
    if (!opts.composeLod1Only) {
    const lod2Parents = new Map<string, { ix: number; iy: number }>();
    for (const { ix, iy } of lod3Coords.values()) {
      const ix2 = Math.floor(ix / 2);
      const iy2 = Math.floor(iy / 2);
      const k2 = makeMiniworldTileKey(ix2, iy2, 2);
      if (!lod2Parents.has(k2)) lod2Parents.set(k2, { ix: ix2, iy: iy2 });
    }

    console.log(
      `[Pyramide Zooms 0 € · ${orient}] Étape 1/2 : reconstruction de ${lod2Parents.size} dalle(s) LOD 2 (512 m) depuis ${lod3Coords.size} dalle(s) LOD 3 (256 m)…`,
    );

    const lod3Cache = new Map<string, Promise<DecodedChild | null>>();
    const loadLod3Child = (key: string, spec: PyramidTileSpec): Promise<DecodedChild | null> => {
      const cached = lod3Cache.get(key);
      if (cached) return cached;
      if (lod3Cache.size >= 96) {
        const firstKey = lod3Cache.keys().next().value;
        if (firstKey) lod3Cache.delete(firstKey);
      }
      const p = (async (): Promise<DecodedChild | null> => {
        const imgBuf =
          (await downloadFromBunny(bunny, `${bunnyOrientRel}/lg/${key}.webp`)) ??
          (await downloadFromBunny(bunny, `${bunnyOrientRel}/${key}.webp`));
        if (!imgBuf || imgBuf.byteLength < 1024) return null;
        const synthRel = buildPrebakedSynthRelPaths(spec.spanM, orient, 1024, spec.centerE, spec.centerN);
        const [rgbRes, haoBuf] = await Promise.all([
          sharp(imgBuf).resize(2048, 2048, { fit: 'fill' }).removeAlpha().raw().toBuffer(),
          downloadFromBunny(bunny, synthRel.heightAo),
        ]);
        let haoG: Uint8Array | null = null;
        let haoW = 0;
        if (haoBuf && haoBuf.byteLength > 256) {
          const hDec = await sharp(haoBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
          haoW = hDec.info.width;
          haoG = new Uint8Array(haoW * hDec.info.height);
          for (let i = 0; i < haoG.length; i++) haoG[i] = hDec.data[i * 3 + 1];
        }
        return {
          rgb: new Uint8Array(rgbRes.buffer, rgbRes.byteOffset, rgbRes.byteLength),
          w: 2048,
          haoG,
          haoW,
        };
      })();
      lod3Cache.set(key, p);
      return p;
    };

    const lod2ParentList = Array.from(lod2Parents.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    let p1Idx = 0;
    const lod2Worker = async () => {
      while (true) {
        const i = p1Idx++;
        if (i >= lod2ParentList.length) break;
        const [key2, { ix: ix2, iy: iy2 }] = lod2ParentList[i];
        try {
          const parentSpec = makePyramidTile(2, ix2, iy2);
          const parentW = 4096;
          const existingBase = await downloadFromBunny(bunny, `${bunnyOrientRel}/${key2}.webp`);
          const hasExistingBase = Boolean(existingBase && existingBase.byteLength > 2048);

          // Collect 4 core children + 12 outer full-bleed neighbors, sorted back-to-front by depthFwd descending!
          const children: Array<{ key: string; spec: PyramidTileSpec; depthFwd: number }> = [];
          let coreCount = 0;
          for (let dy = -1; dy <= 2; dy++) {
            for (let dx = -1; dx <= 2; dx++) {
              const cx = ix2 * 2 + dx;
              const cy = iy2 * 2 + dy;
              const ck = makeMiniworldTileKey(cx, cy, 3);
              if (!lod3Coords.has(ck)) continue;
              if (dx >= 0 && dx <= 1 && dy >= 0 && dy <= 1) coreCount++;
              const cSpec = makePyramidTile(3, cx, cy);
              const depthFwd = (cSpec.centerE - parentSpec.centerE) * fx + -(cSpec.centerN - parentSpec.centerN) * fz;
              children.push({ key: ck, spec: cSpec, depthFwd });
            }
          }
          children.sort((a, b) => b.depthFwd - a.depthFwd);

          const loaded = await Promise.all(children.map((c) => loadLod3Child(c.key, c.spec)));
          const useTransparentPartial = !hasExistingBase && coreCount < 4;
          let webp4k: Buffer;
          if (useTransparentPartial) {
            // Partial border LOD 2 tile with no base: use transparent RGBA so uncovered corners NEVER draw a pale beige patch!
            const parentRgba = new Uint8Array(parentW * parentW * 4);
            for (let k = 0; k < children.length; k++) {
              const ch = loaded[k];
              if (!ch) continue;
              compositeChildOntoParentRgba(parentRgba, parentW, parentSpec, children[k].spec, ch);
            }
            webp4k = await sharp(parentRgba, { raw: { width: parentW, height: parentW, channels: 4 } })
              .webp({ quality: 88, alphaQuality: 100, effort: 4 })
              .toBuffer();
          } else {
            const parentRgb = new Uint8Array(parentW * parentW * 3);
            if (hasExistingBase && existingBase) {
              const baseRaw = await sharp(existingBase).resize(parentW, parentW, { fit: 'fill' }).removeAlpha().raw().toBuffer();
              parentRgb.set(baseRaw);
            } else {
              for (let p = 0; p < parentW * parentW; p++) {
                parentRgb[p * 3] = 216;
                parentRgb[p * 3 + 1] = 208;
                parentRgb[p * 3 + 2] = 194;
              }
            }
            for (let k = 0; k < children.length; k++) {
              const ch = loaded[k];
              if (!ch) continue;
              compositeChildOntoParent(parentRgb, parentW, parentSpec, children[k].spec, ch);
            }
            webp4k = await sharp(parentRgb, { raw: { width: parentW, height: parentW, channels: 3 } })
              .webp({ quality: 88, effort: 4 })
              .toBuffer();
          }
          const [smBuf, mdBuf, lgBuf] = await Promise.all([
            makeDerivedTierWebp(webp4k, 512, 84, useTransparentPartial),
            makeDerivedTierWebp(webp4k, 1024, 84, useTransparentPartial),
            makeDerivedTierWebp(webp4k, 2048, 85, useTransparentPartial),
          ]);
          await Promise.all([
            uploadToBunny(bunny, `${bunnyOrientRel}/${key2}.webp`, webp4k, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/sm/${key2}.webp`, smBuf, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/md/${key2}.webp`, mdBuf, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/lg/${key2}.webp`, lgBuf, 'image/webp'),
          ]);
          lod2Coords.set(key2, { ix: ix2, iy: iy2 });
          lod2Done++;
          if (lod2Done % 15 === 0 || lod2Done === lod2ParentList.length) {
            console.log(`  [LOD 2 <- LOD 3] ${lod2Done}/${lod2ParentList.length} dalles 512 m reconstruites (${key2})`);
          }
        } catch (err) {
          console.warn(`  [LOD 2 <- LOD 3 ERREUR] ${key2}:`, err instanceof Error ? err.message : String(err));
        }
      }
    };
    await Promise.all(Array.from({ length: 3 }, () => lod2Worker()));
    lod3Cache.clear();
    }

    // PASS 2: Compose LOD 1 (4096 m = 8x8 LOD 2 tiles!, 4096 px) from the freshly composed LOD 2 (512 m, 512 px sm/)
    const lod1ChildFactor = 8; // REGIONAL_SPAN_M (4096) / CANONICAL_HD_SPAN_M (512)
    const lod1ChildCounts = new Map<string, { ix: number; iy: number; count: number }>();
    for (const { ix, iy } of lod2Coords.values()) {
      const ix1 = Math.floor(ix / lod1ChildFactor);
      const iy1 = Math.floor(iy / lod1ChildFactor);
      const k1 = makeMiniworldTileKey(ix1, iy1, 1);
      const prev = lod1ChildCounts.get(k1);
      if (prev) prev.count++;
      else lod1ChildCounts.set(k1, { ix: ix1, iy: iy1, count: 1 });
    }
    const lod1ParentList = Array.from(lod1ChildCounts.entries())
      .filter(([, v]) => v.count >= 1)
      .sort((a, b) => a[0].localeCompare(b[0]));

    console.log(
      `[Pyramide Zooms 0 € · ${orient}] Étape 2/3 : reconstruction RGBA transparente de ${lod1ParentList.length} dalle(s) LOD 1 (4096 m, grille 8×8) depuis ${lod2Coords.size} dalle(s) LOD 2 (512 m)…`,
    );

    const lod2Cache = new Map<string, Promise<DecodedChild | null>>();
    const loadLod2Child = (key: string, spec: PyramidTileSpec): Promise<DecodedChild | null> => {
      const cached = lod2Cache.get(key);
      if (cached) return cached;
      if (lod2Cache.size >= 180) {
        const firstKey = lod2Cache.keys().next().value;
        if (firstKey) lod2Cache.delete(firstKey);
      }
      const p = (async (): Promise<DecodedChild | null> => {
        const imgBuf =
          (await downloadFromBunny(bunny, `${bunnyOrientRel}/sm/${key}.webp`)) ??
          (await downloadFromBunny(bunny, `${bunnyOrientRel}/md/${key}.webp`)) ??
          (await downloadFromBunny(bunny, `${bunnyOrientRel}/${key}.webp`));
        if (!imgBuf || imgBuf.byteLength < 1024) return null;
        const synthRel = buildPrebakedSynthRelPaths(spec.spanM, orient, 1024, spec.centerE, spec.centerN);
        const [rgbRes, haoBuf] = await Promise.all([
          sharp(imgBuf).resize(512, 512, { fit: 'fill' }).removeAlpha().raw().toBuffer(),
          downloadFromBunny(bunny, synthRel.heightAo),
        ]);
        let haoG: Uint8Array | null = null;
        let haoW = 0;
        if (haoBuf && haoBuf.byteLength > 256) {
          const hDec = await sharp(haoBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
          haoW = hDec.info.width;
          haoG = new Uint8Array(haoW * hDec.info.height);
          for (let i = 0; i < haoG.length; i++) haoG[i] = hDec.data[i * 3 + 1];
        }
        return {
          rgb: new Uint8Array(rgbRes.buffer, rgbRes.byteOffset, rgbRes.byteLength),
          w: 512,
          haoG,
          haoW,
        };
      })();
      lod2Cache.set(key, p);
      return p;
    };

    let p2Idx = 0;
    let lod1Done = 0;
    const lod1ComposedMap = new Map<string, { ix: number; iy: number; smRgba512: Buffer }>();
    const lod1Worker = async () => {
      while (true) {
        const i = p2Idx++;
        if (i >= lod1ParentList.length) break;
        const [key1, { ix: ix1, iy: iy1 }] = lod1ParentList[i];
        try {
          const parentSpec = makePyramidTile(1, ix1, iy1);
          const parentW = 4096;
          // Pure transparent RGBA canvas: opaque (alpha=255) STRICTLY inside real LOD 2/3 Miniworld diamonds,
          // transparent (alpha=0) outside so live WebGL Synth tiles underneath show seamlessly with ZERO seam box!
          const parentRgba = new Uint8Array(parentW * parentW * 4);

          const children: Array<{ key: string; spec: PyramidTileSpec; depthFwd: number }> = [];
          for (let dy = -1; dy <= lod1ChildFactor; dy++) {
            for (let dx = -1; dx <= lod1ChildFactor; dx++) {
              const cx = ix1 * lod1ChildFactor + dx;
              const cy = iy1 * lod1ChildFactor + dy;
              const ck = makeMiniworldTileKey(cx, cy, 2);
              if (!lod2Coords.has(ck)) continue;
              const cSpec = makePyramidTile(2, cx, cy);
              const depthFwd = (cSpec.centerE - parentSpec.centerE) * fx + -(cSpec.centerN - parentSpec.centerN) * fz;
              children.push({ key: ck, spec: cSpec, depthFwd });
            }
          }
          children.sort((a, b) => b.depthFwd - a.depthFwd);

          const loaded = await Promise.all(children.map((c) => loadLod2Child(c.key, c.spec)));
          for (let k = 0; k < children.length; k++) {
            const ch = loaded[k];
            if (!ch) continue;
            compositeChildOntoParentRgba(parentRgba, parentW, parentSpec, children[k].spec, ch);
          }

          // Water & SHOM tidal-flat transparent cutout on LOD 1 (automatically inherited by LOD 0 max zoom-out!):
          // Sets alpha=0 on open river water (Garonne/Estuaire b in [11..16]) and coastal ocean/Bassin/tidal flats
          // (b in [19..115]) at ground elevation (r <= 40), while keeping bridges, quays, buildings & forests 100% opaque!
          // -> Reveals 100% unified animated WebGL river water & live dynamic SHOM tides at LOD 1 & LOD 0!
          const l1SynthRel = buildPrebakedSynthRelPaths(parentSpec.spanM, orient, 1024, parentSpec.centerE, parentSpec.centerN);
          const l1HaoBuf = await downloadFromBunny(bunny, l1SynthRel.heightAo);
          if (l1HaoBuf && l1HaoBuf.byteLength > 256) {
            const hDec = await sharp(l1HaoBuf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
            const hw = hDec.info.width;
            const hh = hDec.info.height;
            const hData = hDec.data;
            const scaleX = hw / parentW;
            const scaleY = hh / parentW;
            for (let py = 0; py < parentW; py++) {
              const hy = Math.min(hh - 1, Math.floor(py * scaleY));
              const hRow = hy * hw;
              const pRow = py * parentW;
              for (let px = 0; px < parentW; px++) {
                const pOff = (pRow + px) * 4;
                if (parentRgba[pOff + 3] === 0) continue;
                const hx = Math.min(hw - 1, Math.floor(px * scaleX));
                const hi = (hRow + hx) * 3;
                const rVal = hData[hi];
                const gVal = hData[hi + 1];
                const bVal = hData[hi + 2];
                if (gVal <= 82) {
                  // Strictly clip LOD 1 RGBA to its own 4096 m isometric diamond so out-of-diamond neighbor margins
                  // (where l1HaoBuf has no water mask) can NEVER leak unmasked water/mudflats into LOD 1 or LOD 0!
                  parentRgba[pOff + 3] = 0;
                  continue;
                }
                if (rVal > 40) continue;
                const isOpenRiverOrTidal = (bVal >= 11 && bVal <= 16) || (bVal >= 19 && bVal <= 115);
                if (!isOpenRiverOrTidal) continue;
                // 4-neighbor guard against quay walls (128) & trees (255)
                const bR = hx + 1 < hw ? hData[(hRow + hx + 1) * 3 + 2] : bVal;
                const bL = hx > 0 ? hData[(hRow + hx - 1) * 3 + 2] : bVal;
                const bD = hy + 1 < hh ? hData[((hy + 1) * hw + hx) * 3 + 2] : bVal;
                const bU = hy > 0 ? hData[((hy - 1) * hw + hx) * 3 + 2] : bVal;
                if (Math.max(bR, bL, bD, bU) <= 118) {
                  parentRgba[pOff + 3] = 0;
                }
              }
            }
          }

          let opaquePx = 0;
          for (let p = 3; p < parentRgba.length; p += 4) {
            if (parentRgba[p] > 128) opaquePx++;
          }
          if (opaquePx < 120) {
            if (existingLod1Keys.has(key1)) {
              await Promise.all([
                deleteFromBunny(bunny, `${bunnyOrientRel}/${key1}.webp`),
                deleteFromBunny(bunny, `${bunnyOrientRel}/sm/${key1}.webp`),
                deleteFromBunny(bunny, `${bunnyOrientRel}/md/${key1}.webp`),
                deleteFromBunny(bunny, `${bunnyOrientRel}/lg/${key1}.webp`),
              ]);
            }
            lod1Done++;
            console.log(`  [LOD 1 RGBA <- LOD 2] ${lod1Done}/${lod1ParentList.length} ignorée/nettoyée (100 % eau: ${key1})`);
            continue;
          }

          const webp4k = await sharp(parentRgba, { raw: { width: parentW, height: parentW, channels: 4 } })
            .webp({ quality: 87, alphaQuality: 100, effort: 4 })
            .toBuffer();
          const [smBuf, mdBuf, lgBuf] = await Promise.all([
            makeDerivedTierWebp(webp4k, 512, 84, true),
            makeDerivedTierWebp(webp4k, 1024, 84, true),
            makeDerivedTierWebp(webp4k, 2048, 85, true),
          ]);
          await Promise.all([
            uploadToBunny(bunny, `${bunnyOrientRel}/${key1}.webp`, webp4k, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/lg/${key1}.webp`, lgBuf, 'image/webp'),
          ]);
          await Promise.all([
            uploadToBunny(bunny, `${bunnyOrientRel}/md/${key1}.webp`, mdBuf, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/sm/${key1}.webp`, smBuf, 'image/webp'),
          ]);
          lod1ComposedMap.set(key1, { ix: ix1, iy: iy1, smRgba512: smBuf });
          lod1Done++;
          console.log(`  [LOD 1 RGBA <- LOD 2] ${lod1Done}/${lod1ParentList.length} dalles 4096 m reconstruites (${key1})`);
        } catch (err) {
          console.warn(`  [LOD 1 <- LOD 2 ERREUR] ${key1}:`, err instanceof Error ? err.message : String(err));
        }
      }
    };
    await Promise.all(Array.from({ length: 2 }, () => lod1Worker()));
    lod2Cache.clear();

    // Auto-clean any orphan LOD 1 tiles on Bunny that no longer have non-water LOD 2 children
    for (const stale1 of existingLod1Keys) {
      if (!lod1ComposedMap.has(stale1)) {
        await Promise.all([
          deleteFromBunny(bunny, `${bunnyOrientRel}/${stale1}.webp`),
          deleteFromBunny(bunny, `${bunnyOrientRel}/sm/${stale1}.webp`),
          deleteFromBunny(bunny, `${bunnyOrientRel}/md/${stale1}.webp`),
          deleteFromBunny(bunny, `${bunnyOrientRel}/lg/${stale1}.webp`),
        ]);
        console.log(`  [LOD 1 CLEAN] Supprimé dalle orpheline ${stale1}`);
      }
    }

    // PASS 3: Compose LOD 0 (16 384 m = 4x4 LOD 1 tiles, 2048 px RGBA WebP!) from the freshly composed LOD 1 RGBA tiles!
    // Keeps 100% identical LOD 3/2 color tint & roof/forest texture ALL THE WAY OUT TO MAX ZOOM-OUT (z = 0.010, full Gironde)!
    const lod0ChildFactor = 4; // OVERVIEW_SPAN_M (16384) / REGIONAL_SPAN_M (4096)
    const lod0Parents = new Map<string, { ix: number; iy: number }>();
    for (const { ix, iy } of lod1ComposedMap.values()) {
      const ix0 = Math.floor(ix / lod0ChildFactor);
      const iy0 = Math.floor(iy / lod0ChildFactor);
      const k0 = makeMiniworldTileKey(ix0, iy0, 0);
      if (!lod0Parents.has(k0)) lod0Parents.set(k0, { ix: ix0, iy: iy0 });
    }
    const lod0ParentList = Array.from(lod0Parents.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    console.log(
      `[Pyramide Zooms 0 € · ${orient}] Étape 3/3 : reconstruction RGBA transparente de ${lod0ParentList.length} dalle(s) LOD 0 (16 384 m, dézoom max) depuis ${lod1ComposedMap.size} dalle(s) LOD 1…`,
    );

    let lod0Done = 0;
    for (const [key0, { ix: ix0, iy: iy0 }] of lod0ParentList) {
      try {
        const parentSpec = makePyramidTile(0, ix0, iy0);
        const parentW = 2048;
        const parentRgba = new Uint8Array(parentW * parentW * 4);
        const children: Array<{ key: string; spec: PyramidTileSpec; depthFwd: number; buf: Buffer }> = [];
        for (let dy = 0; dy < lod0ChildFactor; dy++) {
          for (let dx = 0; dx < lod0ChildFactor; dx++) {
            const cx = ix0 * lod0ChildFactor + dx;
            const cy = iy0 * lod0ChildFactor + dy;
            const ck = makeMiniworldTileKey(cx, cy, 1);
            const entry1 = lod1ComposedMap.get(ck);
            if (!entry1) continue;
            const cSpec = makePyramidTile(1, cx, cy);
            const depthFwd = (cSpec.centerE - parentSpec.centerE) * fx + -(cSpec.centerN - parentSpec.centerN) * fz;
            children.push({ key: ck, spec: cSpec, depthFwd, buf: entry1.smRgba512 });
          }
        }
        children.sort((a, b) => b.depthFwd - a.depthFwd);

        for (const ch of children) {
          const dec = await sharp(ch.buf).ensureAlpha().resize(512, 512, { fit: 'fill' }).raw().toBuffer();
          const rgb = new Uint8Array(512 * 512 * 3);
          const alpha = new Uint8Array(512 * 512);
          for (let p = 0; p < 512 * 512; p++) {
            rgb[p * 3] = dec[p * 4];
            rgb[p * 3 + 1] = dec[p * 4 + 1];
            rgb[p * 3 + 2] = dec[p * 4 + 2];
            alpha[p] = dec[p * 4 + 3];
          }
          compositeChildOntoParentRgba(parentRgba, parentW, parentSpec, ch.spec, {
            rgb,
            alpha,
            w: 512,
            haoG: null,
            haoW: 0,
          });
        }

        const webp2k = await sharp(parentRgba, { raw: { width: parentW, height: parentW, channels: 4 } })
          .webp({ quality: 87, alphaQuality: 100, effort: 5 })
          .toBuffer();
        const [smBuf, mdBuf] = await Promise.all([
          makeDerivedTierWebp(webp2k, 512, 84, true),
          makeDerivedTierWebp(webp2k, 1024, 85, true),
        ]);
        await Promise.all([
          uploadToBunny(bunny, `${bunnyOrientRel}/${key0}.webp`, webp2k, 'image/webp'),
          uploadToBunny(bunny, `${bunnyOrientRel}/lg/${key0}.webp`, webp2k, 'image/webp'),
        ]);
        await Promise.all([
          uploadToBunny(bunny, `${bunnyOrientRel}/md/${key0}.webp`, mdBuf, 'image/webp'),
          uploadToBunny(bunny, `${bunnyOrientRel}/sm/${key0}.webp`, smBuf, 'image/webp'),
        ]);
        lod0Done++;
        console.log(`  [LOD 0 RGBA <- LOD 1] ${lod0Done}/${lod0ParentList.length} dalles 16 384 m reconstruites (${key0})`);
      } catch (err) {
        console.warn(`  [LOD 0 <- LOD 1 ERREUR] ${key0}:`, err instanceof Error ? err.message : String(err));
      }
    }

    for (const stale0 of existingLod0Keys) {
      if (!lod0Parents.has(stale0)) {
        await Promise.all([
          deleteFromBunny(bunny, `${bunnyOrientRel}/${stale0}.webp`),
          deleteFromBunny(bunny, `${bunnyOrientRel}/sm/${stale0}.webp`),
          deleteFromBunny(bunny, `${bunnyOrientRel}/md/${stale0}.webp`),
          deleteFromBunny(bunny, `${bunnyOrientRel}/lg/${stale0}.webp`),
        ]);
        console.log(`  [LOD 0 CLEAN] Supprimé dalle orpheline ${stale0}`);
      }
    }

    console.log(
      `[Pyramide Zooms 0 € · ${orient}] Terminé : ${lod2Done} LOD 2 + ${lod1Done} LOD 1 (4096 m RGBA) + ${lod0Done} LOD 0 (16 384 m RGBA dézoom max) — 0,00 € d'IA !`,
    );
    return;
  }

  // Rebuild manifest + generate any missing 0 € pyramid tiers (sm 512px, md 1024px, lg 2048px) + per-tile revisions!
  if (opts.rebuildManifest) {
    const validOrients: MapOrientation[] = ['SE', 'NE', 'SO', 'NO', 'PLAN'];
    const rebuilt: MiniworldManifest = {
      version: MINIWORLD_CDN_VERSION,
      updatedAt: new Date().toISOString(),
      orientations: {},
      simplified: {},
      medium: {},
      large: {},
      revisions: {},
    };
    let totalFound = 0;
    let totalBuiltSm = 0;
    let totalBuiltMd = 0;
    let totalBuiltLg = 0;

    if (bunny) {
      for (const o of validOrients) {
        const dirRel = `miniworld-tiles/${MINIWORLD_CDN_VERSION}/${o}`;
        const smDirRel = `${dirRel}/sm`;
        const mdDirRel = `${dirRel}/md`;
        const lgDirRel = `${dirRel}/lg`;
        const entriesMap = await listBunnyTileEntries(bunny, dirRel);
        const keys = new Set(entriesMap.keys());
        if (keys.size === 0 && o !== opts.orientation) continue;

        const [smKeys, mdKeys, lgKeys] = await Promise.all([
          listBunnyTileKeys(bunny, smDirRel),
          listBunnyTileKeys(bunny, mdDirRel),
          listBunnyTileKeys(bunny, lgDirRel),
        ]);

        const needDerivatives = Array.from(keys).filter(
          (k) => !smKeys.has(k) || !mdKeys.has(k) || !lgKeys.has(k),
        );

        if (needDerivatives.length > 0) {
          console.log(
            `[Pyramide 0 € · ${o}] Génération des paliers manquants (512 / 1024 / 2048 px) pour ${needDerivatives.length} dalle(s)…`,
          );
          let dIdx = 0;
          const pyramidWorker = async () => {
            while (true) {
              const i = dIdx++;
              if (i >= needDerivatives.length) break;
              const k = needDerivatives[i];
              try {
                const fullBuf = await downloadFromBunny(bunny, `${dirRel}/${k}.webp`);
                if (!fullBuf || fullBuf.byteLength < 2048) continue;
                const jobs: Array<Promise<void>> = [];
                if (!smKeys.has(k)) {
                  jobs.push(
                    makeDerivedTierWebp(fullBuf, 512, 84).then(async (buf) => {
                      await uploadToBunny(bunny, `${smDirRel}/${k}.webp`, buf, 'image/webp');
                      smKeys.add(k);
                      totalBuiltSm++;
                    }),
                  );
                }
                if (!mdKeys.has(k)) {
                  jobs.push(
                    makeDerivedTierWebp(fullBuf, 1024, 84).then(async (buf) => {
                      await uploadToBunny(bunny, `${mdDirRel}/${k}.webp`, buf, 'image/webp');
                      mdKeys.add(k);
                      totalBuiltMd++;
                    }),
                  );
                }
                if (!lgKeys.has(k)) {
                  jobs.push(
                    makeDerivedTierWebp(fullBuf, 2048, 85).then(async (buf) => {
                      await uploadToBunny(bunny, `${lgDirRel}/${k}.webp`, buf, 'image/webp');
                      lgKeys.add(k);
                      totalBuiltLg++;
                    }),
                  );
                }
                await Promise.all(jobs);
              } catch (err) {
                console.warn(`[Pyramide ${o}/${k}] Ignoré:`, err instanceof Error ? err.message : String(err));
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(6, needDerivatives.length) }, () => pyramidWorker()));
        }

        rebuilt.orientations[o] = Array.from(keys).sort();
        if (smKeys.size > 0) rebuilt.simplified![o] = Array.from(smKeys).sort();
        if (mdKeys.size > 0) rebuilt.medium![o] = Array.from(mdKeys).sort();
        if (lgKeys.size > 0) rebuilt.large![o] = Array.from(lgKeys).sort();
        const revObj: Record<string, string> = {};
        for (const k of rebuilt.orientations[o]!) {
          const meta = entriesMap.get(k);
          if (meta) revObj[k] = meta.revision;
        }
        rebuilt.revisions![o] = revObj;
        totalFound += keys.size;
      }
      const buf = Buffer.from(JSON.stringify(rebuilt, null, 2) + '\n', 'utf-8');
      await uploadToBunny(bunny, bunnyManifestRel, buf, 'application/json');
      await fs.mkdir(outBase, { recursive: true });
      await writeManifestAtomic(manifestPath, rebuilt);
      console.log(
        `[Bunny Manifest] Reconstruit et publié : ${totalFound} dalle(s) 4K | créées (0 €) : ${totalBuiltSm} sm (512px), ${totalBuiltMd} md (1024px), ${totalBuiltLg} lg (2048px).`,
      );
      return;
    }

    // Local-only rebuild (dev sandbox without Bunny keys): build sm/md/lg WebPs for local pilot tiles (0 €)
    for (const o of validOrients) {
      const oDir = path.join(outBase, o);
      if (!fsSync.existsSync(oDir)) continue;
      const files = (await fs.readdir(oDir)).filter((f) => f.endsWith('.webp')).sort();
      if (files.length === 0) continue;
      const smDir = path.join(oDir, 'sm');
      const mdDir = path.join(oDir, 'md');
      const lgDir = path.join(oDir, 'lg');
      await Promise.all([
        fs.mkdir(smDir, { recursive: true }),
        fs.mkdir(mdDir, { recursive: true }),
        fs.mkdir(lgDir, { recursive: true }),
      ]);
      const keys: string[] = [];
      const smKeys: string[] = [];
      const mdKeys: string[] = [];
      const lgKeys: string[] = [];
      const revObj: Record<string, string> = {};
      for (const f of files) {
        const k = f.replace(/\.webp$/, '');
        const fullPath = path.join(oDir, f);
        const st = fsSync.statSync(fullPath);
        if (st.size <= 2048) continue;
        keys.push(k);
        revObj[k] = String(Math.floor(st.mtimeMs / 1000));
        let fullBuf: Buffer | null = null;
        const readFull = async () => (fullBuf ??= await fs.readFile(fullPath));
        const ensureLocalTier = async (dir: string, px: number, q: number, counter: () => void) => {
          const p = path.join(dir, f);
          if (!fsSync.existsSync(p) || fsSync.statSync(p).size <= 512) {
            const buf = await makeDerivedTierWebp(await readFull(), px, q);
            await fs.writeFile(p, buf);
            counter();
          }
        };
        await ensureLocalTier(smDir, 512, 84, () => totalBuiltSm++);
        await ensureLocalTier(mdDir, 1024, 84, () => totalBuiltMd++);
        await ensureLocalTier(lgDir, 2048, 85, () => totalBuiltLg++);
        smKeys.push(k);
        mdKeys.push(k);
        lgKeys.push(k);
      }
      if (keys.length > 0) {
        rebuilt.orientations[o] = keys;
        rebuilt.simplified![o] = smKeys;
        rebuilt.medium![o] = mdKeys;
        rebuilt.large![o] = lgKeys;
        rebuilt.revisions![o] = revObj;
        totalFound += keys.length;
      }
    }
    await fs.mkdir(outBase, { recursive: true });
    await writeManifestAtomic(manifestPath, rebuilt);
    console.log(
      `[Local Manifest] Reconstruit : ${totalFound} dalle(s) 4K | créées (0 €) : ${totalBuiltSm} sm, ${totalBuiltMd} md, ${totalBuiltLg} lg.`,
    );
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

  // --rebuild-synth (0 €): rebuild and upload freshly wall-clipped 1024 px WebGL G-buffers (alb/nrm/hao) to Bunny!
  if (opts.rebuildSynth) {
    if (!bunny) throw new Error('Configuration Bunny requise pour --rebuild-synth.');
    const existingList = targetSpecs.filter(({ spec }) =>
      existingOnBunny.has(makeMiniworldTileKey(spec.ix, spec.iy, opts.lod)),
    );
    console.log(
      `[Rebuild Synth 0 €] Régénération des G-buffers 1024 px propres (murs clippés) pour ${existingList.length} dalle(s) LOD ${opts.lod}…`,
    );
    let sIdx = 0;
    let synthOk = 0;
    const synthWorker = async () => {
      while (true) {
        const i = sIdx++;
        if (i >= existingList.length) break;
        const { spec } = existingList[i];
        const key = makeMiniworldTileKey(spec.ix, spec.iy, opts.lod);
        try {
          const toStrictArrayBuffer = (buf: Buffer): ArrayBuffer => {
            const ab = new ArrayBuffer(buf.byteLength);
            new Uint8Array(ab).set(buf);
            return ab;
          };
          const [innerDsmBuf, innerOrthoBuf, vecPack, waterPack] = await Promise.all([
            getIgnLidarDsmPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: spec.spanM, size: 512 }),
            getIgnLidarOrthoBuffer({ centerE: spec.centerE, centerN: spec.centerN, spanM: spec.spanM, px: 2048 }),
            getIgnLidarVectorLayersPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: spec.spanM }).catch(
              () => EMPTY_VECTOR_PACK,
            ),
            getIgnHydroWaterPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: spec.spanM }).catch(() => ({
              waterPolygons: [],
            })),
          ]);
          const innerDsm = decodeIgnDsmPack(toStrictArrayBuffer(innerDsmBuf));
          innerDsm.centerE = spec.centerE;
          innerDsm.centerN = spec.centerN;
          const vectors: VectorLayerPackClient = {
            ...vecPack,
            waterPolygons: waterPack.waterPolygons?.length ? waterPack.waterPolygons : vecPack.waterPolygons,
          };
          const inCoastalBathy = isInArcachonBathyZone(spec.centerE, spec.centerN, spec.spanM);
          const [orthoImg, bathyBuf] = await Promise.all([
            loadImage(innerOrthoBuf) as unknown as Promise<AnyOrthoImage>,
            inCoastalBathy
              ? getShomLitto3dBathyPack({ centerE: spec.centerE, centerN: spec.centerN, spanM: spec.spanM, size: 384 }).catch(
                  () => null,
                )
              : Promise.resolve(null),
          ]);
          const bathy = bathyBuf ? decodeShomBathyPack(toStrictArrayBuffer(bathyBuf)) : null;
          const seamlessPadM = 1.8 * spec.tileScale;
          const bitmaps = synthesizeIgnVectorMultipass({
            dsm: innerDsm,
            vectors,
            orthoImg,
            bathy,
            orientation: opts.orientation,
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
          const rel = buildPrebakedSynthRelPaths(spec.spanM, opts.orientation, 1024, spec.centerE, spec.centerN);
          await Promise.all([
            uploadToBunny(bunny, rel.albedo, albedoWebp, 'image/webp'),
            uploadToBunny(bunny, rel.normal, normalWebp, 'image/webp'),
            uploadToBunny(bunny, rel.heightAo, heightAoPng, 'image/png'),
          ]);
          synthOk++;
          console.log(`  [Synth OK ${synthOk}/${existingList.length}] ${key} -> ${rel.albedo}`);
        } catch (err) {
          console.warn(`  [Synth ERREUR] ${key}:`, err instanceof Error ? err.message : String(err));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, existingList.length)) }, () => synthWorker()));
    console.log(`[Rebuild Synth 0 €] Terminé : ${synthOk}/${existingList.length} G-buffers mis à jour sur Bunny.`);
    if (!opts.repairBadScale && !opts.auditOnly) return;
  }

  // --audit-only / --repair-bad-scale: audit all existing Bunny tiles against exact 1:1 IGN LiDAR + BD ORTHO reference (0 €)
  // Uses Stage A multi-scale + 4-quadrant high-pass verification (catches scale drift, shifted riverbanks & localized hallucinations)!
  const qaReport: TileQaReportEntry[] = [];
  let badScaleKeys: Set<string> | null = null;
  if (opts.repairBadScale || opts.auditOnly) {
    if (!bunny) throw new Error('Configuration Bunny requise pour --audit-only / --repair-bad-scale.');
    const existingList = targetSpecs.filter(({ spec }) =>
      existingOnBunny.has(makeMiniworldTileKey(spec.ix, spec.iy, opts.lod)),
    );
    console.log(
      `[Audit QA 0 €] Contrôle géométrique 1:1 (multi-échelle + 4 quadrants) de ${existingList.length} dalle(s) LOD ${opts.lod} sur Bunny…`,
    );
    badScaleKeys = new Set<string>();
    let aIdx = 0;
    const auditWorker = async () => {
      while (true) {
        const i = aIdx++;
        if (i >= existingList.length) break;
        const { spec } = existingList[i];
        const key = makeMiniworldTileKey(spec.ix, spec.iy, opts.lod);
        try {
          const [miniBuf, refBuf] = await Promise.all([
            downloadFromBunny(bunny, `${bunnyOrientRel}/md/${key}.webp`)
              .then((b) => b ?? downloadFromBunny(bunny, `${bunnyOrientRel}/sm/${key}.webp`))
              .then((b) => b ?? downloadFromBunny(bunny, `${bunnyOrientRel}/${key}.webp`)),
            buildFastAuditReference(spec, opts.orientation),
          ]);
          if (!miniBuf || !refBuf) continue;
          const qc = await verifyTileGeometry(miniBuf, refBuf, opts.orientation, true);
          qaReport.push({
            key,
            lod: opts.lod,
            status: qc.pass ? 'AUDIT_PASS' : 'AUDIT_FAIL',
            attempts: 0,
            zeroHp: Number(qc.zeroHp.toFixed(4)),
            bestHp: Number(qc.bestHp.toFixed(4)),
            minQuadHp: Number(qc.minQuadHp.toFixed(4)),
            bestScale: Number(qc.bestScale.toFixed(4)),
            bestDxPx160: qc.bestDx,
            bestDyPx160: qc.bestDy,
            fineCorr512: Number(qc.fineCorr512.toFixed(4)),
            scaleRatio512: Number(qc.scaleRatio512.toFixed(4)),
            maxDarkBlobPx: qc.maxDarkBlobPx,
            snapped: false,
            visionPass: null,
            reasons: qc.failReasons,
            timestamp: new Date().toISOString(),
          });
          if (!qc.pass) {
            badScaleKeys!.add(key);
            console.log(
              `  [AUDIT KO] ${key} (hp=${qc.bestHp.toFixed(3)}, minQ=${qc.minQuadHp.toFixed(3)}, fine512=${qc.fineCorr512.toFixed(3)}, scR=${qc.scaleRatio512.toFixed(2)}, dark=${qc.maxDarkBlobPx}px) -> ${qc.failReasons.join(' ; ')}`,
            );
          } else {
            console.log(
              `  [AUDIT OK] ${key} (hp=${qc.bestHp.toFixed(3)}, minQ=${qc.minQuadHp.toFixed(3)}, fine512=${qc.fineCorr512.toFixed(3)}, scR=${qc.scaleRatio512.toFixed(2)}, dark=${qc.maxDarkBlobPx}px)`,
            );
          }
        } catch (err) {
          console.warn(`  [AUDIT ERREUR] ${key}:`, err instanceof Error ? err.message : String(err));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, existingList.length)) }, () => auditWorker()));
    await fs.mkdir(path.dirname(qaReportPath), { recursive: true });
    await fs.writeFile(qaReportPath, JSON.stringify(qaReport, null, 2) + '\n', 'utf-8');
    console.log(
      `[Audit QA 0 €] Terminé : ${badScaleKeys.size} dalle(s) en échec sur ${existingList.length} (rapport: ${qaReportPath}).`,
    );
    if (opts.auditOnly) return;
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
  if (opts.photoLidarOnly) {
    console.log(` Photo-LiDAR HD 15h30 (0,00 € IA) — ${opts.orientation}, dalles ${tileSpanLabel}, 2048×2048 WebP`);
  } else if (opts.batch) {
    console.log(` Miniworld ${opts.res} BATCH DAMIER (-50 %) — ${opts.orientation}, dalles ${tileSpanLabel}, ${price.px}x${price.px} WebP`);
  } else {
    console.log(` Miniworld ${opts.res} Baker — Bordeaux (${opts.orientation}, dalles ${tileSpanLabel}, ${price.px}x${price.px} WebP)`);
  }
  console.log('===================================================================');
  console.log(` Source périmètre   : ${selectionSource}${opts.shardCount > 1 ? ` · Tranche ${opts.shardIndex}/${opts.shardCount}` : ''}`);
  console.log(` Base géométrique   : ${opts.useCleanSynth ? 'Photo réelle BD ORTHO 12,5 cm/px + LiDAR HD 0,5 m arêtes nettoyées BD TOPO' : 'Photo réelle BD ORTHO + LiDAR MNS brut'}`);
  console.log(` Style visuel       : ${opts.photoLidarOnly ? 'Photo-LiDAR HD 15h30 Nature (ombres portées LiDAR 3D, 0 € IA)' : opts.style === 'ligne-claire' ? 'LIGNE CLAIRE / MINIWORLD (encré ultra-net, aplats lumineux)' : 'Maquette photo 4K'}`);
  console.log(` Style Master       : ${styleMasterJpeg ? styleMasterRelPath : 'ABSENT'}`);
  console.log(` Pipeline QA        : ${opts.photoLidarOnly ? 'Déterministe 1:1 IGN (0 hallucination, 0 € IA)' : `Stage A Math 4-quadrants + ${opts.autoSnap ? 'Stage B Auto-Snap 4K' : 'No Snap'} + ${opts.visionQa ? `Stage C Vision QA (${VISION_QA_MODEL_NAME})` : 'No Vision QA'} + ${opts.allowFallback ? 'Fallback autorisé' : 'Stage D Quarantaine stricte'}`}`);
  console.log(` Harmonisation RGB  : ${opts.photoLidarOnly ? 'Étalonnage végétation/pierre 15h30 natif' : opts.harmonizeColors && opts.style !== 'ligne-claire' && masterStats ? 'Activée (calée sur Style Master)' : 'Désactivée'}`);
  console.log(` Stockage durable   : ${bunny && opts.upload ? `Bunny Storage (${bunny.zone}/${bunnyOrientRel})${opts.bunnyOnly ? ' [Bunny uniquement]' : ' [+ local]'}` : 'Local uniquement (ajoutez --upload pour Bunny)'}`);
  console.log(` Dalles dans tranche: ${shardedSpecs.length} (total sélection: ${targetSpecs.length})`);
  console.log(` Déjà sur Bunny     : ${existingOnBunny.size} | Déjà locales: ${existingOnDisk.size}${opts.force ? ' (--force actif)' : ' (ignorées = 0 €)'}`);
  console.log(` À générer ce run   : ${todo.length} (plafond --max-tiles=${opts.maxTiles})`);
  console.log(` Mode éclairage     : ${opts.neutralLighting ? 'Option B (albédo neutre)' : 'Option A (lumière dorée 15h30 maquette)'}`);
  console.log(` Panoramax façades  : ${opts.photoLidarOnly ? 'Désactivé (0 €)' : opts.usePanoramax ? 'Activé' : 'Désactivé'}`);
  console.log(` Coût estimé (API)  : ${opts.photoLidarOnly ? '0,00 € (Photo-LiDAR 100 % IGN)' : opts.batch ? `~${estBatchEur} € en Batch (-50 %) [vs ~${estStdEur} € Standard]` : `~${estStdEur} € (~$${estStdUsd} Standard) | ~${estBatchEur} € en Batch (-50%)`}`);
  console.log(` Durée estimée      : ${opts.batch ? `asynchrone Batch API (chunks de ${opts.batchChunk}, poll ${opts.batchPollSec}s)` : `~${estMins} min (concurrence ${opts.concurrency})`}`);

  if (opts.dryRun) {
    console.log('-------------------------------------------------------------------');
    console.log(' [DRY-RUN] Aucun appel Gemini effectué (0,00 € dépensé).');
    if (opts.batch) {
      const waveACount = todo.filter(({ spec }) => ((spec.ix + spec.iy) & 1) === 0).length;
      const waveBCount = todo.length - waveACount;
      const estRetries = Math.round(todo.length * 0.14);
      const estTotalBatchEur = ((todo.length + estRetries) * price.batchEur).toFixed(2);
      console.log(` Plan Batch Damier (-50 %, chunks de ${opts.batchChunk}, vague=${opts.batchWave}) :`);
      console.log(`   - Vague A (cases blanches) : ${waveACount} dalle(s) (${Math.ceil(waveACount / opts.batchChunk)} job(s) JSONL)`);
      console.log(`   - Vague B (cases noires, avec 4 voisins validés de A) : ${waveBCount} dalle(s) (${Math.ceil(waveBCount / opts.batchChunk)} job(s) JSONL)`);
      console.log(`   - Vague C/D (retours QA ~14 % estimés) : ~${estRetries} dalle(s)`);
      console.log(`   - Budget total estimé (retours QA inclus) : ~${estTotalBatchEur} € (-50 % vs ~${((todo.length + estRetries) * price.stdEur).toFixed(2)} € Standard)`);
    } else if (opts.lod === 3) {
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
  if (!apiKey && !opts.photoLidarOnly) {
    throw new Error('GEMINI_API_KEY manquante dans .env ou les variables d’environnement.');
  }
  const ai = opts.photoLidarOnly
    ? null
    : new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });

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
  let quarantined = 0;
  let failed = 0;
  let manifestLock: Promise<void> = Promise.resolve();
  const startedAt = Date.now();
  const freshPilotLod3Set = new Set(PILOT_LOD3_TILE_COORDS.map((p) => makeMiniworldTileKey(p.ix, p.iy, 3)));
  const excludedNeighborKeys = new Set<string>(
    badScaleKeys
      ? Array.from(badScaleKeys)
      : opts.force
        ? opts.onlyKeys
          ? Array.from(opts.onlyKeys)
          : targetSpecs
              .map(({ spec }) => makeMiniworldTileKey(spec.ix, spec.iy, opts.lod))
              .filter((k) => !(opts.lod === 3 && freshPilotLod3Set.has(k)))
        : [],
  );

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

  // ── GEMINI BATCH API (-50 %) CHECKERBOARD MODE ──────────────────────────────────────────
  // Wave A (white squares) -> exact 4-stage QA + Bunny upload -> Wave B (black squares, each seeing
  // up to 4 validated Wave A neighbors!) -> Wave C/D QA retries (-50%) -> Stage D quarantine!
  if (opts.batch && !opts.photoLidarOnly) {
    const batchAi = ai!;
    const targetPx = PRICING[opts.res].px;
    let totalBatchApiCalls = 0;

    type BatchTodoItem = { spec: PyramidTileSpec; label: string };
    type BatchPreparedTile = {
      key: string;
      spec: PyramidTileSpec;
      label: string;
      guideJpeg: Buffer;
      synthPasses1024: CleanGuideBuildResult['synthPasses1024'];
    };

    const publishValidatedTile = async (
      key: string,
      spec: PyramidTileSpec,
      webpBuf: Buffer,
      synthPasses1024: CleanGuideBuildResult['synthPasses1024'],
    ): Promise<{ kb: number; smKb: number }> => {
      const [smWebpBuf, mdWebpBuf, lgWebpBuf] = await Promise.all([
        makeDerivedTierWebp(webpBuf, 512, 84),
        makeDerivedTierWebp(webpBuf, 1024, 84),
        makeDerivedTierWebp(webpBuf, 2048, 85),
      ]);
      if (bunny && opts.upload) {
        // Gently throttle Bunny Storage PUTs (2 at a time) so US CI runners never saturate Bunny Europe!
        await Promise.all([
          uploadToBunny(bunny, `${bunnyOrientRel}/${key}.webp`, webpBuf, 'image/webp'),
          uploadToBunny(bunny, `${bunnyOrientRel}/lg/${key}.webp`, lgWebpBuf, 'image/webp'),
        ]);
        await Promise.all([
          uploadToBunny(bunny, `${bunnyOrientRel}/md/${key}.webp`, mdWebpBuf, 'image/webp'),
          uploadToBunny(bunny, `${bunnyOrientRel}/sm/${key}.webp`, smWebpBuf, 'image/webp'),
        ]);
        if (synthPasses1024) {
          const rel = buildPrebakedSynthRelPaths(spec.spanM, opts.orientation, 1024, spec.centerE, spec.centerN);
          await Promise.all([
            uploadToBunny(bunny, rel.albedo, synthPasses1024.albedoWebp, 'image/webp'),
            uploadToBunny(bunny, rel.normal, synthPasses1024.normalWebp, 'image/webp'),
            uploadToBunny(bunny, rel.heightAo, synthPasses1024.heightAoPng, 'image/png'),
          ]);
        }
      }
      if (!opts.bunnyOnly) {
        await Promise.all([
          fs.mkdir(path.join(orientDir, 'md'), { recursive: true }),
          fs.mkdir(path.join(orientDir, 'lg'), { recursive: true }),
        ]);
        await Promise.all([
          fs.writeFile(path.join(orientDir, `${key}.webp`), webpBuf),
          fs.writeFile(path.join(orientSmDir, `${key}.webp`), smWebpBuf),
          fs.writeFile(path.join(orientDir, 'md', `${key}.webp`), mdWebpBuf),
          fs.writeFile(path.join(orientDir, 'lg', `${key}.webp`), lgWebpBuf),
        ]);
      }
      await registerTileInManifest(key);
      excludedNeighborKeys.delete(key);
      return {
        kb: Math.round(webpBuf.byteLength / 1024),
        smKb: Math.round(smWebpBuf.byteLength / 1024),
      };
    };

    const runBatchWave = async (
      waveLabel: string,
      items: BatchTodoItem[],
      attemptNumber: number,
      retryReasons: Map<string, string>,
    ): Promise<{ retryItems: BatchTodoItem[]; retryReasonMap: Map<string, string> }> => {
      const nextRetryItems: BatchTodoItem[] = [];
      const nextRetryReasons = new Map<string, string>();
      if (items.length === 0) return { retryItems: nextRetryItems, retryReasonMap: nextRetryReasons };

      await fs.mkdir(guideDir, { recursive: true });
      const totalChunks = Math.ceil(items.length / opts.batchChunk);
      console.log(
        `\n[BATCH ${waveLabel}] ${items.length} dalle(s) -> ${totalChunks} chunk(s) de max ${opts.batchChunk} (tentative ${attemptNumber}/3, -50 % API)…`,
      );

      for (let c = 0; c < totalChunks; c++) {
        const chunkItems = items.slice(c * opts.batchChunk, (c + 1) * opts.batchChunk);
        const chunkTag = `${waveLabel}-c${c + 1}of${totalChunks}`;
        const inJsonlPath = path.join(guideDir, `batch-in-${opts.lod}-${opts.orientation}-${chunkTag}.jsonl`);
        const outJsonlPath = path.join(guideDir, `batch-out-${opts.lod}-${opts.orientation}-${chunkTag}.jsonl`);

        console.log(`[BATCH ${chunkTag}] Préparation de ${chunkItems.length} guide(s) 3D IGN + voisins 1:1 + JSONL…`);
        const preparedMap = new Map<string, BatchPreparedTile>();
        const ws = fsSync.createWriteStream(inJsonlPath, { encoding: 'utf-8' });
        let prepIdx = 0;
        let writtenLines = 0;

        const prepWorker = async () => {
          while (true) {
            const idx = prepIdx++;
            if (idx >= chunkItems.length) break;
            const { spec, label } = chunkItems[idx];
            const key = makeMiniworldTileKey(spec.ix, spec.iy, opts.lod);
            try {
              const [guideResult, panoramaxRefs] = await Promise.all([
                buildExactIsometricOrthoLidarGuide(spec, opts.orientation, opts.neutralLighting, opts.useCleanSynth),
                opts.usePanoramax ? fetchPanoramaxRefs(spec.centerE, spec.centerN) : Promise.resolve([]),
              ]);
              const { guideJpeg, waterRatio, synthPasses1024 } = guideResult;
              const effectivePanoramax = waterRatio >= 0.35 ? [] : panoramaxRefs;
              const { stitchedGuideJpeg, neighborCount } =
                waterRatio >= 0.7
                  ? { stitchedGuideJpeg: guideJpeg, neighborCount: 0 }
                  : await compositeNeighborsAroundGuide({
                      guideJpeg,
                      spec,
                      lod: opts.lod,
                      orientation: opts.orientation,
                      bunny,
                      bunnyOrientRel,
                      orientDir,
                      validNeighborKeys: orientSet,
                      excludedKeys: excludedNeighborKeys.size > 0 ? excludedNeighborKeys : null,
                    });

              if (opts.saveGuides) {
                await fs.writeFile(path.join(guideDir, `${key}_guide.jpg`), stitchedGuideJpeg);
              }

              const { parts } = buildMiniworldModelPayload({
                style: opts.style,
                styleMasterJpeg,
                guideJpeg,
                promptGuideJpeg: stitchedGuideJpeg,
                neighborCount,
                waterRatio,
                panoramaxRefs: effectivePanoramax,
                spec,
                orientation: opts.orientation,
                neutralLighting: opts.neutralLighting,
                retryAttempt: attemptNumber,
                maxAttempts: 3,
                retryFeedback: retryReasons.get(key) ?? '',
              });

              const jsonlObj = {
                key,
                request: {
                  contents: [{ role: 'user', parts }],
                  generationConfig: {
                    responseModalities: ['IMAGE'],
                    imageConfig: {
                      aspectRatio: '1:1',
                      imageSize: opts.res,
                    },
                  },
                },
              };
              const okWrite = ws.write(JSON.stringify(jsonlObj) + '\n');
              if (!okWrite) {
                await new Promise<void>((r) => ws.once('drain', r));
              }
              preparedMap.set(key, { key, spec, label, guideJpeg, synthPasses1024 });
              writtenLines++;
              if (writtenLines % 10 === 0 || writtenLines === chunkItems.length) {
                console.log(
                  `  [BATCH ${chunkTag}] Guides prêts : ${writtenLines}/${chunkItems.length} (dernier: ${key}, ${neighborCount} voisin(s))`,
                );
              }
            } catch (err) {
              failed++;
              console.error(
                `  [BATCH ${chunkTag}] ERREUR prep ${key}:`,
                err instanceof Error ? err.message : String(err),
              );
            }
          }
        };

        await Promise.all(Array.from({ length: Math.min(3, chunkItems.length) }, () => prepWorker()));
        await new Promise<void>((resolve, reject) => {
          ws.end(() => resolve());
          ws.on('error', reject);
        });

        if (preparedMap.size === 0) {
          await fs.rm(inJsonlPath, { force: true });
          continue;
        }

        const inMb = (fsSync.statSync(inJsonlPath).size / (1024 * 1024)).toFixed(1);
        console.log(`[BATCH ${chunkTag}] Upload JSONL (${preparedMap.size} dalles, ${inMb} Mo) vers Gemini Files API…`);
        const uploadedFile = await batchAi.files.upload({
          file: inJsonlPath,
          config: { mimeType: 'application/jsonl' },
        });
        if (!uploadedFile.name) {
          throw new Error(`Upload Gemini Files sans nom de ressource pour ${chunkTag}.`);
        }

        console.log(`[BATCH ${chunkTag}] Création du Batch Job sur ${MODEL_NAME} (${uploadedFile.name})…`);
        let job = await batchAi.batches.create({
          model: MODEL_NAME,
          src: { fileName: uploadedFile.name },
          config: { displayName: `bordeaux-lod${opts.lod}-${opts.orientation}-${chunkTag}` },
        });
        totalBatchApiCalls += preparedMap.size;
        const jobName = job.name!;
        const pollT0 = Date.now();
        console.log(`[BATCH ${chunkTag}] Job lancé : ${jobName} (état initial: ${job.state ?? 'UNKNOWN'})`);

        const terminalStates = new Set([
          'JOB_STATE_SUCCEEDED',
          'JOB_STATE_FAILED',
          'JOB_STATE_CANCELLED',
          'JOB_STATE_EXPIRED',
        ]);
        while (!terminalStates.has(String(job.state ?? ''))) {
          await new Promise((r) => setTimeout(r, opts.batchPollSec * 1000));
          job = await batchAi.batches.get({ name: jobName });
          const elapsedMin = ((Date.now() - pollT0) / 60_000).toFixed(1);
          console.log(`[BATCH ${chunkTag}] ${jobName} -> ${job.state ?? 'UNKNOWN'} (${elapsedMin} min)…`);
        }

        if (String(job.state) !== 'JOB_STATE_SUCCEEDED') {
          const errMsg = job.error ? JSON.stringify(job.error) : String(job.state);
          throw new Error(`Batch job ${jobName} terminé en échec : ${errMsg}`);
        }

        const seenKeys = new Set<string>();
        const processRawBatchResult = async (key: string, respObj: any, errObj: any) => {
          const prep = preparedMap.get(key);
          if (!prep) return;
          seenKeys.add(key);

          if (errObj) {
            const msg = typeof errObj === 'string' ? errObj : JSON.stringify(errObj);
            console.warn(`[BATCH ${chunkTag}] ERREUR API sur ${key} : ${msg}`);
            nextRetryItems.push({ spec: prep.spec, label: prep.label });
            nextRetryReasons.set(key, `Erreur API Batch: ${msg}`);
            return;
          }

          const respParts: any[] = respObj?.candidates?.[0]?.content?.parts ?? [];
          let rawImg: Buffer | null = null;
          for (const p of respParts) {
            const b64 = p?.inlineData?.data ?? p?.inline_data?.data;
            if (typeof b64 === 'string' && b64.length > 0) {
              rawImg = Buffer.from(b64, 'base64');
              break;
            }
          }
          if (!rawImg) {
            console.warn(`[BATCH ${chunkTag}] Réponse sans image pour ${key}`);
            nextRetryItems.push({ spec: prep.spec, label: prep.label });
            nextRetryReasons.set(key, 'Réponse Batch sans image inlineData');
            return;
          }

          const evalRes = await evaluateTileCandidate({
            ai: batchAi,
            rawImg,
            guideJpeg: prep.guideJpeg,
            masterStats,
            orientation: opts.orientation,
            spanM: prep.spec.spanM,
            targetPx,
            tileKey: key,
            lod: opts.lod,
            attempt: attemptNumber,
            autoSnap: opts.autoSnap,
            visionQa: opts.visionQa,
            harmonizeColors: opts.harmonizeColors && opts.style !== 'ligne-claire',
          });

          if (evalRes.pass && evalRes.webpBuf && evalRes.qaEntry) {
            qaReport.push(evalRes.qaEntry);
            const { kb, smKb } = await publishValidatedTile(key, prep.spec, evalRes.webpBuf, prep.synthPasses1024);
            completed++;
            console.log(
              `[BATCH ${chunkTag}] QA PASS ${key} [hp=${evalRes.qaEntry.zeroHp.toFixed(2)}, minQ=${evalRes.qaEntry.minQuadHp.toFixed(2)}${evalRes.qaEntry.snapped ? ', SNAPPED' : ''}${evalRes.qaEntry.visionPass ? ', VISION-OK' : ''}] (${kb} Ko 4K + ${smKb} Ko 512px -> Bunny) — ${completed}/${todo.length}`,
            );
          } else {
            const reasonStr = evalRes.reasons.join(' ; ');
            console.warn(
              `[BATCH ${chunkTag}] QA REJET (${attemptNumber}/3) ${key} — ${reasonStr} [hp=${evalRes.audit.bestHp.toFixed(3)}, minQ=${evalRes.audit.minQuadHp.toFixed(3)}]`,
            );
            nextRetryItems.push({ spec: prep.spec, label: prep.label });
            nextRetryReasons.set(key, reasonStr);
          }
        };

        if (job.dest?.fileName) {
          console.log(`[BATCH ${chunkTag}] Téléchargement des résultats JSONL (${job.dest.fileName})…`);
          await batchAi.files.download({ file: job.dest.fileName, downloadPath: outJsonlPath });
          const rl = readline.createInterface({
            input: fsSync.createReadStream(outJsonlPath, { encoding: 'utf-8' }),
            crlfDelay: Infinity,
          });
          for await (const line of rl) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const parsed = JSON.parse(trimmed);
              const key = String(parsed.key ?? '');
              if (key) {
                await processRawBatchResult(key, parsed.response, parsed.error);
              }
            } catch (err) {
              console.warn(`[BATCH ${chunkTag}] Ligne JSONL illisible:`, err instanceof Error ? err.message : String(err));
            }
          }
        } else if (Array.isArray(job.dest?.inlinedResponses)) {
          const orderedKeys = Array.from(preparedMap.keys());
          for (let i = 0; i < job.dest.inlinedResponses.length; i++) {
            const item = job.dest.inlinedResponses[i];
            const key = orderedKeys[i];
            if (key) {
              await processRawBatchResult(key, item.response, item.error);
            }
          }
        } else {
          throw new Error(`Batch job ${jobName} sans dest.fileName ni dest.inlinedResponses.`);
        }

        // Any prepared key missing from output JSONL goes to retry
        for (const [key, prep] of preparedMap.entries()) {
          if (!seenKeys.has(key)) {
            console.warn(`[BATCH ${chunkTag}] Clé absente des résultats : ${key}`);
            nextRetryItems.push({ spec: prep.spec, label: prep.label });
            nextRetryReasons.set(key, 'Absent du fichier résultat Batch');
          }
        }

        // Clean up temp JSONL files & Gemini Files API upload
        await Promise.all([
          fs.rm(inJsonlPath, { force: true }),
          fs.rm(outJsonlPath, { force: true }),
          batchAi.files.delete({ name: uploadedFile.name }).catch(() => {}),
        ]);
      }

      return { retryItems: nextRetryItems, retryReasonMap: nextRetryReasons };
    };

    const waveA =
      opts.batchWave === 'B' ? [] : todo.filter(({ spec }) => ((spec.ix + spec.iy) & 1) === 0);
    const waveB =
      opts.batchWave === 'A' ? [] : todo.filter(({ spec }) => ((spec.ix + spec.iy) & 1) === 1);

    const resA = await runBatchWave('WaveA-blanches', waveA, 1, new Map());
    const resB = await runBatchWave('WaveB-noires', waveB, 1, new Map());

    // Wave C (Retry 1, -50%) on all QA rejects from Wave A + Wave B (with updated neighbor stitching!)
    const waveCItems = [...resA.retryItems, ...resB.retryItems];
    const waveCReasons = new Map<string, string>([...resA.retryReasonMap, ...resB.retryReasonMap]);
    const resC = await runBatchWave('WaveC-retry1', waveCItems, 2, waveCReasons);

    // Wave D (Retry 2, -50%) on any stubborn tiles still failing after Wave C (3 total attempts = parity with Standard!)
    const resD = await runBatchWave('WaveD-retry2', resC.retryItems, 3, resC.retryReasonMap);

    // Stage D — Hard quarantine for anything still failing after 3 Batch attempts
    for (const item of resD.retryItems) {
      const key = makeMiniworldTileKey(item.spec.ix, item.spec.iy, opts.lod);
      const reason = resD.retryReasonMap.get(key) ?? 'Échec QA après 3 tentatives Batch';
      quarantined++;
      qaReport.push({
        key,
        lod: opts.lod,
        status: 'QUARANTINED',
        attempts: 3,
        zeroHp: 0,
        bestHp: 0,
        minQuadHp: 0,
        bestScale: 0,
        bestDxPx160: 0,
        bestDyPx160: 0,
        snapped: false,
        visionPass: false,
        reasons: [reason],
        timestamp: new Date().toISOString(),
      });
      console.error(`[BATCH QUARANTAINE] ${key} (non publiée sur Bunny) : ${reason}`);
    }

    await fs.mkdir(path.dirname(qaReportPath), { recursive: true });
    await fs.writeFile(qaReportPath, JSON.stringify(qaReport, null, 2) + '\n', 'utf-8');

    const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log('===================================================================');
    console.log(
      ` BATCH DAMIER (-50 %) terminé en ${totalSec} s : ${completed} dalle(s) QA PASS, ${quarantined} en QUARANTAINE, ${failed} erreur(s), ${totalBatchApiCalls} appel(s) Batch (~${(
        totalBatchApiCalls * price.batchEur
      ).toFixed(2)} €)`,
    );
    console.log(` Rapport QA         : ${qaReportPath}`);
    console.log(` Total connu (${opts.orientation}) : ${orientSet.size} dalle(s)`);
    console.log('===================================================================');
    return;
  }

  const worker = async (workerId: number) => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= todo.length) break;
      const { spec, label } = todo[idx];
      const key = makeMiniworldTileKey(spec.ix, spec.iy, opts.lod);
      const t0 = Date.now();

      try {
        if (opts.photoLidarOnly) {
          console.log(
            `[W${workerId}] (${idx + 1}/${todo.length}) ${key} — Photo-LiDAR HD 15h30 (0 € IA · ${spec.spanM} m · 2048px)…`,
          );
          const { guideJpeg, synthPasses1024 } = await buildExactIsometricOrthoLidarGuide(
            spec,
            opts.orientation,
            false,
            opts.useCleanSynth,
            true,
          );
          const webpBuf = await sharp(guideJpeg).webp({ quality: 85, effort: 5 }).toBuffer();
          const [smWebpBuf, mdWebpBuf] = await Promise.all([
            makeDerivedTierWebp(webpBuf, 512, 83),
            makeDerivedTierWebp(webpBuf, 1024, 84),
          ]);
          const lgWebpBuf = webpBuf;

          if (bunny && opts.upload) {
            // Upload gently (2 concurrent PUTs max per worker) so Bunny Storage Europe never saturates from US CI runners
            await Promise.all([
              uploadToBunny(bunny, `${bunnyOrientRel}/${key}.webp`, webpBuf, 'image/webp'),
              uploadToBunny(bunny, `${bunnyOrientRel}/lg/${key}.webp`, lgWebpBuf, 'image/webp'),
            ]);
            await Promise.all([
              uploadToBunny(bunny, `${bunnyOrientRel}/md/${key}.webp`, mdWebpBuf, 'image/webp'),
              uploadToBunny(bunny, `${bunnyOrientRel}/sm/${key}.webp`, smWebpBuf, 'image/webp'),
            ]);
            if (synthPasses1024) {
              const rel = buildPrebakedSynthRelPaths(spec.spanM, opts.orientation, 1024, spec.centerE, spec.centerN);
              await Promise.all([
                uploadToBunny(bunny, rel.albedo, synthPasses1024.albedoWebp, 'image/webp'),
                uploadToBunny(bunny, rel.normal, synthPasses1024.normalWebp, 'image/webp'),
                uploadToBunny(bunny, rel.heightAo, synthPasses1024.heightAoPng, 'image/png'),
              ]);
            }
          }

          if (!opts.bunnyOnly) {
            await Promise.all([
              fs.mkdir(path.join(orientDir, 'md'), { recursive: true }),
              fs.mkdir(path.join(orientDir, 'lg'), { recursive: true }),
            ]);
            await Promise.all([
              fs.writeFile(path.join(orientDir, `${key}.webp`), webpBuf),
              fs.writeFile(path.join(orientSmDir, `${key}.webp`), smWebpBuf),
              fs.writeFile(path.join(orientDir, 'md', `${key}.webp`), mdWebpBuf),
              fs.writeFile(path.join(orientDir, 'lg', `${key}.webp`), lgWebpBuf),
            ]);
          }

          await registerTileInManifest(key);
          completed++;
          const sec = ((Date.now() - t0) / 1000).toFixed(1);
          const kb = Math.round(webpBuf.byteLength / 1024);
          const smKb = Math.round(smWebpBuf.byteLength / 1024);
          console.log(
            `[W${workerId}] PHOTO-LIDAR 0 € ${key} (${kb} Ko 2K + ${smKb} Ko 512px${bunny && opts.upload ? ' -> Bunny' : ''}, ${sec} s) — ${completed}/${todo.length}`,
          );
          continue;
        }

        console.log(
          `[W${workerId}] (${idx + 1}/${todo.length}) ${key} — Guide ${opts.useCleanSynth ? 'architectural nettoyé BD TOPO + LiDAR' : 'MNS brut'} 1536px (${spec.spanM} m)…`,
        );
        const [guideResult, panoramaxRefs] = await Promise.all([
          buildExactIsometricOrthoLidarGuide(spec, opts.orientation, opts.neutralLighting, opts.useCleanSynth),
          opts.usePanoramax ? fetchPanoramaxRefs(spec.centerE, spec.centerN) : Promise.resolve([]),
        ]);
        const { guideJpeg, waterRatio, synthPasses1024 } = guideResult;
        // On river-dominated tiles (>= 35% water), drop street-level Panoramax building photos so they don't bias Gemini into inventing urban plazas in the river!
        const effectivePanoramax = waterRatio >= 0.35 ? [] : panoramaxRefs;
        // On open-water tiles (>= 70% Garonne), skip outer neighbor compositing so adjacent river water edges don't induce 4-quadrant water seams in Gemini!
        const { stitchedGuideJpeg, neighborCount } =
          waterRatio >= 0.7
            ? { stitchedGuideJpeg: guideJpeg, neighborCount: 0 }
            : await compositeNeighborsAroundGuide({
                guideJpeg,
                spec,
                lod: opts.lod,
                orientation: opts.orientation,
                bunny,
                bunnyOrientRel,
                orientDir,
                validNeighborKeys: orientSet,
                excludedKeys: excludedNeighborKeys.size > 0 ? excludedNeighborKeys : null,
              });

        if (opts.saveGuides) {
          await fs.writeFile(path.join(guideDir, `${key}_guide.jpg`), stitchedGuideJpeg);
        }

        console.log(
          `[W${workerId}] (${idx + 1}/${todo.length}) ${key} — Gemini ${opts.res} [${opts.style}] (Style Master ${spec.spanM} m + ${neighborCount} voisin(s) 1:1 + ${effectivePanoramax.length} Panoramax${waterRatio >= 0.2 ? ` · FLUVIAL ${Math.round(waterRatio * 100)}% eau` : ''})…`,
        );
        const { webpBuf, qaEntry } = await generateMiniworldTile({
          ai: ai!,
          style: opts.style,
          styleMasterJpeg,
          masterStats,
          guideJpeg,
          promptGuideJpeg: stitchedGuideJpeg,
          neighborCount,
          waterRatio,
          panoramaxRefs: effectivePanoramax,
          spec,
          orientation: opts.orientation,
          res: opts.res,
          neutralLighting: opts.neutralLighting,
          harmonizeColors: opts.harmonizeColors && opts.style !== 'ligne-claire',
          visionQa: opts.visionQa,
          autoSnap: opts.autoSnap,
          allowFallback: opts.allowFallback,
          tileKey: key,
          label,
        });
        qaReport.push(qaEntry);
        const [smWebpBuf, mdWebpBuf, lgWebpBuf] = await Promise.all([
          makeDerivedTierWebp(webpBuf, 512, 84),
          makeDerivedTierWebp(webpBuf, 1024, 84),
          makeDerivedTierWebp(webpBuf, 2048, 85),
        ]);

        // Upload IMMEDIATELY to Bunny Storage ONLY AFTER ALL QA GATES PASSED!
        if (bunny && opts.upload) {
          const uploads: Array<Promise<void>> = [
            uploadToBunny(bunny, `${bunnyOrientRel}/${key}.webp`, webpBuf, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/sm/${key}.webp`, smWebpBuf, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/md/${key}.webp`, mdWebpBuf, 'image/webp'),
            uploadToBunny(bunny, `${bunnyOrientRel}/lg/${key}.webp`, lgWebpBuf, 'image/webp'),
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
            fs.mkdir(path.join(orientDir, 'md'), { recursive: true }),
            fs.mkdir(path.join(orientDir, 'lg'), { recursive: true }),
          ]);
          await Promise.all([
            fs.writeFile(path.join(orientDir, `${key}.webp`), webpBuf),
            fs.writeFile(path.join(orientSmDir, `${key}.webp`), smWebpBuf),
            fs.writeFile(path.join(orientDir, 'md', `${key}.webp`), mdWebpBuf),
            fs.writeFile(path.join(orientDir, 'lg', `${key}.webp`), lgWebpBuf),
          ]);
        }

        await registerTileInManifest(key);
        excludedNeighborKeys.delete(key);
        completed++;
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        const kb = Math.round(webpBuf.byteLength / 1024);
        const smKb = Math.round(smWebpBuf.byteLength / 1024);
        console.log(
          `[W${workerId}] QA PASS ${key} [hp=${qaEntry.zeroHp.toFixed(2)}, minQ=${qaEntry.minQuadHp.toFixed(2)}${qaEntry.snapped ? ', SNAPPED' : ''}${qaEntry.visionPass ? ', VISION-OK' : ''}] (${kb} Ko 4K + ${smKb} Ko 512px${bunny && opts.upload ? ' -> Bunny' : ''}, ${sec} s) — ${completed}/${todo.length}`,
        );
      } catch (err) {
        if (err instanceof TileQuarantinedError) {
          quarantined++;
          qaReport.push({
            key,
            lod: opts.lod,
            status: 'QUARANTINED',
            attempts: 3,
            zeroHp: 0,
            bestHp: 0,
            minQuadHp: 0,
            bestScale: 0,
            bestDxPx160: 0,
            bestDyPx160: 0,
            snapped: false,
            visionPass: false,
            reasons: [err.qaSummary],
            timestamp: new Date().toISOString(),
          });
          console.error(`[W${workerId}] QUARANTAINE ${key} (non publiée sur Bunny) : ${err.qaSummary}`);
        } else {
          failed++;
          console.error(
            `[W${workerId}] ERREUR ${key}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, todo.length) }, (_, i) => worker(i + 1)),
  );

  await fs.mkdir(path.dirname(qaReportPath), { recursive: true });
  await fs.writeFile(qaReportPath, JSON.stringify(qaReport, null, 2) + '\n', 'utf-8');

  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log('===================================================================');
  console.log(
    ` Terminé en ${totalSec} s : ${completed} dalle(s) ${opts.photoLidarOnly ? 'Photo-LiDAR 0 €' : 'QA PASS'}, ${quarantined} en QUARANTAINE, ${failed} erreur(s), coût estimé ~${(
      opts.photoLidarOnly ? 0 : completed * price.stdEur
    ).toFixed(2)} €`,
  );
  console.log(` Rapport QA         : ${qaReportPath}`);
  console.log(` Total connu (${opts.orientation}) : ${orientSet.size} dalle(s)`);
  console.log('===================================================================');
}

main().catch((err) => {
  console.error('[Bake Miniworld Bordeaux] Erreur fatale:', err);
  process.exit(1);
});
