import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { getDAProfileById } from './src/shared/daProfiles.js';
import {
  IGN_CAPTURE_SPAN_M,
  TILE_PROJECTED_SPAN_M,
  lambert93ToWgs84,
  makeTileId,
  selectUnifiedCoverageTiles,
  wgs84ToLambert93,
} from './src/shared/lambert93.js';
import type {
  BanGeocodeResult,
  MapOrientation,
  PublishedTileMeta,
  RenderEngineMode,
  TileCatalogResponse,
  TileVariantId,
} from './src/shared/types.js';
import {
  getGirondeCommunalBoundaries,
  getIgnOverviewImage,
  getIgnTileBundle,
  getIgnTileOrthoBuffer,
} from './src/server/ignTileService.js';
import {
  getIgnHydroWaterPack,
  getIgnLidarBuildingsPack,
  getIgnLidarDsmPack,
  getIgnLidarOrthoBuffer,
  getIgnLidarPlanBuffer,
  getIgnLidarVectorLayersPack,
} from './src/server/lidarLabService.js';
import { getShomArcachonTides } from './src/server/shomTideService.js';
import { getShomLitto3dBathyPack } from './src/server/shomBathyService.js';
import { buildBlenderMultipassNotebook } from './src/server/blenderColabGenerator.js';
import {
  streamStandaloneViewerZip,
  type StandaloneExportMode,
} from './src/server/standaloneViewerExporter.ts';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  archiveTileKeysInDb,
  clearAllTilesInDb,
  getMosaicClusterFileFromDb,
  getMosaicManifestFromDb,
  getTileImageByFilename,
  getTileImageByKey,
  listAllMosaicsFromDb,
  listCatalogFromDb,
  listMosaicFilesForFingerprint,
  saveMosaicToDb,
  setActiveDaProfileId,
  upsertTileInDb,
} from './src/db/tilesRepo.ts';
import { finishTarStream, parseTarBuffer, writeTarEntry } from './src/server/portableTar.ts';
import {
  createBgJob,
  createOrRotateWorkerToken,
  deleteBgJob,
  getBgJobById,
  getNextJobNeedingRender,
  getWorkerTokenStatus,
  insertBgJobItems,
  listBgJobsForUser,
  recordWorkerHeartbeatForUser,
  refreshBgJobCounters,
  requeueFailedItemsForJob,
  revokeWorkerToken,
  updateBgJobStatus,
  verifyWorkerToken,
  type BgJobItemPayload,
} from './src/db/bgJobsRepo.ts';
import { createAutonomousBgRunner } from './src/server/bgJobRunner.ts';
import { buildColabProWorkerNotebook } from './src/server/colabNotebookGenerator.ts';

dotenv.config();

const PORT = Number(process.env.PORT) || 3000;
const CACHE_ROOT = path.resolve(process.cwd(), '.tile-cache');
const TILES_DIR = path.join(CACHE_ROOT, 'tiles');
const IGN_CACHE_DIR = path.join(CACHE_ROOT, 'ign-v3');
const PANORAMAX_CACHE_DIR = path.join(CACHE_ROOT, 'panoramax');
const MOSAIC_CACHE_DIR = path.join(CACHE_ROOT, 'mosaics');
const CATALOG_PATH = path.join(CACHE_ROOT, 'catalog.json');

fs.mkdirSync(TILES_DIR, { recursive: true });
fs.mkdirSync(PANORAMAX_CACHE_DIR, { recursive: true });
fs.mkdirSync(MOSAIC_CACHE_DIR, { recursive: true });

let cachedCatalog: TileCatalogResponse | null = null;

function readCatalog(): TileCatalogResponse {
  if (cachedCatalog) return cachedCatalog;
  if (fs.existsSync(CATALOG_PATH)) {
    try {
      const raw = fs.readFileSync(CATALOG_PATH, 'utf-8');
      const parsed = JSON.parse(raw) as TileCatalogResponse;
      // Ensure new v2 Lambert-93 tile format (ignore old fake-sector tiles if any)
      const validTiles: Record<string, PublishedTileMeta> = {};
      for (const [k, v] of Object.entries(parsed.tiles ?? {})) {
        if (typeof v.centerE === 'number' && typeof v.centerN === 'number' && v.imageUrl) {
          validTiles[k] = v;
        }
      }
      const list = Object.values(validTiles);
      cachedCatalog = {
        activeDaProfileId: parsed.activeDaProfileId || 'ligne-claire-bordeaux',
        publishedAt: parsed.publishedAt ?? null,
        tileCount: list.length,
        totalApiCostUsd: Number(list.reduce((s, t) => s + (t.costUsd || 0), 0).toFixed(4)),
        tiles: validTiles,
      };
      return cachedCatalog;
    } catch {
      // Fall through to clean initial catalog
    }
  }
  cachedCatalog = {
    activeDaProfileId: 'ligne-claire-bordeaux',
    publishedAt: null,
    tileCount: 0,
    totalApiCostUsd: 0,
    tiles: {},
  };
  return cachedCatalog;
}

function writeCatalog(catalog: TileCatalogResponse): void {
  cachedCatalog = catalog;
  fs.mkdirSync(CACHE_ROOT, { recursive: true });
  fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog), 'utf-8');
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '40mb' }));

  app.get('/api/keepalive', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ts: Date.now() });
  });

  // 1. Live IGN WMS overview map (BD ORTHO or PLAN IGN v2) for the interactive Lambert-93 tile grid selector
  app.get('/api/ign/overview-map', async (req, res) => {
    try {
      const minE = Number(req.query.minE);
      const minN = Number(req.query.minN);
      const maxE = Number(req.query.maxE);
      const maxN = Number(req.query.maxN);
      const layer = req.query.layer === 'plan' ? 'plan' : 'ortho';
      const width = Number(req.query.width) || 1024;
      const height = Number(req.query.height) || 875;

      if (![minE, minN, maxE, maxN].every(Number.isFinite) || maxE <= minE || maxN <= minN) {
        res.status(400).json({ error: 'Emprise Lambert-93 invalide.' });
        return;
      }

      const { buffer, contentType } = await getIgnOverviewImage({
        minE,
        minN,
        maxE,
        maxN,
        layer,
        width,
        height,
      });
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(buffer);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger la carte IGN de référence.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 2. Live IGN 1536x1536 BD ORTHO for an exact 512m x 512m Lambert-93 tile capture (same-origin for WebGL texture!)
  app.get('/api/ign/tile-ortho', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      if (!Number.isFinite(centerE) || !Number.isFinite(centerN)) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 centerE / centerN requises.' });
        return;
      }
      const buf = await getIgnTileOrthoBuffer(centerE, centerN, IGN_CAPTURE_SPAN_M);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buf);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger l’orthophoto IGN de la dalle.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 3. Complete real IGN geospatial bundle (MNT + MNS + BD TOPO buildings/roads/hydro/vegetation) for any Lambert-93 tile
  app.get('/api/ign/tile-bundle', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      const refresh = req.query.refresh === '1';
      if (!Number.isFinite(centerE) || !Number.isFinite(centerN)) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 centerE / centerN requises.' });
        return;
      }
      const bundle = await getIgnTileBundle(centerE, centerN, refresh);
      res.json(bundle);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de récupérer les données IGN de cette dalle.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 3b. Real-time 3D Painterly Lab: IGN LiDAR HD MNS + MNT 16-bit binary heightfield pack + 2048px BD ORTHO (0 EUR)
  app.get('/api/ign/lidar-dsm', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      const spanM = Number(req.query.spanM ?? 1536);
      const size = Number(req.query.size ?? 512);
      if (
        !Number.isFinite(centerE) ||
        !Number.isFinite(centerN) ||
        centerE < 90000 ||
        centerE > 1300000 ||
        centerN < 6000000 ||
        centerN > 7200000
      ) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 invalides.' });
        return;
      }
      const bin = await getIgnLidarDsmPack({ centerE, centerN, spanM, size });
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(bin);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger le MNS LiDAR HD IGN.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/ign/lidar-ortho', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      const spanM = Number(req.query.spanM ?? 1536);
      const px = Number(req.query.px ?? 2048);
      if (
        !Number.isFinite(centerE) ||
        !Number.isFinite(centerN) ||
        centerE < 90000 ||
        centerE > 1300000 ||
        centerN < 6000000 ||
        centerN > 7200000
      ) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 invalides.' });
        return;
      }
      const jpg = await getIgnLidarOrthoBuffer({ centerE, centerN, spanM, px });
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(jpg);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger la BD ORTHO IGN.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/ign/lidar-plan', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      const spanM = Number(req.query.spanM ?? 1536);
      const px = Number(req.query.px ?? 2048);
      if (
        !Number.isFinite(centerE) ||
        !Number.isFinite(centerN) ||
        centerE < 90000 ||
        centerE > 1300000 ||
        centerN < 6000000 ||
        centerN > 7200000
      ) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 invalides.' });
        return;
      }
      const png = await getIgnLidarPlanBuffer({ centerE, centerN, spanM, px });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(png);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger le PLAN IGN v2.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/ign/lidar-buildings', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      const spanM = Number(req.query.spanM ?? 1536);
      if (
        !Number.isFinite(centerE) ||
        !Number.isFinite(centerN) ||
        centerE < 90000 ||
        centerE > 1300000 ||
        centerN < 6000000 ||
        centerN > 7200000
      ) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 invalides.' });
        return;
      }
      const data = await getIgnLidarBuildingsPack({ centerE, centerN, spanM });
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger les bâtiments BD TOPO IGN.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/ign/lidar-vectors', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      const spanM = Number(req.query.spanM ?? 3072);
      if (
        !Number.isFinite(centerE) ||
        !Number.isFinite(centerN) ||
        centerE < 90000 ||
        centerE > 1300000 ||
        centerN < 6000000 ||
        centerN > 7200000
      ) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 invalides.' });
        return;
      }
      const data = await getIgnLidarVectorLayersPack({ centerE, centerN, spanM });
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger les couches vectorielles IGN BD TOPO.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/ign/hydro-water', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      const spanM = Number(req.query.spanM ?? 16384);
      if (
        !Number.isFinite(centerE) ||
        !Number.isFinite(centerN) ||
        centerE < 90000 ||
        centerE > 1300000 ||
        centerN < 6000000 ||
        centerN > 7200000
      ) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 invalides.' });
        return;
      }
      const data = await getIgnHydroWaterPack({ centerE, centerN, spanM });
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger les surfaces hydrographiques IGN BD TOPO.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 3b-bis. Official SHOM HDM tide tables (Arcachon Eyrac & Cap Ferret) + SHOM Litto3D / HOMONIM bathymetry
  app.get('/api/shom/tides', async (_req, res) => {
    try {
      const data = await getShomArcachonTides();
      res.setHeader('Cache-Control', 'public, max-age=1800');
      res.json(data);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger les horaires officiels des marées SHOM.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/shom/bathy', async (req, res) => {
    try {
      const centerE = Number(req.query.centerE);
      const centerN = Number(req.query.centerN);
      const spanM = Number(req.query.spanM ?? 512);
      const size = Number(req.query.size ?? 256);
      if (
        !Number.isFinite(centerE) ||
        !Number.isFinite(centerN) ||
        !Number.isFinite(spanM) ||
        !Number.isFinite(size) ||
        centerE < 90000 ||
        centerE > 1300000 ||
        centerN < 6000000 ||
        centerN > 7200000
      ) {
        res.status(400).json({ error: 'Paramètres Lambert-93 invalides pour la bathymétrie SHOM.' });
        return;
      }
      const bin = await getShomLitto3dBathyPack({ centerE, centerN, spanM, size });
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(bin);
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de charger la bathymétrie Litto3D / HOMONIM SHOM.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/blender-lab/notebook.ipynb', (req, res) => {
    const centerE = Number(req.query.centerE ?? 372224);
    const centerN = Number(req.query.centerN ?? 6418816);
    const spanM = Number(req.query.spanM ?? 256);
    const renderPx = Number(req.query.renderPx ?? 2048);
    const sectorName =
      typeof req.query.sectorName === 'string' && req.query.sectorName.trim()
        ? req.query.sectorName.trim()
        : 'Témoin DA Master · Lège Bourg (256 m · 0,125 m/px)';
    const slug =
      sectorName
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 36) || `temoin_${spanM}m`;
    const ipynb = buildBlenderMultipassNotebook({
      sectorName,
      centerE,
      centerN,
      spanM,
      renderPx,
    });
    res.setHeader('Content-Type', 'application/x-ipynb+json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="blender_lod2_${slug}.ipynb"`);
    res.send(ipynb);
  });

  // 3c. Official IGN ADMIN EXPRESS communal boundaries in Lambert-93 (for all 4 isometric views + PLAN)
  app.get('/api/ign/communes', async (_req, res) => {
    try {
      const communes = await getGirondeCommunalBoundaries();
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.json({ communes });
    } catch (err) {
      res.status(502).json({
        error: 'Impossible de récupérer les limites communales IGN.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 4. Real French BAN / Géoplateforme Geocoding proxy returning BOTH WGS84 and exact Lambert-93
  app.get('/api/geo/geocode', async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2) {
      res.json({ results: [] });
      return;
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const url = `https://data.geopf.fr/geocodage/search/?q=${encodeURIComponent(q)}&limit=7`;
      const resp = await fetch(url, { signal: controller.signal });
      clearTimeout(timeout);

      if (resp.ok) {
        const json = (await resp.json()) as {
          features?: Array<{
            properties: {
              id?: string;
              label: string;
              city?: string;
              postcode?: string;
              type?: string;
              score?: number;
            };
            geometry: { coordinates: [number, number] };
          }>;
        };

        const results: BanGeocodeResult[] = (json.features ?? []).map((f, idx) => {
          const [lon, lat] = f.geometry.coordinates;
          const l93 = wgs84ToLambert93(lon, lat);
          return {
            id: f.properties.id ?? `ban-${idx}`,
            label: f.properties.label,
            city: f.properties.city ?? '',
            postcode: f.properties.postcode ?? '',
            type: f.properties.type ?? 'housenumber',
            lon,
            lat,
            lambertE: Math.round(l93.E),
            lambertN: Math.round(l93.N),
            score: f.properties.score ?? 0.8,
          };
        });

        res.json({ results, source: 'ban-live' });
        return;
      }
    } catch {
      // Fall through cleanly
    }

    res.json({ results: [], source: 'error' });
  });

  // 5. Read published tiles catalog from durable PostgreSQL database (consumed by Studio + Public Viewer)
  app.get('/api/tiles/catalog', async (_req, res) => {
    try {
      const catalog = await listCatalogFromDb();
      writeCatalog(catalog);
      res.json(catalog);
    } catch (err) {
      console.error('[Catalog] DB read error:', err);
      res.status(500).json({ error: 'Erreur lors du chargement du catalogue.' });
    }
  });

  // 5b. Safely archive 100%-buried duplicate legacy tiles in PostgreSQL (keeps 100% of visible territory intact!)
  app.post('/api/studio/prune-duplicates', requireAuth, async (_req: AuthRequest, res) => {
    try {
      const catalog = await listCatalogFromDb();
      const views: MapOrientation[] = ['SE', 'SO', 'NO', 'NE', 'PLAN'];
      const keepBaseKeys = new Set<string>();

      for (const v of views) {
        const viewBase = Object.values(catalog.tiles).filter(
          (t) => t.view === v && t.variantId === 'base',
        );
        const unified = selectUnifiedCoverageTiles(viewBase, v);
        for (const t of unified) keepBaseKeys.add(t.key);
      }

      const removedKeys: string[] = [];
      for (const [key, tile] of Object.entries(catalog.tiles)) {
        if (tile.variantId !== 'base') continue;
        if (!keepBaseKeys.has(key)) {
          removedKeys.push(key);
        }
      }

      if (removedKeys.length > 0) {
        await archiveTileKeysInDb(removedKeys);
      }
      const freshCatalog = await listCatalogFromDb();
      writeCatalog(freshCatalog);
      res.json({
        removedCount: removedKeys.length,
        remainingCount: freshCatalog.tileCount,
        catalog: freshCatalog,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Erreur nettoyage doublons.',
      });
    }
  });

  // 6. Serve persisted tile PNG/JPG (hot local disk cache -> automatic PostgreSQL hydration on miss)
  app.get('/api/tiles/file/:filename', async (req, res) => {
    const filename = req.params.filename;
    if (!/^[a-zA-Z0-9._-]+\.(png|jpg)$/.test(filename)) {
      res.status(400).json({ error: 'Nom de dalle invalide.' });
      return;
    }
    const fullPath = path.join(TILES_DIR, filename);
    if (fs.existsSync(fullPath)) {
      res.setHeader('Content-Type', filename.endsWith('.jpg') ? 'image/jpeg' : 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.sendFile(fullPath);
      return;
    }

    try {
      const fromDb = await getTileImageByFilename(filename);
      if (!fromDb) {
        res.status(404).json({ error: 'Dalle introuvable.' });
        return;
      }
      try {
        fs.mkdirSync(TILES_DIR, { recursive: true });
        fs.writeFileSync(fullPath, fromDb.buffer);
      } catch {
        // Non-fatal if hot cache write fails
      }
      res.setHeader('Content-Type', fromDb.mimeType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.send(fromDb.buffer);
    } catch (err) {
      console.error('[TileFile] DB read error:', err);
      res.status(500).json({ error: 'Erreur lors du chargement de la dalle.' });
    }
  });

  // 7. Publish one or more validated tiles to durable PostgreSQL catalog + hot local cache
  app.post('/api/studio/publish', requireAuth, async (req: AuthRequest, res) => {
    try {
      const body = req.body as {
        activeDaProfileId?: string;
        tiles?: Array<{
          sectorId: string;
          centerE: number;
          centerN: number;
          view: MapOrientation;
          variantId: TileVariantId;
          daProfileId: string;
          engine: RenderEngineMode;
          resolutionPx: number;
          dataUrl: string;
          costUsd?: number;
          label?: string;
          projectNotes?: string;
          overlapStepM?: number;
        }>;
      };

      if (!Array.isArray(body.tiles) || body.tiles.length === 0) {
        res.status(400).json({ error: 'Aucune dalle fournie pour publication.' });
        return;
      }

      if (body.activeDaProfileId) {
        await setActiveDaProfileId(body.activeDaProfileId);
      }

      const now = new Date().toISOString();

      for (const item of body.tiles) {
        if (!item.dataUrl?.startsWith('data:image/')) continue;
        const isJpeg = item.dataUrl.startsWith('data:image/jpeg');
        const mimeType = isJpeg ? 'image/jpeg' : 'image/png';
        const base64 = item.dataUrl.split(',')[1];
        if (!base64) continue;

        const buffer = Buffer.from(base64, 'base64');
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
        const tileId = makeTileId(item.centerE, item.centerN);
        const safeKey = `${tileId}_${item.view}_${item.variantId}`.replace(/[^a-zA-Z0-9_-]/g, '');
        const ext = isJpeg ? 'jpg' : 'png';
        const filename = `${safeKey}_${sha256.slice(0, 10)}.${ext}`;
        fs.mkdirSync(TILES_DIR, { recursive: true });
        fs.writeFileSync(path.join(TILES_DIR, filename), buffer);

        const wgs = lambert93ToWgs84(item.centerE, item.centerN);
        const meta: PublishedTileMeta = {
          key: safeKey,
          tileId,
          sectorId: item.sectorId || 'custom',
          centerE: Math.round(item.centerE),
          centerN: Math.round(item.centerN),
          centerLon: Number(wgs.lon.toFixed(6)),
          centerLat: Number(wgs.lat.toFixed(6)),
          projectedSpanM: TILE_PROJECTED_SPAN_M,
          overlapStepM:
            typeof item.overlapStepM === 'number' && Number.isFinite(item.overlapStepM)
              ? Math.round(item.overlapStepM)
              : undefined,
          view: item.view,
          variantId: item.variantId,
          daProfileId: item.daProfileId,
          engine: item.engine,
          resolutionPx: item.resolutionPx,
          sha256,
          costUsd: Number(item.costUsd ?? 0),
          label: item.label,
          projectNotes: item.projectNotes,
          generatedAt: now,
          imageUrl: `/api/tiles/file/${filename}`,
        };
        await upsertTileInDb({
          meta,
          filename,
          mimeType,
          imageBase64: base64,
          userId: req.dbUserId,
        });
      }

      const freshCatalog = await listCatalogFromDb();
      writeCatalog(freshCatalog);
      res.json(freshCatalog);
    } catch (err) {
      res.status(500).json({
        error: 'Échec de la publication des dalles.',
        details: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // Cache compressed 1K Style Master reference in memory (~340 KB instead of 4.3 MB PNG -> 12x faster upload!)
  let cachedStyleMaster: { data: string; mimeType: string } | null = null;
  const getStyleMasterInline = (): { data: string; mimeType: string } | null => {
    if (cachedStyleMaster) return cachedStyleMaster;
    const fastJpg = path.resolve(
      process.cwd(),
      'public/assets/aistudio/bordeaux_style_master_1k.jpg',
    );
    const origPng = path.resolve(process.cwd(), 'public/assets/aistudio/bordeaux_test_05165f03.png');
    if (fs.existsSync(fastJpg)) {
      cachedStyleMaster = {
        data: fs.readFileSync(fastJpg).toString('base64'),
        mimeType: 'image/jpeg',
      };
      return cachedStyleMaster;
    }
    if (fs.existsSync(origPng)) {
      cachedStyleMaster = {
        data: fs.readFileSync(origPng).toString('base64'),
        mimeType: 'image/png',
      };
      return cachedStyleMaster;
    }
    return null;
  };

  // Safe Panoramax street-level thumbnail fetcher & disk cache for local architectural material conditioning
  const isTrustedPanoramaxUrl = (rawUrl: string): boolean => {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== 'https:') return false;
      const h = u.hostname.toLowerCase();
      return (
        h === 'api.panoramax.xyz' ||
        h.endsWith('.panoramax.xyz') ||
        h.endsWith('.panoramax.ign.fr') ||
        h.endsWith('.panoramax.openstreetmap.fr') ||
        h.endsWith('.geopf.fr') ||
        h.endsWith('.ign.fr')
      );
    } catch {
      return false;
    }
  };

  const getCachedBundlePanoramaxUrls = (tileId: string): string[] => {
    const safeId = tileId.replace(/[^a-zA-Z0-9_-]/g, '');
    const bundlePath = path.join(IGN_CACHE_DIR, `bundle_v7_${safeId}.json`);
    if (!fs.existsSync(bundlePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(bundlePath, 'utf-8')) as {
        panoramaxPhotos?: Array<{ thumbUrl?: string }>;
      };
      return (parsed.panoramaxPhotos ?? [])
        .map((p) => p.thumbUrl)
        .filter((u): u is string => typeof u === 'string' && isTrustedPanoramaxUrl(u));
    } catch {
      return [];
    }
  };

  const fetchPanoramaxRefImages = async (
    providedUrls: string[] | undefined,
    tileId: string | null,
    maxPhotos = 2,
  ): Promise<Array<{ data: string; mimeType: string }>> => {
    let candidates = (providedUrls ?? []).filter(
      (u): u is string => typeof u === 'string' && isTrustedPanoramaxUrl(u),
    );
    if (candidates.length === 0 && tileId) {
      candidates = getCachedBundlePanoramaxUrls(tileId);
    }
    if (candidates.length === 0) return [];

    // Pick spatially spread samples (first + middle) for better architectural variety across the tile
    const picked: string[] = [];
    if (candidates.length === 1) {
      picked.push(candidates[0]);
    } else {
      picked.push(candidates[0]);
      const midIdx = Math.min(candidates.length - 1, Math.max(1, Math.floor(candidates.length / 2)));
      if (candidates[midIdx] !== candidates[0]) picked.push(candidates[midIdx]);
    }

    const out: Array<{ data: string; mimeType: string }> = [];
    for (const url of picked.slice(0, maxPhotos)) {
      const hash = crypto.createHash('sha1').update(url).digest('hex');
      const cachePath = path.join(PANORAMAX_CACHE_DIR, `${hash}.jpg`);
      try {
        if (fs.existsSync(cachePath)) {
          const buf = fs.readFileSync(cachePath);
          if (buf.byteLength > 1500 && buf.byteLength <= 650_000) {
            out.push({ data: buf.toString('base64'), mimeType: 'image/jpeg' });
            continue;
          }
        }
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5000);
        const resp = await fetch(url, {
          signal: ctrl.signal,
          headers: { 'User-Agent': 'AtelierCartoIso3D/1.0' },
        });
        clearTimeout(t);
        if (!resp.ok) continue;
        const ct = (resp.headers.get('content-type') || 'image/jpeg').toLowerCase();
        if (!ct.startsWith('image/')) continue;
        const buf = Buffer.from(await resp.arrayBuffer());
        if (buf.byteLength < 1500 || buf.byteLength > 650_000) continue;
        const mimeType = ct.includes('png') ? 'image/png' : 'image/jpeg';
        if (mimeType === 'image/jpeg') {
          fs.writeFileSync(cachePath, buf);
        }
        out.push({ data: buf.toString('base64'), mimeType });
      } catch {
        // Gracefully skip unreachable Panoramax thumbnail
      }
    }
    return out;
  };

  // 7b. Fast lookup of cached Panoramax photo availability across a set of tiles
  app.post('/api/studio/panoramax-availability', (req, res) => {
    const body = req.body as { tileIds?: string[] };
    const tileIds = Array.isArray(body.tileIds) ? body.tileIds.slice(0, 600) : [];
    const counts: Record<string, number> = {};
    for (const id of tileIds) {
      if (typeof id !== 'string') continue;
      counts[id] = getCachedBundlePanoramaxUrls(id).length;
    }
    res.json({ counts });
  });

  // 7c. Live Lab AI + Panoramax Stylization Test (captures live 2.5D/3D LiDAR view + fetches real Panoramax street facades + runs Gemini Ligne Claire 1:1 pass)
  const searchLivePanoramaxThumbs = async (
    centerE: number,
    centerN: number,
    radiusM = 320,
  ): Promise<string[]> => {
    try {
      const wgs = lambert93ToWgs84(centerE, centerN);
      const dLat = radiusM / 111_320;
      const dLon = radiusM / (111_320 * Math.max(0.25, Math.cos((wgs.lat * Math.PI) / 180)));
      const bbox = `${(wgs.lon - dLon).toFixed(5)},${(wgs.lat - dLat).toFixed(5)},${(wgs.lon + dLon).toFixed(5)},${(wgs.lat + dLat).toFixed(5)}`;
      const url = `https://api.panoramax.xyz/api/search?bbox=${bbox}&limit=12`;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5500);
      const resp = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          Accept: 'application/geo+json, application/json',
          'User-Agent': 'aistudio-build',
        },
      });
      clearTimeout(timer);
      if (!resp.ok) return [];
      const data = (await resp.json()) as {
        features?: Array<{
          assets?: {
            thumb?: { href?: string };
            sd?: { href?: string };
          };
        }>;
      };
      const urls: string[] = [];
      for (const f of data.features ?? []) {
        const href = f.assets?.thumb?.href || f.assets?.sd?.href;
        if (typeof href === 'string' && isTrustedPanoramaxUrl(href) && !urls.includes(href)) {
          urls.push(href);
        }
      }
      return urls;
    } catch {
      return [];
    }
  };

  app.post('/api/lab/stylize-preview', async (req, res) => {
    const startMs = Date.now();
    try {
      const body = req.body as {
        baseImageDataUrl?: string;
        centerE?: number;
        centerN?: number;
        spanM?: number;
        view?: MapOrientation | '3D';
        label?: string;
        usePanoramax?: boolean;
        useIgnOrtho?: boolean;
        isOrthoLidarGuide?: boolean;
        neutralLighting?: boolean;
        stylePreset?: 'miniworld' | 'ligne-claire';
        projectImages?: string[];
        projectBrief?: string;
      };

      if (
        !body.baseImageDataUrl ||
        typeof body.baseImageDataUrl !== 'string' ||
        !body.baseImageDataUrl.startsWith('data:image/') ||
        body.baseImageDataUrl.length > 16_000_000
      ) {
        res.status(400).json({ error: 'Capture de la carte requise (image PNG/JPEG valide).' });
        return;
      }

      const centerE = Number(body.centerE);
      const centerN = Number(body.centerN);
      if (
        !Number.isFinite(centerE) ||
        !Number.isFinite(centerN) ||
        centerE < 90000 ||
        centerE > 1300000 ||
        centerN < 6000000 ||
        centerN > 7200000
      ) {
        res.status(400).json({ error: 'Coordonnées Lambert-93 invalides.' });
        return;
      }

      const spanM = Math.max(
        100,
        Math.min(2800, Number.isFinite(Number(body.spanM)) ? Number(body.spanM) : 560),
      );
      const isOrthoLidarGuide = body.isOrthoLidarGuide === true;

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error:
            'Clé API Gemini absente côté serveur. Configurez GEMINI_API_KEY dans Settings > Secrets.',
        });
        return;
      }

      const base64Data = body.baseImageDataUrl.split(',')[1];
      if (!base64Data) {
        res.status(400).json({ error: 'Image encodée en base64 invalide.' });
        return;
      }
      const baseMime = body.baseImageDataUrl.startsWith('data:image/jpeg')
        ? 'image/jpeg'
        : body.baseImageDataUrl.startsWith('data:image/webp')
          ? 'image/webp'
          : 'image/png';

      const stylePreset: 'miniworld' | 'ligne-claire' =
        body.stylePreset === 'ligne-claire' ? 'ligne-claire' : 'miniworld';
      const projectBrief =
        typeof body.projectBrief === 'string' ? body.projectBrief.trim().slice(0, 600) : '';

      // Validate up to 2 optional user-uploaded project reference visuals (renderings, perspectives, site plans)
      const projectRefs: Array<{ data: string; mimeType: string }> = [];
      if (Array.isArray(body.projectImages)) {
        for (const rawImg of body.projectImages.slice(0, 2)) {
          if (typeof rawImg !== 'string' || rawImg.length > 10_000_000) continue;
          const m = rawImg.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,(.+)$/);
          if (!m) continue;
          projectRefs.push({
            mimeType: m[1] === 'image/jpg' ? 'image/jpeg' : m[1],
            data: m[2],
          });
        }
      }

      // Only fetch a separate top-down ortho when NOT already using the pre-projected 3D Ortho+LiDAR guide
      // (sending a separate North-Up ortho alongside a rotated 45° isometric view causes angle & geography drift!)
      const halfSpan = spanM * 0.5;
      const shouldFetchFlatOrtho = !isOrthoLidarGuide && body.useIgnOrtho === true;
      const [ignOrthoRef, panoramaxRefs] = await Promise.all([
        shouldFetchFlatOrtho
          ? getIgnOverviewImage({
              minE: centerE - halfSpan,
              minN: centerN - halfSpan,
              maxE: centerE + halfSpan,
              maxN: centerN + halfSpan,
              layer: 'ortho',
              width: 1024,
              height: 1024,
            })
              .then(({ buffer, contentType }) => ({
                data: buffer.toString('base64'),
                mimeType: contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/jpeg',
              }))
              .catch(() => null)
          : Promise.resolve(null),
        body.usePanoramax === false
          ? Promise.resolve([])
          : searchLivePanoramaxThumbs(centerE, centerN, Math.min(360, Math.round(spanM * 0.65))).then(
              (urls) => (urls.length > 0 ? fetchPanoramaxRefImages(urls, null, 2) : []),
            ),
      ]);

      const parts: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> = [];
      const styleMaster = stylePreset === 'ligne-claire' ? getStyleMasterInline() : null;
      const hasMaster = Boolean(styleMaster);
      if (styleMaster) {
        parts.push({ inlineData: styleMaster });
      }
      parts.push({
        inlineData: {
          data: base64Data,
          mimeType: baseMime,
        },
      });
      const baseIdx = hasMaster ? 2 : 1;

      let nextIdx = baseIdx + 1;
      const orthoIdx = ignOrthoRef ? nextIdx++ : null;
      if (ignOrthoRef) {
        parts.push({ inlineData: ignOrthoRef });
      }

      const panoStartIdx = panoramaxRefs.length > 0 ? nextIdx : null;
      for (const panoImg of panoramaxRefs) {
        parts.push({ inlineData: panoImg });
        nextIdx++;
      }

      const projectStartIdx = projectRefs.length > 0 ? nextIdx : null;
      for (const projImg of projectRefs) {
        parts.push({ inlineData: projImg });
        nextIdx++;
      }

      const viewModeLabel =
        body.view === 'PLAN'
          ? 'top-down 90-degree orthographic plan'
          : body.view === '3D'
            ? '3D aerial perspective'
            : `35.264-degree orthographic isometric (${body.view || 'SE'} viewing direction)`;

      const orthoBlock =
        orthoIdx !== null
          ? [
              `- IMAGE #${orthoIdx} = REAL 20 CM/PX IGN BD ORTHO AERIAL PHOTOGRAPH OF THIS EXACT ${Math.round(spanM)}m × ${Math.round(spanM)}m SECTOR (North is UP).`,
              `  * Use IMAGE #${orthoIdx} ONLY as a color/material clue for roof surfaces, while keeping 100% of geometry, camera rotation, framing, and scale STRICTLY LOCKED to IMAGE #${baseIdx}.`,
            ]
          : [];

      const panoramaxBlock =
        panoStartIdx !== null && panoramaxRefs.length > 0
          ? [
              `- IMAGE #${panoStartIdx}${panoramaxRefs.length > 1 ? ` & IMAGE #${panoStartIdx + 1}` : ''} = REAL LOCAL PANORAMAX STREET-LEVEL PHOTOS AT THIS EXACT LOCATION (${body.label || `${Math.round(centerE)}E / ${Math.round(centerN)}N`}).`,
              '  * Use these photos strictly as a local facade stonework, window rhythm, shutter, balcony, cornice, and material reference (NEVER copy their street-level perspective, sky, or layout!).',
            ]
          : [];

      const hasProject = projectRefs.length > 0 || projectBrief.length > 0;
      const projectBlock = hasProject
        ? [
            ...(projectStartIdx !== null && projectRefs.length > 0
              ? [
                  `- IMAGE #${projectStartIdx}${projectRefs.length > 1 ? ` & IMAGE #${projectStartIdx + 1}` : ''} = ARCHITECTURAL / URBAN PROJECT VISUAL REFERENCE(S) TO INTEGRATE INTO THE MAP.`,
                  '  * Carefully read the building massing, facade materials, roof design, balconies, landscaping, and public space shown in the project reference(s).',
                ]
              : []),
            ...(projectBrief
              ? [`- PROJECT INTEGRATION BRIEF: "${projectBrief}"`]
              : []),
            `- SEAMLESS PROJECT INTEGRATION RULE: Insert and integrate this architectural/urban project naturally at the target site inside IMAGE #${baseIdx} at the EXACT same ${viewModeLabel} camera angle, miniature scale, and afternoon sunlight/shadow direction. Keep the outer 15% border ring and all surrounding streets, blocks, and neighboring buildings 100% PIXEL-LOCKED to IMAGE #${baseIdx}.`,
          ]
        : [];

      const neutralLighting = body.neutralLighting !== false;
      const lightingFinishLine = neutralLighting
        ? `4. NEUTRAL DIFFUSE ALBEDO FOR LIVE SHADOWS: Render under bright, even, soft overhead diffuse daylight (slight luminous overcast museum-studio lighting) with crisp micro-contrast and delicate ambient-occlusion contact shading ONLY — NO long hard directional cast shadows on streets or roofs (dynamic sun shadows will be projected in real time by WebGL!). Razor-sharp 2K detail edge-to-edge, ZERO text, ZERO labels, ZERO borders.`
        : `4. MINIWORLD SCALE-MODEL FINISH: Refine tree canopies in-place into sculpted fluffy sunlit miniature foliage; crisp stone sidewalks, road markings, tram tracks (only where present in IMAGE #${baseIdx}), and tiny realistic miniature vehicles strictly aligned to the real roads of IMAGE #${baseIdx}. Crisp golden-afternoon scale-model lighting matching IMAGE #${baseIdx}'s shadow direction, razor-sharp 2K detail edge-to-edge, ZERO text, ZERO labels, ZERO borders.`;

      const prompt =
        stylePreset === 'miniworld'
          ? isOrthoLidarGuide
            ? [
                `Perform an ultra-crisp, PIXEL-LOCKED 1:1 architectural miniature restoration of IMAGE #${baseIdx} (${body.label || 'Bordeaux / Gironde'}, ${viewModeLabel}) in the exact craft style of "Miniworld Paris" (museum-grade physical scale model photography).`,
                `- IMAGE #${baseIdx} = REAL 3D IGN LiDAR HD + 20 CM/PX IGN BD ORTHO AERIAL PHOTOGRAPHY ALREADY PROJECTED AT THE EXACT ${viewModeLabel} ANGLE AND SCALE.`,
                ...panoramaxBlock,
                ...projectBlock,
                'ABSOLUTE ZERO-HALLUCINATION & 1:1 GEOGRAPHY LOCK (HIGHEST PRIORITY):',
                `1. STRICT PIXEL-FOR-PIXEL REGISTRATION: Keep EVERY SINGLE building footprint, roof silhouette, courtyard, plaza, lawn, water surface, road curb, crosswalk, bridge, tree cluster, and frame edge at its EXACT (x, y) pixel position in IMAGE #${baseIdx} (except inside the targeted project parcel if a project is specified). NEVER rotate the camera, NEVER zoom out or re-frame, NEVER invent a river, plaza, monument, or street that is not already present in IMAGE #${baseIdx}!`,
                `2. CLEAN UP VERTICAL LIDAR WALLS INTO AUTHENTIC FACADES: Because IMAGE #${baseIdx} is a 3D heightfield textured from above, vertical building sides look slightly stretched/blurred. Re-sculpt ONLY those vertical building walls in-place into razor-sharp miniature Bordeaux blonde limestone (pierre blonde) or matching modern facades with deeply recessed dark-glazed windows, shutters, carved stone cornices, wrought-iron balconies, and crisp ground-floor arcades/shopfronts.`,
                `3. SHARPEN REAL OBSERVED ROOFS & COURTYARDS: Preserve the EXACT roof type, shape, and real color of every building visible in IMAGE #${baseIdx} — sharpen real slate/zinc mansards with crisp dormers and ridges, sharpen real terracotta tiled roofs with authentic weathered ochre/sienna/terracotta patina and chimneys, keep flat gravel/concrete/green/terrace roofs flat and realistic (NEVER invent fake pitched roofs on flat roofs!). Refine tree canopies in-place into sculpted fluffy miniature foliage and polish roads, tram tracks (only where present in IMAGE #${baseIdx}), and tiny realistic vehicles strictly along real roads.`,
                lightingFinishLine,
              ].join('\n')
            : [
                `Transform IMAGE #${baseIdx} (${body.label || 'Bordeaux / Gironde'}, ${viewModeLabel}) into an ultra-crisp, museum-grade hand-crafted architectural miniature diorama map inspired by "Miniworld Paris".`,
                `- IMAGE #${baseIdx} = AUTHORITATIVE 3D GEOMETRY, CAMERA ANGLE & PIXEL-ALIGNMENT LOCK.`,
                ...orthoBlock,
                ...panoramaxBlock,
                ...projectBlock,
                'STRICT 1:1 GEOGRAPHY & MINIWORLD RULES:',
                `1. EXACT 1:1 PIXEL & ANGLE LOCK: Keep EVERY street, intersection, building footprint, roof shape, courtyard, plaza, bridge, riverbank, and outer border 100% locked to IMAGE #${baseIdx} (NEVER rotate, zoom out, or invent new geography!).`,
                '2. HYPER-CRISP MINIATURE ARCHITECTURE: Replace simplified surfaces in-place with jewel-like miniature maquette detail — authentic Bordeaux blonde limestone facades with crisp recessed windows, shutters, iron balconies, cornices, realistic flat gravel/terrace roofs where flat, weathered slate mansards with dormers on historic landmarks, and varied warm terracotta tile roofs on townhouses.',
                '3. TACTILE MICRO-SCALE LANDSCAPE: Sculpt lush fluffy miniature tree canopies at exact positions, crisp stone sidewalks, road markings, and tiny realistic vehicles strictly along real roads.',
                '4. MUSEUM SCALE-MODEL LIGHTING: Uniform golden-afternoon sunlight matching IMAGE #${baseIdx}, razor-sharp 2K definition edge-to-edge, NO text, NO labels, NO borders.',
              ].join('\n')
          : [
              `Stylize IMAGE #${baseIdx} (${isOrthoLidarGuide ? 'real 3D IGN LiDAR HD + BD ORTHO 20 cm/px' : 'real IGN LiDAR HD + BD TOPO'} ${viewModeLabel} view of ${body.label || 'Bordeaux / Gironde'}) into a razor-sharp Franco-Belgian Ligne Claire architectural illustration matching IMAGE #1.`,
              ...(hasMaster
                ? [
                    '- IMAGE #1 = STYLE & LINEWORK MASTER (Bordeaux Ligne Claire micro-engraving craft). Match its luminous sunlit high-key palette, crisp 1px dark-ink architectural linework, sculpted mansard/slate and terracotta roof detailing, warm limestone facades, micro-textured foliage canopies, refined plaza paving, and delicate shadows.',
                  ]
                : []),
              `- IMAGE #${baseIdx} = AUTHORITATIVE 3D GEOMETRY & PIXEL-ALIGNMENT LOCK. Every building footprint, roof shape, courtyard, street, tramway/quay, bridge, river bank, plaza, and tree position comes from real IGN data.`,
              ...orthoBlock,
              ...panoramaxBlock,
              ...projectBlock,
              'STRICT RULES:',
              `1. EXACT 1:1 PIXEL & ANGLE LOCK: Keep 100% of building footprints, roof ridges, streets, quays, river shorelines, bridges, plazas, and trees locked to their exact (x, y) pixel coordinates in IMAGE #${baseIdx} (NEVER rotate, zoom out, or invent new geography!).`,
              '2. ARCHITECTURAL ELEVATION IN-PLACE: Convert stretched walls and raw ortho surfaces into refined Ligne Claire architecture — authentic window rhythms, limestone quoins, cornices, dormers, slate mansards, flat terraces, and terracotta roofs matching the exact real shapes in IMAGE #${baseIdx}.',
              '3. CRISP MICRO-SCALE FOLIA & WATER: Render trees with fine clustered foliage tufts and 1px ink outlines at exact positions; keep water luminous and smooth.',
              '4. ZERO DRIFT, ZERO TEXT, ZERO BORDERS: Full-bleed edge-to-edge frame, no labels, no UI, no watermarks, no white margins.',
            ].join('\n');

      parts.push({ text: prompt });

      const selectedModel = 'gemini-nano-banana-2.1';
      const TIMEOUT_MS = 75_000;
      const response = await Promise.race([
        ai.models.generateContent({
          model: selectedModel,
          contents: { parts },
          config: {
            imageConfig: {
              aspectRatio: '1:1',
              imageSize: '2K',
            },
          },
        }),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Délai dépassé (${Math.round(TIMEOUT_MS / 1000)} s) sur ${selectedModel}.`)),
            TIMEOUT_MS,
          ),
        ),
      ]);

      let outBase64: string | null = null;
      let outMime = 'image/png';
      const respParts = response.candidates?.[0]?.content?.parts ?? [];
      for (const p of respParts) {
        if (p.inlineData?.data) {
          outBase64 = p.inlineData.data;
          outMime = p.inlineData.mimeType || 'image/png';
          break;
        }
      }

      if (!outBase64) {
        res.status(502).json({
          error: 'Le modèle n’a pas retourné d’image pour ce secteur. Réessayez sur un cadrage plus proche.',
        });
        return;
      }

      res.json({
        dataUrl: `data:${outMime};base64,${outBase64}`,
        ignOrthoThumb: isOrthoLidarGuide
          ? body.baseImageDataUrl
          : ignOrthoRef
            ? `data:${ignOrthoRef.mimeType};base64,${ignOrthoRef.data}`
            : null,
        isOrthoLidarGuide,
        spanM: Math.round(spanM),
        panoramaxCount: panoramaxRefs.length,
        panoramaxThumbs: panoramaxRefs.map((p) => `data:${p.mimeType};base64,${p.data}`),
        durationMs: Date.now() - startMs,
        model: selectedModel,
        stylePreset,
        hasProject,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      let status = 502;
      let friendly = msg;
      if (lower.includes('403') || lower.includes('permission_denied') || lower.includes('api_key_invalid')) {
        status = 403;
        friendly = 'Clé API Gemini invalide ou non autorisée. Vérifiez Settings > Secrets.';
      } else if (lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('quota')) {
        status = 429;
        friendly = 'Quota Gemini temporairement saturé (429). Réessayez dans quelques instants.';
      }
      console.error('[LabStylizePreview] Error:', msg);
      res.status(status).json({ error: friendly });
    }
  });

  // 8. Live Gemini 1:1 Scale Tile Stylization (Style Master + Vector-Verified 3D LoD2 + optional Panoramax local materials) OR Pixel-Aligned Project Edit
  app.post('/api/studio/stylize', requireAuth, async (req: AuthRequest, res) => {
    const startMs = Date.now();
    try {
      const body = req.body as {
        mode?: 'stylize-base' | 'edit-project';
        baseImageDataUrl?: string;
        sectorId?: string;
        centerE?: number;
        centerN?: number;
        label?: string;
        view?: MapOrientation;
        daProfileId?: string;
        model?: 'gemini-3.1-flash-lite-image' | 'gemini-nano-banana-2.1';
        imageSize?: '1K' | '2K';
        customPromptDirective?: string;
        projectPrompt?: string;
        autoPersist?: boolean;
        overlapStepM?: number;
        usePanoramaxMaterials?: boolean;
        panoramaxUrls?: string[];
        spanM?: 256 | 512;
      };

      if (!body.baseImageDataUrl || !body.baseImageDataUrl.startsWith('data:image/')) {
        res.status(400).json({ error: 'Capture 3D orthographique IGN de base requise.' });
        return;
      }

      const ai = getGeminiClient();
      if (!ai) {
        res.status(503).json({
          error:
            'Clé API Gemini absente côté serveur. Configurez GEMINI_API_KEY dans les secrets AI Studio.',
        });
        return;
      }

      const spanM = body.spanM === 512 ? 512 : 256;
      const targetSize = spanM === 512 || body.imageSize === '2K' ? '2K' : '1K';
      const targetPx = spanM === 512 ? 2048 : 1024;
      // 512m 2x2 Mega-Tiles MUST use gemini-nano-banana-2.1 (native 2048x2048 = exact 0.25 m/px)
      // so sliced 1024x1024 quadrants never suffer 2x upscaling softness.
      const selectedModel =
        spanM === 512
          ? 'gemini-nano-banana-2.1'
          : body.model === 'gemini-3.1-flash-lite-image'
            ? 'gemini-3.1-flash-lite-image'
            : 'gemini-nano-banana-2.1';

      const da = getDAProfileById(body.daProfileId ?? 'ligne-claire-bordeaux');
      const base64Data = body.baseImageDataUrl.split(',')[1];
      const baseMime = body.baseImageDataUrl.startsWith('data:image/jpeg')
        ? 'image/jpeg'
        : 'image/png';

      const parts: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> = [];
      const styleMaster = getStyleMasterInline();
      if (styleMaster) {
        parts.push({ inlineData: styleMaster });
      }

      parts.push({
        inlineData: {
          data: base64Data,
          mimeType: baseMime,
        },
      });

      const mode = body.mode === 'edit-project' ? 'edit-project' : 'stylize-base';
      const isPlan = body.view === 'PLAN';
      const styleDirective = body.customPromptDirective?.trim() || da.stylePromptDirective;

      // NOTE: Cross-view rotated tile images MUST NOT be passed as an extra reference image into Gemini,
      // because image-to-image models frequently copy the opposite view's 180°-flipped shoreline/layout
      // verbatim instead of following IMAGE #2's target camera angle. Cross-view coherence across all 4
      // angles is guaranteed structurally by deterministic 3D georeferenced buildings, trees, boats, cars,
      // cyclists, pedestrians, and parasols already rendered in IMAGE #2 + Style Master IMAGE #1.
      let nextImageIndex = 3;

      // Optional Panoramax local architectural material conditioning (up to 2 real street-level facade photos)
      const tileIdForPano =
        Number.isFinite(body.centerE) && Number.isFinite(body.centerN)
          ? makeTileId(Math.round(Number(body.centerE)), Math.round(Number(body.centerN)))
          : null;
      const panoramaxRefs =
        mode === 'stylize-base' && body.usePanoramaxMaterials !== false
          ? await fetchPanoramaxRefImages(body.panoramaxUrls, tileIdForPano, 2)
          : [];
      const panoStartIdx = nextImageIndex;
      for (const panoImg of panoramaxRefs) {
        parts.push({ inlineData: panoImg });
        nextImageIndex++;
      }

      const panoramaxRuleBlock =
        panoramaxRefs.length > 0
          ? [
              `- IMAGE #${panoStartIdx}${panoramaxRefs.length > 1 ? ` & IMAGE #${panoStartIdx + 1}` : ''} = REAL LOCAL STREET-LEVEL PANORAMAX ARCHITECTURAL MATERIAL REFERENCE FOR THIS EXACT TILE (STRICTLY PALETTE & MATERIAL GUIDE — NEVER copy camera angle, perspective, sky, parked cars, utility poles, or street layout!).`,
              '  * Extract and apply the REAL local architectural finishes seen on these street photos onto the buildings, fences, and roofs of IMAGE #2: exact sunlit plaster/render tint (white, cream, pale ochre, warm sand), Cap-Ferret / Arcachon dark or weathered pine timber cladding (bardages bois), blonde Gironde limestone (pierre blonde), painted shutter colors (volets bleus, verts, blancs, bordeaux, bois), local garden walls & wooden fences (clôtures, murets, ganivelles), and local roof tile hues & types (tuiles canal romanes, ardoise, zinc, toits plats).',
              '  * Keep 100% of the building footprints, heights, roof silhouettes, sparse window openings, roads, and tree positions STRICTLY LOCKED pixel-for-pixel to IMAGE #2 at exact 0.25 m/px scale.',
            ]
          : [];

      const megaTilePrecisionNote =
        spanM === 512
          ? 'ULTRA-CRISP 2K MEGA-TILE LOCK (512m x 512m = 2048x2048px = EXACT 0.25 m/px): Because this single 2K frame covers a 2x2 block (512m wide) that will be sliced cleanly into 1024x1024 quadrants, maintain IDENTICAL razor-sharp 1px Franco-Belgian Ligne Claire ink precision, identical sunlit palette, and exact 1:1 pixel alignment across ALL FOUR quadrants from center to outer edges — ZERO softness, ZERO edge vignetting or color drift, ZERO simplified blobs, ZERO seams across the center.'
          : '';

      const prompt =
        mode === 'edit-project'
          ? [
              'Edit ONLY the targeted project area of IMAGE #2 (an existing 1:1 metric 256m x 256m stylized cartographic tile), matching the EXACT Franco-Belgian Ligne Claire micro-pixel art craft of IMAGE #1 and IMAGE #2.',
              'MANDATORY PIXEL-ALIGNMENT LOCK:',
              '- Keep 85-90% of the surrounding buildings, streets, trees, parcels, shadows, camera angle, and tile edges PIXEL-FOR-PIXEL IDENTICAL to IMAGE #2 so a before/after curtain aligns cleanly.',
              '- Integrate the following architectural/landscape project seamlessly at the EXACT SAME 0.25 m/px metric scale (a house is ~40px, a car is ~16px):',
              body.projectPrompt ||
                'Add a contemporary timber civic pavilion, pedestrian stone plaza, and cycling path.',
              '- Full-bleed edge-to-edge tile, zero text, zero labels, zero borders, zero legends.',
            ].join('\n')
          : [
              `Render a strict 1:1 metric stylized cartographic ${spanM === 512 ? '2x2 mega-tile' : 'tile'} (${spanM}m x ${spanM}m at ${targetPx}x${targetPx}px = exact 0.25 m/px, orthographic ${isPlan ? '90-degree top-down plan' : '35.264-degree isometric'}).`,
              ...(megaTilePrecisionNote ? [megaTilePrecisionNote] : []),
              '- IMAGE #1 = STYLE & SCALE BENCHMARK (Bordeaux Ligne Claire micro-pixel craft at 0.25 m/px). Match its EXACT distant aerial scale, luminous sunlit palette, crisp 1px charcoal ink outlines, roof tile texture, paving, and sculpted miniature foliage craft. DO NOT copy IMAGE #1’s dense 18th-century Haussmannian window density onto other buildings!',
              '- IMAGE #2 = AUTHORITATIVE IGN + CADASTRE + OSM 3D LoD2 GEOMETRY & SCALE LOCK. Every building, roof, blind wall, road, path, water body, ocean coastline, beach, dune, parking lot, tree, boat, vehicle, cyclist, pedestrian, and beach parasol in IMAGE #2 is already rendered in exact 3D Lambert-93 coordinates at EXACT 0.25 m/px scale.',
              ...panoramaxRuleBlock,
              'STRICT RULES:',
              `1. ABSOLUTE 0.25 m/px SCALE LOCK & SENSE OF IMMENSITY ON VAST SURFACES: Every tile MUST match the exact miniature high-altitude engraving fineness of IMAGE #1 (just like the vast Garonne river and Place de la Bourse in IMAGE #1, where ultra-fine micro-grain and tiny details convey immensity across wide open areas!). At exact 0.25 m/px (on this ${targetPx}px image covering ${spanM}m): a house is ONLY 35-55px wide, a mature Maritime Pine canopy is ONLY 20-34px wide, a car is 16px long, a person is 4x7px, a 2-lane road is 24px wide. CRITICAL FOR OCEAN, BEACH, DUNE, SALT MARSH, FOREST & SPARSE TILES: NEVER zoom in, NEVER draw chunky thick cartoon lines or oversized foreground trees, and NEVER invent buildings, piers, boardwalks, parking lots, or dirt tracks that are NOT in IMAGE #2!`,
              '2. MASTER-GRADE MICRO-TEXTURED FOLIAGE & SURFACES EVERYWHERE (ZERO SMOOTH PLASTIC BLOBS!): Look closely at IMAGE #1’s finely textured canopies and ground surfaces. EVERY Maritime Pine crown (Pinus pinaster) and deciduous crown MUST be richly textured at 0.25 m/px with fine micro-scale needle tufts, clustered sunlit leaves, dappled micro-shadows, crisp 1px scalloped ink edges, and slender warm reddish pine trunks peeking out along forest tracks/edges — NEVER render smooth, flat, rubbery/plastic olive cushions or featureless green pebbles! EVERY ground surface (meadows, sandy clearings, dunes, salt marshes, gravel tracks, asphalt, terracotta roof ribs) MUST carry fine Ligne Claire micro-grain and subtle stippling at uniform miniature scale across the entire tile.',
              '3. STRICT PURE WATER, OCEAN, BASSIN D’ARCACHON (HIGH TIDE) & HARBOR LOCK (ZERO HALLUCINATED ISLANDS, CLIFFS OR PARKINGS): Where IMAGE #2 shows open Atlantic ocean, high-tide Bassin d’Arcachon water, winding blue tidal creeks (esteys), golden sandy Arès beaches, or a harbor basin, follow IMAGE #2 PIXEL-FOR-PIXEL — NEVER invent cliffs, dry mud canyons, desert dunes, raised sandy islands, dirt roads, lighthouses, or asphalt parking lots! Keep Atlantic bathymetry luminous and smooth with whisper-thin 1px scalloped white surf-foam lace ONLY along the real beach shoreline in IMAGE #2. On the Bassin d’Arcachon (at HIGH TIDE), keep the Bassin water 100% FLAT, calm, luminous turquoise-cerulean right up to the golden sandy beaches of Arès & Saint-Brice and around the flat green olive-sage Prés Salés islets.',
              '4. STRICT LIDAR HD TREE & SALT-MARSH LOCK (ZERO INVENTED TREES OR CLIFFS): Every single tree in IMAGE #2 comes strictly from IGN LiDAR HD canopy heights (MNS - MNT). NEVER invent new trees, bushes, dense woods, or oversized umbrella pines where IMAGE #2 shows calm high-tide Bassin water, flat treeless salt marsh (prés salés), sandy beaches, meadows, dunes, or bare ground! Every tree you draw MUST match the EXACT pixel position and exact small diameter (18-34px) of the 3D trees in IMAGE #2. Keep low estuarine salt marshes & beaches completely FLAT — NEVER turn flat shorelines into 3D canyons, embankments, cliffs, or forests!',
              '5. STRICT GEOREFERENCED 3D LOCK FOR BOATS, VEHICLES, CYCLISTS, PEDESTRIANS & PARASOLS (ZERO INVENTED OR MOVED PROPS!): Every single boat, car, parked vehicle, cyclist, pedestrian, and beach parasol/towel is ALREADY placed in exact 3D Lambert-93 coordinates in IMAGE #2 with its true compass heading, silhouette, color, and cast shadow so all 4 map orientations (SE, SO, NO, NE) stay 100% consistent:',
              '   - Boats (sailboats, Arcachon pinasses, moored launches): Render ONLY the exact boats visible in IMAGE #2 at their EXACT pixel coordinates, EXACT pointed bow/stern compass heading, EXACT sail or cabin type, EXACT hull color, and EXACT wake (or calm moored ripples if stationary). STRICTLY FORBIDDEN to invent, add, delete, or rotate extra boats anywhere on the ocean, Bassin, or harbors!',
              '   - Vehicles (moving & parked cars): Render ONLY the exact cars visible in IMAGE #2 at their EXACT pixel positions on roads and parking lots, preserving their EXACT front-hood/windshield orientation (~16-18px x 7-8px) and EXACT body color. STRICTLY FORBIDDEN to invent extra cars, trucks, or parked vehicles not present in IMAGE #2!',
              '   - Pedestrians, cyclists & beach parasols: Render ONLY the exact miniature walkers (4x7px), cyclists on cycleways, and beach parasols/towels visible in IMAGE #2 at their EXACT pixel positions, headings, and colors. STRICTLY FORBIDDEN to invent extra crowds, extra parasols, or extra beachgoers not present in IMAGE #2!',
              '6. REALISTIC, SOBER FACADE OPENINGS — NEVER OVER-WINDOW BUILDINGS (MORE FAITHFUL THAN IMAGE #1): Strictly respect the sparse window rhythm and blind walls shown in IMAGE #2. Keep gable ends (murs pignons), party walls, garages, sheds, annexes, oyster cabins, warehouses, and commercial/industrial buildings CLEAN AND SOLID (plaster, limestone, or wood cladding with ZERO invented windows). On single-story villas and residential houses, draw ONLY sparse, modest, realistically spaced windows matching IMAGE #2.',
              '7. ZERO GEOMETRIC DRIFT OR URBAN HALLUCINATION: Keep EVERY building footprint, street axis, roundabout, cul-de-sac, path, shoreline contour, sandy beach, tidal creek (estey), harbor basin, pool, parking, and LiDAR tree cluster in its EXACT pixel position and EXACT size from IMAGE #2. NEVER invent curved/oval housing subdivisions, NEVER redesign street layouts, and NEVER add or reposition houses outside the exact Cadastre footprints in IMAGE #2 so adjacent tiles stitch edge-to-edge seamlessly and a before/after curtain aligns 1:1.',
              '8. BRIGHT SUNLIT HIGH-KEY COLORS — UNIFORM ACROSS ALL TILES: Match the exact global palette of IMAGE #1 on every tile regardless of content: bright terracotta roofs (#EA783C), luminous cream sunlit plaster/limestone facades (#FAF0D6), warm sandstone sidewalks (#EFE6D5), clean light-grey asphalt (#889099), luminous sunlit Atlantic & high-tide Bassin turquoise-cerulean water (#489BB5 / #72C2CC), olive-sage flat coastal Prés Salés (#B5C787), pale golden Aquitaine beach sand (#F1E4C2), bright sunlit foliage, soft warm shadows.',
              '9. AUTHENTIC GIRONDE / LANDES TREES — ZERO ALPINE "SAPINS" (CONICAL CHRISTMAS TREES): Keep all conifers as miniature flat-topped Landes Maritime Pines (Pinus pinaster) matching the exact small canopy size in IMAGE #2, distinct from rounded bright-green deciduous trees.',
              `10. ART DIRECTION: ${styleDirective}`,
              '11. Full-bleed edge-to-edge cartographic tile: ZERO text, ZERO labels, ZERO borders, ZERO white margins.',
            ].join('\n');

      parts.push({ text: prompt });

      const config =
        selectedModel === 'gemini-nano-banana-2.1'
          ? {
              imageConfig: {
                aspectRatio: '1:1' as const,
                imageSize: targetSize,
              },
            }
          : {
              imageConfig: {
                aspectRatio: '1:1' as const,
              },
            };

      const payloadKB = Math.round(
        ((styleMaster?.data.length ?? 0) + base64Data.length) * 0.75 / 1024,
      );
      console.log(
        `[Stylize] start model=${selectedModel} size=${targetSize} spanM=${spanM} view=${body.view ?? '?'} images=${parts.length - 1} payload=${payloadKB}KB`,
      );

      // Keep each HTTP request comfortably under Cloud Run / proxy gateway timeouts (~60s)
      // Multi-wave retries and cooldowns are orchestrated cleanly across fresh HTTP requests on the client.
      const TIMEOUT_MS = targetSize === '2K' ? 54_000 : 52_000;
      const MAX_ATTEMPTS = 2;
      const appendStylizeDiag = (entry: Record<string, unknown>) => {
        try {
          const logPath = path.join(CACHE_ROOT, 'stylize-events.jsonl');
          fs.appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
        } catch {
          // Non-fatal diagnostic log
        }
      };
      const isRateLimitError = (err: unknown): boolean => {
        const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
        return (
          msg.includes('429') ||
          msg.includes('resource_exhausted') ||
          msg.includes('rate limit') ||
          msg.includes('quota')
        );
      };
      const isTransientError = (err: unknown): boolean => {
        const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
        return (
          msg.includes('500') ||
          msg.includes('502') ||
          msg.includes('503') ||
          msg.includes('504') ||
          msg.includes('backend error') ||
          msg.includes('internal') ||
          msg.includes('unavailable') ||
          msg.includes('high demand') ||
          msg.includes('overloaded') ||
          msg.includes('deadline') ||
          msg.includes('délai dépassé') ||
          msg.includes('fetch failed') ||
          msg.includes('socket') ||
          msg.includes('etimedout') ||
          msg.includes('econnreset')
        );
      };

      let outputBase64: string | null = null;
      let outputMime = 'image/png';
      let modelTextNote = '';
      let lastErr: unknown = null;

      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const response = await Promise.race([
            ai.models.generateContent({
              model: selectedModel,
              contents: { parts },
              config,
            }),
            new Promise<never>((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error(
                      `Délai dépassé (${Math.round(TIMEOUT_MS / 1000)} s) sur ${selectedModel}.`,
                    ),
                  ),
                TIMEOUT_MS,
              ),
            ),
          ]);

          outputBase64 = null;
          outputMime = 'image/png';
          modelTextNote = '';
          for (const part of response.candidates?.[0]?.content?.parts ?? []) {
            if (part.inlineData?.data) {
              outputBase64 = part.inlineData.data;
              outputMime = part.inlineData.mimeType ?? 'image/png';
              break;
            } else if (part.text) {
              modelTextNote += part.text;
            }
          }
          if (outputBase64) {
            break;
          }
          const finishReason = response.candidates?.[0]?.finishReason ?? 'NO_IMAGE';
          throw new Error(
            `Transient empty image (${finishReason})${modelTextNote ? `: ${modelTextNote.slice(0, 120)}` : ''}`,
          );
        } catch (err) {
          lastErr = err;
          const elapsedMs = Date.now() - startMs;
          const isEmptyCandidate =
            err instanceof Error && err.message.startsWith('Transient empty image');
          if (
            attempt < MAX_ATTEMPTS &&
            elapsedMs < 20_000 &&
            !isRateLimitError(err) &&
            (isTransientError(err) || isEmptyCandidate)
          ) {
            const backoffMs = 2500 + Math.round(Math.random() * 1000);
            console.warn(
              `[Stylize] transient error attempt ${attempt}/${MAX_ATTEMPTS}, retrying in ${backoffMs}ms:`,
              err instanceof Error ? err.message.slice(0, 140) : String(err).slice(0, 140),
            );
            await new Promise((r) => setTimeout(r, backoffMs));
            continue;
          }
          if (isEmptyCandidate) {
            const errText = err instanceof Error ? err.message : String(err);
            console.warn(`[Stylize] no image returned (${Date.now() - startMs}ms):`, errText);
            appendStylizeDiag({
              ok: false,
              status: 502,
              tileId: tileIdForPano,
              view: body.view,
              model: selectedModel,
              durationMs: Date.now() - startMs,
              err: errText.slice(0, 220),
            });
            res.status(502).json({
              error: `Le modèle Gemini n’a retourné aucune image pour cette dalle (${errText.slice(0, 140)}).`,
            });
            return;
          }
          throw err;
        }
      }

      if (!outputBase64) {
        const msg = lastErr instanceof Error ? lastErr.message : 'Aucune image retournée.';
        appendStylizeDiag({
          ok: false,
          status: 502,
          tileId: tileIdForPano,
          view: body.view,
          model: selectedModel,
          durationMs: Date.now() - startMs,
          err: msg.slice(0, 220),
        });
        res.status(502).json({ error: `Le modèle Gemini n’a retourné aucune image : ${msg}` });
        return;
      }

      console.log(`[Stylize] OK model=${selectedModel} in ${Date.now() - startMs}ms`);
      appendStylizeDiag({
        ok: true,
        status: 200,
        tileId: tileIdForPano,
        view: body.view,
        model: selectedModel,
        durationMs: Date.now() - startMs,
      });

      const buf = Buffer.from(outputBase64, 'base64');
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const costUsd = targetSize === '2K' ? 0.0504 : 0.0336;
      const dataUrl = `data:${outputMime};base64,${outputBase64}`;

      let persistedMeta: PublishedTileMeta | undefined;
      if (
        body.autoPersist !== false &&
        Number.isFinite(body.centerE) &&
        Number.isFinite(body.centerN) &&
        body.view
      ) {
        const cE = Math.round(Number(body.centerE));
        const cN = Math.round(Number(body.centerN));
        const tileId = makeTileId(cE, cN);
        const variantId: TileVariantId = mode === 'edit-project' ? 'projet' : 'base';
        const safeKey = `${tileId}_${body.view}_${variantId}`.replace(/[^a-zA-Z0-9_-]/g, '');
        const ext = outputMime.includes('jpeg') ? 'jpg' : 'png';
        const filename = `${safeKey}_${sha256.slice(0, 10)}.${ext}`;
        fs.mkdirSync(TILES_DIR, { recursive: true });
        fs.writeFileSync(path.join(TILES_DIR, filename), buf);

        const wgs = lambert93ToWgs84(cE, cN);
        const now = new Date().toISOString();
        persistedMeta = {
          key: safeKey,
          tileId,
          sectorId: body.sectorId || 'emprise-1-lege',
          centerE: cE,
          centerN: cN,
          centerLon: Number(wgs.lon.toFixed(6)),
          centerLat: Number(wgs.lat.toFixed(6)),
          projectedSpanM: TILE_PROJECTED_SPAN_M,
          overlapStepM:
            typeof body.overlapStepM === 'number' && Number.isFinite(body.overlapStepM)
              ? Math.round(body.overlapStepM)
              : undefined,
          panoramaxUsedCount: panoramaxRefs.length > 0 ? panoramaxRefs.length : undefined,
          view: body.view,
          variantId,
          daProfileId: da.id,
          engine: targetSize === '2K' ? 'gemini-2k' : 'gemini-1k',
          resolutionPx: targetSize === '2K' ? 2048 : 1024,
          sha256,
          costUsd,
          label: body.label,
          projectNotes: mode === 'edit-project' ? body.projectPrompt : undefined,
          generatedAt: now,
          imageUrl: `/api/tiles/file/${filename}`,
        };

        await Promise.all([
          setActiveDaProfileId(da.id),
          upsertTileInDb({
            meta: persistedMeta,
            filename,
            mimeType: outputMime,
            imageBase64: outputBase64,
            userId: req.dbUserId,
          }),
        ]);

        if (cachedCatalog) {
          cachedCatalog.activeDaProfileId = da.id;
          cachedCatalog.tiles[safeKey] = persistedMeta;
          const list = Object.values(cachedCatalog.tiles);
          cachedCatalog.tileCount = list.length;
          cachedCatalog.totalApiCostUsd = Number(
            list.reduce((s, t) => s + (t.costUsd || 0), 0).toFixed(4),
          );
          cachedCatalog.publishedAt = now;
        }
      }

      res.json({
        dataUrl,
        sha256,
        costUsd,
        model: selectedModel,
        imageSize: targetSize,
        durationMs: Date.now() - startMs,
        panoramaxUsedCount: panoramaxRefs.length,
        persistedMeta,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Stylize] ERR (${Date.now() - startMs}ms):`, msg);
      const lower = msg.toLowerCase();
      const is429 =
        lower.includes('429') ||
        lower.includes('resource_exhausted') ||
        lower.includes('rate limit') ||
        lower.includes('quota');
      const isDailyQuota =
        is429 &&
        (lower.includes('per_day') ||
          lower.includes('perday') ||
          lower.includes('requests per day'));
      let retryAfterSec: number | undefined;
      const delaySecMatch = msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i);
      if (delaySecMatch) {
        retryAfterSec = Number(delaySecMatch[1]);
      } else {
        const hmsMatch = msg.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(\d+)?/i);
        if (hmsMatch && (hmsMatch[1] || hmsMatch[2])) {
          retryAfterSec =
            (Number(hmsMatch[1] || 0) * 3600) +
            (Number(hmsMatch[2] || 0) * 60) +
            Number(hmsMatch[3] || 0);
        }
      }
      const status = is429
        ? 429
        : lower.includes('503') ||
            lower.includes('502') ||
            lower.includes('504') ||
            lower.includes('backend error') ||
            lower.includes('internal') ||
            lower.includes('unavailable') ||
            lower.includes('high demand') ||
            lower.includes('overloaded') ||
            lower.includes('délai dépassé')
          ? 503
          : 500;
      try {
        const logPath = path.join(CACHE_ROOT, 'stylize-events.jsonl');
        fs.appendFileSync(
          logPath,
          `${JSON.stringify({
            at: new Date().toISOString(),
            ok: false,
            status,
            isDailyQuota,
            retryAfterSec,
            durationMs: Date.now() - startMs,
            err: msg.slice(0, 260),
          })}\n`,
        );
      } catch {
        // Non-fatal
      }
      let friendlyError = `Erreur lors de la stylisation Gemini (${status}) : ${msg.slice(0, 220)}`;
      if (isDailyQuota) {
        const waitLabel =
          retryAfterSec && retryAfterSec > 60
            ? `Réinitialisation dans ~${Math.floor(retryAfterSec / 3600)}h${String(Math.floor((retryAfterSec % 3600) / 60)).padStart(2, '0')}`
            : 'Réinitialisation à minuit (heure Pacifique · 09h00 Paris)';
        friendlyError = `QUOTA JOURNALIER ATTEINT (1 000 req/jour Tier 1) — ${waitLabel}. Cliquez sur « Reprendre » après la réinitialisation.`;
      }
      res.status(status).json({
        error: friendlyError,
        quotaDailyExceeded: isDailyQuota,
        retryAfterSec,
      });
    }
  });

  // 8b. Durable PostgreSQL + hot local disk cache for pre-fused seamless mosaics
  app.get('/api/mosaic/cache/:fingerprint', async (req, res) => {
    const fp = String(req.params.fingerprint || '');
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(fp)) {
      res.status(400).json({ error: 'Empreinte mosaïque invalide.' });
      return;
    }
    const dir = path.join(MOSAIC_CACHE_DIR, fp);
    const manifestPath = path.join(dir, 'manifest.json');
    let rawManifest: string | null = null;
    if (fs.existsSync(manifestPath)) {
      try {
        rawManifest = fs.readFileSync(manifestPath, 'utf-8');
      } catch {
        rawManifest = null;
      }
    }
    if (!rawManifest) {
      try {
        rawManifest = await getMosaicManifestFromDb(fp);
        if (rawManifest) {
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(manifestPath, rawManifest, 'utf-8');
        }
      } catch {
        rawManifest = null;
      }
    }
    if (!rawManifest) {
      res.json({ hit: false });
      return;
    }

    try {
      const manifest = JSON.parse(rawManifest) as {
        hasAnyOverlap: boolean;
        maxOverlapM: number;
        totalTilesBlended: number;
        durationMs: number;
        clusters: Array<{
          id: string;
          fileName: string;
          leftM: number;
          topM: number;
          widthM: number;
          heightM: number;
          pixelWidth: number;
          pixelHeight: number;
          tileCount: number;
          hasOverlap: boolean;
          overlapM: number;
          modeLabel: string;
        }>;
      };
      if (!Array.isArray(manifest.clusters) || manifest.clusters.length === 0) {
        res.json({ hit: false });
        return;
      }
      res.json({
        hit: true,
        result: {
          hasAnyOverlap: manifest.hasAnyOverlap,
          maxOverlapM: manifest.maxOverlapM,
          totalTilesBlended: manifest.totalTilesBlended,
          durationMs: 0,
          cached: true,
          clusters: manifest.clusters.map((c) => ({
            id: c.id,
            dataUrl: `/api/mosaic/cache/${fp}/${c.fileName}`,
            leftM: c.leftM,
            topM: c.topM,
            widthM: c.widthM,
            heightM: c.heightM,
            pixelWidth: c.pixelWidth,
            pixelHeight: c.pixelHeight,
            tileCount: c.tileCount,
            hasOverlap: c.hasOverlap,
            overlapM: c.overlapM,
            modeLabel: c.modeLabel,
          })),
        },
      });
    } catch {
      res.json({ hit: false });
    }
  });

  app.get('/api/mosaic/cache/:fingerprint/:fileName', async (req, res) => {
    const fp = String(req.params.fingerprint || '');
    const fileName = String(req.params.fileName || '');
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(fp) || !/^[a-zA-Z0-9_.-]+\.(webp|png|jpg)$/.test(fileName)) {
      res.status(400).end();
      return;
    }
    const dir = path.join(MOSAIC_CACHE_DIR, fp);
    const filePath = path.join(dir, fileName);
    if (fs.existsSync(filePath)) {
      res.setHeader(
        'Content-Type',
        fileName.endsWith('.png') ? 'image/png' : fileName.endsWith('.jpg') ? 'image/jpeg' : 'image/webp',
      );
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.sendFile(filePath);
      return;
    }
    try {
      const fromDb = await getMosaicClusterFileFromDb(fp, fileName);
      if (!fromDb) {
        res.status(404).end();
        return;
      }
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, fromDb.buffer);
      } catch {
        // Non-fatal
      }
      res.setHeader('Content-Type', fromDb.mimeType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.send(fromDb.buffer);
    } catch {
      res.status(500).end();
    }
  });

  app.post('/api/mosaic/cache/:fingerprint', requireAuth, async (req: AuthRequest, res) => {
    const fp = String(req.params.fingerprint || '');
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(fp)) {
      res.status(400).json({ error: 'Empreinte mosaïque invalide.' });
      return;
    }
    try {
      const body = req.body as {
        view?: string;
        hasAnyOverlap?: boolean;
        maxOverlapM?: number;
        totalTilesBlended?: number;
        durationMs?: number;
        clusters?: Array<{
          id: string;
          dataUrl: string;
          leftM: number;
          topM: number;
          widthM: number;
          heightM: number;
          pixelWidth: number;
          pixelHeight: number;
          tileCount: number;
          hasOverlap: boolean;
          overlapM: number;
          modeLabel: string;
        }>;
      };
      if (!Array.isArray(body.clusters) || body.clusters.length === 0) {
        res.status(400).json({ error: 'Clusters manquants.' });
        return;
      }
      const dir = path.join(MOSAIC_CACHE_DIR, fp);
      fs.mkdirSync(dir, { recursive: true });

      const savedClusters = [];
      const dbFiles: Array<{ fileName: string; mimeType: string; imageBase64: string }> = [];
      for (let i = 0; i < body.clusters.length; i++) {
        const c = body.clusters[i];
        if (typeof c.dataUrl !== 'string' || !c.dataUrl.startsWith('data:image/')) continue;
        const commaIdx = c.dataUrl.indexOf(',');
        if (commaIdx < 0) continue;
        const header = c.dataUrl.slice(0, commaIdx);
        const isPng = header.includes('image/png');
        const ext = isPng ? 'png' : 'webp';
        const mimeType = isPng ? 'image/png' : 'image/webp';
        const fileName = `cluster_${i}.${ext}`;
        const base64 = c.dataUrl.slice(commaIdx + 1);
        const buf = Buffer.from(base64, 'base64');
        fs.writeFileSync(path.join(dir, fileName), buf);
        dbFiles.push({ fileName, mimeType, imageBase64: base64 });
        savedClusters.push({
          id: c.id,
          fileName,
          leftM: c.leftM,
          topM: c.topM,
          widthM: c.widthM,
          heightM: c.heightM,
          pixelWidth: c.pixelWidth,
          pixelHeight: c.pixelHeight,
          tileCount: c.tileCount,
          hasOverlap: c.hasOverlap,
          overlapM: c.overlapM,
          modeLabel: c.modeLabel,
        });
      }

      const manifestJson = JSON.stringify({
        savedAt: new Date().toISOString(),
        view: body.view || 'SE',
        hasAnyOverlap: Boolean(body.hasAnyOverlap),
        maxOverlapM: Number(body.maxOverlapM) || 0,
        totalTilesBlended: Number(body.totalTilesBlended) || 0,
        durationMs: Number(body.durationMs) || 0,
        clusters: savedClusters,
      });

      fs.writeFileSync(path.join(dir, 'manifest.json'), manifestJson, 'utf-8');
      await saveMosaicToDb({
        fingerprint: fp,
        view: body.view || 'SE',
        manifestJson,
        files: dbFiles,
      });

      res.json({ ok: true, savedClusters: savedClusters.length });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur cache mosaïque.' });
    }
  });

  // 8c. Fast lookup of cached IGN tiles where a Port/Marina/Bassin was previously misclassified as parking (Port d'Arès bug)
  app.get('/api/studio/port-tiles', (_req, res) => {
    try {
      const portTileIds: string[] = [];
      if (fs.existsSync(IGN_CACHE_DIR)) {
        const files = fs.readdirSync(IGN_CACHE_DIR).filter((f) => f.startsWith('bundle_v7_') && f.endsWith('.json'));
        for (const f of files) {
          try {
            const raw = fs.readFileSync(path.join(IGN_CACHE_DIR, f), 'utf-8');
            if (!/"kind"\s*:\s*"parking"/.test(raw)) continue;
            const parsed = JSON.parse(raw) as {
              tileId?: string;
              surfaces?: Array<{ kind?: string; subType?: string }>;
            };
            const hasMisclassifiedPort = (parsed.surfaces ?? []).some(
              (s) => s.kind === 'parking' && /port|cale|quai|marina|bassin/i.test(s.subType || ''),
            );
            if (hasMisclassifiedPort && parsed.tileId) {
              portTileIds.push(parsed.tileId);
            }
          } catch {
            // Skip malformed bundle
          }
        }
      }
      res.json({ portTileIds });
    } catch {
      res.json({ portTileIds: [] });
    }
  });

  // 9. Reset published catalog in PostgreSQL
  app.post('/api/studio/reset-catalog', requireAuth, async (_req: AuthRequest, res) => {
    try {
      await clearAllTilesInDb();
      const empty: TileCatalogResponse = {
        activeDaProfileId: 'ligne-claire-gironde-master',
        publishedAt: null,
        tileCount: 0,
        totalApiCostUsd: 0,
        tiles: {},
      };
      writeCatalog(empty);
      res.json(empty);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur réinitialisation.' });
    }
  });

  // 10. Standalone GitHub / Static-Host Portable TAR Export (streams catalog.json + tiles/* + mosaics/* directly from PostgreSQL)
  app.get('/api/studio/export-archive', requireAuth, async (_req: AuthRequest, res) => {
    try {
      const catalog = await listCatalogFromDb();
      const dateStr = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'application/x-tar');
      res.setHeader('Content-Disposition', `attachment; filename="carto-dalles-export-${dateStr}.tar"`);

      // Portable catalog with clean relative paths (tiles/<filename>) — zero backend lock-in!
      const portableTiles: Record<string, PublishedTileMeta> = {};
      const tileList = Object.values(catalog.tiles);
      for (const t of tileList) {
        const fname = t.imageUrl.split('/').pop() || `${t.key}.jpg`;
        portableTiles[t.key] = {
          ...t,
          imageUrl: `tiles/${fname}`,
        };
      }
      const portableCatalog = {
        format: 'carto-iso-portable-v1',
        exportedAt: new Date().toISOString(),
        projection: 'EPSG:2154',
        scaleMetersPerPixel: 0.25,
        projectedSpanM: TILE_PROJECTED_SPAN_M,
        activeDaProfileId: catalog.activeDaProfileId,
        tileCount: tileList.length,
        totalApiCostUsd: catalog.totalApiCostUsd,
        tiles: portableTiles,
      };

      const readme = [
        '# Export Portable — Cartographie Isométrique 1:1 (EPSG:2154)',
        '',
        'Cette archive est 100 % autonome (indépendante de Cloud SQL / Firebase / AI Studio).',
        '',
        '## Contenu',
        '- `catalog.json` : index géoréférencé Lambert-93 de toutes les dalles (vues SE, NO, NE, SO, PLAN).',
        '- `tiles/` : images 1024×1024 natives (0,25 m/px) prêtes pour hébergement statique (GitHub Pages, Cloudflare R2, S3, CDN).',
        '- `mosaics/` : mosaïques pré-fusionnées et homogénéisées par orientation.',
        '',
        '## Déploiement sur un dépôt GitHub indépendant',
        '1. Décompressez cette archive dans `public/carto/` de votre application indépendante (ou sur un bucket R2/S3).',
        '2. Chargez `catalog.json` puis affichez les images relatives `tiles/<fichier>` et `mosaics/<empreinte>/`.',
        '3. Vous pouvez aussi réimporter ce fichier `.tar` à tout moment dans l’Atelier via « Restaurer .tar ».',
      ].join('\n');

      await writeTarEntry(res, 'README.md', Buffer.from(readme, 'utf8'));
      await writeTarEntry(
        res,
        'catalog.json',
        Buffer.from(JSON.stringify(portableCatalog, null, 2), 'utf8'),
      );

      // Stream tiles one by one from PostgreSQL so even 3,500+ tiles use minimal RAM
      for (const t of tileList) {
        const img = await getTileImageByKey(t.key);
        if (!img) continue;
        await writeTarEntry(res, `tiles/${img.filename}`, img.buffer);
      }

      // Include cached fused mosaics as well
      const mosaics = await listAllMosaicsFromDb();
      for (const m of mosaics) {
        await writeTarEntry(
          res,
          `mosaics/${m.fingerprint}/manifest.json`,
          Buffer.from(m.manifestJson, 'utf8'),
        );
        const files = await listMosaicFilesForFingerprint(m.fingerprint);
        for (const f of files) {
          await writeTarEntry(
            res,
            `mosaics/${m.fingerprint}/${f.fileName}`,
            Buffer.from(f.imageBase64, 'base64'),
          );
        }
      }

      await finishTarStream(res);
    } catch (err) {
      console.error('[ExportArchive] Error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Erreur lors de la création de l’archive portable.' });
      } else {
        res.end();
      }
    }
  });

  // 10b. Standalone Static Public Viewer Export (.zip — zero AI Studio / backend dependency)
  app.get('/api/viewer/export-standalone', async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);
    try {
      const rawMode = String(req.query.mode || 'drive-pack');
      const mode: StandaloneExportMode =
        rawMode === 'full-webp' || rawMode === 'shell-only' ? rawMode : 'drive-pack';
      await streamStandaloneViewerZip(res, mode);
    } catch (err) {
      console.error('[StandaloneViewerExport] Error:', err);
      if (!res.headersSent) {
        res.status(500).json({
          error:
            err instanceof Error
              ? err.message
              : 'Erreur lors de la génération de la visionneuse autonome.',
        });
      } else {
        res.end();
      }
    }
  });

  // 11. Restore a portable TAR backup directly into Cloud SQL PostgreSQL
  app.post(
    '/api/studio/import-archive',
    requireAuth,
    express.raw({ type: '*/*', limit: '500mb' }),
    async (req: AuthRequest, res) => {
      try {
        const rawBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        if (rawBuf.length < 512) {
          res.status(400).json({ error: 'Archive .tar vide ou invalide.' });
          return;
        }
        const entries = parseTarBuffer(rawBuf);
        const catalogEntry = entries.find((e) => e.name === 'catalog.json');
        const fileMap = new Map<string, Buffer>();
        for (const e of entries) {
          fileMap.set(e.name, e.content);
        }

        let importedCount = 0;
        fs.mkdirSync(TILES_DIR, { recursive: true });

        if (catalogEntry) {
          const parsedCatalog = JSON.parse(catalogEntry.content.toString('utf8')) as {
            activeDaProfileId?: string;
            tiles?: Record<string, PublishedTileMeta>;
          };
          if (parsedCatalog.activeDaProfileId) {
            await setActiveDaProfileId(parsedCatalog.activeDaProfileId);
          }

          for (const meta of Object.values(parsedCatalog.tiles ?? {})) {
            const fname = meta.imageUrl.split('/').pop();
            if (!fname) continue;
            const imgBuf = fileMap.get(`tiles/${fname}`) ?? fileMap.get(fname);
            if (!imgBuf || imgBuf.length === 0) continue;

            const mimeType = fname.endsWith('.png') ? 'image/png' : 'image/jpeg';
            fs.writeFileSync(path.join(TILES_DIR, fname), imgBuf);
            await upsertTileInDb({
              meta: {
                ...meta,
                imageUrl: `/api/tiles/file/${fname}`,
              },
              filename: fname,
              mimeType,
              imageBase64: imgBuf.toString('base64'),
              userId: req.dbUserId,
            });
            importedCount++;
          }
        } else {
          // Raw recovery mode: reconstruct full Lambert-93 metadata directly from tile filenames
          // Pattern: E372224_N6418816_SE_base_a1b2c3d4e5.jpg (or .png)
          const now = new Date().toISOString();
          const tileFileRe =
            /^(E(\d+)_N(\d+))_(SE|NE|SO|NO|PLAN)_(base|project)_([a-fA-F0-9]{6,16})\.(jpg|png)$/;
          for (const entry of entries) {
            const fname = entry.name.split('/').pop() || '';
            const m = tileFileRe.exec(fname);
            if (!m || entry.content.length < 4000) continue;
            const [, tileId, eStr, nStr, viewStr, variantStr, , ext] = m;
            const centerE = Number(eStr);
            const centerN = Number(nStr);
            if (!Number.isFinite(centerE) || !Number.isFinite(centerN)) continue;
            const view = viewStr as MapOrientation;
            const variantId = variantStr as TileVariantId;
            const safeKey = `${tileId}_${view}_${variantId}`;
            const sha256 = crypto.createHash('sha256').update(entry.content).digest('hex');
            const mimeType = ext === 'png' ? 'image/png' : 'image/jpeg';
            const wgs = lambert93ToWgs84(centerE, centerN);

            fs.writeFileSync(path.join(TILES_DIR, fname), entry.content);
            const meta: PublishedTileMeta = {
              key: safeKey,
              tileId,
              sectorId: 'emprise-1-lege',
              centerE,
              centerN,
              centerLon: Number(wgs.lon.toFixed(6)),
              centerLat: Number(wgs.lat.toFixed(6)),
              projectedSpanM: TILE_PROJECTED_SPAN_M,
              overlapStepM: 208,
              view,
              variantId,
              daProfileId: 'ligne-claire-gironde-master',
              engine: 'gemini-1k',
              resolutionPx: 1024,
              sha256,
              costUsd: 0.0336,
              label: `Dalle ${centerE} / ${centerN}`,
              generatedAt: now,
              imageUrl: `/api/tiles/file/${fname}`,
            };
            await upsertTileInDb({
              meta,
              filename: fname,
              mimeType,
              imageBase64: entry.content.toString('base64'),
              userId: req.dbUserId,
            });
            importedCount++;
          }
          if (importedCount === 0) {
            res.status(400).json({
              error:
                'Aucune dalle reconnue dans cette archive (attendu : catalog.json ou fichiers E..._SE_base_....jpg/.png).',
            });
            return;
          }
        }

        const freshCatalog = await listCatalogFromDb();
        writeCatalog(freshCatalog);
        res.json({ importedCount, catalog: freshCatalog });
      } catch (err) {
        console.error('[ImportArchive] Error:', err);
        res.status(500).json({
          error: err instanceof Error ? err.message : 'Erreur lors de la restauration de l’archive.',
        });
      }
    },
  );

  // ============================================================================
  // 12. Autonomous Background Queue (Piste 1: Server Runner + Piste 2: Colab Pro)
  // ============================================================================
  const bgRunner = createAutonomousBgRunner({
    getGeminiClient,
    getStyleMasterInline,
    fetchPanoramaxRefImages,
    tilesDir: TILES_DIR,
    cacheRoot: CACHE_ROOT,
    onTilePublished: (meta, daProfileId) => {
      if (cachedCatalog) {
        cachedCatalog.activeDaProfileId = daProfileId;
        cachedCatalog.tiles[meta.key] = meta;
        const list = Object.values(cachedCatalog.tiles);
        cachedCatalog.tileCount = list.length;
        cachedCatalog.totalApiCostUsd = Number(
          list.reduce((s, t) => s + (t.costUsd || 0), 0).toFixed(4),
        );
        cachedCatalog.publishedAt = meta.generatedAt;
      }
    },
  });

  // Scoped Colab Pro Worker Token middleware (strictly X-Worker-Token header, sha256 + timingSafeEqual)
  const requireWorkerAuth = async (
    req: AuthRequest,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const rawToken = req.header('x-worker-token')?.trim() ?? '';
    if (!rawToken) {
      res.status(401).json({ error: 'Jeton Worker manquant (en-tête X-Worker-Token requis).' });
      return;
    }
    try {
      const verified = await verifyWorkerToken(rawToken);
      if (!verified) {
        res.status(401).json({ error: 'Jeton Worker invalide ou révoqué.' });
        return;
      }
      req.dbUserId = verified.userId;
      next();
    } catch (err) {
      console.error('[WorkerAuth] Error:', err);
      res.status(500).json({ error: 'Erreur de vérification du jeton Worker.' });
    }
  };

  const VALID_VIEWS = new Set<MapOrientation>(['SE', 'SO', 'NO', 'NE', 'PLAN']);

  const validateIncomingJobItems = (rawItems: unknown) => {
    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 24) {
      return { error: 'Le lot d’éléments doit contenir entre 1 et 24 blocs par envoi.' as const };
    }
    const clean: Array<{
      orderIndex: number;
      blockKey: string;
      view: MapOrientation;
      mode: '2k' | '1k' | 'water-only';
      payload: BgJobItemPayload;
    }> = [];

    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') return { error: 'Élément invalide.' as const };
      const r = raw as Record<string, unknown>;
      const orderIndex = Number(r.orderIndex);
      const blockKey = typeof r.blockKey === 'string' ? r.blockKey.slice(0, 120) : '';
      const view = r.view as MapOrientation;
      const mode =
        r.mode === '1k' ? '1k' : r.mode === 'water-only' ? 'water-only' : '2k';
      if (!Number.isInteger(orderIndex) || orderIndex < 0 || !blockKey || !VALID_VIEWS.has(view)) {
        return { error: 'Métadonnées de bloc invalides.' as const };
      }
      const p = r.payload as Record<string, unknown> | undefined;
      if (!p || !Number.isFinite(Number(p.blockCenterE)) || !Number.isFinite(Number(p.blockCenterN))) {
        return { error: 'Coordonnées du bloc invalides.' as const };
      }
      const quadsRaw = Array.isArray(p.quadrants) ? p.quadrants : [];
      if (quadsRaw.length === 0 || quadsRaw.length > 4) {
        return { error: 'Nombre de quadrants invalide (1 à 4).' as const };
      }
      const megaB64 =
        typeof p.megaBaseJpegB64 === 'string' && p.megaBaseJpegB64.length <= 4_500_000
          ? p.megaBaseJpegB64.replace(/^data:image\/[a-z]+;base64,/, '')
          : undefined;
      const quadrants = quadsRaw.map((qRaw) => {
        const q = qRaw as Record<string, unknown>;
        const b64 =
          typeof q.baseJpegB64 === 'string'
            ? q.baseJpegB64.replace(/^data:image\/[a-z]+;base64,/, '')
            : '';
        if (!b64 || b64.length > 2_500_000) {
          throw new Error('Image de base quadrant manquante ou trop volumineuse.');
        }
        return {
          tileId: String(q.tileId || '').slice(0, 40),
          centerE: Math.round(Number(q.centerE)),
          centerN: Math.round(Number(q.centerN)),
          gridX: (Number(q.gridX) === 1 ? 1 : 0) as 0 | 1,
          gridY: (Number(q.gridY) === 1 ? 1 : 0) as 0 | 1,
          slot: (['NO', 'NE', 'SO', 'SE'].includes(String(q.slot))
            ? String(q.slot)
            : 'NO') as 'NO' | 'NE' | 'SO' | 'SE',
          baseJpegB64: b64,
          isPureWater: Boolean(q.isPureWater),
          panoramaxUrls: Array.isArray(q.panoramaxUrls)
            ? q.panoramaxUrls
                .filter((u): u is string => typeof u === 'string' && isTrustedPanoramaxUrl(u))
                .slice(0, 6)
            : [],
        };
      });

      clean.push({
        orderIndex,
        blockKey,
        view,
        mode,
        payload: {
          blockCenterE: Math.round(Number(p.blockCenterE)),
          blockCenterN: Math.round(Number(p.blockCenterN)),
          megaBaseJpegB64: megaB64,
          quadrants,
        },
      });
    }
    return { items: clean };
  };

  // List authenticated user's background jobs
  app.get('/api/bg-jobs', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.dbUserId) {
        res.status(401).json({ error: 'Utilisateur non résolu.' });
        return;
      }
      const jobs = await listBgJobsForUser(req.dbUserId, 20);
      res.json({ jobs, serverLoopRunning: bgRunner.isServerLoopRunning() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur lecture file.' });
    }
  });

  // Create a new background job (Piste 1: prerendered | Piste 2: zone-colab)
  app.post('/api/bg-jobs', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.dbUserId) {
        res.status(401).json({ error: 'Utilisateur non résolu.' });
        return;
      }
      const b = req.body as Record<string, unknown>;
      const mode = b.mode === 'zone-colab' ? 'zone-colab' : 'prerendered';
      const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : 'Lot de dalles';
      const planJson =
        mode === 'zone-colab' && typeof b.planJson === 'string' && b.planJson.length <= 2_500_000
          ? b.planJson
          : undefined;
      if (mode === 'zone-colab' && !planJson) {
        res.status(400).json({ error: 'Plan de zone requis pour le mode Worker Colab.' });
        return;
      }

      const job = await createBgJob({
        userId: req.dbUserId,
        name,
        mode,
        sectorId: typeof b.sectorId === 'string' ? b.sectorId.slice(0, 64) : 'emprise-1-lege',
        daProfileId:
          typeof b.daProfileId === 'string'
            ? b.daProfileId.slice(0, 80)
            : 'ligne-claire-gironde-master',
        model:
          b.model === 'gemini-3.1-flash-lite-image'
            ? 'gemini-3.1-flash-lite-image'
            : 'gemini-nano-banana-2.1',
        overlapStepM: Number(b.overlapStepM) === 256 ? 256 : 208,
        usePanoramaxMaterials: b.usePanoramaxMaterials !== false,
        customPromptDirective:
          typeof b.customPromptDirective === 'string' ? b.customPromptDirective : undefined,
        overwriteExisting: Boolean(b.overwriteExisting),
        planJson,
        totalItems: Number.isInteger(Number(b.totalItems)) ? Math.max(0, Number(b.totalItems)) : 0,
      });
      res.json({ job });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur création lot.' });
    }
  });

  // Upload pre-rendered 3D base blocks into an owned background job (Piste 1)
  app.post('/api/bg-jobs/:jobId/items', requireAuth, async (req: AuthRequest, res) => {
    try {
      const job = await getBgJobById(String(req.params.jobId || ''));
      if (!job || job.userId !== req.dbUserId) {
        res.status(404).json({ error: 'Lot introuvable.' });
        return;
      }
      const parsed = validateIncomingJobItems((req.body as { items?: unknown }).items);
      if ('error' in parsed) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      await insertBgJobItems(job.id, parsed.items);
      const summary = await refreshBgJobCounters(job.id);
      res.json({ inserted: parsed.items.length, job: summary });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur dépôt blocs.' });
    }
  });

  // Start / Resume / Pause / Cancel / Retry-Failed / Delete owned job
  app.post('/api/bg-jobs/:jobId/action', requireAuth, async (req: AuthRequest, res) => {
    try {
      const job = await getBgJobById(String(req.params.jobId || ''));
      if (!job || job.userId !== req.dbUserId) {
        res.status(404).json({ error: 'Lot introuvable.' });
        return;
      }
      const action = String((req.body as { action?: unknown }).action || '');
      let updated = null;
      if (action === 'start' || action === 'resume') {
        const nextSt =
          job.mode === 'zone-colab' && job.renderedItems < job.totalItems
            ? 'needs_render'
            : 'queued';
        updated = await updateBgJobStatus(job.id, nextSt, null);
        if (nextSt === 'queued') bgRunner.kickServerLoop();
      } else if (action === 'pause') {
        updated = await updateBgJobStatus(job.id, 'paused');
      } else if (action === 'cancel') {
        updated = await updateBgJobStatus(job.id, 'cancelled');
      } else if (action === 'retry_failed') {
        await requeueFailedItemsForJob(job.id);
        updated = await refreshBgJobCounters(job.id);
        bgRunner.kickServerLoop();
      } else {
        res.status(400).json({ error: 'Action invalide.' });
        return;
      }
      res.json({ job: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur action lot.' });
    }
  });

  app.delete('/api/bg-jobs/:jobId', requireAuth, async (req: AuthRequest, res) => {
    try {
      const job = await getBgJobById(String(req.params.jobId || ''));
      if (!job || job.userId !== req.dbUserId) {
        res.status(404).json({ error: 'Lot introuvable.' });
        return;
      }
      await deleteBgJob(job.id);
      res.json({ deleted: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur suppression lot.' });
    }
  });

  // Colab Pro Worker Token Management (signed-in user only)
  app.get('/api/bg-worker/token/status', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.dbUserId) {
        res.status(401).json({ error: 'Utilisateur non résolu.' });
        return;
      }
      const status = await getWorkerTokenStatus(req.dbUserId);
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur statut jeton.' });
    }
  });

  app.post('/api/bg-worker/token', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.dbUserId) {
        res.status(401).json({ error: 'Utilisateur non résolu.' });
        return;
      }
      const created = await createOrRotateWorkerToken(req.dbUserId);
      res.json(created);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur création jeton.' });
    }
  });

  app.delete('/api/bg-worker/token', requireAuth, async (req: AuthRequest, res) => {
    try {
      if (!req.dbUserId) {
        res.status(401).json({ error: 'Utilisateur non résolu.' });
        return;
      }
      await revokeWorkerToken(req.dbUserId);
      res.json({ revoked: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur révocation jeton.' });
    }
  });

  // Download ready-to-run Colab Pro notebook (never embeds any secret token!)
  app.get('/api/bg-worker/colab-notebook', requireAuth, (req: AuthRequest, res) => {
    const rawProto = (req.header('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
    const proto = rawProto === 'http' ? 'http' : 'https';
    const rawHost = (req.header('x-forwarded-host') || req.get('host') || 'localhost:3000')
      .split(',')[0]
      .trim();
    const safeHost = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : 'localhost:3000';
    let appOrigin = `${proto}://${safeHost}`;

    const requestedOrigin = typeof req.query.origin === 'string' ? req.query.origin.trim() : '';
    if (requestedOrigin) {
      try {
        const parsed = new URL(requestedOrigin);
        if (
          (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
          !parsed.username &&
          !parsed.password &&
          /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(parsed.host)
        ) {
          appOrigin = parsed.origin;
        }
      } catch {
        // Ignore malformed custom origin and fall back to request host
      }
    }

    const notebookJson = buildColabProWorkerNotebook(appOrigin);
    res.setHeader('Content-Type', 'application/x-ipynb+json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="Atelier_Carto_Iso3D_Worker_ColabPro.ipynb"',
    );
    res.send(notebookJson);
  });

  // Colab Pro Worker Runtime Endpoints (authenticated via X-Worker-Token)
  app.get('/api/bg-worker/status', requireWorkerAuth, async (req: AuthRequest, res) => {
    try {
      const userId = req.dbUserId!;
      await recordWorkerHeartbeatForUser(userId);
      const jobs = await listBgJobsForUser(userId, 15);
      const needsRender = jobs.find((j) => j.status === 'needs_render');
      const hasPendingWork = jobs.some(
        (j) =>
          (j.status === 'queued' || j.status === 'running') &&
          j.completedItems + j.failedItems < j.renderedItems,
      );
      res.json({
        ok: true,
        nextRenderJobId: needsRender?.id ?? null,
        hasPendingWork,
        jobs,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur statut worker.' });
    }
  });

  app.post('/api/bg-worker/tick', requireWorkerAuth, async (req: AuthRequest, res) => {
    try {
      const userId = req.dbUserId!;
      await recordWorkerHeartbeatForUser(userId);
      const result = await bgRunner.tickOnce(userId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur tick worker.' });
    }
  });

  app.get('/api/bg-worker/next-render', requireWorkerAuth, async (req: AuthRequest, res) => {
    try {
      const userId = req.dbUserId!;
      await recordWorkerHeartbeatForUser(userId);
      const next = await getNextJobNeedingRender(userId);
      res.json({ next });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur lecture rendu.' });
    }
  });

  app.post('/api/bg-worker/jobs/:jobId/items', requireWorkerAuth, async (req: AuthRequest, res) => {
    try {
      const userId = req.dbUserId!;
      const job = await getBgJobById(String(req.params.jobId || ''));
      if (!job || job.userId !== userId) {
        res.status(404).json({ error: 'Lot introuvable.' });
        return;
      }
      await recordWorkerHeartbeatForUser(userId);
      const parsed = validateIncomingJobItems((req.body as { items?: unknown }).items);
      if ('error' in parsed) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      await insertBgJobItems(job.id, parsed.items);
      const summary = await refreshBgJobCounters(job.id);
      res.json({ inserted: parsed.items.length, job: summary });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur dépôt worker.' });
    }
  });

  app.post('/api/bg-worker/jobs/:jobId/rendered', requireWorkerAuth, async (req: AuthRequest, res) => {
    try {
      const userId = req.dbUserId!;
      const job = await getBgJobById(String(req.params.jobId || ''));
      if (!job || job.userId !== userId) {
        res.status(404).json({ error: 'Lot introuvable.' });
        return;
      }
      const updated = await updateBgJobStatus(job.id, 'queued', null);
      bgRunner.kickServerLoop();
      res.json({ job: updated });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Erreur finalisation 3D.' });
    }
  });

  // Auto-resume any queued/running background jobs shortly after server boot (Piste 1 resilience)
  setTimeout(() => {
    bgRunner.kickServerLoop();
  }, 3500);

  // Mount Vite middleware in development or serve built dist/ in production
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        watch:
          process.env.DISABLE_HMR === 'true'
            ? null
            : {
                ignored: ['**/.tile-cache/**'],
              },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Atelier Carto ISO 1:1] Server listening on http://localhost:${PORT}`);
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled rejection:', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught exception:', err);
});

startServer();
