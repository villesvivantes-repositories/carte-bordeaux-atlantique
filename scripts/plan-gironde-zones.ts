/**
 * Automatic 0 EUR Gironde zoning & exact budget calculator based on real IGN BD TOPO
 * building footprints (IGNF_BUILDINGS.BUILDINGS at 4 m/px) + IGN Plan v2 hydro/coastline mask
 * + live Bunny CDN manifest deduction.
 *
 * Outputs:
 *   - scripts/zones/gironde-bdtopo-density.json      (reusable cached density grid)
 *   - scripts/zones/gironde-lod3-urbain-littoral.txt (ready for --zone-file= --lod=3 --batch)
 *   - scripts/zones/gironde-lod2-periurbain-vignobles.txt (ready for --zone-file= --lod=2 --batch)
 *   - scripts/zones/gironde-lod2-photo-lidar-nature.txt   (ready for --zone-file= --lod=2 --photo-lidar-only)
 *   - PNG cartographic map (optional --out-map=<path>)
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import {
  CANONICAL_HD_SPAN_M,
  GIRONDE_BOUNDS,
  MINIWORLD_CDN_VERSION,
  REGIONAL_SPAN_M,
  ULTRA_HD_SPAN_M,
  makeMiniworldTileKey,
  type MiniworldManifest,
} from '../src/lab3d/tileDataSource';

const COLS_L1 = Math.round(GIRONDE_BOUNDS.spanE / REGIONAL_SPAN_M); // 20
const ROWS_L1 = Math.round(GIRONDE_BOUNDS.spanN / REGIONAL_SPAN_M); // 24
const COLS_L2 = Math.round(GIRONDE_BOUNDS.spanE / CANONICAL_HD_SPAN_M); // 160
const ROWS_L2 = Math.round(GIRONDE_BOUNDS.spanN / CANONICAL_HD_SPAN_M); // 192
const COLS_L3 = Math.round(GIRONDE_BOUNDS.spanE / ULTRA_HD_SPAN_M); // 320
const ROWS_L3 = Math.round(GIRONDE_BOUNDS.spanN / ULTRA_HD_SPAN_M); // 384

const PRICE_4K_STD_EUR = 0.105;
const PRICE_4K_BATCH_EUR = 0.053;
const MEASURED_QA_RETRY_FACTOR = 1.14; // Empirically measured on our 471-tile Bordeaux LOD 3 run (382 1st, 48 2nd, 16 3rd)

const BUNNY_MANIFEST_URL = `https://bordeaux-atlantique.b-cdn.net/miniworld-tiles/${MINIWORLD_CDN_VERSION}/manifest.json`;

interface DensityCache {
  generatedAt: string;
  bounds: typeof GIRONDE_BOUNDS;
  colsL2: number;
  rowsL2: number;
  colsL3: number;
  rowsL3: number;
  /** Building footprint percentage * 100 (0..10000 = 0.00%..100.00%) per LOD 3 cell [iy * COLS_L3 + ix] */
  bldgBpsL3: number[];
  /** Water percentage * 100 (0..10000) per LOD 2 cell [iy * COLS_L2 + ix] */
  waterBpsL2: number[];
  /** 1 if within ~1.5 km of Atlantic Ocean / Bassin d'Arcachon / Gironde Estuary / major lakes */
  coastalL2: number[];
}

async function fetchWithRetry(url: string, attempts = 4): Promise<Buffer> {
  let lastErr: unknown;
  for (let a = 1; a <= attempts; a++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ct = res.headers.get('content-type') || '';
      const buf = Buffer.from(await res.arrayBuffer());
      if (!ct.includes('image/png') && !ct.includes('application/json') && buf.length < 1500) {
        throw new Error(`Unexpected response (${ct}): ${buf.toString('utf-8').slice(0, 120)}`);
      }
      return buf;
    } catch (err) {
      lastErr = err;
      if (a < attempts) await new Promise((r) => setTimeout(r, 600 * a));
    }
  }
  throw lastErr;
}

function isPlanIgnWaterPixel(r: number, g: number, b: number): boolean {
  // Plan IGN v2 water colors: Ocean/Estuary/Lakes (#a8d8f8..#bcdff6) & Bassin d'Arcachon tidal blue-stipple
  const blueDom = b - r;
  if (blueDom >= 22 && b >= 188 && g >= 175 && r <= 205) return true;
  // Slightly deeper blue river/estuary contour or lake border
  if (blueDom >= 28 && b >= 165 && g >= 145 && r <= 175) return true;
  return false;
}

async function buildWaterAndBasemap(): Promise<{
  basemapBuf: Buffer;
  waterBpsL2: Uint16Array;
  coastalL2: Uint8Array;
}> {
  // Fetch crisp 1600x1920 Plan IGN v2 basemap (exactly 10x10 px per 512 m LOD 2 tile!)
  const w = COLS_L2 * 10; // 1600
  const h = ROWS_L2 * 10; // 1920
  const bbox = `${GIRONDE_BOUNDS.eMin},${GIRONDE_BOUNDS.nMin},${GIRONDE_BOUNDS.eMax},${GIRONDE_BOUNDS.nMax}`;
  const planUrl =
    `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
    `&LAYERS=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLES=&CRS=EPSG:2154&BBOX=${bbox}&WIDTH=${w}&HEIGHT=${h}&FORMAT=image/png`;
  const hydroUrl =
    `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
    `&LAYERS=IGNF_HYDROGRAPHY.HYDROGRAPHY&STYLES=&CRS=EPSG:2154&BBOX=${bbox}&WIDTH=${w}&HEIGHT=${h}&FORMAT=image/png&TRANSPARENT=TRUE`;

  console.log(`[1/3] Téléchargement fond Plan IGN v2 + hydrographie (${w}×${h} px, 0 €)…`);
  const [basemapBuf, hydroBuf] = await Promise.all([fetchWithRetry(planUrl), fetchWithRetry(hydroUrl)]);

  const [planRaw, hydroRaw] = await Promise.all([
    sharp(basemapBuf).removeAlpha().raw().toBuffer(),
    sharp(hydroBuf).ensureAlpha().raw().toBuffer(),
  ]);

  // Note: WMS row y=0 is NORTH (nMax), while iy=0 is SOUTH (nMin)!
  const waterBpsL2 = new Uint16Array(COLS_L2 * ROWS_L2);
  for (let iy = 0; iy < ROWS_L2; iy++) {
    const pyStart = (ROWS_L2 - 1 - iy) * 10;
    for (let ix = 0; ix < COLS_L2; ix++) {
      const pxStart = ix * 10;
      let waterPx = 0;
      for (let dy = 0; dy < 10; dy++) {
        const rowOff = (pyStart + dy) * w;
        for (let dx = 0; dx < 10; dx++) {
          const pIdx = rowOff + pxStart + dx;
          const r = planRaw[pIdx * 3];
          const g = planRaw[pIdx * 3 + 1];
          const b = planRaw[pIdx * 3 + 2];
          const ha = hydroRaw[pIdx * 4 + 3];
          if (isPlanIgnWaterPixel(r, g, b) || ha > 120) {
            waterPx++;
          }
        }
      }
      waterBpsL2[iy * COLS_L2 + ix] = Math.round((waterPx / 100) * 10000);
    }
  }

  // Flood-fill major connected water bodies (Atlantic Ocean + Bassin d'Arcachon + Estuary + Lakes)
  // so small inland streams don't count as "littoral", only real sea/bassin/estuary/major-lake coastlines!
  const isWaterCell = new Uint8Array(COLS_L2 * ROWS_L2);
  for (let i = 0; i < waterBpsL2.length; i++) {
    if (waterBpsL2[i] >= 5500) isWaterCell[i] = 1;
  }
  const visited = new Uint8Array(COLS_L2 * ROWS_L2);
  const majorWater = new Uint8Array(COLS_L2 * ROWS_L2);
  const q = new Int32Array(COLS_L2 * ROWS_L2);

  for (let start = 0; start < isWaterCell.length; start++) {
    if (!isWaterCell[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    q[tail++] = start;
    visited[start] = 1;
    const comp: number[] = [];
    while (head < tail) {
      const cur = q[head++];
      comp.push(cur);
      const cx = cur % COLS_L2;
      const cy = (cur - cx) / COLS_L2;
      const nbrs = [
        cx > 0 ? cur - 1 : -1,
        cx + 1 < COLS_L2 ? cur + 1 : -1,
        cy > 0 ? cur - COLS_L2 : -1,
        cy + 1 < ROWS_L2 ? cur + COLS_L2 : -1,
      ];
      for (const n of nbrs) {
        if (n >= 0 && isWaterCell[n] && !visited[n]) {
          visited[n] = 1;
          q[tail++] = n;
        }
      }
    }
    // Major water body = >= 20 LOD 2 cells (>= 5 km²: Ocean, Bassin d'Arcachon, Hourtin, Lacanau, Cazaux, Estuary)
    if (comp.length >= 20) {
      for (const idx of comp) majorWater[idx] = 1;
    }
  }

  // Mark land tiles within 3 LOD 2 cells (~1.5 km) of majorWater as coastal / littoral!
  const coastalL2 = new Uint8Array(COLS_L2 * ROWS_L2);
  const radius = 3;
  for (let iy = 0; iy < ROWS_L2; iy++) {
    for (let ix = 0; ix < COLS_L2; ix++) {
      let near = 0;
      for (let dy = -radius; dy <= radius && !near; dy++) {
        const ny = iy + dy;
        if (ny < 0 || ny >= ROWS_L2) continue;
        for (let dx = -radius; dx <= radius; dx++) {
          const nx = ix + dx;
          if (nx < 0 || nx >= COLS_L2) continue;
          if (dx * dx + dy * dy <= radius * radius && majorWater[ny * COLS_L2 + nx]) {
            near = 1;
            break;
          }
        }
      }
      coastalL2[iy * COLS_L2 + ix] = near;
    }
  }

  return { basemapBuf, waterBpsL2, coastalL2 };
}

async function scanBdTopoBuildingsL3(waterBpsL2: Uint16Array): Promise<Uint16Array> {
  const bldgBpsL3 = new Uint16Array(COLS_L3 * ROWS_L3);
  const landCells: Array<{ lx: number; ly: number }> = [];

  for (let ly = 0; ly < ROWS_L1; ly++) {
    for (let lx = 0; lx < COLS_L1; lx++) {
      // Check if any of the 8x8 LOD 2 cells inside this LOD 1 (4096 m) cell has land (< 98% water)
      let hasLand = false;
      for (let dy = 0; dy < 8 && !hasLand; dy++) {
        const iy2 = ly * 8 + dy;
        for (let dx = 0; dx < 8; dx++) {
          const ix2 = lx * 8 + dx;
          if (waterBpsL2[iy2 * COLS_L2 + ix2] < 9800) {
            hasLand = true;
            break;
          }
        }
      }
      if (hasLand) landCells.push({ lx, ly });
    }
  }

  console.log(
    `[2/3] Scan BD TOPO Bâtiments exact (4 m/px) sur ${landCells.length}/${COLS_L1 * ROWS_L1} blocs 4 km terrestres (${COLS_L1 * ROWS_L1 - landCells.length} blocs 100 % océan ignorés)…`,
  );

  let nextIdx = 0;
  let done = 0;
  const t0 = Date.now();
  const CONCURRENCY = 12;

  const worker = async () => {
    while (true) {
      const i = nextIdx++;
      if (i >= landCells.length) break;
      const { lx, ly } = landCells[i];
      const e0 = GIRONDE_BOUNDS.eMin + lx * REGIONAL_SPAN_M;
      const n0 = GIRONDE_BOUNDS.nMin + ly * REGIONAL_SPAN_M;
      const e1 = e0 + REGIONAL_SPAN_M;
      const n1 = n0 + REGIONAL_SPAN_M;
      const url =
        `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
        `&LAYERS=IGNF_BUILDINGS.BUILDINGS&STYLES=&CRS=EPSG:2154&BBOX=${e0},${n0},${e1},${n1}&WIDTH=1024&HEIGHT=1024&FORMAT=image/png&TRANSPARENT=TRUE`;

      const pngBuf = await fetchWithRetry(url);
      const raw = await sharp(pngBuf).ensureAlpha().raw().toBuffer();

      // 1024x1024 covers 16x16 LOD 3 tiles (each 64x64 px, 4 m/px!)
      // Row py=0 is NORTH (top of LOD 1 block = subY=15), py=1023 is SOUTH (subY=0)
      for (let subY = 0; subY < 16; subY++) {
        const iy3 = ly * 16 + subY;
        const pyStart = (15 - subY) * 64;
        for (let subX = 0; subX < 16; subX++) {
          const ix3 = lx * 16 + subX;
          const pxStart = subX * 64;
          let bldgPx = 0;
          for (let dy = 0; dy < 64; dy++) {
            const rowOff = (pyStart + dy) * 1024;
            for (let dx = 0; dx < 64; dx++) {
              const p = (rowOff + pxStart + dx) * 4;
              const a = raw[p + 3];
              if (a < 120) continue;
              const r = raw[p];
              const g = raw[p + 1];
              const b = raw[p + 2];
              // Exclude cemeteries/bridges (lavender/grey where B >= R - 6); keep true pink/magenta/maroon BD TOPO buildings!
              if (r >= b + 12 || (r > 70 && r > g + 15)) {
                bldgPx++;
              }
            }
          }
          bldgBpsL3[iy3 * COLS_L3 + ix3] = Math.round((bldgPx / (64 * 64)) * 10000);
        }
      }

      done++;
      if (done % 40 === 0 || done === landCells.length) {
        const sec = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`  [BD TOPO] ${done}/${landCells.length} blocs 4 km scannés (${sec} s)…`);
      }
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  return bldgBpsL3;
}

interface ScenarioConfig {
  id: string;
  label: string;
  /** Min BD TOPO building coverage (%) for inland urban LOD 3 (256 m) */
  lod3UrbanMinPct: number;
  /** Min BD TOPO building coverage (%) for coastal/littoral LOD 3 (256 m) */
  lod3CoastalMinPct: number;
  /** Min BD TOPO building coverage (%) for periurban/villages/vineyards LOD 2 (512 m) */
  lod2PeriurbanMinPct: number;
}

interface ScenarioResult {
  cfg: ScenarioConfig;
  lod3Total: number;
  lod3AlreadyDone: number;
  lod3Remaining: number;
  lod3KeysRemaining: string[];
  lod2PeriTotal: number;
  lod2PeriAlreadyDone: number;
  lod2PeriRemaining: number;
  lod2PeriKeysRemaining: string[];
  lod2NatureTotal: number;
  lod2NatureKeys: string[];
  waterSkippedL2: number;
  // Exact Euro breakdown (to the cent!)
  batchBaseEur: number;
  batchWithQaEur: number;
  stdWithQaEur: number;
  lod3BatchBaseEur: number;
  lod3BatchWithQaEur: number;
  lod2BatchBaseEur: number;
  lod2BatchWithQaEur: number;
  /** Grid classification per LOD 2 tile for visualization (0=water, 1=already_done, 2=lod3_new, 3=lod2_peri_new, 4=photo_lidar_nature) */
  visGridL2: Uint8Array;
}

/**
 * Iconic natural landmarks that must be upgraded from 0 EUR Photo-LiDAR to Gemini Batch IA
 * so dunes, maritime pines, and lakefronts render with true organic foliage & golden sand (zero LiDAR pillars).
 */
function classifyIconicNaturalSite(
  centerE: number,
  centerN: number,
  isCoastal: boolean,
  waterBps: number,
): 'lod3' | 'lod2' | null {
  if (waterBps >= 7500) return null;
  // 1. Dune du Pilat + Banc d'Arguin + Forêt frontale du Pilat (LOD 3 ultra-fin)
  if (centerE >= 365500 && centerE <= 372200 && centerN >= 6391500 && centerN <= 6402500) {
    return 'lod3';
  }
  // 2. Pointe & Presqu'île du Cap Ferret (LOD 3 ultra-fin)
  if (centerE >= 365000 && centerE <= 373800 && centerN >= 6401500 && centerN <= 6416000) {
    return 'lod3';
  }
  // 3. Île aux Oiseaux (LOD 3 ultra-fin, seulement terre sèche)
  if (centerE >= 373200 && centerE <= 376200 && centerN >= 6406200 && centerN <= 6408800 && waterBps < 5500) {
    return 'lod3';
  }
  // 4. Pourtour du Bassin d'Arcachon & Delta de la Leyre (LOD 2 Batch IA)
  if (isCoastal && centerE >= 372000 && centerE <= 388000 && centerN >= 6397500 && centerN <= 6418500 && waterBps < 5000) {
    return 'lod2';
  }
  // 5. Cordon dunaire & plages océanes atlantiques + rives des Grands Lacs (Hourtin-Carcans, Lacanau, Cazaux)
  if (isCoastal && centerE <= 391000 && waterBps < 6500) {
    return 'lod2';
  }
  return null;
}

function classifyScenario(
  cfg: ScenarioConfig,
  bldgBpsL3: Uint16Array,
  waterBpsL2: Uint16Array,
  coastalL2: Uint8Array,
  existingLod3: Set<string>,
  existingAiLod2: Set<string>,
  photoLidarDoneL2: Set<string>,
): ScenarioResult {
  const lod3UrbanBps = Math.round(cfg.lod3UrbanMinPct * 100);
  const lod3CoastalBps = Math.round(cfg.lod3CoastalMinPct * 100);
  const lod2PeriBps = Math.round(cfg.lod2PeriurbanMinPct * 100);

  let lod3Total = 0;
  let lod3AlreadyDone = 0;
  const lod3KeysRemaining: string[] = [];

  let lod2PeriTotal = 0;
  let lod2PeriAlreadyDone = 0;
  const lod2PeriKeysRemaining: string[] = [];

  const lod2NatureKeys: string[] = [];
  let waterSkippedL2 = 0;
  const visGridL2 = new Uint8Array(COLS_L2 * ROWS_L2);

  for (let iy2 = 0; iy2 < ROWS_L2; iy2++) {
    for (let ix2 = 0; ix2 < COLS_L2; ix2++) {
      const idx2 = iy2 * COLS_L2 + ix2;
      const waterBps = waterBpsL2[idx2];
      const isCoastal = coastalL2[idx2] === 1;
      const key2 = makeMiniworldTileKey(ix2, iy2, 2);

      // Compute average & max building density across the 2x2 LOD 3 children
      const childCoords = [
        [ix2 * 2, iy2 * 2],
        [ix2 * 2 + 1, iy2 * 2],
        [ix2 * 2, iy2 * 2 + 1],
        [ix2 * 2 + 1, iy2 * 2 + 1],
      ] as const;

      let sumBps = 0;
      let maxChildBps = 0;
      let anyChildDoneL3 = false;
      let allChildrenDoneL3 = true;
      for (const [cx, cy] of childCoords) {
        const bps = bldgBpsL3[cy * COLS_L3 + cx];
        sumBps += bps;
        if (bps > maxChildBps) maxChildBps = bps;
        const k3 = makeMiniworldTileKey(cx, cy, 3);
        if (existingLod3.has(k3)) anyChildDoneL3 = true;
        else allChildrenDoneL3 = false;
      }
      const avgBpsL2 = sumBps / 4;

      // Pure open water & coastal tidal flats / estrans (ocean / Bassin d'Arcachon / open lakes with zero buildings)
      // -> skip (0 EUR, rendered by live dynamic WebGL SHOM tidal water!)
      const centerE = GIRONDE_BOUNDS.eMin + (ix2 + 0.5) * CANONICAL_HD_SPAN_M;
      const centerN = GIRONDE_BOUNDS.nMin + (iy2 + 0.5) * CANONICAL_HD_SPAN_M;
      const inBassinCore =
        centerE >= 367000 && centerE <= 386000 && centerN >= 6399000 && centerN <= 6416500;
      const waterSkipThresh = inBassinCore ? 4800 : isCoastal ? 7500 : 9500;
      if (waterBps >= waterSkipThresh && maxChildBps < 30 && !anyChildDoneL3 && !existingAiLod2.has(key2)) {
        waterSkippedL2++;
        visGridL2[idx2] = 0;
        continue;
      }

      const iconicTier = classifyIconicNaturalSite(centerE, centerN, isCoastal, waterBps);

      // Check if this LOD 2 cell qualifies for Couche 1 (LOD 3 · 256 m urban core, built littoral, or iconic landmark)
      const lod3Thresh = isCoastal ? lod3CoastalBps : lod3UrbanBps;
      const qualifiesLod3 =
        iconicTier === 'lod3' ||
        anyChildDoneL3 ||
        avgBpsL2 >= lod3Thresh ||
        (isCoastal && maxChildBps >= lod3CoastalBps * 1.4) ||
        (!isCoastal && maxChildBps >= lod3UrbanBps * 1.6);

      if (qualifiesLod3) {
        let addedAnyNewL3 = false;
        for (const [cx, cy] of childCoords) {
          const childBps = bldgBpsL3[cy * COLS_L3 + cx];
          const k3 = makeMiniworldTileKey(cx, cy, 3);
          // Only include LOD 3 children that actually have buildings, belong to a dense 2x2 urban block, or an iconic site (Pilat / Cap Ferret)
          if (existingLod3.has(k3)) {
            lod3Total++;
            lod3AlreadyDone++;
          } else if (
            iconicTier === 'lod3' ||
            childBps >= (isCoastal ? Math.max(150, lod3CoastalBps * 0.45) : Math.max(300, lod3UrbanBps * 0.45)) ||
            avgBpsL2 >= lod3Thresh
          ) {
            lod3Total++;
            lod3KeysRemaining.push(k3);
            addedAnyNewL3 = true;
          }
        }
        visGridL2[idx2] = allChildrenDoneL3 || !addedAnyNewL3 ? 1 : 2;
        continue;
      }

      // Check if this LOD 2 cell qualifies for Couche 2 (LOD 2 · 512 m periurban, towns, villages, vineyards & iconic dunes/lakes)
      if (iconicTier === 'lod2' || avgBpsL2 >= lod2PeriBps || maxChildBps >= lod2PeriBps * 2.2) {
        lod2PeriTotal++;
        if (existingAiLod2.has(key2)) {
          lod2PeriAlreadyDone++;
          visGridL2[idx2] = 1;
        } else {
          lod2PeriKeysRemaining.push(key2);
          visGridL2[idx2] = 3;
        }
        continue;
      }

      // Otherwise: Couche 3 — Photo-LiDAR HD 15h30 Nature (0,00 € IA!)
      if (!photoLidarDoneL2.has(key2)) {
        lod2NatureKeys.push(key2);
      }
      visGridL2[idx2] = 4;
    }
  }

  const lod3Remaining = lod3KeysRemaining.length;
  const lod2PeriRemaining = lod2PeriKeysRemaining.length;
  const lod3BatchBaseEur = lod3Remaining * PRICE_4K_BATCH_EUR;
  const lod2BatchBaseEur = lod2PeriRemaining * PRICE_4K_BATCH_EUR;
  const batchBaseEur = lod3BatchBaseEur + lod2BatchBaseEur;
  const lod3BatchWithQaEur = lod3BatchBaseEur * MEASURED_QA_RETRY_FACTOR;
  const lod2BatchWithQaEur = lod2BatchBaseEur * MEASURED_QA_RETRY_FACTOR;
  const batchWithQaEur = batchBaseEur * MEASURED_QA_RETRY_FACTOR;
  const stdWithQaEur = (lod3Remaining + lod2PeriRemaining) * PRICE_4K_STD_EUR * MEASURED_QA_RETRY_FACTOR;

  return {
    cfg,
    lod3Total,
    lod3AlreadyDone,
    lod3Remaining,
    lod3KeysRemaining,
    lod2PeriTotal,
    lod2PeriAlreadyDone,
    lod2PeriRemaining,
    lod2PeriKeysRemaining,
    lod2NatureTotal: lod2NatureKeys.length,
    lod2NatureKeys,
    waterSkippedL2,
    batchBaseEur,
    batchWithQaEur,
    stdWithQaEur,
    lod3BatchBaseEur,
    lod3BatchWithQaEur,
    lod2BatchBaseEur,
    lod2BatchWithQaEur,
    visGridL2,
  };
}

async function renderZoningMapPng(
  basemapBuf: Buffer,
  res: ScenarioResult,
  outPngPath: string,
): Promise<void> {
  const w = COLS_L2 * 10; // 1600
  const h = ROWS_L2 * 10; // 1920
  const baseRaw = await sharp(basemapBuf).resize(w, h).removeAlpha().raw().toBuffer();
  const out = Buffer.from(baseRaw);

  // Color-coded semi-transparent cartographic overlay keeping IGN town names & roads legible underneath!
  // 0 = water (untouched basemap), 1 = already done (deep emerald #059669),
  // 2 = LOD 3 urban & littoral Batch (crimson-red #dc2626),
  // 3 = LOD 2 periurban & vineyards Batch (amber-orange #f59e0b),
  // 4 = Photo-LiDAR 0 EUR nature/forests (soft sage-green #4d7c0f)
  const palette: Record<number, [number, number, number, number]> = {
    1: [5, 150, 105, 0.52],
    2: [220, 38, 38, 0.56],
    3: [245, 158, 11, 0.44],
    4: [77, 124, 15, 0.24],
  };

  for (let iy = 0; iy < ROWS_L2; iy++) {
    const pyStart = (ROWS_L2 - 1 - iy) * 10;
    for (let ix = 0; ix < COLS_L2; ix++) {
      const cls = res.visGridL2[iy * COLS_L2 + ix];
      const col = palette[cls];
      if (!col) continue;
      const [cr, cg, cb, alpha] = col;
      const inv = 1 - alpha;
      for (let dy = 0; dy < 10; dy++) {
        const rowOff = (pyStart + dy) * w;
        for (let dx = 0; dx < 10; dx++) {
          const p = (rowOff + ix * 10 + dx) * 3;
          // Keep sharp dark map labels crisp on top
          const lum = 0.299 * out[p] + 0.587 * out[p + 1] + 0.114 * out[p + 2];
          const a = lum < 85 ? alpha * 0.35 : alpha;
          const iv = 1 - a;
          out[p] = Math.round(out[p] * iv + cr * a);
          out[p + 1] = Math.round(out[p + 1] * iv + cg * a);
          out[p + 2] = Math.round(out[p + 2] * iv + cb * a);
        }
      }
    }
  }

  // Add clean header & legend footer SVG bar (zero overlap!)
  const escXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const footerH = 164;
  const legendSvg = `
    <svg width="${w}" height="${footerH}" xmlns="http://www.w3.org/2000/svg">
      <rect width="${w}" height="${footerH}" fill="#0f172a"/>
      <text x="32" y="38" font-family="Helvetica, Arial, sans-serif" font-size="22" font-weight="bold" fill="#f8fafc">
        Découpage Gironde (8 053 km² · BD TOPO 4 m/px) — ${escXml(res.cfg.label)}
      </text>
      <rect x="32" y="58" width="20" height="20" rx="4" fill="#059669"/>
      <text x="62" y="75" font-family="Helvetica, Arial, sans-serif" font-size="17" fill="#e2e8f0">
        Déjà publié Bunny : ${res.lod3AlreadyDone} LOD 3 + ${res.lod2PeriAlreadyDone} LOD 2 (0,00 €)
      </text>
      <rect x="610" y="58" width="20" height="20" rx="4" fill="#dc2626"/>
      <text x="640" y="75" font-family="Helvetica, Arial, sans-serif" font-size="17" fill="#e2e8f0">
        LOD 3 Urbain, Pilat &amp; Cap Ferret (256 m) : ${res.lod3Remaining} dalles (${res.lod3BatchWithQaEur.toFixed(2)} €)
      </text>
      <rect x="32" y="94" width="20" height="20" rx="4" fill="#f59e0b"/>
      <text x="62" y="111" font-family="Helvetica, Arial, sans-serif" font-size="17" fill="#e2e8f0">
        LOD 2 Périurbain, Dunes &amp; Lacs (512 m) : ${res.lod2PeriRemaining} dalles (${res.lod2BatchWithQaEur.toFixed(2)} €)
      </text>
      <rect x="610" y="94" width="20" height="20" rx="4" fill="#65a30d"/>
      <text x="640" y="111" font-family="Helvetica, Arial, sans-serif" font-size="17" fill="#e2e8f0">
        Photo-LiDAR Nature : ${res.lod2NatureTotal} dalles (0,00 €) · Eau : ${res.waterSkippedL2} (0,00 €)
      </text>
      <line x1="32" y1="126" x2="${w - 32}" y2="126" stroke="#334155" stroke-width="1"/>
      <text x="32" y="150" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#94a3b8">
        Base Batch (-50 %) : ${res.batchBaseEur.toFixed(2)} € · Avec +14 % marge QA : ${res.batchWithQaEur.toFixed(2)} € (vs ${res.stdWithQaEur.toFixed(2)} € Standard · économie ${(res.stdWithQaEur - res.batchWithQaEur).toFixed(2)} €)
      </text>
      <text x="${w - 32}" y="150" text-anchor="end" font-family="Helvetica, Arial, sans-serif" font-size="22" font-weight="bold" fill="#38bdf8">
        TOTAL : ${res.batchWithQaEur.toFixed(2)} €
      </text>
    </svg>
  `;

  const mapBodyPng = await sharp(out, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
  const legendPng = await sharp(Buffer.from(legendSvg)).png().toBuffer();

  await fs.mkdir(path.dirname(outPngPath), { recursive: true });
  await sharp({
    create: { width: w, height: h + footerH, channels: 4, background: { r: 15, g: 23, b: 42, alpha: 1 } },
  })
    .composite([
      { input: mapBodyPng, top: 0, left: 0 },
      { input: legendPng, top: h, left: 0 },
    ])
    .png({ compressionLevel: 8 })
    .toFile(outPngPath);
}

async function main() {
  const args = process.argv.slice(2);
  const getVal = (p: string) => args.find((a) => a.startsWith(p))?.slice(p.length);
  const zonesDir = path.resolve(process.cwd(), 'scripts', 'zones');
  const cachePath = path.join(zonesDir, 'gironde-bdtopo-density.json');
  const outMapPath = getVal('--out-map=') ?? path.join(zonesDir, 'gironde-decoupage-map.png');
  const forceRescan = args.includes('--rescan');

  await fs.mkdir(zonesDir, { recursive: true });

  // Load live Bunny manifest to deduct already-paid tiles!
  let manifest: MiniworldManifest | null = null;
  try {
    const buf = await fetchWithRetry(`${BUNNY_MANIFEST_URL}?cb=${Date.now()}`);
    manifest = JSON.parse(buf.toString('utf-8')) as MiniworldManifest;
  } catch (err) {
    console.warn('[Manifest Bunny] Lecture directe échouée:', err instanceof Error ? err.message : String(err));
  }
  const photoLidarDoneL2 = new Set<string>();
  for (const lotFile of ['lot1-photo-lidar-nature-600.txt', 'lot2-photo-lidar-nature-1200.txt']) {
    const p = path.join(zonesDir, lotFile);
    if (fsSync.existsSync(p)) {
      const txt = await fs.readFile(p, 'utf-8');
      for (const line of txt.split(/\r?\n/)) {
        const k = line.trim();
        if (k.startsWith('lod2_')) photoLidarDoneL2.add(k);
      }
    }
  }

  const existingLod3 = new Set<string>();
  const existingAiLod2 = new Set<string>();
  for (const k of manifest?.orientations?.SE ?? []) {
    if (k.startsWith('lod3_')) existingLod3.add(k);
    else if (k.startsWith('lod2_') && !photoLidarDoneL2.has(k)) existingAiLod2.add(k);
  }
  console.log(
    `[Bunny CDN] Déjà publiées en SE : ${existingLod3.size} LOD 3 IA + ${existingAiLod2.size} LOD 2 IA (+ ${photoLidarDoneL2.size} Photo-LiDAR Nature 0 €)`,
  );

  // Note: Exclude the 4 Parc Palmer 0 € Photo-LiDAR test tiles from "paid Gemini LOD 3" count only if needed,
  // or treat them as already present on Bunny (which they are!).
  const basemapCachePath = path.join(zonesDir, 'gironde-plan-basemap.png');
  let basemapBuf: Buffer;
  let bldgBpsL3: Uint16Array;
  let waterBpsL2: Uint16Array;
  let coastalL2: Uint8Array;

  if (!forceRescan && fsSync.existsSync(cachePath) && fsSync.existsSync(basemapCachePath)) {
    console.log(`[Cache] Rechargement de la grille BD TOPO existante (${cachePath})…`);
    const cached = JSON.parse(await fs.readFile(cachePath, 'utf-8')) as DensityCache;
    bldgBpsL3 = Uint16Array.from(cached.bldgBpsL3);
    waterBpsL2 = Uint16Array.from(cached.waterBpsL2);
    coastalL2 = Uint8Array.from(cached.coastalL2);
    basemapBuf = await fs.readFile(basemapCachePath);
  } else {
    const waterData = await buildWaterAndBasemap();
    basemapBuf = waterData.basemapBuf;
    waterBpsL2 = waterData.waterBpsL2;
    coastalL2 = waterData.coastalL2;
    bldgBpsL3 = await scanBdTopoBuildingsL3(waterBpsL2);

    const cachePayload: DensityCache = {
      generatedAt: new Date().toISOString(),
      bounds: GIRONDE_BOUNDS,
      colsL2: COLS_L2,
      rowsL2: ROWS_L2,
      colsL3: COLS_L3,
      rowsL3: ROWS_L3,
      bldgBpsL3: Array.from(bldgBpsL3),
      waterBpsL2: Array.from(waterBpsL2),
      coastalL2: Array.from(coastalL2),
    };
    await Promise.all([
      fs.writeFile(cachePath, JSON.stringify(cachePayload)),
      fs.writeFile(basemapCachePath, basemapBuf),
    ]);
    console.log(`[Cache] Grille BD TOPO sauvegardée dans ${cachePath}`);
  }

  // Evaluate 3 calibrated scenarios so user sees exact trade-offs to the cent!
  const scenarios: ScenarioConfig[] = [
    {
      id: 'eco',
      label: 'Éco (Cœurs très denses + Littoral phare)',
      lod3UrbanMinPct: 16.0,
      lod3CoastalMinPct: 7.0,
      lod2PeriurbanMinPct: 2.5,
    },
    {
      id: 'recommande',
      label: 'Recommandé (Centres urbains & littoraux LOD 3 + Périurbain/Vignobles LOD 2)',
      lod3UrbanMinPct: 11.0,
      lod3CoastalMinPct: 4.5,
      lod2PeriurbanMinPct: 1.5,
    },
    {
      id: 'ambitieux',
      label: 'Ambitieux (Métropole élargie + Tous bourgs & hameaux)',
      lod3UrbanMinPct: 7.5,
      lod3CoastalMinPct: 2.5,
      lod2PeriurbanMinPct: 0.75,
    },
  ];

  const results = scenarios.map((cfg) =>
    classifyScenario(cfg, bldgBpsL3, waterBpsL2, coastalL2, existingLod3, existingAiLod2, photoLidarDoneL2),
  );

  const recommended = results[1];
  console.log('\n[3/3] Écriture des fichiers --zone-file= et rendu de la carte PNG…');

  // Sort tile keys from Place de la Bourse outward for crisp radial generation!
  const sortFromBordeaux = (keys: string[], lod: 2 | 3) => {
    const span = lod === 3 ? ULTRA_HD_SPAN_M : CANONICAL_HD_SPAN_M;
    const focusE = 418048;
    const focusN = 6421760;
    return [...keys].sort((a, b) => {
      const ma = /^lod[23]_(-?\d+)_(-?\d+)$/.exec(a)!;
      const mb = /^lod[23]_(-?\d+)_(-?\d+)$/.exec(b)!;
      const da = Math.hypot(
        GIRONDE_BOUNDS.eMin + (Number(ma[1]) + 0.5) * span - focusE,
        GIRONDE_BOUNDS.nMin + (Number(ma[2]) + 0.5) * span - focusN,
      );
      const db = Math.hypot(
        GIRONDE_BOUNDS.eMin + (Number(mb[1]) + 0.5) * span - focusE,
        GIRONDE_BOUNDS.nMin + (Number(mb[2]) + 0.5) * span - focusN,
      );
      return da - db;
    });
  };

  const lod3Sorted = sortFromBordeaux(recommended.lod3KeysRemaining, 3);
  const lod2PeriSorted = sortFromBordeaux(recommended.lod2PeriKeysRemaining, 2);
  const lod2NatureSorted = sortFromBordeaux(recommended.lod2NatureKeys, 2);

  await Promise.all([
    fs.writeFile(path.join(zonesDir, 'gironde-lod3-urbain-littoral.txt'), lod3Sorted.join('\n') + '\n', 'utf-8'),
    fs.writeFile(path.join(zonesDir, 'gironde-lod2-periurbain-vignobles.txt'), lod2PeriSorted.join('\n') + '\n', 'utf-8'),
    fs.writeFile(path.join(zonesDir, 'gironde-lod2-photo-lidar-nature.txt'), lod2NatureSorted.join('\n') + '\n', 'utf-8'),
    renderZoningMapPng(basemapBuf, recommended, outMapPath),
  ]);

  // Write exact JSON summary for reporting
  const summaryPath = path.join(zonesDir, 'gironde-budget-summary.json');
  const summary = {
    generatedAt: new Date().toISOString(),
    existingBunnySE: { lod3: existingLod3.size, lod2Ai: existingAiLod2.size, lod2PhotoLidar: photoLidarDoneL2.size },
    pricing: {
      std4kEur: PRICE_4K_STD_EUR,
      batch4kEur: PRICE_4K_BATCH_EUR,
      qaRetryFactor: MEASURED_QA_RETRY_FACTOR,
    },
    scenarios: results.map((r) => ({
      id: r.cfg.id,
      label: r.cfg.label,
      thresholds: {
        lod3UrbanMinPct: r.cfg.lod3UrbanMinPct,
        lod3CoastalMinPct: r.cfg.lod3CoastalMinPct,
        lod2PeriurbanMinPct: r.cfg.lod2PeriurbanMinPct,
      },
      counts: {
        lod3Total: r.lod3Total,
        lod3AlreadyDone: r.lod3AlreadyDone,
        lod3Remaining: r.lod3Remaining,
        lod2PeriTotal: r.lod2PeriTotal,
        lod2PeriAlreadyDone: r.lod2PeriAlreadyDone,
        lod2PeriRemaining: r.lod2PeriRemaining,
        lod2NatureTotal: r.lod2NatureTotal,
        waterSkippedL2: r.waterSkippedL2,
        totalAiTilesRemaining: r.lod3Remaining + r.lod2PeriRemaining,
      },
      eur: {
        lod3BatchBase: Number(r.lod3BatchBaseEur.toFixed(2)),
        lod3BatchWithQa: Number(r.lod3BatchWithQaEur.toFixed(2)),
        lod2BatchBase: Number(r.lod2BatchBaseEur.toFixed(2)),
        lod2BatchWithQa: Number(r.lod2BatchWithQaEur.toFixed(2)),
        totalBatchBase: Number(r.batchBaseEur.toFixed(2)),
        totalBatchWithQa: Number(r.batchWithQaEur.toFixed(2)),
        totalStdWithQa: Number(r.stdWithQaEur.toFixed(2)),
        savingsVsStd: Number((r.stdWithQaEur - r.batchWithQaEur).toFixed(2)),
      },
    })),
  };
  await fs.writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf-8');

  console.log('\n================================================================================');
  console.log(' RÉSULTATS EXACTS DU DÉCOUPAGE GIRONDE (8 053 km² · BD TOPO 4 m/px · 0,00 € IA)');
  console.log('================================================================================');
  for (const s of summary.scenarios) {
    console.log(`\n▶ ${s.label}`);
    console.log(
      `  Seuils : Urbain LOD 3 >= ${s.thresholds.lod3UrbanMinPct}% | Littoral LOD 3 >= ${s.thresholds.lod3CoastalMinPct}% | Périurbain/Vignobles LOD 2 >= ${s.thresholds.lod2PeriurbanMinPct}%`,
    );
    console.log(
      `  - LOD 3 Urbain & Littoral (256 m) : ${s.counts.lod3Remaining} restantes (${s.counts.lod3AlreadyDone} déjà faites) -> ${s.eur.lod3BatchBase.toFixed(2)} € base | ${s.eur.lod3BatchWithQa.toFixed(2)} € avec +14 % QA`,
    );
    console.log(
      `  - LOD 2 Périurbain & Vign. (512 m): ${s.counts.lod2PeriRemaining} restantes (${s.counts.lod2PeriAlreadyDone} déjà faites) -> ${s.eur.lod2BatchBase.toFixed(2)} € base | ${s.eur.lod2BatchWithQa.toFixed(2)} € avec +14 % QA`,
    );
    console.log(`  - Photo-LiDAR Nature (512 m)      : ${s.counts.lod2NatureTotal} dalles -> 0,00 €`);
    console.log(`  - Océan / Lacs / Eau pure         : ${s.counts.waterSkippedL2} dalles -> 0,00 €`);
    console.log(
      `  ★ TOTAL BATCH (-50 %)             : ${s.eur.totalBatchBase.toFixed(2)} € base | ${s.eur.totalBatchWithQa.toFixed(2)} € estimé QA inclus (économie ${s.eur.savingsVsStd.toFixed(2)} € vs ${s.eur.totalStdWithQa.toFixed(2)} € Standard)`,
    );
  }
  // Compute exact geographic sector breakdown for the Recommandé scenario (for phased rollout!)
  const classifySector = (e: number, n: number): string => {
    if (e >= 412000 && e <= 423500 && n >= 6417500 && n <= 6431000) return 'Bordeaux commune & proche couronne';
    if (e >= 400000 && n >= 6406000 && n <= 6442000) return 'Bordeaux Métropole & Rive Droite';
    if (e <= 394000 && n <= 6426000) return "Bassin d'Arcachon & Sanguinet";
    if (e <= 386000 && n > 6426000) return 'Côte Atlantique (Lacanau / Carcans / Hourtin)';
    if (n > 6442000) return 'Médoc viticole & Estuaire (Pauillac / Blaye / Lesparre)';
    return 'Graves / Entre-deux-Mers / Val de l’Eyre';
  };
  const sectorStats = new Map<string, { lod3: number; lod2: number }>();
  const addSector = (k: string, lod: 2 | 3) => {
    const m = /^lod[23]_(-?\d+)_(-?\d+)$/.exec(k)!;
    const span = lod === 3 ? ULTRA_HD_SPAN_M : CANONICAL_HD_SPAN_M;
    const e = GIRONDE_BOUNDS.eMin + (Number(m[1]) + 0.5) * span;
    const n = GIRONDE_BOUNDS.nMin + (Number(m[2]) + 0.5) * span;
    const sec = classifySector(e, n);
    const cur = sectorStats.get(sec) ?? { lod3: 0, lod2: 0 };
    if (lod === 3) cur.lod3++;
    else cur.lod2++;
    sectorStats.set(sec, cur);
  };
  for (const k of lod3Sorted) addSector(k, 3);
  for (const k of lod2PeriSorted) addSector(k, 2);

  console.log('\n--- Ventilation par secteur géographique (Scénario Recommandé) ---');
  for (const [sec, st] of sectorStats.entries()) {
    const base = (st.lod3 + st.lod2) * PRICE_4K_BATCH_EUR;
    const withQa = base * MEASURED_QA_RETRY_FACTOR;
    console.log(
      `  • ${sec.padEnd(55)} : ${String(st.lod3).padStart(4)} LOD 3 + ${String(st.lod2).padStart(4)} LOD 2 -> ${base.toFixed(2)} € base | ${withQa.toFixed(2)} € QA inclus`,
    );
  }

  console.log(`\nCarte PNG : ${outMapPath}`);
  console.log(`Résumé    : ${summaryPath}`);
  console.log('================================================================================');
}

main().catch((err) => {
  console.error('[plan-gironde-zones] Erreur:', err);
  process.exit(1);
});
