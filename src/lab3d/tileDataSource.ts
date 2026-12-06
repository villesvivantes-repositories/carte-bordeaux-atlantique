import type { VectorLayerPackClient } from './ignMultipassSynthesizer';
import { idbGetTile, idbPutTile } from './tileIndexedDbCache';

export const CANONICAL_HD_SPAN_M = 512;
export const REGIONAL_SPAN_M = 4096;
export const REGIONAL_SCALE_FACTOR = REGIONAL_SPAN_M / CANONICAL_HD_SPAN_M; // 8.0
export const OVERVIEW_SPAN_M = 16384;
export const OVERVIEW_SCALE_FACTOR = OVERVIEW_SPAN_M / CANONICAL_HD_SPAN_M; // 32.0

export type PyramidLodLevel = 0 | 1 | 2;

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
  const spanM = lod === 0 ? OVERVIEW_SPAN_M : lod === 1 ? REGIONAL_SPAN_M : CANONICAL_HD_SPAN_M;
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
  const spanM = lod === 0 ? OVERVIEW_SPAN_M : lod === 1 ? REGIONAL_SPAN_M : CANONICAL_HD_SPAN_M;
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

/** Optional Bunny.net Pull Zone CDN URL for static GitHub Pages deployment (zero Node backend required!) */
export function getTileCdnBase(): string {
  const raw = (import.meta.env.VITE_TILE_CDN_BASE as string | undefined) ?? '';
  return raw.trim().replace(/\/+$/, '');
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

const missingCdnUrls = new Set<string>();
const EMPTY_BATHY_SENTINEL = new ArrayBuffer(4);

/**
 * Dual-source fetch helpers:
 * - When VITE_TILE_CDN_BASE is configured (GitHub Pages + Bunny.net CDN), fetches static pre-baked tiles
 *   directly from Bunny.net WITHOUT wasting round-trips or 450 ms retries against nonexistent /api/* routes!
 * - When running locally / on Cloud Run (VITE_TILE_CDN_BASE empty), fetches live /api/* endpoints.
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

  const cdn = getTileCdnBase();
  if (cdn) {
    const cdnUrl = `${cdn}/dsm/${spanM}/${centerE}_${centerN}.bin`;
    if (missingCdnUrls.has(cdnUrl)) throw new Error('DSM absent du CDN');
    const r = await fetch(cdnUrl, { signal });
    if (!r.ok) {
      if (r.status === 404) missingCdnUrls.add(cdnUrl);
      throw new Error(`Erreur CDN MNT/LiDAR (${r.status})`);
    }
    const buf = await r.arrayBuffer();
    void idbPutTile(cacheKey, buf);
    return buf;
  }

  const apiUrl = `/api/ign/lidar-dsm?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&size=${size}&v=2`;
  const r = await fetch(apiUrl, { signal });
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

  const cdn = getTileCdnBase();
  if (cdn) {
    const cdnUrl = `${cdn}/vectors/${centerE}_${centerN}.json`;
    if (missingCdnUrls.has(cdnUrl)) return EMPTY_VECTOR_PACK;
    try {
      const r = await fetch(cdnUrl, { signal });
      if (r.ok) {
        const json = (await r.json()) as VectorLayerPackClient;
        void idbPutTile(cacheKey, json);
        return json;
      }
      if (r.status === 404) missingCdnUrls.add(cdnUrl);
      return EMPTY_VECTOR_PACK;
    } catch (e) {
      if (signal?.aborted) throw e;
      return EMPTY_VECTOR_PACK;
    }
  }

  const apiUrl = `/api/ign/lidar-vectors?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&v=15`;
  const r = await fetch(apiUrl, { signal });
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

  const cdn = getTileCdnBase();
  if (cdn) {
    const cdnUrl = `${cdn}/hydro/${spanM}/${centerE}_${centerN}.json`;
    if (missingCdnUrls.has(cdnUrl)) return empty;
    try {
      const r = await fetch(cdnUrl, { signal });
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
      if (r.status === 404) missingCdnUrls.add(cdnUrl);
      return empty;
    } catch (e) {
      if (signal?.aborted) throw e;
      return empty;
    }
  }

  const apiUrl = `/api/ign/hydro-water?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&v=4`;
  try {
    const r = await fetch(apiUrl, { signal });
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

  const cdn = getTileCdnBase();
  if (cdn) {
    const cdnUrl = `${cdn}/bathy/${spanM}/${centerE}_${centerN}.bin`;
    if (missingCdnUrls.has(cdnUrl)) return null;
    try {
      const r = await fetch(cdnUrl, { signal });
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
        missingCdnUrls.add(cdnUrl);
        void idbPutTile(cacheKey, EMPTY_BATHY_SENTINEL);
      }
      return null;
    } catch (e) {
      if (signal?.aborted) throw e;
      return null;
    }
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

  const cdn = getTileCdnBase();
  const fetchBlob = async (url: string): Promise<Blob | null> => {
    try {
      const r = await fetch(url, { signal });
      if (!r.ok) {
        if (r.status === 404 && cdn && url.startsWith(cdn)) missingCdnUrls.add(url);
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
    if (missingCdnUrls.has(cdnUrl)) return null;
    const cdnBlob = await fetchBlob(cdnUrl);
    if (!cdnBlob) return null;
    const img = await decodeBlobToImage(cdnBlob);
    if (img) {
      void idbPutTile(cacheKey, cdnBlob);
      return img;
    }
    return null;
  }

  const apiUrl = `/api/ign/lidar-ortho?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&px=${px}`;
  const fallbackApiUrl =
    px > 1024 ? `/api/ign/lidar-ortho?centerE=${centerE}&centerN=${centerN}&spanM=${spanM}&px=1024` : apiUrl;
  const firstBlob = await fetchBlob(apiUrl);
  if (firstBlob) {
    const img = await decodeBlobToImage(firstBlob);
    if (img) {
      void idbPutTile(cacheKey, firstBlob);
      return img;
    }
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  await new Promise((r) => setTimeout(r, 450));
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const fallbackBlob = await fetchBlob(fallbackApiUrl);
  if (!fallbackBlob) return null;
  const img = await decodeBlobToImage(fallbackBlob);
  if (img) void idbPutTile(cacheKey, fallbackBlob);
  return img;
}

export async function fetchTidesJson<T>(): Promise<T | null> {
  const cdn = getTileCdnBase();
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

/**
 * Fetches pre-baked multipass textures (albedo WebP, normal WebP, lossless height/tide PNG) directly from Bunny CDN.
 * Returns null immediately on 404 (and memoizes the miss in RAM) so any un-baked tile seamlessly falls back to live browser synthesis.
 */
export async function fetchPrebakedSynthTile(
  spec: Pick<PyramidTileSpec, 'spanM' | 'centerE' | 'centerN'>,
  orient: string,
  px: number,
  signal?: AbortSignal,
): Promise<{ albedo: Blob; normal: Blob; heightAo: Blob } | null> {
  const cdn = getTileCdnBase();
  if (!cdn) return null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const rel = buildPrebakedSynthRelPaths(spec.spanM, orient, px, spec.centerE, spec.centerN);
  const albUrl = `${cdn}/${rel.albedo}`;
  const nrmUrl = `${cdn}/${rel.normal}`;
  const haoUrl = `${cdn}/${rel.heightAo}`;

  if (missingCdnUrls.has(albUrl) || missingCdnUrls.has(nrmUrl) || missingCdnUrls.has(haoUrl)) {
    return null;
  }

  const fetchOne = async (url: string): Promise<Blob | null> => {
    try {
      const r = await fetch(url, { signal });
      if (!r.ok) {
        if (r.status === 404) missingCdnUrls.add(url);
        return null;
      }
      const blob = await r.blob();
      return blob.size > 128 ? blob : null;
    } catch (e) {
      if (signal?.aborted) throw e;
      return null;
    }
  };

  const [albedo, normal, heightAo] = await Promise.all([
    fetchOne(albUrl),
    fetchOne(nrmUrl),
    fetchOne(haoUrl),
  ]);
  if (!albedo || !normal || !heightAo) {
    if (!albedo) missingCdnUrls.add(albUrl);
    if (!normal) missingCdnUrls.add(nrmUrl);
    if (!heightAo) missingCdnUrls.add(haoUrl);
    return null;
  }
  return { albedo, normal, heightAo };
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
