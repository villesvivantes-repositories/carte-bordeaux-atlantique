import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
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
  nMax: 6463488,
  spanE: 81920,
  spanN: 81920,
};

const OVERVIEW_SPAN_M = 16384;
const REGIONAL_SPAN_M = 4096;
const HD_SPAN_M = 512;

// Key Gironde coastal & urban sectors for optional --hd-presets 512 m architectural capture
const HD_PRIORITY_SECTORS: Array<{ name: string; centerE: number; centerN: number }> = [
  { name: 'Cap Ferret / Grand Piquey', centerE: 367616, centerN: 6406656 },
  { name: 'Lège Bourg', centerE: 372224, centerN: 6418816 },
  { name: 'Arcachon Front de mer', centerE: 369152, centerN: 6404608 },
  { name: 'Dune du Pilat', centerE: 365568, centerN: 6398464 },
  { name: 'Andernos-les-Bains', centerE: 375808, centerN: 6413824 },
  { name: 'Biganos / Delta de la Leyre', centerE: 384000, centerN: 6402560 },
  { name: 'Lacanau-Océan', centerE: 369664, centerN: 6442496 },
  { name: 'Sanguinet', centerE: 373760, centerN: 6385152 },
  { name: 'Bordeaux Centre', centerE: 417792, centerN: 6422528 },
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

function parseCliArgs(argv: string[]) {
  const args = new Set(argv);
  const getVal = (prefix: string): string | undefined => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };

  if (args.has('--help') || args.has('-h')) {
    console.log(`
Exportateur statique Bunny.net + GitHub Pages (Zone Gironde 80 × 80 km)

Usage:
  npm run export:bunny -- [options]

Options:
  --out=<dir>          Dossier de sortie local (défaut: ./bunny-export)
  --overview-only      Exporte uniquement tides.json + les 25 dalles 16 km (~15 s, ~8 Mo)
  --no-regional        Saute les 400 dalles régionales 4 km
  --hd-presets         Ajoute les dalles HD 512 m (LiDAR + BD TOPO + BDNB + parcs) autour des 10 secteurs clés
  --hd-radius=<n>      Rayon en dalles 512 m autour de chaque secteur clé (défaut: 2 => 5×5 = 25 dalles/secteur)
  --concurrency=<1..8> Téléchargements parallèles (défaut: 4)
  --upload             Téléverse automatiquement chaque fichier vers Bunny.net Storage
                       (nécessite BUNNY_STORAGE_ZONE, BUNNY_ACCESS_KEY et BUNNY_STORAGE_HOST dans .env)
  --help               Affiche cette aide
`);
    process.exit(0);
  }

  const outDir = path.resolve(process.cwd(), getVal('--out=') || 'bunny-export');
  const overviewOnly = args.has('--overview-only');
  const hdOnly = args.has('--hd-only');
  const includeOverview = !hdOnly;
  const includeRegional = !overviewOnly && !hdOnly && !args.has('--no-regional');
  const includeHdPresets = hdOnly || (!overviewOnly && args.has('--hd-presets'));
  const rawRadius = Number(getVal('--hd-radius=') ?? 2);
  const hdRadius = Number.isFinite(rawRadius) ? Math.max(1, Math.min(8, Math.round(rawRadius))) : 2;
  const rawConc = Number(getVal('--concurrency=') ?? 4);
  const concurrency = Number.isFinite(rawConc) ? Math.max(1, Math.min(8, Math.round(rawConc))) : 4;
  const upload = args.has('--upload');

  return { outDir, includeOverview, includeRegional, includeHdPresets, hdRadius, concurrency, upload };
}

function readBunnyConfig(required: boolean): BunnyConfig | null {
  if (!required) return null;
  const host = (process.env.BUNNY_STORAGE_HOST || 'storage.bunnycdn.com').trim();
  const zone = (process.env.BUNNY_STORAGE_ZONE || '').trim();
  const accessKey = (process.env.BUNNY_ACCESS_KEY || '').trim();

  if (!zone || !accessKey) {
    throw new Error(
      'Variables manquantes pour --upload : renseignez BUNNY_STORAGE_ZONE et BUNNY_ACCESS_KEY dans .env.',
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

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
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
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      AccessKey: bunny.accessKey,
      'Content-Type': contentType,
    },
    body: new Uint8Array(buf),
  });
  if (!res.ok) {
    throw new Error(`Bunny upload HTTP ${res.status} pour ${cleanRel}`);
  }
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
  const maxIdx = Math.round(GIRONDE_BOUNDS.spanE / HD_SPAN_M) - 1;

  for (const sector of HD_PRIORITY_SECTORS) {
    const cx = Math.floor((sector.centerE - GIRONDE_BOUNDS.eMin) / HD_SPAN_M);
    const cy = Math.floor((sector.centerN - GIRONDE_BOUNDS.nMin) / HD_SPAN_M);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const ix = cx + dx;
        const iy = cy + dy;
        if (ix < 0 || ix > maxIdx || iy < 0 || iy > maxIdx) continue;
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
): Promise<{ skipped: boolean }> {
  const cE = Math.round(job.centerE);
  const cN = Math.round(job.centerN);
  const spanM = job.spanM;
  const dsmSize = job.lod === 2 ? 384 : 256;
  const orthoPx = job.lod === 2 ? 1536 : 1024;
  const hasBathy = isInArcachonBathyZone(cE, cN, spanM);

  const dsmRel = `dsm/${spanM}/${cE}_${cN}.bin`;
  const orthoRel = `ortho/${spanM}/${cE}_${cN}.jpg`;
  const bathyRel = `bathy/${spanM}/${cE}_${cN}.bin`;
  const vecRel = `vectors/${cE}_${cN}.json`;

  const [hasDsm, hasOrtho, hasBathyFile, hasVecFile] = await Promise.all([
    fileExistsNonEmpty(path.join(outDir, dsmRel)),
    fileExistsNonEmpty(path.join(outDir, orthoRel)),
    hasBathy ? fileExistsNonEmpty(path.join(outDir, bathyRel)) : Promise.resolve(true),
    job.lod === 2 ? fileExistsNonEmpty(path.join(outDir, vecRel)) : Promise.resolve(true),
  ]);

  if (hasDsm && hasOrtho && hasBathyFile && hasVecFile && !bunny) {
    return { skipped: true };
  }

  if (!hasDsm) {
    const buf = await getIgnLidarDsmPack({ centerE: cE, centerN: cN, spanM, size: dsmSize });
    await saveAndMaybeUpload(outDir, dsmRel, buf, 'application/octet-stream', bunny);
  } else if (bunny) {
    const buf = await fs.readFile(path.join(outDir, dsmRel));
    await uploadToBunny(bunny, dsmRel, buf, 'application/octet-stream');
  }

  if (!hasOrtho) {
    const buf = await getIgnLidarOrthoBuffer({ centerE: cE, centerN: cN, spanM, px: orthoPx });
    await saveAndMaybeUpload(outDir, orthoRel, buf, 'image/jpeg', bunny);
  } else if (bunny) {
    const buf = await fs.readFile(path.join(outDir, orthoRel));
    await uploadToBunny(bunny, orthoRel, buf, 'image/jpeg');
  }

  if (hasBathy) {
    if (!hasBathyFile) {
      const buf = await getShomLitto3dBathyPack({ centerE: cE, centerN: cN, spanM, size: 256 });
      await saveAndMaybeUpload(outDir, bathyRel, buf, 'application/octet-stream', bunny);
    } else if (bunny) {
      const buf = await fs.readFile(path.join(outDir, bathyRel));
      await uploadToBunny(bunny, bathyRel, buf, 'application/octet-stream');
    }
  }

  if (job.lod === 2) {
    if (!hasVecFile) {
      const vec = await getIgnLidarVectorLayersPack({ centerE: cE, centerN: cN, spanM: HD_SPAN_M });
      const buf = Buffer.from(JSON.stringify(vec), 'utf-8');
      await saveAndMaybeUpload(outDir, vecRel, buf, 'application/json', bunny);
    } else if (bunny) {
      const buf = await fs.readFile(path.join(outDir, vecRel));
      await uploadToBunny(bunny, vecRel, buf, 'application/json');
    }
  }

  return { skipped: false };
}

async function runQueue(
  label: string,
  jobs: TileJob[],
  concurrency: number,
  outDir: string,
  bunny: BunnyConfig | null,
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
        const res = await processTileJob(job, outDir, bunny);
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
          `  [${pct}%] ${done}/${jobs.length} dalles (${skipped} déjà en cache, ${errors} erreurs) · ${elapsed.toFixed(0)}s`,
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
  if (bunny) {
    console.log(`Téléversement Bunny.net actif : https://${bunny.host}/${bunny.zone}/`);
  }

  // 1. Export official SHOM tides table
  try {
    const tides = await getShomArcachonTides();
    const tidesBuf = Buffer.from(JSON.stringify(tides), 'utf-8');
    await saveAndMaybeUpload(opts.outDir, 'tides.json', tidesBuf, 'application/json', bunny);
    console.log('✓ tides.json (SHOM officiel) exporté.');
  } catch (err) {
    console.warn('⚠ Impossible de récupérer tides.json SHOM:', err instanceof Error ? err.message : err);
  }

  // 2. LOD 0 Overview (5 × 5 = 25 tiles covering the full 81.92 × 81.92 km Gironde map)
  if (opts.includeOverview) {
    const overviewJobs = buildGridJobs(0, OVERVIEW_SPAN_M);
    await runQueue('LOD 0 · Vue régionale 80×80 km (dalles 16 384 m)', overviewJobs, opts.concurrency, opts.outDir, bunny);
  }

  // 3. LOD 1 Regional (20 × 20 = 400 tiles covering the full 81.92 × 81.92 km map in crisp 4 km resolution)
  if (opts.includeRegional) {
    const regionalJobs = buildGridJobs(1, REGIONAL_SPAN_M);
    await runQueue('LOD 1 · Couverture complète 80×80 km (dalles 4 096 m)', regionalJobs, opts.concurrency, opts.outDir, bunny);
  }

  // 4. Optional LOD 2 HD 512 m architectural sectors
  if (opts.includeHdPresets) {
    const hdJobs = buildHdPresetJobs(opts.hdRadius);
    await runQueue(
      `LOD 2 · Secteurs HD 512 m (rayon=${opts.hdRadius}, 10 lieux clés)`,
      hdJobs,
      opts.concurrency,
      opts.outDir,
      bunny,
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
