import type { VectorLayerPackClient } from './ignMultipassSynthesizer';
import { idbGetTile, idbPutTile } from './tileIndexedDbCache';

export const ULTRA_HD_SPAN_M = 256;
export const CANONICAL_HD_SPAN_M = 512;
export const REGIONAL_SPAN_M = 4096;
export const REGIONAL_SCALE_FACTOR = REGIONAL_SPAN_M / CANONICAL_HD_SPAN_M; // 8.0
export const OVERVIEW_SPAN_M = 16384;
export const OVERVIEW_SCALE_FACTOR = OVERVIEW_SPAN_M / CANONICAL_HD_SPAN_M; // 32.0

export type PyramidLodLevel = 0 | 1 | 2 | 3;

export interface PyramidTileSpec {
  id: string;
  lod: PyramidLodLevel;
  spanM: number;
  tileScale: number;
  ix: number;
  iy: number;
  centerE: number;
  centerN: number;
}

/**
 * Exploration territory matching the entire Gironde Ouest / Bordeaux ↔ Médoc / Hourtin / Blaye ↔ Bassin d'Arcachon ↔ Sanguinet map:
 * - Easting:  352 256 .. 434 176 (5 × 16384 m = 20 × 4096 m = 160 × 512 m = 81.92 km, Océan → Est Bordeaux / Garonne / Dordogne)
 * - Northing: 6 381 568 .. 6 479 872 (6 × 16384 m = 24 × 4096 m = 192 × 512 m = 98.30 km, Sanguinet / Cazaux → Lac d'Hourtin / Pauillac / Blaye)
 * Aligned cleanly to multiples of 16384 m, 4096 m, and 512 m so LOD 0, LOD 1, and LOD 2 register to the sub-pixel!
 */
export const GIRONDE_BOUNDS = {
  eMin: 352256,
  eMax: 434176,
  nMin: 6381568,
  nMax: 6479872,
  originE: 393216, // Exact center E
  originN: 6430720, // Exact center N
  spanE: 81920,
  spanN: 98304,
};

export function makePyramidTile(lod: PyramidLodLevel, ix: number, iy: number): PyramidTileSpec {
  const spanM =
    lod === 0 ? OVERVIEW_SPAN_M : lod === 1 ? REGIONAL_SPAN_M : lod === 3 ? ULTRA_HD_SPAN_M : CANONICAL_HD_SPAN_M;
  const tileScale = spanM / CANONICAL_HD_SPAN_M;
  const centerE = GIRONDE_BOUNDS.eMin + (ix + 0.5) * spanM;
  const centerN = GIRONDE_BOUNDS.nMin + (iy + 0.5) * spanM;
  return {
    id: `L${lod}_${spanM}_${centerE}_${centerN}`,
    lod,
    spanM,
    tileScale,
    ix,
    iy,
    centerE,
    centerN,
  };
}

export function enumerateLodTilesInBounds(
  lod: PyramidLodLevel,
  eMin: number,
  eMax: number,
  nMin: number,
  nMax: number,
): PyramidTileSpec[] {
  const spanM =
    lod === 0 ? OVERVIEW_SPAN_M : lod === 1 ? REGIONAL_SPAN_M : lod === 3 ? ULTRA_HD_SPAN_M : CANONICAL_HD_SPAN_M;
  const maxCols = Math.round(GIRONDE_BOUNDS.spanE / spanM);
  const maxRows = Math.round(GIRONDE_BOUNDS.spanN / spanM);
  const ixMin = Math.max(0, Math.floor((eMin - GIRONDE_BOUNDS.eMin) / spanM));
  const ixMax = Math.min(maxCols - 1, Math.floor((eMax - GIRONDE_BOUNDS.eMin) / spanM));
  const iyMin = Math.max(0, Math.floor((nMin - GIRONDE_BOUNDS.nMin) / spanM));
  const iyMax = Math.min(maxRows - 1, Math.floor((nMax - GIRONDE_BOUNDS.nMin) / spanM));

  const out: PyramidTileSpec[] = [];
  for (let iy = iyMin; iy <= iyMax; iy++) {
    for (let ix = ixMin; ix <= ixMax; ix++) {
      out.push(makePyramidTile(lod, ix, iy));
    }
  }
  return out;
}

export interface ExplorerPlace {
  id: string;
  label: string;
  centerE: number;
  centerN: number;
  /** Default zoom level in canonical 512 m UV units (0.015 = 80 km overview, 0.35 = town, 0.9 = neighborhood) */
  zoom: number;
}

export const EXPLORER_PLACES: ExplorerPlace[] = [
  {
    id: 'gironde-80km',
    label: 'Toute la zone · Bordeaux ↔ Hourtin ↔ Bassin (82×98 km)',
    centerE: GIRONDE_BOUNDS.originE,
    centerN: GIRONDE_BOUNDS.originN,
    zoom: 0.010,
  },
  {
    id: 'bassin-arcachon',
    label: "Bassin d'Arcachon · Vue générale",
    centerE: 371200,
    centerN: 6408192,
    zoom: 0.068,
  },
  {
    id: 'cap-ferret-piquey',
    label: 'Lège-Cap-Ferret · Grand Piquey & Parcs à huîtres',
    centerE: 367616,
    centerN: 6406656,
    zoom: 0.48,
  },
  {
    id: 'lege-bourg',
    label: 'Lège · Bourg & Forêt de pins',
    centerE: 372224,
    centerN: 6418816,
    zoom: 0.55,
  },
  {
    id: 'arcachon-front',
    label: "Arcachon · Front de mer & Ville d'Hiver",
    centerE: 369152,
    centerN: 6404608,
    zoom: 0.48,
  },
  {
    id: 'dune-pilat',
    label: "Dune du Pilat & Banc d'Arguin",
    centerE: 365568,
    centerN: 6398464,
    zoom: 0.34,
  },
  {
    id: 'andernos',
    label: 'Andernos-les-Bains · Bassin Nord',
    centerE: 375808,
    centerN: 6413824,
    zoom: 0.46,
  },
  {
    id: 'biganos',
    label: 'Biganos & Delta de la Leyre',
    centerE: 384000,
    centerN: 6402560,
    zoom: 0.34,
  },
  {
    id: 'hourtin-carcans',
    label: "Lac d'Hourtin-Carcans & Médoc Océan",
    centerE: 377344,
    centerN: 6459904,
    zoom: 0.14,
  },
  {
    id: 'lacanau-ocean',
    label: 'Lacanau-Océan · Plage & Lac',
    centerE: 369664,
    centerN: 6442496,
    zoom: 0.32,
  },
  {
    id: 'le-porge',
    label: 'Le Porge · Forêt & Océan',
    centerE: 371712,
    centerN: 6429696,
    zoom: 0.32,
  },
  {
    id: 'sanguinet',
    label: 'Sanguinet & Lac de Cazaux',
    centerE: 373760,
    centerN: 6385152,
    zoom: 0.30,
  },
  {
    id: 'bordeaux-centre',
    label: 'Bordeaux · Place de la Bourse & Garonne',
    centerE: 417792,
    centerN: 6422528,
    zoom: 0.50,
  },
  {
    id: 'bordeaux-pont-de-pierre',
    label: 'Bordeaux · Place de la Bourse & Pont de Pierre (Pilote 4K)',
    centerE: 418304,
    centerN: 6422016,
    zoom: 0.76,
  },
  {
    id: 'pessac',
    label: 'Pessac · Métropole & Vignobles',
    centerE: 411136,
    centerN: 6418432,
    zoom: 0.46,
  },
  {
    id: 'saint-medard',
    label: 'Saint-Médard-en-Jalles',
    centerE: 405504,
    centerN: 6429696,
    zoom: 0.46,
  },
  {
    id: 'blaye',
    label: 'Blaye · Citadelle & Estuaire de la Gironde',
    centerE: 412672,
    centerN: 6456832,
    zoom: 0.46,
  },
];

export const EMPTY_VECTOR_PACK: VectorLayerPackClient = {
  buildings: [],
  roads: [],
  waterPolygons: [],
  waterways: [],
  forestZones: [],
  parcels: [],
  oysterParks: [],
};

/** Public Bunny.net Pull Zone CDN hosting pre-baked Gironde tiles (CORS-enabled). */
const DEFAULT_BUNNY_CDN_BASE = 'https://bordeaux-atlantique.b-cdn.net';

/** Explicit static-deployment CDN base (when set, never calls nonexistent /api/* routes). */
export function getTileCdnBase(): string {
  const raw = (import.meta.env.VITE_TILE_CDN_BASE as string | undefined) ?? '';
  return raw.trim().replace(/\/+$/, '');
}

/**
 * Effective CDN base to try FIRST for fast ~80 ms tile loads.
 * - On GitHub Pages (VITE_TILE_CDN_BASE set): CDN-only (no Node backend).
 * - In AI Studio / local dev (VITE_TILE_CDN_BASE empty): tries Bunny CDN first, then falls back seamlessly to /api/* on 404!
 */
function getFastCdnBase(): { cdn: string; hasApiFallback: boolean } {
  const explicit = getTileCdnBase();
  if (explicit) return { cdn: explicit, hasApiFallback: false };
  return { cdn: DEFAULT_BUNNY_CDN_BASE, hasApiFallback: true };
}

export function isInArcachonBathyEnvelope(centerE: number, centerN: number, spanM: number): boolean {
  const half = spanM * 0.5;
  return (
    centerE + half >= 352000 &&
    centerE - half <= 394000 &&
    centerN + half >= 6381500 &&
    centerN - half <= 6480000
  );
}

// TTL-based 404 cache (60 s): prevents spamming 404s while never permanently poisoning transient glitches or newly baked tiles!
const MISSING_CDN_TTL_MS = 60_000;
const missingCdnUrls = new Map<string, number>();
const EMPTY_BATHY_SENTINEL = new ArrayBuffer(4);

function isCdnUrlKnownMissing(url: string): boolean {
  const ts = missingCdnUrls.get(url);
  if (ts === undefined) return false;
  if (Date.now() - ts > MISSING_CDN_TTL_MS) {
    missingCdnUrls.delete(url);
    return false;
  }
  return true;
}

function markCdnUrlMissing(url: string): void {
  missingCdnUrls.set(url, Date.now());
}

async function fetchWithRetry(
  url: string,
  signal?: AbortSignal,
  maxRetries = 1,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const r = await fetch(url, { signal });
      if (r.ok || r.status === 404 || attempt === maxRetries) return r;
      // Retry 429 / 5xx transiently
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
      if (attempt === maxRetries) throw e;
    }
    await new Promise((res) => setTimeout(res, 350 * (attempt + 1)));
  }
  throw lastErr instanceof Error ? lastErr : new Error('Erreur réseau');
}

/**
 * Dual-source fetch helpers:
 * - On GitHub Pages (VITE_TILE_CDN_BASE set): fetches static pre-baked tiles directly from Bunny CDN with retry.
 * - In AI Studio / local dev: tries Bunny CDN first (~80 ms) and seamlessly falls back to live /api/* on 404!
 */
export async function fetchTileDsmBuffer(
  centerE: number,
  centerN: number,
  spanM: number,
  size: number,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const cacheKey = `dsm_v2_${spanM}_${size}_${centerE}_${centerN}`;
  const cached = await idbGetTile<ArrayBuffer>(cacheKey);
  if (cached && cached.byteLength > 16) return cached;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const { cdn, hasApiFallback } = getFastCdnBase();
  if (cdn) {
    const cdnUrl = `${cdn}/dsm/${spanM}/${centerE}_${centerN}.bin`;
    if (!isCdnUrlKnownMissing(cdnUrl)) {
      try {
        const r = await fetchWithRetry(cdnUrl, signal, hasApiFallback ? 0 : 1);
        if (r.ok) {
          const buf = await r.arrayBuffer();
          if (buf.byteLength > 16) {
            void idbPutTile(cacheKey, buf);
            return buf;
          }
        } else if (r.status === 404) {
          markCdnUrlMissing(cdnUrl);
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        if (!hasApiFallback) throw e;
      }
    }
    if (!hasApiFallback) {
      throw new Error('DSM absent du CDN');
    }
  }

  const apiUrl = `/api/ign/lidar-dsm?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&size=${size}&v=2`;
  const r = await fetchWithRetry(apiUrl, signal, 1);
  if (!r.ok) throw new Error(`Erreur MNT/LiDAR (${r.status})`);
  const buf = await r.arrayBuffer();
  void idbPutTile(cacheKey, buf);
  return buf;
}

export async function fetchTileVectorsJson(
  centerE: number,
  centerN: number,
  spanM: number,
  signal?: AbortSignal,
): Promise<VectorLayerPackClient> {
  const cacheKey = `vec_v15_${spanM}_${centerE}_${centerN}`;
  const cached = await idbGetTile<VectorLayerPackClient>(cacheKey);
  if (cached && Array.isArray(cached.buildings)) return cached;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const { cdn, hasApiFallback } = getFastCdnBase();
  if (cdn) {
    const cdnUrl = `${cdn}/vectors/${centerE}_${centerN}.json`;
    if (!isCdnUrlKnownMissing(cdnUrl)) {
      try {
        const r = await fetchWithRetry(cdnUrl, signal, hasApiFallback ? 0 : 1);
        if (r.ok) {
          const json = (await r.json()) as VectorLayerPackClient;
          void idbPutTile(cacheKey, json);
          return json;
        }
        if (r.status === 404) markCdnUrlMissing(cdnUrl);
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }
    if (!hasApiFallback) return EMPTY_VECTOR_PACK;
  }

  const apiUrl = `/api/ign/lidar-vectors?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&v=15`;
  const r = await fetchWithRetry(apiUrl, signal, 1);
  if (!r.ok) throw new Error(`Erreur vecteurs (${r.status})`);
  const json = (await r.json()) as VectorLayerPackClient;
  void idbPutTile(cacheKey, json);
  return json;
}

export interface RegionalAtlasPackClient {
  waterPolygons: VectorLayerPackClient['waterPolygons'];
  landCoverPolygons: NonNullable<VectorLayerPackClient['landCoverPolygons']>;
  regionalRoads: NonNullable<VectorLayerPackClient['regionalRoads']>;
}

export async function fetchTileRegionalAtlas(
  centerE: number,
  centerN: number,
  spanM: number,
  signal?: AbortSignal,
): Promise<RegionalAtlasPackClient> {
  const empty: RegionalAtlasPackClient = { waterPolygons: [], landCoverPolygons: [], regionalRoads: [] };
  const cacheKey = `reg_v4_${spanM}_${centerE}_${centerN}`;
  const cached = await idbGetTile<RegionalAtlasPackClient>(cacheKey);
  if (cached && Array.isArray(cached.waterPolygons)) return cached;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const { cdn, hasApiFallback } = getFastCdnBase();
  if (cdn) {
    const cdnUrl = `${cdn}/hydro/${spanM}/${centerE}_${centerN}.json`;
    if (!isCdnUrlKnownMissing(cdnUrl)) {
      try {
        const r = await fetchWithRetry(cdnUrl, signal, hasApiFallback ? 0 : 1);
        if (r.ok) {
          const json = (await r.json()) as Partial<RegionalAtlasPackClient>;
          const res: RegionalAtlasPackClient = {
            waterPolygons: json.waterPolygons ?? [],
            landCoverPolygons: json.landCoverPolygons ?? [],
            regionalRoads: json.regionalRoads ?? [],
          };
          void idbPutTile(cacheKey, res);
          return res;
        }
        if (r.status === 404) markCdnUrlMissing(cdnUrl);
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }
    if (!hasApiFallback) return empty;
  }

  const apiUrl = `/api/ign/hydro-water?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&v=4`;
  try {
    const r = await fetchWithRetry(apiUrl, signal, 1);
    if (!r.ok) return empty;
    const json = (await r.json()) as Partial<RegionalAtlasPackClient>;
    const res: RegionalAtlasPackClient = {
      waterPolygons: json.waterPolygons ?? [],
      landCoverPolygons: json.landCoverPolygons ?? [],
      regionalRoads: json.regionalRoads ?? [],
    };
    void idbPutTile(cacheKey, res);
    return res;
  } catch (e) {
    if (signal?.aborted) throw e;
    return empty;
  }
}

export async function fetchTileBathyBuffer(
  centerE: number,
  centerN: number,
  spanM: number,
  size: number,
  signal?: AbortSignal,
): Promise<ArrayBuffer | null> {
  if (!isInArcachonBathyEnvelope(centerE, centerN, spanM)) return null;
  const cacheKey = `bathy_v1_${spanM}_${size}_${centerE}_${centerN}`;
  const cached = await idbGetTile<ArrayBuffer>(cacheKey);
  if (cached) {
    // 4-byte sentinel means confirmed no-bathy inland tile -> return immediately with 0 network latency!
    return cached.byteLength > 16 ? cached : null;
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const { cdn, hasApiFallback } = getFastCdnBase();
  if (cdn) {
    const cdnUrl = `${cdn}/bathy/${spanM}/${centerE}_${centerN}.bin`;
    if (!isCdnUrlKnownMissing(cdnUrl)) {
      try {
        const r = await fetchWithRetry(cdnUrl, signal, hasApiFallback ? 0 : 1);
        if (r.ok) {
          const buf = await r.arrayBuffer();
          if (buf.byteLength > 16) {
            void idbPutTile(cacheKey, buf);
            return buf;
          }
          void idbPutTile(cacheKey, EMPTY_BATHY_SENTINEL);
          return null;
        }
        if (r.status === 404) {
          markCdnUrlMissing(cdnUrl);
          if (!hasApiFallback) void idbPutTile(cacheKey, EMPTY_BATHY_SENTINEL);
        }
      } catch (e) {
        if (signal?.aborted) throw e;
      }
    }
    if (!hasApiFallback) return null;
  }

  const apiUrl = `/api/shom/bathy?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&size=${size}`;
  const half = spanM * 0.5;
  const inBassinCore =
    centerE + half >= 358000 &&
    centerE - half <= 388000 &&
    centerN + half >= 6392000 &&
    centerN - half <= 6422000;
  for (let attempt = 0; attempt <= 1; attempt++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      const r = await fetch(apiUrl, { signal });
      if (r.ok) {
        const buf = await r.arrayBuffer();
        if (buf.byteLength > 16 || !inBassinCore || attempt === 1) {
          void idbPutTile(cacheKey, buf.byteLength > 16 ? buf : EMPTY_BATHY_SENTINEL);
          return buf.byteLength > 16 ? buf : null;
        }
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      if (attempt === 1) return null;
    }
    await new Promise((res) => setTimeout(res, 450));
  }
  return null;
}

function decodeBlobToImage(blob: Blob): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const objUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      resolve(img.naturalWidth > 32 ? img : null);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      resolve(null);
    };
    img.src = objUrl;
  });
}

export async function loadTileOrthoImage(
  centerE: number,
  centerN: number,
  spanM: number,
  px: number,
  signal?: AbortSignal,
): Promise<HTMLImageElement | null> {
  const cacheKey = `ortho_v1_${spanM}_${px}_${centerE}_${centerN}`;
  const cachedBlob = await idbGetTile<Blob>(cacheKey);
  if (cachedBlob && cachedBlob.size > 1024) {
    const img = await decodeBlobToImage(cachedBlob);
    if (img) return img;
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const { cdn, hasApiFallback } = getFastCdnBase();
  const fetchBlob = async (url: string, retries: number): Promise<Blob | null> => {
    try {
      const r = await fetchWithRetry(url, signal, retries);
      if (!r.ok) {
        if (r.status === 404 && cdn && url.startsWith(cdn)) markCdnUrlMissing(url);
        return null;
      }
      const blob = await r.blob();
      return blob.size > 1024 ? blob : null;
    } catch (e) {
      if (signal?.aborted) throw e;
      return null;
    }
  };

  if (cdn) {
    const cdnUrl = `${cdn}/ortho/${spanM}/${centerE}_${centerN}.jpg`;
    if (!isCdnUrlKnownMissing(cdnUrl)) {
      const cdnBlob = await fetchBlob(cdnUrl, hasApiFallback ? 0 : 1);
      if (cdnBlob) {
        const img = await decodeBlobToImage(cdnBlob);
        if (img) {
          void idbPutTile(cacheKey, cdnBlob);
          return img;
        }
      }
    }
    if (!hasApiFallback) return null;
  }

  const apiUrl = `/api/ign/lidar-ortho?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&px=${px}`;
  const fallbackApiUrl =
    px > 1024 ? `/api/ign/lidar-ortho?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&px=1024` : apiUrl;
  const firstBlob = await fetchBlob(apiUrl, 0);
  if (firstBlob) {
    const img = await decodeBlobToImage(firstBlob);
    if (img) {
      void idbPutTile(cacheKey, firstBlob);
      return img;
    }
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  await new Promise((r) => setTimeout(r, 350));
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const fallbackBlob = await fetchBlob(fallbackApiUrl, 0);
  if (!fallbackBlob) return null;
  const img = await decodeBlobToImage(fallbackBlob);
  if (img) void idbPutTile(cacheKey, fallbackBlob);
  return img;
}

export async function fetchTidesJson<T>(): Promise<T | null> {
  const { cdn } = getFastCdnBase();
  if (cdn) {
    try {
      const r = await fetch(`${cdn}/tides.json`);
      if (r.ok) return (await r.json()) as T;
    } catch {
      // Fallback
    }
  }
  try {
    const r = await fetch('/api/shom/tides');
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

export const SYNTH_CDN_VERSION = 'v2';

export function buildPrebakedSynthRelPaths(
  spanM: number,
  orient: string,
  px: number,
  centerE: number,
  centerN: number,
): { albedo: string; normal: string; heightAo: string } {
  const base = `synth/${SYNTH_CDN_VERSION}/${spanM}/${orient}/${px}/${centerE}_${centerN}`;
  return {
    albedo: `${base}_alb.webp`,
    normal: `${base}_nrm.webp`,
    heightAo: `${base}_hao.png`,
  };
}

// Minimum Last-Modified timestamp (UTC) for pre-baked Bordeaux landmark bridge tiles (after bridge geometry fix)
const BORDEAUX_BRIDGES_MIN_MTIME_MS = Date.UTC(2026, 11, 7, 9, 25, 0);

function isInBordeauxBridgeRebakeZone(spanM: number, centerE: number, centerN: number): boolean {
  if (spanM !== 512) return false;
  // Exact 512 m tiles intersecting the 3 Bordeaux landmark bridges (so the rest of Bordeaux stays instant ~40 ms on Bunny CDN!)
  const inAquitaine =
    centerE >= 419200 && centerE <= 421500 && centerN >= 6426000 && centerN <= 6427200;
  const inChaban =
    centerE >= 419000 && centerE <= 420100 && centerN >= 6423400 && centerN <= 6424700;
  const inPierre =
    centerE >= 418000 && centerE <= 419100 && centerN >= 6421300 && centerN <= 6422400;
  return inAquitaine || inChaban || inPierre;
}

export interface PrebakedSynthBlobs {
  albedo: Blob | null;
  normal: Blob;
  heightAo: Blob;
}

/**
 * Fetches pre-baked multipass textures (albedo WebP, normal WebP, lossless height/tide PNG) directly from Bunny CDN.
 * When skipAlbedo=true (Miniworld tiles whose albedo comes from the Miniworld WebP), skips downloading alb.webp (~140 KB saved per tile).
 * Only memoizes genuine HTTP 404 misses (with a 60 s TTL) so transient network glitches are retried cleanly!
 */
export async function fetchPrebakedSynthTile(
  spec: Pick<PyramidTileSpec, 'spanM' | 'centerE' | 'centerN'>,
  orient: string,
  px: number,
  signal?: AbortSignal,
  skipAlbedo = false,
): Promise<PrebakedSynthBlobs | null> {
  const { cdn, hasApiFallback } = getFastCdnBase();
  if (!cdn) return null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const rel = buildPrebakedSynthRelPaths(spec.spanM, orient, px, spec.centerE, spec.centerN);
  const albUrl = `${cdn}/${rel.albedo}`;
  const nrmUrl = `${cdn}/${rel.normal}`;
  const haoUrl = `${cdn}/${rel.heightAo}`;

  if ((!skipAlbedo && isCdnUrlKnownMissing(albUrl)) || isCdnUrlKnownMissing(nrmUrl) || isCdnUrlKnownMissing(haoUrl)) {
    return null;
  }

  const checkBridgeFreshness =
    hasApiFallback && isInBordeauxBridgeRebakeZone(spec.spanM, spec.centerE, spec.centerN);

  const fetchOne = async (url: string): Promise<Blob | null> => {
    try {
      const r = await fetchWithRetry(url, signal, 1);
      if (!r.ok) {
        if (r.status === 404) markCdnUrlMissing(url);
        return null;
      }
      if (checkBridgeFreshness) {
        const lastMod = r.headers.get('last-modified');
        const mtime = lastMod ? Date.parse(lastMod) : 0;
        if (!Number.isFinite(mtime) || mtime < BORDEAUX_BRIDGES_MIN_MTIME_MS) {
          return null;
        }
      }
      const blob = await r.blob();
      return blob.size > 128 ? blob : null;
    } catch (e) {
      if (signal?.aborted) throw e;
      return null;
    }
  };

  const [albedo, normal, heightAo] = await Promise.all([
    skipAlbedo ? Promise.resolve(null) : fetchOne(albUrl),
    fetchOne(nrmUrl),
    fetchOne(haoUrl),
  ]);
  if ((!skipAlbedo && !albedo) || !normal || !heightAo) {
    return null;
  }
  return { albedo, normal, heightAo };
}

/**
 * Lightweight heightAo-only fetcher for Miniworld tiles (skips alb.webp AND nrm.webp completely!).
 * Supplies the exact 3D MNT-projected diamond clip (G channel) and IGN Garonne/water polygon mask (B channel)
 * so Miniworld tiles have pixel-exact LOD2<->LOD3 joins and 100% homogeneous river water with 0 slow-API fallbacks.
 */
export async function fetchPrebakedHeightAoBlob(
  spec: Pick<PyramidTileSpec, 'spanM' | 'centerE' | 'centerN'>,
  orient: string,
  px: number,
  signal?: AbortSignal,
): Promise<Blob | null> {
  const cacheKey = `hao_only_${SYNTH_CDN_VERSION}_${spec.spanM}_${orient}_${px}_${spec.centerE}_${spec.centerN}`;
  try {
    const cached = await idbGetTile<Blob>(cacheKey);
    if (cached instanceof Blob && cached.size > 128) return cached;
  } catch (e) {
    if (signal?.aborted) throw e;
  }

  const { cdn } = getFastCdnBase();
  if (!cdn) return null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const rel = buildPrebakedSynthRelPaths(spec.spanM, orient, px, spec.centerE, spec.centerN);
  const haoUrl = `${cdn}/${rel.heightAo}`;
  if (isCdnUrlKnownMissing(haoUrl)) return null;

  try {
    const r = await fetchWithRetry(haoUrl, signal, 1);
    if (!r.ok) {
      if (r.status === 404) markCdnUrlMissing(haoUrl);
      return null;
    }
    const blob = await r.blob();
    if (blob.size <= 128) return null;
    void idbPutTile(cacheKey, blob);
    return blob;
  } catch (e) {
    if (signal?.aborted) throw e;
    return null;
  }
}

export const MINIWORLD_CDN_VERSION = 'v1';

/** Returns 'miniworld-tiles/staging/v1' when ?tiles=staging is active, else production 'miniworld-tiles/v1'. */
export function getMiniworldPathPrefix(): string {
  if (typeof window !== 'undefined') {
    const channel = new URLSearchParams(window.location.search).get('tiles');
    if (channel === 'staging') {
      return `miniworld-tiles/staging/${MINIWORLD_CDN_VERSION}`;
    }
  }
  return `miniworld-tiles/${MINIWORLD_CDN_VERSION}`;
}

export interface MiniworldManifest {
  version: string;
  updatedAt: string | null;
  orientations: Partial<Record<string, string[]>>;
  /** Optional list of keys with lightweight 512x512 WebP thumbnails under {orient}/sm/{key}.webp */
  simplified?: Partial<Record<string, string[]>>;
  /** Optional list of keys with 1024x1024 WebP mid-tier tiles under {orient}/md/{key}.webp */
  medium?: Partial<Record<string, string[]>>;
  /** Optional list of keys with 2048x2048 WebP high-tier tiles under {orient}/lg/{key}.webp */
  large?: Partial<Record<string, string[]>>;
  /** Optional per-tile revision map (orient -> tileKey -> etag/mtime) so updating 1 tile never busts other tiles! */
  revisions?: Partial<Record<string, Record<string, string>>>;
  /** Optional per-tile style tag (orient -> tileKey -> 'photo' | 'ligne-claire'); non-'photo' tiles are rejected in prod! */
  styles?: Partial<Record<string, Record<string, string>>>;
}

export function makeMiniworldTileKey(ix: number, iy: number, lod: 0 | 1 | 2 | 3 = 2): string {
  return lod === 3 ? `lod3_${ix}_${iy}` : lod === 1 ? `lod1_${ix}_${iy}` : lod === 0 ? `lod0_${ix}_${iy}` : `lod2_${ix}_${iy}`;
}

export type MiniworldTextureTier = 'sm' | 'md' | 'lg' | 'hd';

export const MINIWORLD_TIER_RANK: Record<'none' | MiniworldTextureTier, number> = {
  none: 0,
  sm: 1,
  md: 2,
  lg: 3,
  hd: 4,
};

export const MINIWORLD_TIER_PX: Record<MiniworldTextureTier, number> = {
  sm: 512,
  md: 1024,
  lg: 2048,
  hd: 4096,
};

export interface MiniworldManifestLoaded {
  byOrient: Map<string, Set<string>>;
  simplifiedByOrient: Map<string, Set<string>>;
  mediumByOrient: Map<string, Set<string>>;
  largeByOrient: Map<string, Set<string>>;
  revisionsByOrient: Map<string, Map<string, string>>;
  revision: string;
}

function getManifestLsKey(): string {
  return `mw_manifest_swr_v2_${getMiniworldPathPrefix()}`;
}

function parseManifestJsonInto(
  json: Partial<MiniworldManifest>,
  target: MiniworldManifestLoaded,
): void {
  const rejectedByOrient = new Map<string, Set<string>>();
  if (json.styles && typeof json.styles === 'object') {
    for (const [orient, styleMap] of Object.entries(json.styles)) {
      if (!styleMap || typeof styleMap !== 'object') continue;
      for (const [key, st] of Object.entries(styleMap)) {
        if (typeof st === 'string' && st !== 'photo') {
          let rej = rejectedByOrient.get(orient);
          if (!rej) {
            rej = new Set<string>();
            rejectedByOrient.set(orient, rej);
          }
          rej.add(key);
        }
      }
    }
  }

  const mergeKeyMap = (src: Partial<Record<string, string[]>> | undefined, dest: Map<string, Set<string>>) => {
    if (!src || typeof src !== 'object') return;
    for (const [orient, list] of Object.entries(src)) {
      if (!Array.isArray(list)) continue;
      const rej = rejectedByOrient.get(orient);
      let set = dest.get(orient);
      if (!set) {
        set = new Set<string>();
        dest.set(orient, set);
      }
      for (const key of list) {
        if (typeof key === 'string' && key.length > 0 && !rej?.has(key)) set.add(key);
      }
    }
  };
  if (typeof json.updatedAt === 'string' && json.updatedAt.length > 0 && json.updatedAt > target.revision) {
    target.revision = json.updatedAt;
  }
  mergeKeyMap(json.orientations, target.byOrient);
  mergeKeyMap(json.simplified, target.simplifiedByOrient);
  mergeKeyMap(json.medium, target.mediumByOrient);
  mergeKeyMap(json.large, target.largeByOrient);

  if (json.revisions && typeof json.revisions === 'object') {
    for (const [orient, revObj] of Object.entries(json.revisions)) {
      if (!revObj || typeof revObj !== 'object') continue;
      let rMap = target.revisionsByOrient.get(orient);
      if (!rMap) {
        rMap = new Map<string, string>();
        target.revisionsByOrient.set(orient, rMap);
      }
      for (const [k, v] of Object.entries(revObj)) {
        if (typeof k === 'string' && typeof v === 'string' && v.length > 0) {
          rMap.set(k, v);
        }
      }
    }
  }
}

function createEmptyManifestLoaded(): MiniworldManifestLoaded {
  return {
    byOrient: new Map(),
    simplifiedByOrient: new Map(),
    mediumByOrient: new Map(),
    largeByOrient: new Map(),
    revisionsByOrient: new Map(),
    revision: '0',
  };
}

function persistManifestToLocalStorage(loaded: MiniworldManifestLoaded): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  if (loaded.byOrient.size === 0) return;
  const lsKey = getManifestLsKey();
  try {
    const toRec = (m: Map<string, Set<string>>): Record<string, string[]> => {
      const out: Record<string, string[]> = {};
      for (const [o, s] of m) out[o] = Array.from(s);
      return out;
    };
    const revRec: Record<string, Record<string, string>> = {};
    for (const [o, rMap] of loaded.revisionsByOrient) {
      revRec[o] = Object.fromEntries(rMap);
    }
    const payload: MiniworldManifest = {
      version: MINIWORLD_CDN_VERSION,
      updatedAt: loaded.revision,
      orientations: toRec(loaded.byOrient),
      simplified: toRec(loaded.simplifiedByOrient),
      medium: toRec(loaded.mediumByOrient),
      large: toRec(loaded.largeByOrient),
      revisions: revRec,
    };
    window.localStorage.setItem(lsKey, JSON.stringify(payload));
  } catch {
    // If quota is exceeded (e.g. manifest grew past 1.5 MB on shared github.io origin),
    // remove any stale cached manifest so returning users never boot with outdated LOD0/LOD1 revisions!
    try {
      window.localStorage.removeItem(lsKey);
    } catch {
      // Ignore storage errors
    }
  }
}

/** Synchronous 0 ms stale-while-revalidate startup manifest from localStorage. */
export function getCachedMiniworldManifestSync(): MiniworldManifestLoaded | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    const raw = window.localStorage.getItem(getManifestLsKey());
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MiniworldManifest>;
    if (!parsed || !parsed.orientations) return null;
    const loaded = createEmptyManifestLoaded();
    parseManifestJsonInto(parsed, loaded);
    return loaded.byOrient.size > 0 ? loaded : null;
  } catch {
    return null;
  }
}

/**
 * Computes the optimal Miniworld texture tier strictly from displayed physical screen pixels
 * (tileCssPx = tileScale * zoom * viewportHeight; physicalPx = tileCssPx * min(dpr, 2)).
 * Prevents downloading 4K (4.5 MB / 64 MB VRAM) tiles when the tile only occupies 300-600 px on screen!
 */
export function chooseOptimalMiniworldTier(params: {
  tileScale: number;
  zoom: number;
  viewportHeight: number;
  dpr: number;
  hasSmFile: boolean;
  hasMdFile: boolean;
  hasLgFile: boolean;
  isCompactMobile: boolean;
}): MiniworldTextureTier {
  const { tileScale, zoom, viewportHeight, dpr, hasSmFile, hasMdFile, hasLgFile, isCompactMobile } = params;
  const physicalPx = tileScale * zoom * Math.max(320, viewportHeight) * Math.min(2, Math.max(1, dpr));

  // <= 640 physical px: 512px sm/ tile (~100 KB) is already near 1:1 native sharpness!
  if (physicalPx <= 640 && hasSmFile) return 'sm';

  // 640..1340 physical px: ideal tier is 1024px md/ (~220 KB when published on CDN).
  // Before md/ is published, keep sm/ up to 1050 physical px (city-wide zoom), then promote to md (1024px) in close-up so landmarks stay razor-sharp!
  if (physicalPx <= 1340) {
    if (hasMdFile) return 'md';
    if (physicalPx <= 1050 && hasSmFile) return 'sm';
    return 'md';
  }

  // 1380..2350 physical px: 2048px lg/ (~750 KB when pre-baked on CDN, or 4K decoded to 2048px).
  if (physicalPx <= 2350 || isCompactMobile) {
    return hasLgFile ? 'lg' : 'lg';
  }

  // > 2350 physical px (deep close-up zoom, 1-4 tiles on screen): full 4K!
  return 'hd';
}

/**
 * Loads the Miniworld tile availability manifest from Bunny CDN (primary durable storage)
 * and merges any local dev tiles in /miniworld-tiles so both sources work seamlessly together.
 */
export async function fetchMiniworldManifest(): Promise<MiniworldManifestLoaded> {
  const loaded = createEmptyManifestLoaded();
  const { cdn, hasApiFallback } = getFastCdnBase();
  // 60s bucket in both dev & prod keeps CDN edge cache warm while surfacing newly baked tiles within 1 min
  const bust = `?t=${Math.floor(Date.now() / 60_000)}`;
  const prefix = getMiniworldPathPrefix();
  const urls: string[] = [];
  if (cdn) {
    urls.push(`${cdn}/${prefix}/manifest.json${bust}`);
  }
  if (hasApiFallback || urls.length === 0) {
    urls.push(`/${prefix}/manifest.json${bust}`);
  }

  await Promise.all(
    urls.map(async (url) => {
      try {
        const r = await fetch(url, { cache: 'no-cache' });
        if (!r.ok) return;
        const json = (await r.json()) as Partial<MiniworldManifest>;
        if (json && typeof json === 'object') {
          parseManifestJsonInto(json, loaded);
        }
      } catch {
        // Try next source
      }
    }),
  );

  persistManifestToLocalStorage(loaded);
  return loaded;
}

let initialMiniworldManifestPromise: Promise<MiniworldManifestLoaded> | null =
  typeof window !== 'undefined' ? fetchMiniworldManifest() : null;

/** Returns the eagerly started startup manifest promise (0 ms extra latency on first load). */
export function getInitialMiniworldManifest(): Promise<MiniworldManifestLoaded> {
  if (!initialMiniworldManifestPromise) {
    initialMiniworldManifestPromise = fetchMiniworldManifest();
  }
  return initialMiniworldManifestPromise;
}

interface CachedMiniworldBlobRecord {
  rev: string;
  sourceTier: MiniworldTextureTier;
  blob: Blob;
}

export interface MiniworldTierAvailability {
  hasSm: boolean;
  hasMd: boolean;
  hasLg: boolean;
}

/**
 * Fetches a Miniworld WebP tile ready to drop directly into WebGL uAlbedoMap, backed by local SSD IndexedDB
 * with Stale-While-Revalidate and per-tile revisions (updating 1 tile never invalidates the other 160 tiles!):
 * - 'sm' (512 px, ~100 KB): instant display & city/mid zoom
 * - 'md' (1024 px, ~220 KB on CDN, or 4K decoded to 1024 px): Retina neighborhood zoom
 * - 'lg' (2048 px, ~750 KB on CDN, or 4K decoded to 2048 px): close-up zoom
 * - 'hd' (4096 px, ~4 MB): deep close-up zoom (1-4 tiles visible)
 */
export async function loadMiniworldAlbedoBitmap(
  tileKey: string,
  orient: string,
  tier: MiniworldTextureTier = 'sm',
  avail: MiniworldTierAvailability | boolean = false,
  signal?: AbortSignal,
  tileRevision?: string,
): Promise<ImageBitmap | HTMLImageElement | null> {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const tierAvail: MiniworldTierAvailability =
    typeof avail === 'boolean' ? { hasSm: avail, hasMd: false, hasLg: false } : avail;

  // Per-tile revision (or stable 'v1' when manifest has no per-tile revision -> zero mass invalidation!)
  const rev = tileRevision && tileRevision !== '0' ? tileRevision : 'v1';
  const prefix = getMiniworldPathPrefix();
  const idbKey = `mw2_${prefix}_${orient}_${tier}_${tileKey}`;
  const targetPx = MINIWORLD_TIER_PX[tier];

  const decodeMiniworldBlob = async (
    blob: Blob,
    sourceTier: MiniworldTextureTier,
  ): Promise<ImageBitmap | HTMLImageElement | null> => {
    if (typeof createImageBitmap === 'function') {
      const sourcePx = MINIWORLD_TIER_PX[sourceTier];
      const opts: ImageBitmapOptions =
        sourcePx === targetPx
          ? { imageOrientation: 'flipY', premultiplyAlpha: 'none' }
          : {
              imageOrientation: 'flipY',
              premultiplyAlpha: 'none',
              resizeWidth: targetPx,
              resizeHeight: targetPx,
              resizeQuality: 'medium',
            };
      return await createImageBitmap(blob, opts);
    }
    return await decodeBlobToImage(blob);
  };

  const { cdn, hasApiFallback } = getFastCdnBase();
  const q = tileRevision && tileRevision !== '0' ? `?v=${encodeURIComponent(tileRevision)}` : '';

  const buildCandidateUrls = (): Array<{ url: string; sourceTier: MiniworldTextureTier }> => {
    const out: Array<{ url: string; sourceTier: MiniworldTextureTier }> = [];
    const pushTier = (subDir: string | null, sTier: MiniworldTextureTier) => {
      const rel = subDir
        ? `${prefix}/${orient}/${subDir}/${tileKey}.webp`
        : `${prefix}/${orient}/${tileKey}.webp`;
      if (cdn) out.push({ url: `${cdn}/${rel}${q}`, sourceTier: sTier });
      if (hasApiFallback || !cdn) out.push({ url: `/${rel}${q}`, sourceTier: sTier });
    };

    if (tier === 'sm' && tierAvail.hasSm) pushTier('sm', 'sm');
    if (tier === 'md') {
      if (tierAvail.hasMd) pushTier('md', 'md');
      else if (tierAvail.hasLg) pushTier('lg', 'lg');
    }
    if (tier === 'lg' && tierAvail.hasLg) pushTier('lg', 'lg');
    // Fallback to canonical 4K source if requested intermediate tier isn't published yet
    pushTier(null, 'hd');
    return out;
  };

  const fetchFromNetwork = async (sig?: AbortSignal): Promise<{ blob: Blob; sourceTier: MiniworldTextureTier } | null> => {
    const urls = buildCandidateUrls();
    for (const { url, sourceTier } of urls) {
      if (cdn && url.startsWith(cdn) && isCdnUrlKnownMissing(url)) continue;
      try {
        const r = await fetchWithRetry(url, sig, hasApiFallback ? 0 : 1);
        if (!r.ok) {
          if (r.status === 404 && cdn && url.startsWith(cdn)) markCdnUrlMissing(url);
          continue;
        }
        const blob = await r.blob();
        if (blob.size <= 512) continue;
        void idbPutTile(idbKey, { rev, sourceTier, blob } satisfies CachedMiniworldBlobRecord);
        return { blob, sourceTier };
      } catch (e) {
        if (sig?.aborted) throw e;
      }
    }
    return null;
  };

  // Fast-path 1: local SSD IndexedDB cache (0 ms / 0 bytes when per-tile revision matches!)
  let staleCached: CachedMiniworldBlobRecord | null = null;
  try {
    const cached = await idbGetTile<CachedMiniworldBlobRecord>(idbKey);
    if (cached && cached.blob instanceof Blob && cached.blob.size > 512) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (!tileRevision || cached.rev === rev) {
        return await decodeMiniworldBlob(cached.blob, cached.sourceTier ?? tier);
      }
      // Newer per-tile revision exists in manifest (e.g. rebuilt LOD0/LOD1/LOD2 forest tile):
      // fetch the updated tile immediately instead of returning the stale blob!
      staleCached = cached;
    }
  } catch (e) {
    if (signal?.aborted) throw e;
  }

  const fetched = await fetchFromNetwork(signal);
  if (fetched) {
    return await decodeMiniworldBlob(fetched.blob, fetched.sourceTier);
  }
  if (staleCached) {
    return await decodeMiniworldBlob(staleCached.blob, staleCached.sourceTier ?? tier);
  }
  return null;
}

/** Exact WGS84 -> EPSG:2154 Lambert-93 conversion for direct client-side address search on GitHub Pages! */
function wgs84ToLambert93Client(latDeg: number, lonDeg: number): { easting: number; northing: number } {
  const a = 6378137.0;
  const e = 0.0818191910428158;
  const lon0 = (3 * Math.PI) / 180;
  const n = 0.725607765053267;
  const C = 11754255.426096;
  const xs = 700000.0;
  const ys = 12655612.049876;

  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const esin = e * Math.sin(lat);
  const latIso = Math.log(Math.tan(Math.PI / 4 + lat / 2) * Math.pow((1 - esin) / (1 + esin), e / 2));
  const r = C * Math.exp(-n * latIso);
  const gamma = n * (lon - lon0);
  void a;
  return {
    easting: Math.round(xs + r * Math.sin(gamma)),
    northing: Math.round(ys - r * Math.cos(gamma)),
  };
}

export interface GeocodeResultClient {
  label: string;
  centerE: number;
  centerN: number;
  kind?: 'housenumber' | 'street' | 'locality' | 'municipality';
}

interface BanFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    label?: string;
    x?: number;
    y?: number;
    type?: string;
    city?: string;
  };
}

/**
 * Searches real French street addresses, villages & beaches inside the 82×98 km Gironde zone.
 * Queries official IGN Géoplateforme BAN (data.geopf.fr/geocodage) with api-adresse.data.gouv.fr fallback,
 * and automatically retries with Gironde bias when a generic street name returns out-of-area hits.
 */
export async function searchGirondePlace(query: string): Promise<GeocodeResultClient[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  const endpoints = [
    'https://data.geopf.fr/geocodage/search/',
    'https://api-adresse.data.gouv.fr/search/',
  ];

  const fetchBan = async (searchText: string, limit: number): Promise<BanFeature[]> => {
    for (const base of endpoints) {
      try {
        const url = `${base}?q=${encodeURIComponent(searchText)}&lat=44.78&lon=-0.95&limit=${limit}`;
        const r = await fetch(url);
        if (r.ok) {
          const json = (await r.json()) as { features?: BanFeature[] };
          if (Array.isArray(json.features)) return json.features;
        }
      } catch {
        // Try next official BAN endpoint
      }
    }
    return [];
  };

  const toGirondeResults = (features: BanFeature[]): GeocodeResultClient[] => {
    const out: GeocodeResultClient[] = [];
    const seen = new Set<string>();
    for (const f of features) {
      const label = f.properties?.label;
      if (!label || seen.has(label)) continue;
      let easting = Number(f.properties?.x);
      let northing = Number(f.properties?.y);
      if (!Number.isFinite(easting) || !Number.isFinite(northing)) {
        const coords = f.geometry?.coordinates;
        if (!coords) continue;
        const conv = wgs84ToLambert93Client(coords[1], coords[0]);
        easting = conv.easting;
        northing = conv.northing;
      } else {
        easting = Math.round(easting);
        northing = Math.round(northing);
      }
      if (
        easting >= GIRONDE_BOUNDS.eMin &&
        easting <= GIRONDE_BOUNDS.eMax &&
        northing >= GIRONDE_BOUNDS.nMin &&
        northing <= GIRONDE_BOUNDS.nMax
      ) {
        seen.add(label);
        const rawType = f.properties?.type;
        const kind =
          rawType === 'housenumber' || rawType === 'street' || rawType === 'locality' || rawType === 'municipality'
            ? rawType
            : undefined;
        out.push({ label, centerE: easting, centerN: northing, kind });
      }
    }
    return out;
  };

  const primary = toGirondeResults(await fetchBan(q, 15));
  if (primary.length >= 3 || /\b(33\d{3}|gironde|bordeaux|arcachon|ferret|lege|lège|lacanau|hourtin|porge|blaye|pessac|andernos|biganos|sanguinet)\b/i.test(q)) {
    return primary.slice(0, 7);
  }

  // Generic street/place query (e.g. "12 rue Gambetta") -> also query explicitly scoped to Gironde (33)
  const scoped = toGirondeResults(await fetchBan(`${q} Gironde`, 12));
  const merged: GeocodeResultClient[] = [...primary];
  const seenLabels = new Set(primary.map((r) => r.label));
  for (const item of scoped) {
    if (!seenLabels.has(item.label)) {
      seenLabels.add(item.label);
      merged.push(item);
    }
  }
  return merged.slice(0, 7);
}
