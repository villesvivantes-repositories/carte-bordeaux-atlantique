import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createCanvas, loadImage, type Canvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import type { MapOrientation } from '../src/shared/types';
import {
  decodeIgnDsmPack,
  decodeShomBathyPack,
  setWorkCanvasFactory,
  synthesizeIgnVectorMultipass,
  type AnyCanvas,
  type AnyOrthoImage,
  type DecodedBathyPack,
  type DecodedDsmPack,
  type VectorLayerPackClient,
} from '../src/lab3d/ignMultipassSynthesizer';
import {
  buildPrebakedSynthRelPaths,
  EMPTY_VECTOR_PACK,
  GIRONDE_BOUNDS,
  OVERVIEW_SPAN_M,
  REGIONAL_SPAN_M,
  CANONICAL_HD_SPAN_M,
  SYNTH_CDN_VERSION,
} from '../src/lab3d/tileDataSource';
import {
  getIgnHydroWaterPack,
  getIgnLidarDsmPack,
  getIgnLidarOrthoBuffer,
  getIgnLidarVectorLayersPack,
} from '../src/server/lidarLabService';
import { getShomLitto3dBathyPack, isInArcachonBathyZone } from '../src/server/shomBathyService';

// Wire @napi-rs/canvas (native Skia) into the exact browser multipass synthesizer!
setWorkCanvasFactory((w, h) => createCanvas(w, h) as unknown as AnyCanvas);

const ALL_ORIENTATIONS: readonly MapOrientation[] = ['SE', 'NE', 'SO', 'NO', 'PLAN'];
const GLOBAL_MIN_MNT = 0;
const GLOBAL_MAX_ELEV_SPAN = 128;

interface BunnyConfig {
  host: string;
  zone: string;
  accessKey: string;
  cdnBase: string;
}

interface BakeJob {
  lod: 0 | 1 | 2;
  spanM: number;
  tileScale: number;
  px: number;
  centerE: number;
  centerN: number;
  ix: number;
  iy: number;
}

interface CliOptions {
  outDir: string;
  lods: Array<0 | 1 | 2>;
  orientations: MapOrientation[];
  shardIndex: number;
  shardCount: number;
  rowStart: number | null;
  rowEnd: number | null;
  colStart: number | null;
  colEnd: number | null;
  concurrency: number;
  upload: boolean;
  uploadRaw: boolean;
  skipDeepOcean: boolean;
  existingRawOnly: boolean;
  force: boolean;
  limit: number | null;
}

function parseCliArgs(argv: string[]): CliOptions {
  const args = new Set(argv);
  const getVal = (prefix: string): string | undefined => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };

  if (args.has('--help') || args.has('-h')) {
    console.log(`
Pré-générateur de dalles multipasses Bunny.net (Point 2 — affichage instantané ~50 ms)

Usage:
  npm run bake:bunny -- [options]

Options:
  --lods=0,1           Niveaux à pré-générer : 0 (16 km, 30 dalles), 1 (4 km, 480 dalles), 2 (512 m HD, toute la Gironde)
  --orientations=SE,NE,SO,NO,PLAN  Orientations à calculer (défaut: les 5)
  --shard=1/10         Découpe le travail en tranches parallèles (ex: 1/10 à 10/10)
  --row-start=0        Borne ligne Nord-Sud de début (pour découper LOD 2 par bandes)
  --row-end=47         Borne ligne Nord-Sud de fin (inclus)
  --concurrency=4      Parallélisme des dalles (1..8, défaut: 4)
  --upload             Téléverse les dalles synthétisées vers Bunny Storage (requiert BUNNY_STORAGE_ZONE & BUNNY_ACCESS_KEY)
  --upload-raw         Téléverse aussi les données brutes IGN/SHOM manquantes (pour que 3D Libre marche partout)
  --no-skip-ocean      Ne saute pas les dalles 100 % haute mer Atlantique en LOD 2
  --existing-raw-only  Ne pré-génère en LOD 2 que les dalles dont les données brutes existent déjà sur Bunny
  --force              Recalcule même les dalles déjà présentes sur Bunny Storage
  --limit=5            Limite au N premières dalles (pratique pour un test rapide)
  --out=<dir>          Dossier local temporaire (défaut: ./bunny-synth)
`);
    process.exit(0);
  }

  const lodStr = getVal('--lods=') ?? '0,1';
  const lods = lodStr
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n): n is 0 | 1 | 2 => n === 0 || n === 1 || n === 2);
  if (lods.length === 0) {
    throw new Error('Option --lods invalide (attendu : 0, 1 et/ou 2).');
  }

  const orientStr = getVal('--orientations=');
  const orientations = orientStr
    ? (orientStr
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((o): o is MapOrientation => ALL_ORIENTATIONS.includes(o as MapOrientation)) as MapOrientation[])
    : [...ALL_ORIENTATIONS];

  let shardIndex = 1;
  let shardCount = 1;
  const shardStr = getVal('--shard=');
  if (shardStr) {
    const [a, b] = shardStr.split('/').map(Number);
    if (Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= 1 && a <= b) {
      shardIndex = a;
      shardCount = b;
    } else {
      throw new Error(`Option --shard invalide : ${shardStr} (attendu: i/n ex. 1/8)`);
    }
  }

  const rowStartRaw = getVal('--row-start=');
  const rowEndRaw = getVal('--row-end=');
  const rowStart = rowStartRaw !== undefined ? Number(rowStartRaw) : null;
  const rowEnd = rowEndRaw !== undefined ? Number(rowEndRaw) : null;
  const colStartRaw = getVal('--col-start=');
  const colEndRaw = getVal('--col-end=');
  const colStart = colStartRaw !== undefined ? Number(colStartRaw) : null;
  const colEnd = colEndRaw !== undefined ? Number(colEndRaw) : null;
  const limitRaw = getVal('--limit=');
  const limit = limitRaw !== undefined ? Math.max(1, Number(limitRaw)) : null;

  const rawConc = Number(getVal('--concurrency=') ?? 4);
  const concurrency = Number.isFinite(rawConc) ? Math.max(1, Math.min(8, Math.round(rawConc))) : 4;

  return {
    outDir: path.resolve(process.cwd(), getVal('--out=') || 'bunny-synth'),
    lods,
    orientations: orientations.length > 0 ? orientations : [...ALL_ORIENTATIONS],
    shardIndex,
    shardCount,
    rowStart: rowStart !== null && Number.isFinite(rowStart) ? rowStart : null,
    rowEnd: rowEnd !== null && Number.isFinite(rowEnd) ? rowEnd : null,
    colStart: colStart !== null && Number.isFinite(colStart) ? colStart : null,
    colEnd: colEnd !== null && Number.isFinite(colEnd) ? colEnd : null,
    concurrency,
    upload: args.has('--upload'),
    uploadRaw: args.has('--upload-raw'),
    skipDeepOcean: !args.has('--no-skip-ocean'),
    existingRawOnly: args.has('--existing-raw-only'),
    force: args.has('--force'),
    limit,
  };
}

function readBunnyConfig(required: boolean): BunnyConfig | null {
  const host = (process.env.BUNNY_STORAGE_HOST || 'storage.bunnycdn.com').trim();
  const zone = (process.env.BUNNY_STORAGE_ZONE || '').trim();
  const accessKey = (process.env.BUNNY_ACCESS_KEY || '').trim();
  const cdnBase = (process.env.VITE_TILE_CDN_BASE || 'https://bordeaux-atlantique.b-cdn.net').trim().replace(/\/+$/, '');

  if (!required) {
    return zone && accessKey ? { host, zone, accessKey, cdnBase } : null;
  }
  if (!zone || !accessKey) {
    throw new Error(
      'Variables manquantes pour --upload : renseignez BUNNY_STORAGE_ZONE et BUNNY_ACCESS_KEY dans .env ou les Secrets GitHub.',
    );
  }
  if (!/^([a-z0-9-]+\.)?storage\.bunnycdn\.com$/i.test(host)) {
    throw new Error(`Hôte Bunny Storage non autorisé : ${host}`);
  }
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(zone)) {
    throw new Error(`Nom de zone Bunny Storage invalide : ${zone}`);
  }
  return { host, zone, accessKey, cdnBase };
}

async function withRetry<T>(label: string, fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 500 * attempt * attempt));
      }
    }
  }
  throw new Error(`${label} échoué après ${maxAttempts} tentatives: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

async function listBunnyDirectory(bunny: BunnyConfig, dirRel: string): Promise<Set<string>> {
  const cleanDir = dirRel.replace(/^\/+|\/+$/g, '');
  const url = `https://${bunny.host}/${bunny.zone}/${cleanDir ? `${cleanDir}/` : ''}`;
  const found = new Set<string>();
  try {
    const entries = await withRetry(
      `Bunny LIST ${cleanDir || '/'}`,
      async () => {
        const res = await fetch(url, {
          method: 'GET',
          signal: AbortSignal.timeout(90_000),
          headers: {
            AccessKey: bunny.accessKey,
            Accept: 'application/json',
          },
        });
        if (res.status === 404) return [] as Array<{ ObjectName?: string; IsDirectory?: boolean; Length?: number }>;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as Array<{ ObjectName?: string; IsDirectory?: boolean; Length?: number }>;
      },
      3,
    );
    if (Array.isArray(entries)) {
      for (const e of entries) {
        if (!e.IsDirectory && e.ObjectName && (e.Length ?? 0) > 0) {
          found.add(cleanDir ? `${cleanDir}/${e.ObjectName}` : e.ObjectName);
        }
      }
    }
  } catch {
    // Directory may not exist yet or temporarily unreachable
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
  await withRetry(`Bunny PUT ${cleanRel}`, async () => {
    const res = await fetch(url, {
      method: 'PUT',
      signal: AbortSignal.timeout(25_000),
      headers: {
        AccessKey: bunny.accessKey,
        'Content-Type': contentType,
      },
      body: new Uint8Array(buf),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  });
}

async function fetchFromCdnBuffer(cdnBase: string, relPath: string): Promise<Buffer | null> {
  if (!cdnBase) return null;
  try {
    const res = await fetch(`${cdnBase}/${relPath}`, {
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const ab = await res.arrayBuffer();
    return ab.byteLength > 64 ? Buffer.from(ab) : null;
  } catch {
    return null;
  }
}

function spanAndPxForLod(lod: 0 | 1 | 2): { spanM: number; tileScale: number; px: number } {
  if (lod === 0) return { spanM: OVERVIEW_SPAN_M, tileScale: 32, px: 768 };
  if (lod === 1) return { spanM: REGIONAL_SPAN_M, tileScale: 8, px: 1024 };
  return { spanM: CANONICAL_HD_SPAN_M, tileScale: 1, px: 1024 };
}

function buildJobsForLod(lod: 0 | 1 | 2, opts: CliOptions): BakeJob[] {
  const { spanM, tileScale, px } = spanAndPxForLod(lod);
  const cols = Math.round(GIRONDE_BOUNDS.spanE / spanM);
  const rows = Math.round(GIRONDE_BOUNDS.spanN / spanM);
  const rStart = lod === 2 && opts.rowStart !== null ? Math.max(0, opts.rowStart) : 0;
  const rEnd = lod === 2 && opts.rowEnd !== null ? Math.min(rows - 1, opts.rowEnd) : rows - 1;
  const cStart = lod === 2 && opts.colStart !== null ? Math.max(0, opts.colStart) : 0;
  const cEnd = lod === 2 && opts.colEnd !== null ? Math.min(cols - 1, opts.colEnd) : cols - 1;

  const jobs: BakeJob[] = [];
  for (let iy = rStart; iy <= rEnd; iy++) {
    for (let ix = cStart; ix <= cEnd; ix++) {
      jobs.push({
        lod,
        spanM,
        tileScale,
        px,
        centerE: Math.round(GIRONDE_BOUNDS.eMin + (ix + 0.5) * spanM),
        centerN: Math.round(GIRONDE_BOUNDS.nMin + (iy + 0.5) * spanM),
        ix,
        iy,
      });
    }
  }

  // Deterministic interleaved sharding across parallel runners so coastal/urban workload balances evenly!
  const sharded =
    opts.shardCount > 1
      ? jobs.filter((_, i) => i % opts.shardCount === opts.shardIndex - 1)
      : jobs;

  return opts.limit !== null ? sharded.slice(0, opts.limit) : sharded;
}

async function encodeCanvasToWebp(canvas: AnyCanvas, quality: number): Promise<Buffer> {
  const c = canvas as unknown as Canvas;
  const raw = c.data();
  return sharp(raw, {
    raw: { width: c.width, height: c.height, channels: 4 },
  })
    .webp({ quality, effort: 4 })
    .toBuffer();
}

async function encodeCanvasToLosslessPng(canvas: AnyCanvas): Promise<Buffer> {
  const c = canvas as unknown as Canvas;
  const raw = c.data();
  return sharp(raw, {
    raw: { width: c.width, height: c.height, channels: 4 },
  })
    .png({ compressionLevel: 8, palette: false })
    .toBuffer();
}

function bufferToArrayBuffer(buf: Buffer): ArrayBuffer {
  const ab = new ArrayBuffer(buf.byteLength);
  new Uint8Array(ab).set(buf);
  return ab;
}

function isPureDeepOceanTile(dsm: DecodedDsmPack, vectors: VectorLayerPackClient, bathy: DecodedBathyPack | null): boolean {
  // Never skip if any building, road, parcel, forest, oyster park or land elevation exists!
  if (dsm.maxMnt > 0.15 || dsm.maxMns > 0.25) return false;
  if (
    vectors.buildings.length > 0 ||
    vectors.roads.length > 0 ||
    (vectors.oysterParks?.length ?? 0) > 0 ||
    vectors.forestZones.length > 0 ||
    (vectors.landCoverPolygons?.length ?? 0) > 0
  ) {
    return false;
  }
  if (bathy) {
    // Keep any coastal/foreshore tile where tide uncovers sandbanks or mudflats (zZh > -1.0m)
    const vals = bathy.zZh;
    for (let i = 0; i < vals.length; i += 8) {
      if (Number.isFinite(vals[i]) && vals[i] > -1.0) return false;
    }
  }
  return true;
}

async function loadRawTileInputs(
  job: BakeJob,
  cdnBase: string,
  bunny: BunnyConfig | null,
  rawExisting: Set<string>,
  opts: CliOptions,
): Promise<{
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  bathy: DecodedBathyPack | null;
  orthoImg: AnyOrthoImage | null;
} | null> {
  const { centerE: cE, centerN: cN, spanM, lod } = job;
  const dsmSize = lod === 2 ? 512 : lod === 1 ? 384 : 256;
  const orthoPx = lod === 0 ? 1536 : 2048;
  const bathySize = lod === 0 ? 256 : 384;
  const hasBathy = isInArcachonBathyZone(cE, cN, spanM);

  const dsmRel = `dsm/${spanM}/${cE}_${cN}.bin`;
  const orthoRel = `ortho/${spanM}/${cE}_${cN}.jpg`;
  const bathyRel = `bathy/${spanM}/${cE}_${cN}.bin`;
  const vecRel = `vectors/${cE}_${cN}.json`;
  const hydroRel = `hydro/${spanM}/${cE}_${cN}.json`;

  if (opts.existingRawOnly && lod === 2 && rawExisting.size > 0 && !rawExisting.has(dsmRel)) {
    return null;
  }

  // 1. DSM (CDN first -> live IGN fallback)
  let dsmBuf = await fetchFromCdnBuffer(cdnBase, dsmRel);
  if (!dsmBuf) {
    dsmBuf = await withRetry(`DSM ${spanM} ${cE}_${cN}`, () =>
      getIgnLidarDsmPack({ centerE: cE, centerN: cN, spanM, size: dsmSize }),
    );
    if (opts.uploadRaw && bunny && !rawExisting.has(dsmRel)) {
      await uploadToBunny(bunny, dsmRel, dsmBuf, 'application/octet-stream');
    }
  }
  const dsm = decodeIgnDsmPack(bufferToArrayBuffer(dsmBuf));
  dsm.centerE = cE;
  dsm.centerN = cN;

  // Fast deep-ocean check BEFORE fetching heavy ortho & vectors on LOD 2!
  if (opts.skipDeepOcean && lod === 2 && dsm.maxMnt <= 0.15 && dsm.maxMns <= 0.25 && !hasBathy) {
    return null;
  }

  // Fetch ortho, bathy, and vectors/hydro IN PARALLEL (~2.5x faster per cold tile!)
  const [orthoImg, bathy, vectors] = await Promise.all([
    // 2. Ortho JPG (CDN first -> live IGN fallback)
    (async (): Promise<AnyOrthoImage | null> => {
      let orthoBuf = await fetchFromCdnBuffer(cdnBase, orthoRel);
      if (!orthoBuf) {
        try {
          orthoBuf = await withRetry(`Ortho ${spanM} ${cE}_${cN}`, () =>
            getIgnLidarOrthoBuffer({ centerE: cE, centerN: cN, spanM, px: orthoPx }),
          );
          if (opts.uploadRaw && bunny && orthoBuf && !rawExisting.has(orthoRel)) {
            await uploadToBunny(bunny, orthoRel, orthoBuf, 'image/jpeg');
          }
        } catch {
          orthoBuf = null;
        }
      }
      if (orthoBuf && orthoBuf.byteLength > 1024) {
        try {
          return (await loadImage(orthoBuf)) as unknown as AnyOrthoImage;
        } catch {
          return null;
        }
      }
      return null;
    })(),

    // 3. Bathy (when in coastal zone)
    (async (): Promise<DecodedBathyPack | null> => {
      if (!hasBathy) return null;
      let bathyBuf = await fetchFromCdnBuffer(cdnBase, bathyRel);
      if (!bathyBuf) {
        try {
          bathyBuf = await withRetry(`Bathy ${spanM} ${cE}_${cN}`, () =>
            getShomLitto3dBathyPack({ centerE: cE, centerN: cN, spanM, size: bathySize }),
          );
          if (opts.uploadRaw && bunny && bathyBuf && !rawExisting.has(bathyRel)) {
            await uploadToBunny(bunny, bathyRel, bathyBuf, 'application/octet-stream');
          }
        } catch {
          bathyBuf = null;
        }
      }
      if (bathyBuf && bathyBuf.byteLength > 32) {
        return decodeShomBathyPack(bufferToArrayBuffer(bathyBuf));
      }
      return null;
    })(),

    // 4. Vectors (LOD 2) or Regional Hydro/Atlas (LOD 0/1)
    (async (): Promise<VectorLayerPackClient> => {
      if (lod === 2) {
        let vecBuf = await fetchFromCdnBuffer(cdnBase, vecRel);
        if (!vecBuf) {
          const vecObj = await withRetry(`Vectors ${cE}_${cN}`, () =>
            getIgnLidarVectorLayersPack({ centerE: cE, centerN: cN, spanM: CANONICAL_HD_SPAN_M }),
          );
          vecBuf = Buffer.from(JSON.stringify(vecObj), 'utf-8');
          if (opts.uploadRaw && bunny && !rawExisting.has(vecRel)) {
            await uploadToBunny(bunny, vecRel, vecBuf, 'application/json');
          }
          return vecObj as VectorLayerPackClient;
        }
        return JSON.parse(vecBuf.toString('utf-8')) as VectorLayerPackClient;
      }

      let hydroBuf = await fetchFromCdnBuffer(cdnBase, hydroRel);
      if (!hydroBuf) {
        try {
          const hydroObj = await withRetry(`Hydro ${spanM} ${cE}_${cN}`, () =>
            getIgnHydroWaterPack({ centerE: cE, centerN: cN, spanM }),
          );
          hydroBuf = Buffer.from(JSON.stringify(hydroObj), 'utf-8');
          if (opts.uploadRaw && bunny && !rawExisting.has(hydroRel)) {
            await uploadToBunny(bunny, hydroRel, hydroBuf, 'application/json');
          }
          return {
            ...EMPTY_VECTOR_PACK,
            waterPolygons: hydroObj.waterPolygons ?? [],
            landCoverPolygons: hydroObj.landCoverPolygons ?? [],
            regionalRoads: hydroObj.regionalRoads ?? [],
          };
        } catch {
          return EMPTY_VECTOR_PACK;
        }
      }
      const hydroObj = JSON.parse(hydroBuf.toString('utf-8')) as Partial<VectorLayerPackClient>;
      return {
        ...EMPTY_VECTOR_PACK,
        waterPolygons: hydroObj.waterPolygons ?? [],
        landCoverPolygons: hydroObj.landCoverPolygons ?? [],
        regionalRoads: hydroObj.regionalRoads ?? [],
      };
    })(),
  ]);

  if (opts.skipDeepOcean && lod === 2 && isPureDeepOceanTile(dsm, vectors, bathy)) {
    return null;
  }

  return { dsm, vectors, bathy, orthoImg };
}

async function saveOutputFile(
  outDir: string,
  relPath: string,
  buf: Buffer,
  contentType: string,
  bunny: BunnyConfig | null,
  upload: boolean,
): Promise<void> {
  if (upload && bunny) {
    await uploadToBunny(bunny, relPath, buf, contentType);
    return;
  }
  const fullPath = path.resolve(outDir, relPath);
  if (!fullPath.startsWith(outDir + path.sep) && fullPath !== outDir) {
    throw new Error(`Chemin hors du dossier d'export : ${relPath}`);
  }
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, buf);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const bunny = readBunnyConfig(opts.upload);
  const cdnBase = bunny?.cdnBase ?? (process.env.VITE_TILE_CDN_BASE || 'https://bordeaux-atlantique.b-cdn.net').trim().replace(/\/+$/, '');

  console.log(`=== Pré-générateur multipasses Bunny CDN (version ${SYNTH_CDN_VERSION}) ===`);
  console.log(`Niveaux : LOD ${opts.lods.join(', ')} · Vues : ${opts.orientations.join(', ')}`);
  console.log(`Tranche : ${opts.shardIndex}/${opts.shardCount} · Parallélisme : ${opts.concurrency} · Upload : ${opts.upload ? 'OUI (Bunny)' : `NON (local -> ${opts.outDir})`}`);

  // Build remote index of already-baked synth files so resuming skips completed tiles in 0 ms!
  const remoteSynthExisting = new Set<string>();
  const remoteRawExisting = new Set<string>();
  if (bunny && !opts.force) {
    console.log('Indexation rapide des dalles déjà pré-générées sur Bunny Storage...');
    const synthDirs: string[] = [];
    for (const lod of opts.lods) {
      const { spanM, px } = spanAndPxForLod(lod);
      for (const orient of opts.orientations) {
        synthDirs.push(`synth/${SYNTH_CDN_VERSION}/${spanM}/${orient}/${px}`);
      }
    }
    const lists = await Promise.all(synthDirs.map((d) => listBunnyDirectory(bunny, d)));
    for (const s of lists) {
      for (const item of s) remoteSynthExisting.add(item);
    }
    if (opts.lods.includes(2) && (opts.existingRawOnly || opts.uploadRaw)) {
      const rawLists = await Promise.all([
        listBunnyDirectory(bunny, `dsm/${CANONICAL_HD_SPAN_M}`),
        listBunnyDirectory(bunny, `ortho/${CANONICAL_HD_SPAN_M}`),
        listBunnyDirectory(bunny, 'vectors'),
      ]);
      for (const s of rawLists) {
        for (const item of s) remoteRawExisting.add(item);
      }
    }
    console.log(`✓ ${remoteSynthExisting.size} fichiers synthétisés déjà en ligne (seront sautés automatiquement).`);
  }

  for (const lod of opts.lods) {
    const jobs = buildJobsForLod(lod, opts);
    const { spanM, px } = spanAndPxForLod(lod);
    console.log(`\n▶ LOD ${lod} (${spanM} m · ${px} px) : ${jobs.length} dalles à traiter`);

    let nextIdx = 0;
    let done = 0;
    let skipped = 0;
    let oceanSkipped = 0;
    let errors = 0;
    let uploadedBytes = 0;
    const t0 = Date.now();

    const withTileTimeout = <T>(p: Promise<T>, ms: number, label: string): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Timeout (${ms / 1000}s) sur ${label}`)), ms);
        p.then(
          (v) => {
            clearTimeout(t);
            resolve(v);
          },
          (e) => {
            clearTimeout(t);
            reject(e);
          },
        );
      });

    const runStartedMs = Date.now();
    const maxRunMs = Number(process.env.BAKE_MAX_MINUTES || 0) > 0 ? Number(process.env.BAKE_MAX_MINUTES) * 60_000 : Infinity;
    const failedJobs: BakeJob[] = [];

    const processSingleJob = async (job: BakeJob, missingOrients: MapOrientation[]) => {
      await withTileTimeout(
        (async () => {
          const raw = await loadRawTileInputs(job, cdnBase, bunny, remoteRawExisting, opts);
          if (!raw) {
            oceanSkipped++;
            return;
          }

          const isCoastal = Boolean(raw.bathy) || raw.dsm.minMnt <= 2.5;
          const albQuality = isCoastal ? 91 : 86;
          const seamlessPadM = 1.8 * job.tileScale;

          // Shared terrain/ortho/coastal prep is automatically cached across all 5 orientations inside synthesizeIgnVectorMultipass!
          for (const orient of missingOrients) {
            const bitmaps = synthesizeIgnVectorMultipass({
              dsm: raw.dsm,
              vectors: raw.vectors,
              orthoImg: raw.orthoImg,
              bathy: raw.bathy,
              orientation: orient,
              reliefScale: 1.35,
              canvasSize: job.px,
              globalMinMnt: GLOBAL_MIN_MNT,
              globalMaxElevSpan: GLOBAL_MAX_ELEV_SPAN,
              seamlessPadM,
            });

            const [albBuf, nrmBuf, haoBuf] = await Promise.all([
              encodeCanvasToWebp(bitmaps.albedo as AnyCanvas, albQuality),
              encodeCanvasToWebp(bitmaps.normal as AnyCanvas, 84),
              encodeCanvasToLosslessPng(bitmaps.heightAo as AnyCanvas),
            ]);

            const rel = buildPrebakedSynthRelPaths(job.spanM, orient, job.px, job.centerE, job.centerN);
            await Promise.all([
              saveOutputFile(opts.outDir, rel.albedo, albBuf, 'image/webp', bunny, opts.upload),
              saveOutputFile(opts.outDir, rel.normal, nrmBuf, 'image/webp', bunny, opts.upload),
              saveOutputFile(opts.outDir, rel.heightAo, haoBuf, 'image/png', bunny, opts.upload),
            ]);
            uploadedBytes += albBuf.byteLength + nrmBuf.byteLength + haoBuf.byteLength;
          }
        })(),
        150_000,
        `LOD ${job.lod} (${job.centerE},${job.centerN})`,
      );
    };

    const getMissingOrients = (job: BakeJob) =>
      opts.orientations.filter((orient) => {
        if (opts.force) return true;
        const rel = buildPrebakedSynthRelPaths(job.spanM, orient, job.px, job.centerE, job.centerN);
        return !(
          remoteSynthExisting.has(rel.albedo) &&
          remoteSynthExisting.has(rel.normal) &&
          remoteSynthExisting.has(rel.heightAo)
        );
      });

    const worker = async () => {
      while (true) {
        if (Date.now() - runStartedMs > maxRunMs) break;
        const cur = nextIdx++;
        if (cur >= jobs.length) break;
        const job = jobs[cur];

        const missingOrients = getMissingOrients(job);
        if (missingOrients.length === 0) {
          skipped++;
          done++;
          continue;
        }

        try {
          await processSingleJob(job, missingOrients);
        } catch (err) {
          errors++;
          failedJobs.push(job);
          console.warn(
            `  ⚠ Échec LOD ${job.lod} (${job.centerE},${job.centerN}) [sera retenté en fin de tranche]:`,
            err instanceof Error ? err.message : String(err),
          );
        }

        done++;
        if (done % 5 === 0 || done === jobs.length) {
          const elapsedSec = Math.max(1, (Date.now() - t0) / 1000);
          const pct = ((done / jobs.length) * 100).toFixed(1);
          const mb = (uploadedBytes / (1024 * 1024)).toFixed(1);
          const processedActive = Math.max(1, done - skipped);
          const remaining = Math.max(0, jobs.length - done);
          const etaMin = ((elapsedSec / processedActive) * remaining / 60).toFixed(0);
          console.log(
            `  [${pct}%] ${done}/${jobs.length} dalles · ${skipped} déjà prêtes · ${oceanSkipped} haute mer · ${errors} err · ${mb} Mo · ${elapsedSec.toFixed(0)}s (reste ~${etaMin} min)`,
          );
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(opts.concurrency, jobs.length) }, () => worker()));

    // Calm sequential retry pass for any tiles that hit a transient IGN/Bunny timeout during the main burst
    if (failedJobs.length > 0 && Date.now() - runStartedMs < maxRunMs) {
      console.log(`  ↻ Rattrapage automatique de ${failedJobs.length} dalle(s) en erreur transitoire...`);
      let recovered = 0;
      for (const job of failedJobs) {
        if (Date.now() - runStartedMs > maxRunMs) break;
        await new Promise((r) => setTimeout(r, 800));
        try {
          await processSingleJob(job, opts.orientations);
          recovered++;
        } catch (err) {
          console.warn(
            `  ✗ Toujours en échec (${job.centerE},${job.centerN}):`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      console.log(`  ✓ Rattrapage terminé : ${recovered}/${failedJobs.length} récupérée(s).`);
    }

    if (Date.now() - runStartedMs > maxRunMs) {
      console.log(`⏱ Budget temps atteint (${process.env.BAKE_MAX_MINUTES} min) — arrêt propre, la suite reprendra exactement ici.`);
    }
  }

  console.log('\n✅ Pré-génération terminée !');
}

void main().catch((err) => {
  console.error('Erreur fatale bake-bunny-synth:', err);
  process.exit(1);
});
