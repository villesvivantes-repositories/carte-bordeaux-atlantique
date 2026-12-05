import type {
  BanGeocodeResult,
  CommuneBoundary,
  IgnTileBundle,
  MapOrientation,
  PublishedTileMeta,
  RenderEngineMode,
  TileCatalogResponse,
  TileVariantId,
} from '../shared/types';
import { auth } from './firebase';
import {
  mirrorTileToLocalFolder,
  writePortableCatalogToLocalFolder,
} from './localFolderSync';
import { mirrorTileToGoogleDrive } from './googleDriveSync';

export const STYLE_MASTER_URL = '/assets/aistudio/bordeaux_test_05165f03.png';

async function getAuthHeaders(
  extra?: Record<string, string>,
  forceRefresh = false,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (auth.currentUser) {
    const token = await auth.currentUser.getIdToken(forceRefresh);
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export async function fetchIgnTileBundle(
  centerE: number,
  centerN: number,
  refresh = false,
): Promise<IgnTileBundle> {
  const url = `/api/ign/tile-bundle?centerE=${Math.round(centerE)}&centerN=${Math.round(centerN)}${refresh ? '&refresh=1' : ''}`;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 45_000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `Erreur IGN (${res.status})`);
    }
    return (await res.json()) as IgnTileBundle;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Délai IGN dépassé (45s) — nouvelle tentative automatique');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export function getIgnOverviewMapUrl(params: {
  minE: number;
  minN: number;
  maxE: number;
  maxN: number;
  layer: 'ortho' | 'plan';
  width?: number;
  height?: number;
}): string {
  const w = params.width ?? 1024;
  const h = params.height ?? 875;
  return `/api/ign/overview-map?minE=${Math.round(params.minE)}&minN=${Math.round(params.minN)}&maxE=${Math.round(params.maxE)}&maxN=${Math.round(params.maxN)}&layer=${params.layer}&width=${w}&height=${h}`;
}

const STATIC_CATALOG_URL = (import.meta.env.VITE_STATIC_CATALOG_URL as string | undefined)?.trim();

export async function fetchTileCatalog(): Promise<TileCatalogResponse> {
  const catalogUrl = STATIC_CATALOG_URL || '/api/tiles/catalog';
  const res = await fetch(catalogUrl);
  if (!res.ok) {
    throw new Error(`Erreur lors du chargement du catalogue (${res.status})`);
  }
  const data = (await res.json()) as TileCatalogResponse;
  if (STATIC_CATALOG_URL && data.tiles) {
    const baseUrl = new URL(catalogUrl, window.location.href);
    const resolvedTiles: TileCatalogResponse['tiles'] = {};
    for (const [k, meta] of Object.entries(data.tiles)) {
      const resolvedImageUrl =
        meta.imageUrl && !/^https?:\/\/|^\//i.test(meta.imageUrl)
          ? new URL(meta.imageUrl, baseUrl).toString()
          : meta.imageUrl;
      resolvedTiles[k] = { ...meta, imageUrl: resolvedImageUrl };
    }
    return { ...data, tiles: resolvedTiles };
  }
  return data;
}

export async function searchBanAddress(query: string): Promise<BanGeocodeResult[]> {
  if (query.trim().length < 2) return [];
  if (STATIC_CATALOG_URL) {
    const banUrl = `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(query.trim())}&limit=5`;
    const res = await fetch(banUrl).catch(() => null);
    if (!res?.ok) return [];
    const geo = (await res.json()) as {
      features?: Array<{
        properties: {
          id?: string;
          label: string;
          city?: string;
          postcode?: string;
          type?: string;
          x: number;
          y: number;
          score?: number;
        };
        geometry: { coordinates: [number, number] };
      }>;
    };
    return (geo.features ?? []).map((f, idx) => ({
      id: f.properties.id ?? `ban-${idx}`,
      label: f.properties.label,
      city: f.properties.city ?? '',
      postcode: f.properties.postcode ?? '',
      type: f.properties.type ?? 'housenumber',
      lon: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1],
      lambertE: f.properties.x,
      lambertN: f.properties.y,
      score: f.properties.score ?? 1,
    }));
  }
  const res = await fetch(`/api/geo/geocode?q=${encodeURIComponent(query.trim())}`);
  if (!res.ok) return [];
  const data = (await res.json()) as { results?: BanGeocodeResult[] };
  return data.results ?? [];
}

export interface PublishTilePayload {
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
}

export async function publishTilesToCatalog(
  activeDaProfileId: string,
  tiles: PublishTilePayload[],
): Promise<TileCatalogResponse> {
  let headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const payloadStr = JSON.stringify({ activeDaProfileId, tiles });
  let res = await fetch('/api/studio/publish', {
    method: 'POST',
    headers,
    body: payloadStr,
  });
  if (res.status === 401 && auth.currentUser) {
    headers = await getAuthHeaders({ 'Content-Type': 'application/json' }, true);
    res = await fetch('/api/studio/publish', {
      method: 'POST',
      headers,
      body: payloadStr,
    });
  } else if (res.status >= 500) {
    await new Promise((r) => setTimeout(r, 2000));
    res = await fetch('/api/studio/publish', {
      method: 'POST',
      headers,
      body: payloadStr,
    });
  }
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || `Échec publication (${res.status})`);
  }
  const updated = (await res.json()) as TileCatalogResponse;
  // Best-effort real-time mirror onto linked Mac folder & Google Drive (non-blocking if unlinked)
  void (async () => {
    for (const item of tiles) {
      const tileId = `E${Math.round(item.centerE)}_N${Math.round(item.centerN)}`;
      const key = `${tileId}_${item.view}_${item.variantId}`.replace(/[^a-zA-Z0-9_-]/g, '');
      const meta = updated.tiles[key];
      if (meta) {
        await Promise.all([
          mirrorTileToLocalFolder(meta, item.dataUrl),
          mirrorTileToGoogleDrive(meta, item.dataUrl),
        ]);
      }
    }
    await writePortableCatalogToLocalFolder(updated);
  })();
  return updated;
}

export async function resetPublishedCatalog(): Promise<TileCatalogResponse> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/studio/reset-catalog', { method: 'POST', headers });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || 'Impossible de réinitialiser le catalogue.');
  }
  return (await res.json()) as TileCatalogResponse;
}

export async function runGeminiTileStylize(params: {
  mode: 'stylize-base' | 'edit-project';
  baseImageDataUrl: string;
  sectorId: string;
  centerE: number;
  centerN: number;
  label?: string;
  view: MapOrientation;
  daProfileId: string;
  model: 'gemini-3.1-flash-lite-image' | 'gemini-nano-banana-2.1';
  imageSize?: '1K' | '2K';
  customPromptDirective?: string;
  projectPrompt?: string;
  autoPersist?: boolean;
  overlapStepM?: number;
  usePanoramaxMaterials?: boolean;
  panoramaxUrls?: string[];
  spanM?: 256 | 512;
}): Promise<{
  dataUrl: string;
  sha256: string;
  costUsd: number;
  model: string;
  imageSize: '1K' | '2K';
  durationMs: number;
  panoramaxUsedCount: number;
  persistedMeta?: PublishedTileMeta;
}> {
  const controller = new AbortController();
  const timeoutMs = params.spanM === 512 || params.imageSize === '2K' ? 75_000 : 65_000;
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    let headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
    let res = await fetch('/api/studio/stylize', {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify(params),
    });
    if (res.status === 401 && auth.currentUser) {
      headers = await getAuthHeaders({ 'Content-Type': 'application/json' }, true);
      res = await fetch('/api/studio/stylize', {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(params),
      });
    }
    const rawText = await res.text();
    let data: {
      error?: string;
      dataUrl?: string;
      sha256?: string;
      costUsd?: number;
      model?: string;
      imageSize?: '1K' | '2K';
      durationMs?: number;
      panoramaxUsedCount?: number;
      persistedMeta?: PublishedTileMeta;
    } = {};
    try {
      data = JSON.parse(rawText);
    } catch {
      // Proxy/gateway HTML error page (e.g. Cloud Run 502/503/504 Backend Error)
    }
    if (!res.ok || !data.dataUrl) {
      const fallback = rawText.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      throw new Error(
        data.error ||
          `Erreur temporaire serveur/Gemini (${res.status}${fallback ? ` · ${fallback}` : ''})`,
      );
    }
    if (data.persistedMeta && data.dataUrl) {
      void Promise.all([
        mirrorTileToLocalFolder(data.persistedMeta, data.dataUrl),
        mirrorTileToGoogleDrive(data.persistedMeta, data.dataUrl),
      ]);
    }
    return {
      dataUrl: data.dataUrl,
      sha256: data.sha256 ?? '',
      costUsd: data.costUsd ?? 0.0336,
      model: data.model ?? params.model,
      imageSize: data.imageSize ?? '1K',
      durationMs: data.durationMs ?? 0,
      panoramaxUsedCount: data.panoramaxUsedCount ?? 0,
      persistedMeta: data.persistedMeta,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Délai dépassé (65 s) pour la stylisation Gemini.');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function fetchPanoramaxAvailability(
  tileIds: string[],
): Promise<Record<string, number>> {
  if (tileIds.length === 0) return {};
  try {
    const res = await fetch('/api/studio/panoramax-availability', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tileIds }),
    });
    if (!res.ok) return {};
    const data = (await res.json()) as { counts?: Record<string, number> };
    return data.counts ?? {};
  } catch {
    return {};
  }
}

let cachedCommunesPromise: Promise<CommuneBoundary[]> | null = null;

export function fetchCommunalBoundaries(): Promise<CommuneBoundary[]> {
  if (!cachedCommunesPromise) {
    cachedCommunesPromise = fetch('/api/ign/communes')
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<{ communes?: CommuneBoundary[] }>;
      })
      .then((data) => data.communes ?? [])
      .catch(() => {
        cachedCommunesPromise = null;
        return [];
      });
  }
  return cachedCommunesPromise;
}

export async function pruneDuplicateTiles(): Promise<{
  removedCount: number;
  remainingCount: number;
  catalog: TileCatalogResponse;
}> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/studio/prune-duplicates', { method: 'POST', headers });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    removedCount?: number;
    remainingCount?: number;
    catalog?: TileCatalogResponse;
  };
  if (!res.ok || !data.catalog) {
    throw new Error(data.error || `Erreur nettoyage doublons (${res.status})`);
  }
  return {
    removedCount: data.removedCount ?? 0,
    remainingCount: data.remainingCount ?? data.catalog.tileCount,
    catalog: data.catalog,
  };
}

export async function downloadPortableArchive(): Promise<{ fileName: string; sizeMb: number }> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/studio/export-archive', { method: 'GET', headers });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || `Échec export archive (${res.status})`);
  }
  const blob = await res.blob();
  const dateStr = new Date().toISOString().slice(0, 10);
  const fileName = `carto-dalles-export-${dateStr}.tar`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return { fileName, sizeMb: Number((blob.size / (1024 * 1024)).toFixed(2)) };
}

export async function importPortableArchive(file: File): Promise<{
  importedCount: number;
  catalog: TileCatalogResponse;
}> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/octet-stream' });
  const res = await fetch('/api/studio/import-archive', {
    method: 'POST',
    headers,
    body: file,
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    importedCount?: number;
    catalog?: TileCatalogResponse;
  };
  if (!res.ok || !data.catalog) {
    throw new Error(data.error || `Échec import archive (${res.status})`);
  }
  return {
    importedCount: data.importedCount ?? 0,
    catalog: data.catalog,
  };
}

export interface BgJobSummaryClient {
  id: string;
  name: string;
  mode: 'prerendered' | 'zone-colab';
  status: string;
  sectorId: string;
  daProfileId: string;
  model: string;
  overlapStepM: number;
  usePanoramaxMaterials: boolean;
  overwriteExisting: boolean;
  totalItems: number;
  renderedItems: number;
  completedItems: number;
  failedItems: number;
  publishedTiles: number;
  totalCostUsd: number;
  lastError: string | null;
  lastWorkerHeartbeatAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export async function fetchBgJobs(): Promise<{
  jobs: BgJobSummaryClient[];
  serverLoopRunning: boolean;
}> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/bg-jobs', { headers });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    jobs?: BgJobSummaryClient[];
    serverLoopRunning?: boolean;
  };
  if (!res.ok) throw new Error(data.error || `Erreur file (${res.status})`);
  return { jobs: data.jobs ?? [], serverLoopRunning: Boolean(data.serverLoopRunning) };
}

export async function createBgJobApi(body: {
  name: string;
  mode: 'prerendered' | 'zone-colab';
  sectorId: string;
  daProfileId: string;
  model: string;
  overlapStepM: number;
  usePanoramaxMaterials: boolean;
  customPromptDirective?: string;
  overwriteExisting: boolean;
  planJson?: string;
  totalItems: number;
}): Promise<BgJobSummaryClient> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch('/api/bg-jobs', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    job?: BgJobSummaryClient;
  };
  if (!res.ok || !data.job) throw new Error(data.error || `Erreur création lot (${res.status})`);
  return data.job;
}

export async function uploadBgJobItemsApi(
  jobId: string,
  items: unknown[],
): Promise<{ inserted: number; job: BgJobSummaryClient | null }> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/bg-jobs/${encodeURIComponent(jobId)}/items`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ items }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    inserted?: number;
    job?: BgJobSummaryClient | null;
  };
  if (!res.ok) throw new Error(data.error || `Erreur dépôt blocs (${res.status})`);
  return { inserted: data.inserted ?? 0, job: data.job ?? null };
}

export async function controlBgJobApi(
  jobId: string,
  action: 'start' | 'resume' | 'pause' | 'cancel' | 'retry_failed',
): Promise<BgJobSummaryClient | null> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(`/api/bg-jobs/${encodeURIComponent(jobId)}/action`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    job?: BgJobSummaryClient | null;
  };
  if (!res.ok) throw new Error(data.error || `Erreur action lot (${res.status})`);
  return data.job ?? null;
}

export async function deleteBgJobApi(jobId: string): Promise<void> {
  const headers = await getAuthHeaders();
  const res = await fetch(`/api/bg-jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    headers,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || `Erreur suppression lot (${res.status})`);
  }
}

export async function fetchWorkerTokenStatus(): Promise<{
  active: boolean;
  prefix: string | null;
  createdAt: string | null;
}> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/bg-worker/token/status', { headers });
  if (!res.ok) return { active: false, prefix: null, createdAt: null };
  return (await res.json()) as { active: boolean; prefix: string | null; createdAt: string | null };
}

export async function createWorkerTokenApi(): Promise<{
  token: string;
  prefix: string;
  createdAt: string;
}> {
  const headers = await getAuthHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch('/api/bg-worker/token', { method: 'POST', headers, body: '{}' });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    token?: string;
    prefix?: string;
    createdAt?: string;
  };
  if (!res.ok || !data.token) {
    throw new Error(data.error || `Erreur création jeton (${res.status})`);
  }
  return { token: data.token, prefix: data.prefix ?? '', createdAt: data.createdAt ?? '' };
}

export async function revokeWorkerTokenApi(): Promise<void> {
  const headers = await getAuthHeaders();
  const res = await fetch('/api/bg-worker/token', { method: 'DELETE', headers });
  if (!res.ok) throw new Error(`Erreur révocation jeton (${res.status})`);
}

export async function downloadColabNotebookApi(customOrigin?: string): Promise<void> {
  const headers = await getAuthHeaders();
  const qs = customOrigin?.trim()
    ? `?origin=${encodeURIComponent(customOrigin.trim())}`
    : '';
  const res = await fetch(`/api/bg-worker/colab-notebook${qs}`, { method: 'GET', headers });
  if (!res.ok) throw new Error(`Erreur téléchargement notebook (${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'Atelier_Carto_Iso3D_Worker_ColabPro.ipynb';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

