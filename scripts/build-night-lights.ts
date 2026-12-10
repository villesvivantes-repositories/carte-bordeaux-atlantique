/**
 * Builds dual-resolution real public street-lighting lightmaps (0 EUR, 100% open data)
 * for WebGL2 real-time night rendering across Bordeaux & Gironde (82 x 98 km):
 *
 *   1. Bordeaux Métropole Open Data (exact ±40 cm geolocated lamps, Licence Ouverte):
 *      - bor_ptlum        (30 301 Ville de Bordeaux luminaires: EP public lighting vs 2 558 ILL monuments/quays)
 *      - re_noeudreseau_p (62 235 Bordeaux/Bègles/Bruges/Mérignac/Pessac/Taillan network lamp nodes)
 *   2. IGN Géoplateforme BD TOPO Roads (`TRANSPORTNETWORKS.ROADS` at 6.35 m/px on Métropole & 40 m/px on Gironde):
 *      - Illuminates every real urban street, boulevard, bridge, waterfront promenade & Bordeaux Rocade A630
 *        across Talence, Cenon, Lormont, Floirac, Villenave, Arcachon, Cap Ferret, Libourne, Lacanau,
 *        Blaye, Pauillac & all Gironde villages — masked strictly by BD TOPO building density so forests,
 *        dunes, vineyards & rural roads stay plunged in natural night darkness (trame noire!).
 *   3. Smooth bilinear IGN BD TOPO 4 m/px building density:
 *      - Warm residential window glow (Channel B, zero grid dots!) that dims smoothly after midnight.
 *
 * Output RGB channels:
 *   - R = Warm amber public street lighting (2700-3000K lamps, streets, rocade, bourgs)
 *   - G = Warm white architectural highlights & centers (Bordeaux ILL monuments, bridges, quays, dense centers)
 *   - B = Warm residential urban window glow (bilinear BD TOPO density, dims smoothly after midnight)
 *
 * Outputs:
 *   - public/night-lights/gironde-night-2048.webp   (2048x2048, E: 352256..434176, N: 6381568..6479872)
 *   - public/night-lights/metropole-night-4096.webp (4096x4096, E: 400000..426000, N: 6410000..6436000)
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { GIRONDE_BOUNDS } from '../src/lab3d/tileDataSource';

export const METROPOLE_LIGHT_BOUNDS = {
  eMin: 400000,
  eMax: 426000,
  nMin: 6410000,
  nMax: 6436000,
} as const;

const GIRONDE_W = 4096;
const GIRONDE_H = 4096;
const METRO_W = 4096;
const METRO_H = 4096;

/** Exact IGN official WGS84 (lonDeg, latDeg) -> RGF93 / Lambert-93 (EPSG:2154) projection */
function wgs84ToLambert93(lonDeg: number, latDeg: number): [number, number] {
  const e = 0.0818191910428158;
  const n = 0.725607765053267;
  const C = 11754255.426096;
  const xs = 700000.0;
  const ys = 12655612.049876;
  const lon0 = (3.0 * Math.PI) / 180.0;

  const lon = (lonDeg * Math.PI) / 180.0;
  const lat = (latDeg * Math.PI) / 180.0;
  const sinLat = Math.sin(lat);
  const L =
    0.5 * Math.log((1 + sinLat) / (1 - sinLat)) -
    (e / 2) * Math.log((1 + e * sinLat) / (1 - e * sinLat));
  const R = C * Math.exp(-n * L);
  const gamma = n * (lon - lon0);
  const E = xs + R * Math.sin(gamma);
  const N = ys - R * Math.cos(gamma);
  return [E, N];
}

interface LightCanvas {
  w: number;
  h: number;
  eMin: number;
  eMax: number;
  nMin: number;
  nMax: number;
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
}

function createLightCanvas(w: number, h: number, eMin: number, eMax: number, nMin: number, nMax: number): LightCanvas {
  return {
    w,
    h,
    eMin,
    eMax,
    nMin,
    nMax,
    r: new Float32Array(w * h),
    g: new Float32Array(w * h),
    b: new Float32Array(w * h),
  };
}

/** Smooth radial Gaussian splat at world Lambert-93 (E, N) with physical radius in meters */
function splatWorldLight(
  c: LightCanvas,
  e: number,
  n: number,
  radiusM: number,
  addR: number,
  addG: number,
  addB: number,
): void {
  if (e < c.eMin - radiusM || e > c.eMax + radiusM || n < c.nMin - radiusM || n > c.nMax + radiusM) return;
  const pxPerME = c.w / (c.eMax - c.eMin);
  const pxPerMN = c.h / (c.nMax - c.nMin);
  const fx = (e - c.eMin) * pxPerME;
  // Image row y=0 is NORTH (nMax), y=h-1 is SOUTH (nMin) -> matches Three.js flipY=true!
  const fy = (c.nMax - n) * pxPerMN;
  const rx = Math.max(1.0, radiusM * pxPerME);
  const ry = Math.max(1.0, radiusM * pxPerMN);
  const ix0 = Math.max(0, Math.floor(fx - rx * 1.4));
  const ix1 = Math.min(c.w - 1, Math.ceil(fx + rx * 1.4));
  const iy0 = Math.max(0, Math.floor(fy - ry * 1.4));
  const iy1 = Math.min(c.h - 1, Math.ceil(fy + ry * 1.4));
  const invRx2 = 1.0 / (rx * rx);
  const invRy2 = 1.0 / (ry * ry);

  for (let py = iy0; py <= iy1; py++) {
    const dy = py + 0.5 - fy;
    const dy2 = dy * dy * invRy2;
    const rowOff = py * c.w;
    for (let px = ix0; px <= ix1; px++) {
      const dx = px + 0.5 - fx;
      const d2 = dx * dx * invRx2 + dy2;
      if (d2 > 2.2) continue;
      const wgt = Math.exp(-d2 * 1.85);
      const idx = rowOff + px;
      if (addR > 0) c.r[idx] += addR * wgt;
      if (addG > 0) c.g[idx] += addG * wgt;
      if (addB > 0) c.b[idx] += addB * wgt;
    }
  }
}

async function fetchBufferWithRetry(url: string, attempts = 3): Promise<Buffer> {
  let lastErr: unknown;
  for (let a = 1; a <= attempts; a++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(45_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (a < attempts) await new Promise((r) => setTimeout(r, 800 * a));
    }
  }
  throw lastErr;
}

async function fetchJsonWithRetry<T>(url: string, attempts = 3): Promise<T> {
  const buf = await fetchBufferWithRetry(url, attempts);
  return JSON.parse(buf.toString('utf-8')) as T;
}

async function fetchBordeauxMetropoleLamps(cacheDir: string): Promise<{
  borLamps: Array<{ e: number; n: number; isIll: boolean; isSport: boolean }>;
  metroNodes: Array<[number, number]>;
}> {
  const borCache = path.join(cacheDir, 'bordeaux-bor_ptlum.json');
  const metroCache = path.join(cacheDir, 'bordeaux-re_noeudreseau_p.json');

  let borRaw: Array<{ domaine?: string; categorie?: string; geometrie?: { lon: number; lat: number }; x_long?: string; y_lat?: string }>;
  if (fsSync.existsSync(borCache)) {
    console.log('[1/4] Chargement cache Ville de Bordeaux bor_ptlum…');
    borRaw = JSON.parse(await fs.readFile(borCache, 'utf-8'));
  } else {
    console.log('[1/4] Téléchargement Open Data Ville de Bordeaux (bor_ptlum · 30 301 luminaires)…');
    const url =
      'https://opendata.bordeaux-metropole.fr/api/explore/v2.1/catalog/datasets/bor_ptlum/exports/json?select=domaine,categorie,geometrie';
    borRaw = await fetchJsonWithRetry(url);
    await fs.writeFile(borCache, JSON.stringify(borRaw));
  }

  const borLamps: Array<{ e: number; n: number; isIll: boolean; isSport: boolean }> = [];
  for (const row of borRaw) {
    const lon = row.geometrie?.lon ?? (row.x_long ? Number(row.x_long) : NaN);
    const lat = row.geometrie?.lat ?? (row.y_lat ? Number(row.y_lat) : NaN);
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const [e, n] = wgs84ToLambert93(lon, lat);
    const dom = (row.domaine ?? '').toUpperCase();
    const cat = (row.categorie ?? '').toUpperCase();
    const isIll = dom === 'ILL' || dom === 'EPM' || cat === 'ILL' || cat === 'ASP';
    const isSport = dom === 'SPO';
    borLamps.push({ e, n, isIll, isSport });
  }

  let metroRaw: Array<{ geo_point_2d?: { lon: number; lat: number } }>;
  if (fsSync.existsSync(metroCache)) {
    console.log('[1/4] Chargement cache Bordeaux Métropole re_noeudreseau_p…');
    metroRaw = JSON.parse(await fs.readFile(metroCache, 'utf-8'));
  } else {
    console.log('[1/4] Téléchargement Open Data Bordeaux Métropole (re_noeudreseau_p · 62 235 nœuds éclairage public)…');
    const url =
      'https://opendata.bordeaux-metropole.fr/api/explore/v2.1/catalog/datasets/re_noeudreseau_p/exports/json?select=geo_point_2d';
    metroRaw = await fetchJsonWithRetry(url);
    await fs.writeFile(metroCache, JSON.stringify(metroRaw));
  }

  const metroNodes: Array<[number, number]> = [];
  for (const row of metroRaw) {
    const lon = row.geo_point_2d?.lon;
    const lat = row.geo_point_2d?.lat;
    if (typeof lon !== 'number' || typeof lat !== 'number') continue;
    metroNodes.push(wgs84ToLambert93(lon, lat));
  }

  console.log(
    `  ✓ Bordeaux Open Data : ${borLamps.length} luminaires Ville de Bordeaux (${borLamps.filter((l) => l.isIll).length} mises en lumière ILL) + ${metroNodes.length} nœuds Métropole`,
  );
  return { borLamps, metroNodes };
}

/**
 * Fetches tiled IGN WMS-R `TRANSPORTNETWORKS.ROADS` RGBA mosaic covering any Lambert-93 bounding box
 * (0 EUR, instantaneous, 100% exhaustive BD TOPO road network across every commune of Gironde!).
 */
async function fetchIgnRoadsMosaic(
  cachePath: string,
  eMin: number,
  eMax: number,
  nMin: number,
  nMax: number,
  totalW: number,
  totalH: number,
  gridDiv: number,
): Promise<Buffer> {
  if (fsSync.existsSync(cachePath)) {
    const dec = await sharp(cachePath).ensureAlpha().raw().toBuffer();
    if (dec.length === totalW * totalH * 4) return dec;
  }

  const tileW = Math.round(totalW / gridDiv);
  const tileH = Math.round(totalH / gridDiv);
  const spanE = (eMax - eMin) / gridDiv;
  const spanN = (nMax - nMin) / gridDiv;
  const out = Buffer.alloc(totalW * totalH * 4);

  const tasks: Array<{ gx: number; gy: number }> = [];
  for (let gy = 0; gy < gridDiv; gy++) {
    for (let gx = 0; gx < gridDiv; gx++) {
      tasks.push({ gx, gy });
    }
  }

  await Promise.all(
    tasks.map(async ({ gx, gy }) => {
      // gy=0 is NORTH (top of image), gy=gridDiv-1 is SOUTH
      const te0 = eMin + gx * spanE;
      const te1 = te0 + spanE;
      const tn1 = nMax - gy * spanN;
      const tn0 = tn1 - spanN;
      const url =
        `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
        `&LAYERS=TRANSPORTNETWORKS.ROADS&STYLES=&CRS=EPSG:2154` +
        `&BBOX=${te0},${tn0},${te1},${tn1}&WIDTH=${tileW}&HEIGHT=${tileH}&FORMAT=image/png&TRANSPARENT=TRUE`;
      const png = await fetchBufferWithRetry(url);
      const raw = await sharp(png).ensureAlpha().raw().toBuffer();
      for (let y = 0; y < tileH; y++) {
        const dstOff = ((gy * tileH + y) * totalW + gx * tileW) * 4;
        const srcOff = y * tileW * 4;
        raw.copy(out, dstOff, srcOff, srcOff + tileW * 4);
      }
    }),
  );

  await sharp(out, { raw: { width: totalW, height: totalH, channels: 4 } })
    .png({ compressionLevel: 6 })
    .toFile(cachePath);
  return out;
}

interface DensityCache {
  colsL2: number;
  rowsL2: number;
  colsL3: number;
  rowsL3: number;
  bldgBpsL3: number[];
  waterBpsL2: number[];
  coastalL2: number[];
}

/** Smooth bilinear sampling of the 256 m BD TOPO building density grid + local 3x3 urban neighborhood peak */
function makeDensitySampler(density: DensityCache) {
  const { colsL3, rowsL3, colsL2, rowsL2, bldgBpsL3, waterBpsL2, coastalL2 } = density;
  // Precompute soft 3x3 smoothed building density (0..100%) so towns & neighborhoods have ZERO grid dots!
  const smoothPct = new Float32Array(colsL3 * rowsL3);
  const localMaxPct = new Float32Array(colsL3 * rowsL3);
  for (let y = 0; y < rowsL3; y++) {
    for (let x = 0; x < colsL3; x++) {
      let sum = 0;
      let wSum = 0;
      let mx = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= rowsL3) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= colsL3) continue;
          const v = bldgBpsL3[ny * colsL3 + nx] / 100;
          const w = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
          sum += v * w;
          wSum += w;
          if (v > mx) mx = v;
        }
      }
      smoothPct[y * colsL3 + x] = sum / wSum;
      localMaxPct[y * colsL3 + x] = mx;
    }
  }

  const sampleBilinear = (arr: Float32Array, e: number, n: number): number => {
    const fx = (e - GIRONDE_BOUNDS.eMin) / 256 - 0.5;
    const fy = (n - GIRONDE_BOUNDS.nMin) / 256 - 0.5;
    const x0 = Math.max(0, Math.min(colsL3 - 2, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(rowsL3 - 2, Math.floor(fy)));
    const ux = Math.max(0, Math.min(1, fx - x0));
    const uy = Math.max(0, Math.min(1, fy - y0));
    const r0 = y0 * colsL3;
    const r1 = (y0 + 1) * colsL3;
    return (
      (arr[r0 + x0] * (1 - ux) + arr[r0 + x0 + 1] * ux) * (1 - uy) +
      (arr[r1 + x0] * (1 - ux) + arr[r1 + x0 + 1] * ux) * uy
    );
  };

  const sampleWaterCoastal = (e: number, n: number): { waterPct: number; isCoastal: boolean } => {
    const ix2 = Math.max(0, Math.min(colsL2 - 1, Math.floor((e - GIRONDE_BOUNDS.eMin) / 512)));
    const iy2 = Math.max(0, Math.min(rowsL2 - 1, Math.floor((n - GIRONDE_BOUNDS.nMin) / 512)));
    return {
      waterPct: waterBpsL2[iy2 * colsL2 + ix2] / 100,
      isCoastal: coastalL2[iy2 * colsL2 + ix2] === 1,
    };
  };

  return {
    bldgPct: (e: number, n: number) => sampleBilinear(smoothPct, e, n),
    localMaxPct: (e: number, n: number) => sampleBilinear(localMaxPct, e, n),
    waterCoastal: sampleWaterCoastal,
  };
}

/** Separable 2-pass small Gaussian halo on a Float32 channel so crisp roads get realistic soft street-lamp pools */
function addSoftHalo(src: Float32Array, dst: Float32Array, w: number, h: number, weight: number, passes: number): void {
  let cur = new Float32Array(src);
  let tmp = new Float32Array(w * h);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      const rOff = y * w;
      for (let x = 0; x < w; x++) {
        const xm = Math.max(0, x - 1);
        const xp = Math.min(w - 1, x + 1);
        tmp[rOff + x] = (cur[rOff + xm] + 2 * cur[rOff + x] + cur[rOff + xp]) * 0.25;
      }
    }
    for (let y = 0; y < h; y++) {
      const ym = Math.max(0, y - 1) * w;
      const yc = y * w;
      const yp = Math.min(h - 1, y + 1) * w;
      for (let x = 0; x < w; x++) {
        cur[yc + x] = (tmp[ym + x] + 2 * tmp[yc + x] + tmp[yp + x]) * 0.25;
      }
    }
  }
  for (let i = 0; i < dst.length; i++) {
    dst[i] += cur[i] * weight;
  }
}

async function applyIgnRoadsAndUrbanGlow(
  canvas: LightCanvas,
  roadsRgba: Buffer,
  sampler: ReturnType<typeof makeDensitySampler>,
  isHdMetropole: boolean,
): Promise<void> {
  const { w, h, eMin, eMax, nMin, nMax } = canvas;
  const spanE = eMax - eMin;
  const spanN = nMax - nMin;
  const roadR = new Float32Array(w * h);
  const roadG = new Float32Array(w * h);

  for (let py = 0; py < h; py++) {
    const n = nMax - ((py + 0.5) / h) * spanN;
    const rowOff = py * w;
    for (let px = 0; px < w; px++) {
      const idx = rowOff + px;
      const e = eMin + ((px + 0.5) / w) * spanE;
      const bPct = sampler.bldgPct(e, n);
      const maxPct = sampler.localMaxPct(e, n);
      const { waterPct, isCoastal } = sampler.waterCoastal(e, n);

      // Smooth bilinear residential window glow (Channel B) — ZERO light in forests/fields/water!
      if (bPct > 1.4 && waterPct < 82) {
        const winGlow = Math.min(1.0, Math.pow(Math.max(0, (bPct - 1.4) / 22.0), 0.85));
        canvas.b[idx] += winGlow * (isHdMetropole ? 0.52 : 0.48);
      }

      // Check IGN BD TOPO Road pixel (`TRANSPORTNETWORKS.ROADS` transparent RGBA)
      const p4 = idx * 4;
      const a = roadsRgba[p4 + 3];
      if (a < 95) continue;

      const rr = roadsRgba[p4];
      const gg = roadsRgba[p4 + 1];
      const bb = roadsRgba[p4 + 2];
      // Classify road hierarchy from IGN TRANSPORTNETWORKS.ROADS styling:
      const isMotorwayRedOrange = rr > 180 && rr - bb > 75 && gg < 195;
      const isSecondaryYellow = rr > 195 && gg > 165 && rr - bb > 55;
      const inRocadeZone = e >= 404500 && e <= 424500 && n >= 6414000 && n <= 6433500;
      const isGaronneBridge =
        inRocadeZone && waterPct > 30 && (isMotorwayRedOrange || isSecondaryYellow || (rr > 180 && gg > 180 && bb > 180));

      // STRICT URBAN-ONLY RULE (matching real French street lighting!):
      // Rural departmental roads & countryside highways between villages are UNLIT (0)!
      // Only illuminate streets inside actual built-up towns/villages (bPct >= 2.8%) + Bordeaux Rocade A630 + Garonne bridges!
      const isLitUrbanRoad =
        isGaronneBridge ||
        (isMotorwayRedOrange && inRocadeZone) ||
        (bPct >= 2.8 && (isMotorwayRedOrange || isSecondaryYellow || bPct >= 3.4));
      if (!isLitUrbanRoad) continue;

      // Avoid double-saturating streets where Bordeaux Métropole already gave exact ±40 cm geolocated lamps!
      const existingLamp = canvas.r[idx];
      const fillFactor = existingLamp > 0.25 ? 0.16 : 1.0;

      // Match Bordeaux Métropole's delicate fine intensity everywhere across Gironde (zero thick searchlight beams!)
      const urbanStrength = Math.min(1.0, Math.pow(Math.max(0, (bPct - 2.2) / 14.0), 0.72));
      const baseScale = isHdMetropole ? 0.85 : 0.52;
      const roadWeight = (a / 255) * fillFactor * (isGaronneBridge || inRocadeZone ? 0.92 : urbanStrength) * baseScale;
      if (isGaronneBridge) {
        roadR[idx] += 0.78 * roadWeight;
        roadG[idx] += 0.88 * roadWeight;
      } else if (isMotorwayRedOrange) {
        roadR[idx] += 0.78 * roadWeight;
        roadG[idx] += 0.18 * roadWeight;
      } else if (isSecondaryYellow) {
        roadR[idx] += 0.62 * roadWeight;
        roadG[idx] += (isCoastal || bPct > 14 ? 0.20 : 0.08) * roadWeight;
      } else {
        roadR[idx] += 0.50 * roadWeight;
        roadG[idx] += (bPct > 16 || isCoastal ? 0.16 : 0.05) * roadWeight;
      }
    }
  }

  // Keep roads razor-fine & delicate on BOTH Gironde 4096 and Métropole 4096 (NO fat multi-pass blur outside Bordeaux!)
  for (let i = 0; i < w * h; i++) {
    canvas.r[i] += roadR[i] * (isHdMetropole ? 0.46 : 0.44);
    canvas.g[i] += roadG[i] * (isHdMetropole ? 0.38 : 0.36);
  }
  if (isHdMetropole) {
    addSoftHalo(roadR, canvas.r, w, h, 0.26, 1);
    addSoftHalo(roadG, canvas.g, w, h, 0.22, 1);
  }
}

async function encodeLightCanvasToWebp(c: LightCanvas, outPath: string, quality: number): Promise<void> {
  const rgb = new Uint8Array(c.w * c.h * 3);
  const compress = (v: number): number => {
    if (v <= 0) return 0;
    const mapped = 1 - Math.exp(-v * 1.15);
    return Math.min(255, Math.max(0, Math.round(Math.pow(mapped, 0.86) * 255)));
  };
  let litPx = 0;
  for (let i = 0; i < c.w * c.h; i++) {
    const r = compress(c.r[i]);
    const g = compress(c.g[i]);
    const b = compress(c.b[i]);
    rgb[i * 3] = r;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = b;
    if (r > 12 || g > 12 || b > 12) litPx++;
  }
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await sharp(rgb, { raw: { width: c.w, height: c.h, channels: 3 } })
    .webp({ quality, effort: 5 })
    .toFile(outPath);
  const st = await fs.stat(outPath);
  console.log(
    `  ✓ Écrit ${path.relative(process.cwd(), outPath)} (${c.w}×${c.h}, ${(st.size / 1024).toFixed(0)} Ko, ${((litPx / (c.w * c.h)) * 100).toFixed(2)} % pixels éclairés)`,
  );
}

async function main() {
  const cacheDir = path.resolve(process.cwd(), 'scripts', 'zones', 'night-cache');
  const densityPath = path.resolve(process.cwd(), 'scripts', 'zones', 'gironde-bdtopo-density.json');
  await fs.mkdir(cacheDir, { recursive: true });

  const density = JSON.parse(await fs.readFile(densityPath, 'utf-8')) as DensityCache;
  const sampler = makeDensitySampler(density);

  const gironde = createLightCanvas(
    GIRONDE_W,
    GIRONDE_H,
    GIRONDE_BOUNDS.eMin,
    GIRONDE_BOUNDS.eMax,
    GIRONDE_BOUNDS.nMin,
    GIRONDE_BOUNDS.nMax,
  );
  const metro = createLightCanvas(
    METRO_W,
    METRO_H,
    METROPOLE_LIGHT_BOUNDS.eMin,
    METROPOLE_LIGHT_BOUNDS.eMax,
    METROPOLE_LIGHT_BOUNDS.nMin,
    METROPOLE_LIGHT_BOUNDS.nMax,
  );

  // 1. Real Bordeaux Métropole Open Data (92 536 exact ±40 cm geolocated lamps — fine pinpoint pools!)
  const { borLamps, metroNodes } = await fetchBordeauxMetropoleLamps(cacheDir);
  for (const [e, n] of metroNodes) {
    splatWorldLight(gironde, e, n, 30, 0.16, 0.03, 0);
    splatWorldLight(metro, e, n, 7.2, 0.54, 0.09, 0);
  }
  for (const lamp of borLamps) {
    if (lamp.isIll) {
      splatWorldLight(gironde, lamp.e, lamp.n, 38, 0.22, 0.44, 0);
      splatWorldLight(metro, lamp.e, lamp.n, 9.5, 0.36, 0.88, 0);
    } else if (lamp.isSport) {
      splatWorldLight(gironde, lamp.e, lamp.n, 36, 0.12, 0.22, 0);
      splatWorldLight(metro, lamp.e, lamp.n, 11.0, 0.22, 0.55, 0);
    } else {
      splatWorldLight(gironde, lamp.e, lamp.n, 28, 0.19, 0.04, 0);
      splatWorldLight(metro, lamp.e, lamp.n, 6.8, 0.64, 0.12, 0);
    }
  }

  // 2. IGN BD TOPO `TRANSPORTNETWORKS.ROADS` across ALL of Gironde (4096 px = 20 m/px!) + HD Métropole (4096 px = 6.35 m/px!)
  console.log('[2/4] Téléchargement réseau routier IGN BD TOPO (TRANSPORTNETWORKS.ROADS · Gironde 4096 px + Métropole 4096 px)…');
  const [girondeRoads, metroRoads] = await Promise.all([
    fetchIgnRoadsMosaic(
      path.join(cacheDir, 'ign-roads-gironde-4096.png'),
      GIRONDE_BOUNDS.eMin,
      GIRONDE_BOUNDS.eMax,
      GIRONDE_BOUNDS.nMin,
      GIRONDE_BOUNDS.nMax,
      GIRONDE_W,
      GIRONDE_H,
      4,
    ),
    fetchIgnRoadsMosaic(
      path.join(cacheDir, 'ign-roads-metro-4096.png'),
      METROPOLE_LIGHT_BOUNDS.eMin,
      METROPOLE_LIGHT_BOUNDS.eMax,
      METROPOLE_LIGHT_BOUNDS.nMin,
      METROPOLE_LIGHT_BOUNDS.nMax,
      METRO_W,
      METRO_H,
      4,
    ),
  ]);

  // 3. Fuse roads + exact BD TOPO bilinear residential window glow (zero grid dots, strict trame noire in forests/dunes!)
  console.log('[3/4] Fusion rues éclairées IGN BD TOPO + trame noire forêts/dunes + fenêtres résidentielles…');
  await applyIgnRoadsAndUrbanGlow(gironde, girondeRoads, sampler, false);
  await applyIgnRoadsAndUrbanGlow(metro, metroRoads, sampler, true);

  // 4. Encode compact high-quality WebP textures for WebGL2!
  console.log('[4/4] Encodage WebP des lightmaps nocturnes pour WebGL2…');
  const outDir = path.resolve(process.cwd(), 'public', 'night-lights');
  await Promise.all([
    encodeLightCanvasToWebp(gironde, path.join(outDir, 'gironde-night-2048.webp'), 88),
    encodeLightCanvasToWebp(metro, path.join(outDir, 'metropole-night-4096.webp'), 88),
  ]);
  console.log('✓ Terminé : lightmaps nocturnes prêtes dans public/night-lights/');
}

main().catch((err) => {
  console.error('[build-night-lights] Erreur:', err);
  process.exit(1);
});
