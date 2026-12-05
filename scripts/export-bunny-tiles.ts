import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getIgnHydroWaterPack,
  getIgnLidarDsmPack,
  getIgnLidarOrthoBuffer,
  getIgnLidarVectorLayersPack,
} from '../src/server/lidarLabService';
import { getShomLitto3dBathyPack, isInArcachonBathyZone } from '../src/server/shomBathyService';
import { getShomArcachonTides } from '../src/server/shomTideService';

const GIRONDE_BOUNDS = {
  eMin: 352256,
  eMax: 434176,
  nMin: 6381568,
  nMax: 6479872,
  spanE: 81920,
  spanN: 98304,
};

const OVERVIEW_SPAN_M = 16384;
const REGIONAL_SPAN_M = 4096;
const HD_SPAN_M = 512;

// All 14 explorer places + Bordeaux Garonne bridge corridor for --hd-presets 512 m architectural capture
const HD_PRIORITY_SECTORS: Array<{ name: string; centerE: number; centerN: number }> = [
  { name: 'Cap Ferret / Grand Piquey', centerE: 367616, centerN: 6406656 },
  { name: 'Lège Bourg', centerE: 372224, centerN: 6418816 },
  { name: 'Arcachon Front de mer', centerE: 369152, centerN: 6404608 },
  { name: 'Dune du Pilat', centerE: 365568, centerN: 6398464 },
  { name: 'Andernos-les-Bains', centerE: 375808, centerN: 6413824 },
  { name: 'Biganos / Delta de la Leyre', centerE: 384000, centerN: 6402560 },
  { name: "Lac d'Hourtin-Carcans", centerE: 377344, centerN: 6459904 },
  { name: 'Lacanau-Océan', centerE: 369664, centerN: 6442496 },
  { name: 'Le Porge', centerE: 371712, centerN: 6429696 },
  { name: 'Sanguinet', centerE: 373760, centerN: 6385152 },
  { name: 'Bordeaux Centre & Pont de Pierre', centerE: 417792, centerN: 6422528 },
  { name: "Bordeaux Nord (Pont Chaban-Delmas / Pont d'Aquitaine)", centerE: 419328, centerN: 6425600 },
  { name: 'Bordeaux Sud (Pont Simone-Veil / Bègles)', centerE: 419328, centerN: 6420480 },
  { name: 'Pessac', centerE: 411136, centerN: 6418432 },
  { name: 'Saint-Médard-en-Jalles', centerE: 405504, centerN: 6429696 },
  { name: 'Blaye Citadelle', centerE: 412672, centerN: 6456832 },
];

interface TileJob {
  lod: 0 | 1 | 2;
  spanM: number;
  centerE: number;
  centerN: number;
}

interface BunnyConfig {
  host: string;
  zone: string;
  accessKey: string;
}

interface CliOptions {
  outDir: string;
  includeOverview: boolean;
  includeRegional: boolean;
  includeHdPresets: boolean;
  tidesOnly: boolean;
  vectorsOnly: boolean;
  force: boolean;
  hdRadius: number;
  concurrency: number;
  upload: boolean;
}

function parseCliArgs(argv: string[]): CliOptions {
  const args = new Set(argv);
  const getVal = (prefix: string): string | undefined => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };

  if (args.has('--help') || args.has('-h')) {
    console.log(`
Exportateur statique Bunny.net + GitHub Pages (Zone Gironde 82 × 98 km)

Usage:
  npm run export:bunny -- [options]

Options:
  --out=<dir>          Dossier de sortie local (défaut: ./bunny-export)
  --tides-only         Met uniquement à jour tides.json (marées SHOM 7 jours)
  --overview-only      Exporte uniquement tides.json + les 30 dalles 16 km (~20 s)
  --no-regional        Saute les 480 dalles régionales 4 km
  --hd-presets         Ajoute les dalles HD 512 m (LiDAR + BD TOPO + BDNB + ponts + parcs) sur les 16 secteurs clés
  --hd-only            Exporte uniquement les dalles HD 512 m (--hd-presets)
  --vectors-only       Ne génère/téléverse que les fichiers vectors/*.json (idéal pour mettre à jour bâtiments/ponts)
  --hd-radius=<n>      Rayon en dalles 512 m autour de chaque secteur (défaut: 2 => 5×5 = 25 dalles/secteur, max: 8)
  --concurrency=<1..8> Téléchargements parallèles (défaut: 4)
  --force              Ré-écrase même les fichiers déjà présents sur Bunny Storage
  --upload             Téléverse automatiquement chaque fichier vers Bunny.net Storage
                       (nécessite BUNNY_STORAGE_ZONE, BUNNY_ACCESS_KEY et BUNNY_STORAGE_HOST dans .env)
  --help               Affiche cette aide
`);
    process.exit(0);
  }

  const outDir = path.resolve(process.cwd(), getVal('--out=') || 'bunny-export');
  const tidesOnly = args.has('--tides-only');
  const overviewOnly = args.has('--overview-only');
  const vectorsOnly = args.has('--vectors-only');
  const hdOnly = args.has('--hd-only') || vectorsOnly;
  const includeOverview = !tidesOnly && !hdOnly;
  const includeRegional = !tidesOnly && !overviewOnly && !hdOnly && !args.has('--no-regional');
  const includeHdPresets = !tidesOnly && (hdOnly || (!overviewOnly && args.has('--hd-presets')));
  const rawRadius = Number(getVal('--hd-radius=') ?? 2);
  const hdRadius = Number.isFinite(rawRadius) ? Math.max(1, Math.min(8, Math.round(rawRadius))) : 2;
  const rawConc = Number(getVal('--concurrency=') ?? 4);
  const concurrency = Number.isFinite(rawConc) ? Math.max(1, Math.min(8, Math.round(rawConc))) : 4;
  const upload = args.has('--upload');
  const force = args.has('--force');

  return {
    outDir,
    includeOverview,
    includeRegional,
    includeHdPresets,
    tidesOnly,
    vectorsOnly,
    force,
    hdRadius,
    concurrency,
    upload,
  };
}

function readBunnyConfig(required: boolean): BunnyConfig | null {
  if (!required) return null;
  const host = (process.env.BUNNY_STORAGE_HOST || 'storage.bunnycdn.com').trim();
  const zone = (process.env.BUNNY_STORAGE_ZONE || '').trim();
  const accessKey = (process.env.BUNNY_ACCESS_KEY || '').trim();

  if (!zone || !accessKey) {
    throw new Error(
      'Variables manquantes pour --upload : renseignez BUNNY_STORAGE_ZONE et BUNNY_ACCESS_KEY dans .env ou dans les Secrets GitHub.',
    );
  }
  if (!/^([a-z0-9-]+\.)?storage\.bunnycdn\.com$/i.test(host)) {
    throw new Error(`Hôte Bunny Storage non autorisé : ${host}`);
  }
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(zone)) {
    throw new Error(`Nom de zone Bunny Storage invalide : ${zone}`);
  }
  return { host, zone, accessKey };
}

async function withRetry<T>(label: string, fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        const delayMs = 600 * attempt * attempt;
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  throw new Error(`${label} échoué après ${maxAttempts} tentatives: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

/** Fast remote index: fetches existing file names in a Bunny Storage directory in ONE HTTP call */
async function listBunnyDirectory(bunny: BunnyConfig, dirRel: string): Promise<Set<string>> {
  const cleanDir = dirRel.replace(/^\/+|\/+$/g, '');
  const url = `https://${bunny.host}/${bunny.zone}/${cleanDir ? `${cleanDir}/` : ''}`;
  const found = new Set<string>();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        AccessKey: bunny.accessKey,
        Accept: 'application/json',
      },
    });
    if (!res.ok) return found;
    const entries = (await res.json()) as Array<{ ObjectName?: string; IsDirectory?: boolean; Length?: number }>;
    if (Array.isArray(entries)) {
      for (const e of entries) {
        if (!e.IsDirectory && e.ObjectName && (e.Length ?? 0) > 0) {
          found.add(cleanDir ? `${cleanDir}/${e.ObjectName}` : e.ObjectName);
        }
      }
    }
  } catch {
    // Directory may not exist yet on first upload
  }
  return found;
}

async function buildRemoteIndex(bunny: BunnyConfig, opts: CliOptions): Promise<Set<string>> {
  const dirs: string[] = [];
  if (opts.includeOverview) {
    dirs.push(`dsm/${OVERVIEW_SPAN_M}`, `ortho/${OVERVIEW_SPAN_M}`, `bathy/${OVERVIEW_SPAN_M}`, `hydro/${OVERVIEW_SPAN_M}`);
  }
  if (opts.includeRegional) {
    dirs.push(`dsm/${REGIONAL_SPAN_M}`, `ortho/${REGIONAL_SPAN_M}`, `bathy/${REGIONAL_SPAN_M}`, `hydro/${REGIONAL_SPAN_M}`);
  }
  if (opts.includeHdPresets) {
    if (opts.vectorsOnly) {
      dirs.push('vectors');
    } else {
      dirs.push(`dsm/${HD_SPAN_M}`, `ortho/${HD_SPAN_M}`, `bathy/${HD_SPAN_M}`, 'vectors');
    }
  }
  const all = new Set<string>();
  const lists = await Promise.all(dirs.map((d) => listBunnyDirectory(bunny, d)));
  for (const s of lists) {
    for (const item of s) all.add(item);
  }
  return all;
}

async function uploadToBunny(
  bunny: BunnyConfig,
  relPath: string,
  buf: Buffer,
  contentType: string,
): Promise<void> {
  const cleanRel = relPath.replace(/^\/+/, '').replace(/\\/g, '/');
  if (cleanRel.includes('..')) {
    throw new Error(`Chemin relatif invalide : ${relPath}`);
  }
  const url = `https://${bunny.host}/${bunny.zone}/${cleanRel}`;
  await withRetry(`Bunny PUT ${cleanRel}`, async () => {
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        AccessKey: bunny.accessKey,
        'Content-Type': contentType,
      },
      body: new Uint8Array(buf),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
  });
}

async function saveAndMaybeUpload(
  outDir: string,
  relPath: string,
  buf: Buffer,
  contentType: string,
  bunny: BunnyConfig | null,
): Promise<void> {
  const fullPath = path.resolve(outDir, relPath);
  if (!fullPath.startsWith(outDir + path.sep) && fullPath !== outDir) {
    throw new Error(`Chemin hors du dossier d'export : ${relPath}`);
  }
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, buf);
  if (bunny) {
    await uploadToBunny(bunny, relPath, buf, contentType);
  }
}

function buildGridJobs(lod: 0 | 1, spanM: number): TileJob[] {
  const cols = Math.round(GIRONDE_BOUNDS.spanE / spanM);
  const rows = Math.round(GIRONDE_BOUNDS.spanN / spanM);
  const jobs: TileJob[] = [];
  for (let iy = 0; iy < rows; iy++) {
    for (let ix = 0; ix < cols; ix++) {
      jobs.push({
        lod,
        spanM,
        centerE: GIRONDE_BOUNDS.eMin + (ix + 0.5) * spanM,
        centerN: GIRONDE_BOUNDS.nMin + (iy + 0.5) * spanM,
      });
    }
  }
  return jobs;
}

function buildHdPresetJobs(radius: number): TileJob[] {
  const seen = new Set<string>();
  const jobs: TileJob[] = [];
  const maxColIdx = Math.round(GIRONDE_BOUNDS.spanE / HD_SPAN_M) - 1;
  const maxRowIdx = Math.round(GIRONDE_BOUNDS.spanN / HD_SPAN_M) - 1;

  for (const sector of HD_PRIORITY_SECTORS) {
    const cx = Math.floor((sector.centerE - GIRONDE_BOUNDS.eMin) / HD_SPAN_M);
    const cy = Math.floor((sector.centerN - GIRONDE_BOUNDS.nMin) / HD_SPAN_M);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const ix = cx + dx;
        const iy = cy + dy;
        if (ix < 0 || ix > maxColIdx || iy < 0 || iy > maxRowIdx) continue;
        const key = `${ix}_${iy}`;
        if (seen.has(key)) continue;
        seen.add(key);
        jobs.push({
          lod: 2,
          spanM: HD_SPAN_M,
          centerE: GIRONDE_BOUNDS.eMin + (ix + 0.5) * HD_SPAN_M,
          centerN: GIRONDE_BOUNDS.nMin + (iy + 0.5) * HD_SPAN_M,
        });
      }
    }
  }
  return jobs;
}

async function processTileJob(
  job: TileJob,
  outDir: string,
  bunny: BunnyConfig | null,
  remoteExisting: Set<string>,
  opts: CliOptions,
): Promise<{ skipped: boolean }> {
  const cE = Math.round(job.centerE);
  const cN = Math.round(job.centerN);
  const spanM = job.spanM;
  // Exact resolutions matching LidarPainterlyLab.tsx for full 2K ortho, 384/512 DSM & 384 bathy crispness
  const dsmSize = job.lod === 2 ? 512 : job.lod === 1 ? 384 : 256;
  const orthoPx = job.lod === 0 ? 1536 : 2048;
  const bathySize = job.lod === 0 ? 256 : 384;
  const hasBathy = isInArcachonBathyZone(cE, cN, spanM);

  const dsmRel = `dsm/${spanM}/${cE}_${cN}.bin`;
  const orthoRel = `ortho/${spanM}/${cE}_${cN}.jpg`;
  const bathyRel = `bathy/${spanM}/${cE}_${cN}.bin`;
  const vecRel = `vectors/${cE}_${cN}.json`;
  const hydroRel = `hydro/${spanM}/${cE}_${cN}.json`;

  const isDone = async (rel: string): Promise<boolean> => {
    if (opts.force) return false;
    if (bunny) return remoteExisting.has(rel);
    return fileExistsNonEmpty(path.join(outDir, rel));
  };

  if (opts.vectorsOnly) {
    if (job.lod !== 2) return { skipped: true };
    if (await isDone(vecRel)) return { skipped: true };
    const vec = await withRetry(`Vectors ${cE}_${cN}`, () =>
      getIgnLidarVectorLayersPack({ centerE: cE, centerN: cN, spanM: HD_SPAN_M }),
    );
    const buf = Buffer.from(JSON.stringify(vec), 'utf-8');
    await saveAndMaybeUpload(outDir, vecRel, buf, 'application/json', bunny);
    return { skipped: false };
  }

  const [dsmDone, orthoDone, bathyDone, vecDone, hydroDone] = await Promise.all([
    isDone(dsmRel),
    isDone(orthoRel),
    hasBathy ? isDone(bathyRel) : Promise.resolve(true),
    job.lod === 2 ? isDone(vecRel) : Promise.resolve(true),
    job.lod < 2 ? isDone(hydroRel) : Promise.resolve(true),
  ]);

  if (dsmDone && orthoDone && bathyDone && vecDone && hydroDone) {
    return { skipped: true };
  }

  if (!dsmDone) {
    const localPath = path.join(outDir, dsmRel);
    const buf =
      !opts.force && (await fileExistsNonEmpty(localPath))
        ? await fs.readFile(localPath)
        : await withRetry(`DSM ${spanM} ${cE}_${cN}`, () =>
            getIgnLidarDsmPack({ centerE: cE, centerN: cN, spanM, size: dsmSize }),
          );
    await saveAndMaybeUpload(outDir, dsmRel, buf, 'application/octet-stream', bunny);
  }

  if (!orthoDone) {
    const localPath = path.join(outDir, orthoRel);
    const buf =
      !opts.force && (await fileExistsNonEmpty(localPath))
        ? await fs.readFile(localPath)
        : await withRetry(`Ortho ${spanM} ${cE}_${cN}`, () =>
            getIgnLidarOrthoBuffer({ centerE: cE, centerN: cN, spanM, px: orthoPx }),
          );
    await saveAndMaybeUpload(outDir, orthoRel, buf, 'image/jpeg', bunny);
  }

  if (hasBathy && !bathyDone) {
    const localPath = path.join(outDir, bathyRel);
    const buf =
      !opts.force && (await fileExistsNonEmpty(localPath))
        ? await fs.readFile(localPath)
        : await withRetry(`Bathy ${spanM} ${cE}_${cN}`, () =>
            getShomLitto3dBathyPack({ centerE: cE, centerN: cN, spanM, size: bathySize }),
          );
    await saveAndMaybeUpload(outDir, bathyRel, buf, 'application/octet-stream', bunny);
  }

  if (job.lod < 2 && !hydroDone) {
    const localPath = path.join(outDir, hydroRel);
    const buf =
      !opts.force && (await fileExistsNonEmpty(localPath))
        ? await fs.readFile(localPath)
        : Buffer.from(
            JSON.stringify(
              await withRetry(`Hydro ${spanM} ${cE}_${cN}`, () =>
                getIgnHydroWaterPack({ centerE: cE, centerN: cN, spanM }),
              ),
            ),
            'utf-8',
          );
    await saveAndMaybeUpload(outDir, hydroRel, buf, 'application/json', bunny);
  }

  if (job.lod === 2 && !vecDone) {
    const localPath = path.join(outDir, vecRel);
    const buf =
      !opts.force && (await fileExistsNonEmpty(localPath))
        ? await fs.readFile(localPath)
        : Buffer.from(
            JSON.stringify(
              await withRetry(`Vectors ${cE}_${cN}`, () =>
                getIgnLidarVectorLayersPack({ centerE: cE, centerN: cN, spanM: HD_SPAN_M }),
              ),
            ),
            'utf-8',
          );
    await saveAndMaybeUpload(outDir, vecRel, buf, 'application/json', bunny);
  }

  return { skipped: false };
}

async function runQueue(
  label: string,
  jobs: TileJob[],
  concurrency: number,
  outDir: string,
  bunny: BunnyConfig | null,
  remoteExisting: Set<string>,
  opts: CliOptions,
) {
  console.log(`\n▶ ${label} : ${jobs.length} dalles (parallélisme=${concurrency})`);
  let idx = 0;
  let done = 0;
  let skipped = 0;
  let errors = 0;
  const t0 = Date.now();

  const worker = async () => {
    while (true) {
      const cur = idx++;
      if (cur >= jobs.length) break;
      const job = jobs[cur];
      try {
        const res = await processTileJob(job, outDir, bunny, remoteExisting, opts);
        if (res.skipped) skipped++;
      } catch (err) {
        errors++;
        console.warn(
          `  ⚠ Échec ${job.spanM}m (${job.centerE},${job.centerN}):`,
          err instanceof Error ? err.message : String(err),
        );
      }
      done++;
      if (done % 10 === 0 || done === jobs.length) {
        const elapsed = Math.max(1, (Date.now() - t0) / 1000);
        const pct = ((done / jobs.length) * 100).toFixed(1);
        console.log(
          `  [${pct}%] ${done}/${jobs.length} dalles (${skipped} déjà sur Bunny/cache, ${errors} erreurs) · ${elapsed.toFixed(0)}s`,
        );
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const bunny = readBunnyConfig(opts.upload);

  console.log(`Dossier d'export : ${opts.outDir}`);
  let remoteExisting = new Set<string>();
  if (bunny) {
    console.log(`Téléversement Bunny.net actif : https://${bunny.host}/${bunny.zone}/`);
    if (!opts.force && !opts.tidesOnly) {
      console.log('Indexation rapide des fichiers déjà présents sur Bunny Storage...');
      remoteExisting = await buildRemoteIndex(bunny, opts);
      console.log(`✓ ${remoteExisting.size} fichiers déjà présents sur Bunny (seront sautés automatiquement).`);
    }
  }

  // 1. Export official SHOM tides table (always refreshed!)
  if (!opts.vectorsOnly) {
    try {
      const tides = await withRetry('SHOM tides.json', () => getShomArcachonTides());
      const tidesBuf = Buffer.from(JSON.stringify(tides), 'utf-8');
      await saveAndMaybeUpload(opts.outDir, 'tides.json', tidesBuf, 'application/json', bunny);
      console.log('✓ tides.json (SHOM officiel) exporté.');
    } catch (err) {
      console.warn('⚠ Impossible de récupérer tides.json SHOM:', err instanceof Error ? err.message : err);
    }
  }

  if (opts.tidesOnly) {
    console.log('\n✅ Mise à jour tides.json terminée !');
    return;
  }

  // 2. LOD 0 Overview (5 × 6 = 30 tiles covering the full 81.92 × 98.30 km Gironde map)
  if (opts.includeOverview) {
    const overviewJobs = buildGridJobs(0, OVERVIEW_SPAN_M);
    await runQueue(
      'LOD 0 · Vue régionale 82×98 km (dalles 16 384 m)',
      overviewJobs,
      opts.concurrency,
      opts.outDir,
      bunny,
      remoteExisting,
      opts,
    );
  }

  // 3. LOD 1 Regional (20 × 24 = 480 tiles covering the full 81.92 × 98.30 km map in crisp 4 km resolution)
  if (opts.includeRegional) {
    const regionalJobs = buildGridJobs(1, REGIONAL_SPAN_M);
    await runQueue(
      'LOD 1 · Couverture complète 82×98 km (dalles 4 096 m)',
      regionalJobs,
      opts.concurrency,
      opts.outDir,
      bunny,
      remoteExisting,
      opts,
    );
  }

  // 4. Optional LOD 2 HD 512 m architectural sectors (all 16 key sectors incl. Bordeaux bridges & Bassin)
  if (opts.includeHdPresets) {
    const hdJobs = buildHdPresetJobs(opts.hdRadius);
    await runQueue(
      `LOD 2 · Secteurs HD 512 m (rayon=${opts.hdRadius}, ${HD_PRIORITY_SECTORS.length} secteurs clés${opts.vectorsOnly ? ', vecteurs uniquement' : ''})`,
      hdJobs,
      opts.concurrency,
      opts.outDir,
      bunny,
      remoteExisting,
      opts,
    );
  }

  console.log('\n✅ Export terminé !');
  if (!bunny) {
    console.log(
      `Téléversez le contenu de "${opts.outDir}" vers votre Storage Zone Bunny.net (ou relancez avec --upload), puis compilez le site avec VITE_TILE_CDN_BASE=https://<votre-zone>.b-cdn.net npm run build`,
    );
  }
}

void main().catch((err) => {
  console.error('Erreur fatale export-bunny-tiles:', err);
  process.exit(1);
});
