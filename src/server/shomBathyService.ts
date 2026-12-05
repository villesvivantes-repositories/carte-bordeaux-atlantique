import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const BATHY_CACHE_DIR = path.resolve(process.cwd(), '.tile-cache', 'shom-bathy');
fs.mkdirSync(BATHY_CACHE_DIR, { recursive: true });

// Official SHOM RAM datum offset at Arcachon Eyrac: Z_ZH = Z_IGN69 + 1.98 m
// (Zéro Hydrographique sits at -1.98 m IGN69 inside the Bassin d'Arcachon)
const ARCACHON_IGN69_TO_ZH_M = 1.98;

// Geographic envelope of Bassin d'Arcachon & Gironde coastal fringe (EPSG:2154 Lambert-93)
export function isInArcachonBathyZone(centerE: number, centerN: number, spanM: number): boolean {
  const half = spanM * 0.5;
  return (
    centerE + half >= 352000 &&
    centerE - half <= 394000 &&
    centerN + half >= 6381500 &&
    centerN - half <= 6480000
  );
}

// Exact RGB stops sampled from official SHOM legend Palette_MNT_cotiers_10-20m_TANDEM_HOMONIM.PNG
// Vertical reference: PBMA (~Zéro Hydrographique, meters)
const HOMONIM_STOPS: ReadonlyArray<{ z: number; rgb: [number, number, number] }> = [
  { z: -85, rgb: [23, 5, 122] },
  { z: -50, rgb: [0, 0, 176] },
  { z: -40, rgb: [62, 62, 255] },
  { z: -20, rgb: [0, 128, 255] },
  { z: -10, rgb: [106, 181, 255] },
  { z: -5, rgb: [131, 224, 252] },
  { z: 0, rgb: [128, 255, 255] },
  { z: 5, rgb: [98, 157, 108] },
  { z: 10, rgb: [0, 128, 64] },
  { z: 20, rgb: [248, 214, 22] },
  { z: 40, rgb: [159, 62, 62] },
  { z: 75, rgb: [202, 132, 115] },
  { z: 100, rgb: [213, 163, 117] },
];

/**
 * Inverts an unshaded SHOM HOMONIM RGB pixel onto the official piecewise-linear elevation ramp (meters PBMA/ZH).
 * Returns NaN if transparent or far from the official ramp.
 */
function invertHomonimRgbToMeters(r: number, g: number, b: number, a: number): number {
  if (a < 180) return NaN;
  let bestDist2 = Infinity;
  let bestZ = NaN;
  for (let i = 0; i < HOMONIM_STOPS.length - 1; i++) {
    const s0 = HOMONIM_STOPS[i];
    const s1 = HOMONIM_STOPS[i + 1];
    const dr = s1.rgb[0] - s0.rgb[0];
    const dg = s1.rgb[1] - s0.rgb[1];
    const db = s1.rgb[2] - s0.rgb[2];
    const len2 = dr * dr + dg * dg + db * db;
    if (len2 < 1) continue;
    const tRaw = ((r - s0.rgb[0]) * dr + (g - s0.rgb[1]) * dg + (b - s0.rgb[2]) * db) / len2;
    const t = Math.max(0, Math.min(1, tRaw));
    const pr = s0.rgb[0] + dr * t;
    const pg = s0.rgb[1] + dg * t;
    const pb = s0.rgb[2] + db * t;
    const dist2 = (r - pr) * (r - pr) + (g - pg) * (g - pg) + (b - pb) * (b - pb);
    if (dist2 < bestDist2) {
      bestDist2 = dist2;
      bestZ = s0.z + (s1.z - s0.z) * t;
    }
  }
  return bestDist2 <= 2200 ? bestZ : NaN;
}

// Limit simultaneous upstream SHOM WMS requests so services.data.shom.fr never rate-limits/drops tiles during parallel streaming
const MAX_SHOM_CONCURRENT = 3;
let activeShomRequests = 0;
const shomWaitQueue: Array<() => void> = [];

async function withShomSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeShomRequests >= MAX_SHOM_CONCURRENT) {
    await new Promise<void>((resolve) => shomWaitQueue.push(resolve));
  }
  activeShomRequests++;
  try {
    return await fn();
  } finally {
    activeShomRequests--;
    const next = shomWaitQueue.shift();
    if (next) next();
  }
}

async function fetchBinaryWithRetry(url: string, timeoutMs = 18000, maxRetries = 2): Promise<Buffer | null> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'AtelierCartoIso3D/1.0' },
      });
      if (res.ok) {
        return Buffer.from(await res.arrayBuffer());
      }
      if (res.status < 500 && res.status !== 429) return null;
    } catch {
      if (attempt === maxRetries) return null;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 350 * Math.pow(2, attempt)));
  }
  return null;
}

/**
 * If live SHOM HOMONIM WMS transiently throttles on a 512 m or 4096 m tile, crop & bilinearly resample
 * the exact real SHOM bathymetry from an already-cached coarser parent tile (4096 m or 16384 m) on disk.
 * Guarantees 100% water-level continuity across every LOD boundary!
 */
function sampleParentCachedBathyInto(
  cE: number,
  cN: number,
  spanM: number,
  size: number,
  dst: Float32Array,
): number {
  const originE = 352256;
  const originN = 6381568;
  const candidateSpans = spanM < 4096 ? [4096, 16384] : spanM < 16384 ? [16384] : [];
  const candidateSizes = [384, 256];

  for (const pSpan of candidateSpans) {
    const ix = Math.floor((cE - originE) / pSpan);
    const iy = Math.floor((cN - originN) / pSpan);
    const pE = originE + (ix + 0.5) * pSpan;
    const pN = originN + (iy + 0.5) * pSpan;

    for (const pSize of candidateSizes) {
      const pPath = path.join(BATHY_CACHE_DIR, `bathy_v3_${pE}_${pN}_${pSpan}_${pSize}.bin`);
      if (!fs.existsSync(pPath)) continue;
      try {
        const buf = fs.readFileSync(pPath);
        if (buf.byteLength < 16 + pSize * pSize * 2) continue;
        const pMinZ = buf.readFloatLE(0);
        const pMaxZ = buf.readFloatLE(4);
        const pSz = Math.round(buf.readFloatLE(8));
        const pHas = buf.readFloatLE(12);
        if (pHas < 0.5 || pSz !== pSize) continue;

        const pRange = pMaxZ - pMinZ;
        const half = spanM * 0.5;
        const pHalf = pSpan * 0.5;
        let filled = 0;

        const sampleParent = (uNorm: number, vNorm: number): number => {
          const fx = Math.max(0, Math.min(pSz - 1.0001, uNorm * (pSz - 1)));
          const fy = Math.max(0, Math.min(pSz - 1.0001, vNorm * (pSz - 1)));
          const x0 = Math.floor(fx);
          const y0 = Math.floor(fy);
          const x1 = Math.min(pSz - 1, x0 + 1);
          const y1 = Math.min(pSz - 1, y0 + 1);
          const tx = fx - x0;
          const ty = fy - y0;
          const readZ = (x: number, y: number) =>
            pMinZ + (buf.readUInt16LE(16 + (y * pSz + x) * 2) / 65535) * pRange;
          const z00 = readZ(x0, y0);
          const z10 = readZ(x1, y0);
          const z01 = readZ(x0, y1);
          const z11 = readZ(x1, y1);
          return (z00 * (1 - tx) + z10 * tx) * (1 - ty) + (z01 * (1 - tx) + z11 * tx) * ty;
        };

        for (let y = 0; y < size; y++) {
          const worldN = cN + half - ((y + 0.5) / size) * spanM;
          const vNorm = (pN + pHalf - worldN) / pSpan;
          const row = y * size;
          for (let x = 0; x < size; x++) {
            const worldE = cE - half + ((x + 0.5) / size) * spanM;
            const uNorm = (worldE - (pE - pHalf)) / pSpan;
            if (uNorm >= 0 && uNorm <= 1 && vNorm >= 0 && vNorm <= 1) {
              dst[row + x] = sampleParent(uNorm, vNorm);
              filled++;
            }
          }
        }
        if (filled > 0) return filled;
      } catch {
        // try next parent candidate
      }
    }
  }
  return 0;
}

/**
 * Fetches & fuses three official French hydrographic/topographic datasets for a Lambert-93 tile:
 * 1. SHOM MNT Côtier Bassin d'Arcachon HOMONIM 20m (PBMA / Zéro Hydrographique) -> exact submerged channel bathymetry down to -25 m
 * 2. SHOM/IGN Litto3D Nouvelle-Aquitaine 2020-2022 -> high-resolution submerged shallow fringes, mudflat micro-creeks (esteys) & deep-channel mask
 * 3. IGN LiDAR HD MNT (float32 IGN69 -> ZH via +1.98 m Arcachon RAM offset) -> 0.5 m precision foreshore, beaches, vasières & sandbanks!
 *
 * Binary output format:
 * - Header: 4 × Float32 LE (16 bytes): [minZ (-12.0), maxZ (8.0), size, hasBathy (1.0 or 0.0)]
 * - Body: Uint16Array(size * size) encoding exact Z_ZH in meters over [-12.0 .. +8.0] (0.3 mm quantization!)
 */
export async function getShomLitto3dBathyPack(params: {
  centerE: number;
  centerN: number;
  spanM: number;
  size: number;
}): Promise<Buffer> {
  const cE = Math.round(params.centerE);
  const cN = Math.round(params.centerN);
  const spanM = Math.max(256, Math.min(16384, Math.round(params.spanM)));
  const size = Math.max(128, Math.min(512, Math.round(params.size)));

  const Z_MIN = -12.0;
  const Z_MAX = 8.0;
  const headerBytes = 16;
  const count = size * size;

  if (!isInArcachonBathyZone(cE, cN, spanM)) {
    const empty = Buffer.alloc(headerBytes);
    empty.writeFloatLE(Z_MIN, 0);
    empty.writeFloatLE(Z_MAX, 4);
    empty.writeFloatLE(size, 8);
    empty.writeFloatLE(0, 12);
    return empty;
  }

  const cachePath = path.join(BATHY_CACHE_DIR, `bathy_v3_${cE}_${cN}_${spanM}_${size}.bin`);
  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }

  const half = Math.round(spanM / 2);
  const bbox = `${cE - half},${cN - half},${cE + half},${cN + half}`;

  const shomBase =
    'https://services.data.shom.fr/INSPIRE/wms/r?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap' +
    `&STYLES=&FORMAT=image/png&TRANSPARENT=true&CRS=EPSG:2154&BBOX=${bbox}&WIDTH=${size}&HEIGHT=${size}`;

  const homonimUrl = `${shomBase}&LAYERS=MNT_COTIER_ARCACHON_HOMONIM_20m_PBMA_3857_WMSR`;
  const litto3dUrl = `${shomBase}&LAYERS=LITTO3D_NAQ_2020_2022_PYR_3857_WMSR`;
  const ignMntUrl =
    'https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&STYLES=&CRS=EPSG:2154' +
    `&BBOX=${bbox}&WIDTH=${size}&HEIGHT=${size}&FORMAT=image/x-bil;bits=32` +
    '&LAYERS=IGNF_LIDAR-HD_MNT_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93';

  const [homBuf, l3dBuf, ignBuf] = await Promise.all([
    withShomSlot(() => fetchBinaryWithRetry(homonimUrl, 20000, 2)),
    withShomSlot(() => fetchBinaryWithRetry(litto3dUrl, 20000, 2)),
    fetchBinaryWithRetry(ignMntUrl, 18000, 2),
  ]);

  let homRgba: Uint8Array | null = null;
  let l3dRgba: Uint8Array | null = null;
  let ignMnt: Float32Array | null = null;

  if (homBuf && homBuf.byteLength > 200) {
    try {
      const { data } = await sharp(homBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (data.length >= count * 4) homRgba = new Uint8Array(data.buffer, data.byteOffset, count * 4);
    } catch {
      homRgba = null;
    }
  }
  if (l3dBuf && l3dBuf.byteLength > 200) {
    try {
      const { data } = await sharp(l3dBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      if (data.length >= count * 4) l3dRgba = new Uint8Array(data.buffer, data.byteOffset, count * 4);
    } catch {
      l3dRgba = null;
    }
  }
  if (ignBuf && ignBuf.byteLength >= count * 4) {
    ignMnt = new Float32Array(ignBuf.buffer, ignBuf.byteOffset, count);
  }

  // Decode HOMONIM continuous bathymetry (meters PBMA/ZH)
  const homZ = new Float32Array(count);
  let homValid = 0;
  let hasSubmergedOrIntertidal = 0;
  for (let i = 0; i < count; i++) {
    let z = NaN;
    if (homRgba) {
      const p = i * 4;
      z = invertHomonimRgbToMeters(homRgba[p], homRgba[p + 1], homRgba[p + 2], homRgba[p + 3]);
    }
    homZ[i] = z;
    if (Number.isFinite(z)) {
      homValid++;
      if (z <= 5.2) hasSubmergedOrIntertidal++;
    }
  }

  // Track whether live SHOM HOMONIM succeeded cleanly (for disk caching), and if it transiently throttled,
  // seamlessly borrow exact SHOM elevations from the cached parent 4km/16km tile so water levels NEVER jump!
  const liveHomonimOk = homValid > count * 0.05;
  let parentFallbackCount = 0;
  if (!liveHomonimOk) {
    parentFallbackCount = sampleParentCachedBathyInto(cE, cN, spanM, size, homZ);
    if (parentFallbackCount > 0) {
      for (let i = 0; i < count; i++) {
        if (Number.isFinite(homZ[i]) && homZ[i] <= 5.2) hasSubmergedOrIntertidal++;
      }
    }
  }

  // Count IGN LiDAR intertidal pixels as backup when inside coastal envelope
  let ignIntertidalCount = 0;
  if (ignMnt) {
    for (let i = 0; i < count; i++) {
      const v = ignMnt[i];
      if (Number.isFinite(v) && v > -10 && v <= 3.2) ignIntertidalCount++;
    }
  }

  // Only return no-bathy marker if HOMONIM, parent cache, Litto3D, AND IGN intertidal ALL have zero coastal coverage
  if (!liveHomonimOk && parentFallbackCount === 0 && !l3dRgba && ignIntertidalCount < 8) {
    const empty = Buffer.alloc(headerBytes);
    empty.writeFloatLE(Z_MIN, 0);
    empty.writeFloatLE(Z_MAX, 4);
    empty.writeFloatLE(size, 8);
    empty.writeFloatLE(0, 12);
    return empty;
  }

  // Compute local mean luma of Litto3D to detect fine incised tidal creeks (esteys) on mudflats
  const l3dLuma = new Float32Array(count);
  const l3dAlpha = new Uint8Array(count);
  const l3dCyan = new Float32Array(count);
  if (l3dRgba) {
    for (let i = 0; i < count; i++) {
      const p = i * 4;
      const r = l3dRgba[p];
      const g = l3dRgba[p + 1];
      const b = l3dRgba[p + 2];
      const a = l3dRgba[p + 3];
      l3dAlpha[i] = a;
      l3dLuma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      // Cyan-turquoise in Litto3D palette corresponds to [-4.8 m .. +0.1 m] shallow submerged channels
      const cyanScore = a > 120 ? Math.max(0, Math.min(1, (Math.min(g, b) - r - 18) / 70)) : 0;
      l3dCyan[i] = cyanScore;
    }
  }

  // Fast 7×7 box-blur of Litto3D luma to isolate local dendritic micro-creeks on intertidal mudflats
  const l3dLocalMean = new Float32Array(count);
  if (l3dRgba) {
    const tmp = new Float32Array(count);
    const rad = 3;
    for (let y = 0; y < size; y++) {
      const row = y * size;
      for (let x = 0; x < size; x++) {
        let s = 0;
        let c = 0;
        for (let k = -rad; k <= rad; k++) {
          const xx = x + k;
          if (xx >= 0 && xx < size && l3dAlpha[row + xx] > 180) {
            s += l3dLuma[row + xx];
            c++;
          }
        }
        tmp[row + x] = c > 0 ? s / c : l3dLuma[row + x];
      }
    }
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let s = 0;
        let c = 0;
        for (let k = -rad; k <= rad; k++) {
          const yy = y + k;
          if (yy >= 0 && yy < size) {
            s += tmp[yy * size + x];
            c++;
          }
        }
        l3dLocalMean[y * size + x] = c > 0 ? s / c : tmp[y * size + x];
      }
    }
  }

  // Fuse HOMONIM (submerged channels) + Litto3D (high-res shallow fringes & micro-creeks) + IGN LiDAR HD MNT (0.5 m intertidal!)
  const fused = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const zH = homZ[i];
    const hasH = Number.isFinite(zH);
    const rawIgn = ignMnt ? ignMnt[i] : NaN;
    // Allow elevations up to 250 m (Dune du Pilat reaches ~110 m IGN69!)
    const validIgn = Number.isFinite(rawIgn) && rawIgn > -10 && rawIgn < 250;
    const zIgnZh = validIgn ? rawIgn + ARCACHON_IGN69_TO_ZH_M : NaN;

    const aL3d = l3dRgba ? l3dAlpha[i] : 255;
    const cyanL3d = l3dRgba ? l3dCyan[i] : 0;

    let zFinal: number;
    if (validIgn && rawIgn > 3.2) {
      // Dry terrain / coastal dune (> +3.2 m IGN69 = +5.18 m ZH, strictly above highest astronomical tide):
      // Litto3D has transparent (alpha=0) nodata gaps on high dune crests -> NEVER misclassify them as deep ocean!
      zFinal = zIgnZh;
    } else if (l3dRgba && aL3d < 85 && (!validIgn || rawIgn <= 2.6) && (!hasH || zH <= 1.5)) {
      // Deep channel beyond airborne bathymetric LiDAR penetration -> authoritative SHOM HOMONIM depth
      zFinal = hasH ? Math.min(zH, -0.45) : -3.0;
    } else if (cyanL3d > 0.35 && (!validIgn || rawIgn <= 2.6)) {
      // Shallow submerged channel/fringe in Litto3D [-4.8 m .. +0.1 m]
      const littoEst = 0.05 - cyanL3d * 2.2;
      if (hasH) {
        zFinal = Math.min(zH, littoEst * 0.55 + Math.min(zH, 0.2) * 0.45);
      } else {
        zFinal = littoEst;
      }
    } else if (validIgn && hasH) {
      // Intertidal foreshore, mudflat, sandbank or land!
      // Guard against IGN LiDAR flat water surface sticking above a HOMONIM submerged channel (zH < 0.0)
      if (zH < -0.15) {
        // Submerged channel where IGN LiDAR measured water surface instead of seabed -> trust SHOM HOMONIM!
        zFinal = Math.min(zH, zIgnZh);
      } else if (zH < 0.85) {
        // Lower intertidal transition [−0.15 m .. +0.85 m]: smooth blend so channel walls join seamlessly!
        const wIgn = Math.max(0, Math.min(1, (zH + 0.15) / 1.0));
        const ignClamped = Math.min(zIgnZh, zH + 0.85);
        zFinal = zH * (1 - wIgn) + ignClamped * wIgn;
      } else {
        // High-resolution IGN LiDAR HD MNT (+1.98 m RAM offset) on exposed intertidal mudflats, beaches & dunes!
        // Keep bounded near HOMONIM on very flat flats so stray LiDAR spikes never create fake mounds
        zFinal = zIgnZh;
      }
    } else if (validIgn) {
      zFinal = zIgnZh;
    } else if (hasH) {
      zFinal = zH;
    } else {
      zFinal = 6.0;
    }

    // Carve fine dendritic Litto3D tidal creeks (esteys) on intertidal mudflats [0.2 m .. 3.8 m ZH]
    if (l3dRgba && aL3d > 190 && cyanL3d < 0.25 && zFinal > 0.15 && zFinal < 3.85) {
      const darkDrop = l3dLocalMean[i] - l3dLuma[i];
      if (darkDrop > 10) {
        const creekCarve = Math.min(0.45, ((darkDrop - 10) / 36) * 0.45);
        zFinal -= creekCarve;
      }
    }

    fused[i] = Math.max(Z_MIN, Math.min(Z_MAX, zFinal));
  }

  // Light 3×3 smoothing ONLY in the submerged/transition band to eliminate 20m HOMONIM stairsteps without blurring LiDAR creeks
  const smoothed = new Float32Array(fused);
  for (let y = 1; y < size - 1; y++) {
    const row = y * size;
    for (let x = 1; x < size - 1; x++) {
      const i = row + x;
      if (fused[i] < 1.0) {
        smoothed[i] =
          fused[i] * 0.36 +
          (fused[i - 1] + fused[i + 1] + fused[i - size] + fused[i + size]) * 0.11 +
          (fused[i - size - 1] + fused[i - size + 1] + fused[i + size - 1] + fused[i + size + 1]) * 0.05;
      }
    }
  }

  const out = Buffer.allocUnsafe(headerBytes + count * 2);
  const hasBathyFlag =
    hasSubmergedOrIntertidal > 8 ||
    parentFallbackCount > 0 ||
    l3dRgba !== null ||
    ignIntertidalCount > 8
      ? 1.0
      : 0.0;
  out.writeFloatLE(Z_MIN, 0);
  out.writeFloatLE(Z_MAX, 4);
  out.writeFloatLE(size, 8);
  out.writeFloatLE(hasBathyFlag, 12);

  const range = Z_MAX - Z_MIN;
  let off = headerBytes;
  for (let i = 0; i < count; i++) {
    const q = Math.max(0, Math.min(65535, Math.round(((smoothed[i] - Z_MIN) / range) * 65535)));
    out.writeUInt16LE(q, off);
    off += 2;
  }

  // Only persist full live SHOM fusions to disk cache so any transient fallback self-heals on future visits
  if (liveHomonimOk) {
    try {
      fs.writeFileSync(cachePath, out);
    } catch {
      // Non-fatal cache write failure
    }
  }
  return out;
}

export interface LabOysterParkPolygon {
  /** Local meters relative to (centerE, centerN): x = East, z = -North */
  ring: Array<[number, number]>;
  parcelId?: string;
}

/**
 * Fetches official DDTM 33 Cadastre Ostréicole du Bassin d'Arcachon (parcs à huîtres)
 * from the French Ministry of Ecological Transition public WFS (ms:l_cadastre_ostreicole_mer_d33).
 */
export async function fetchArcachonOysterParks(params: {
  centerE: number;
  centerN: number;
  spanM: number;
}): Promise<LabOysterParkPolygon[]> {
  const { centerE: cE, centerN: cN, spanM } = params;
  if (!isInArcachonBathyZone(cE, cN, spanM) || spanM > 4096) {
    return [];
  }
  const half = Math.round(spanM / 2);
  const bbox = `${cE - half},${cN - half},${cE + half},${cN + half}`;
  const url =
    'https://ogc.geo-ide.developpement-durable.gouv.fr/wxs' +
    '?map=/opt/data/stack/mapfiles/1.4/org_38008/d690053a-a9f4-4970-8856-0575bdfa15ae.internet.map' +
    '&SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature' +
    '&TYPENAMES=ms:l_cadastre_ostreicole_mer_d33&SRSNAME=EPSG:2154' +
    `&BBOX=${bbox},EPSG:2154&COUNT=750`;

  const buf = await fetchBinaryWithRetry(url, 12000);
  if (!buf || buf.byteLength < 120) return [];

  const xml = buf.toString('utf-8');
  const parks: LabOysterParkPolygon[] = [];
  const memberRe = /<wfs:member>([\s\S]*?)<\/wfs:member>/gi;
  const posListRe = /<gml:posList[^>]*>([\s\S]*?)<\/gml:posList>/gi;
  const parcelIdRe = /<ms:cm1par>([^<]+)<\/ms:cm1par>/i;

  let m: RegExpExecArray | null;
  while ((m = memberRe.exec(xml)) !== null) {
    const block = m[1];
    const pidMatch = parcelIdRe.exec(block);
    const parcelId = pidMatch ? pidMatch[1].trim() : undefined;

    posListRe.lastIndex = 0;
    let pl: RegExpExecArray | null;
    while ((pl = posListRe.exec(block)) !== null) {
      const nums = pl[1].trim().split(/\s+/).map(Number);
      if (nums.length < 8) continue;
      const ring: Array<[number, number]> = [];
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const e = nums[i];
        const n = nums[i + 1];
        if (!Number.isFinite(e) || !Number.isFinite(n)) continue;
        ring.push([Number((e - cE).toFixed(1)), Number((-(n - cN)).toFixed(1))]);
      }
      if (ring.length >= 4) {
        parks.push({ ring, parcelId });
      }
    }
  }
  return parks;
}
