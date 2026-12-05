import type {
  MapOrientation,
  PublishedTileMeta,
  TileCatalogResponse,
  TileVariantId,
} from '../shared/types';
import { lambert93ToWgs84, TILE_NATIVE_PX, TILE_PROJECTED_SPAN_M } from '../shared/lambert93';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
export const DRIVE_ROOT_FOLDER_NAME = 'Atelier Carto ISO 3D — Dalles';
const DRIVE_TILES_SUBFOLDER_NAME = 'tiles';

const DRIVE_PREF_STORAGE_KEY = 'carto_iso_drive_pref_v1';

interface DriveSyncPref {
  autoSyncWanted: boolean;
  folderUrl?: string | null;
  lastSyncedAt?: string | null;
  lastKnownDriveCount?: number;
}

function readDrivePref(): DriveSyncPref {
  if (typeof window === 'undefined') return { autoSyncWanted: false };
  try {
    const raw = window.localStorage.getItem(DRIVE_PREF_STORAGE_KEY);
    if (!raw) return { autoSyncWanted: false };
    const parsed = JSON.parse(raw) as Partial<DriveSyncPref>;
    return {
      autoSyncWanted: Boolean(parsed?.autoSyncWanted),
      folderUrl: typeof parsed?.folderUrl === 'string' ? parsed.folderUrl : null,
      lastSyncedAt: typeof parsed?.lastSyncedAt === 'string' ? parsed.lastSyncedAt : null,
      lastKnownDriveCount:
        typeof parsed?.lastKnownDriveCount === 'number' ? parsed.lastKnownDriveCount : undefined,
    };
  } catch {
    return { autoSyncWanted: false };
  }
}

function writeDrivePref(patch: Partial<DriveSyncPref>): void {
  if (typeof window === 'undefined') return;
  try {
    const current = readDrivePref();
    const next: DriveSyncPref = { ...current, ...patch };
    window.localStorage.setItem(DRIVE_PREF_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

// Strictly in-memory token & folder state (never stored in localStorage/sessionStorage)
let cachedDriveAccessToken: string | null = null;
let autoSyncToDrive = false;
let tokenExpiredFlag = false;
let cachedFolderIds: { rootId: string; tilesId: string } | null = null;
let pendingFolderInit: Promise<{ rootId: string; tilesId: string; folderUrl: string }> | null = null;
const uploadedFilenameCache = new Set<string>();
let lastDriveError: string | null = null;

export interface DriveSyncStatus {
  connected: boolean;
  autoSyncEnabled: boolean;
  autoSyncWanted: boolean;
  tokenExpired: boolean;
  syncedCount: number;
  folderUrl: string | null;
  lastError: string | null;
  lastSyncedAt: string | null;
}

const statusListeners = new Set<(s: DriveSyncStatus) => void>();

function emitStatus(): void {
  const pref = readDrivePref();
  const snapshot: DriveSyncStatus = {
    connected: Boolean(cachedDriveAccessToken),
    autoSyncEnabled: Boolean(cachedDriveAccessToken && autoSyncToDrive),
    autoSyncWanted: pref.autoSyncWanted,
    tokenExpired: tokenExpiredFlag,
    syncedCount: uploadedFilenameCache.size,
    folderUrl: cachedFolderIds
      ? `https://drive.google.com/drive/folders/${cachedFolderIds.rootId}`
      : pref.folderUrl ?? null,
    lastError: lastDriveError,
    lastSyncedAt: pref.lastSyncedAt ?? null,
  };
  for (const fn of statusListeners) {
    try {
      fn(snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

export function onDriveSyncStatusChange(fn: (s: DriveSyncStatus) => void): () => void {
  statusListeners.add(fn);
  emitStatus();
  return () => {
    statusListeners.delete(fn);
  };
}

export function getDriveAutoSyncPreference(): boolean {
  return readDrivePref().autoSyncWanted;
}

export function setDriveAutoSyncPreference(wanted: boolean): void {
  writeDrivePref({ autoSyncWanted: wanted });
  emitStatus();
}

export function setDriveAccessToken(token: string | null, options?: { expired?: boolean }): void {
  cachedDriveAccessToken = token;
  if (token) {
    lastDriveError = null;
    tokenExpiredFlag = false;
  } else {
    autoSyncToDrive = false;
    cachedFolderIds = null;
    pendingFolderInit = null;
    uploadedFilenameCache.clear();
    tokenExpiredFlag = Boolean(options?.expired);
  }
  emitStatus();
}

export function getDriveAccessToken(): string | null {
  return cachedDriveAccessToken;
}

export function isDriveAutoSyncEnabled(): boolean {
  return Boolean(cachedDriveAccessToken && autoSyncToDrive);
}

export function setDriveAutoSyncEnabled(enabled: boolean): void {
  autoSyncToDrive = Boolean(enabled && cachedDriveAccessToken);
  if (autoSyncToDrive) {
    lastDriveError = null;
    tokenExpiredFlag = false;
  }
  emitStatus();
}

async function driveJsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const token = cachedDriveAccessToken;
  if (!token) {
    throw new Error('Connexion Google Drive requise : cliquez sur « Google Drive » pour connecter votre compte.');
  }
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401 || res.status === 403) {
    const errText = await res.text().catch(() => '');
    const isPerm = res.status === 401 || /insufficient|scope|permission|unauthorized/i.test(errText);
    if (isPerm) {
      setDriveAccessToken(null, { expired: res.status === 401 });
      throw new Error(
        res.status === 401
          ? 'Session Google Drive expirée (limite 1 h Google) : cliquez sur « Reconnecter Google Drive » pour reprendre la sauvegarde.'
          : 'Autorisation Google Drive expirée ou non accordée : cliquez sur « Confirmer » pour autoriser l’accès Google Drive dans la fenêtre Google.',
      );
    }
    throw new Error(`Erreur Google Drive (${res.status}) : ${errText.slice(0, 140)}`);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Erreur Google Drive (${res.status})${errText ? ` : ${errText.slice(0, 140)}` : ''}`);
  }
  return (await res.json()) as T;
}

async function findOrCreateFolder(name: string, parentId?: string): Promise<string> {
  const escapedName = name.replace(/'/g, "\\'");
  const parentClause = parentId ? ` and '${parentId}' in parents` : ` and 'root' in parents`;
  const q = `mimeType='application/vnd.google-apps.folder' and name='${escapedName}' and trashed=false${parentClause}`;
  const searchUrl = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`;
  const list = await driveJsonFetch<{ files?: Array<{ id: string; name: string }> }>(searchUrl);
  if (list.files && list.files.length > 0) {
    return list.files[0].id;
  }

  const created = await driveJsonFetch<{ id: string }>(`${DRIVE_API_BASE}/files?fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.folder',
      ...(parentId ? { parents: [parentId] } : {}),
    }),
  });
  return created.id;
}

export async function ensureDriveWorkspaceFolders(): Promise<{
  rootId: string;
  tilesId: string;
  folderUrl: string;
}> {
  if (cachedFolderIds) {
    return {
      ...cachedFolderIds,
      folderUrl: `https://drive.google.com/drive/folders/${cachedFolderIds.rootId}`,
    };
  }
  if (pendingFolderInit) {
    return pendingFolderInit;
  }
  pendingFolderInit = (async () => {
    try {
      const rootId = await findOrCreateFolder(DRIVE_ROOT_FOLDER_NAME);
      const tilesId = await findOrCreateFolder(DRIVE_TILES_SUBFOLDER_NAME, rootId);
      cachedFolderIds = { rootId, tilesId };
      const folderUrl = `https://drive.google.com/drive/folders/${rootId}`;
      writeDrivePref({ folderUrl });
      emitStatus();
      return { rootId, tilesId, folderUrl };
    } finally {
      pendingFolderInit = null;
    }
  })();
  return pendingFolderInit;
}

async function findFileInFolder(name: string, parentId: string): Promise<string | null> {
  const escaped = name.replace(/'/g, "\\'");
  const q = `name='${escaped}' and '${parentId}' in parents and trashed=false`;
  const url = `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=1`;
  const list = await driveJsonFetch<{ files?: Array<{ id: string }> }>(url);
  return list.files?.[0]?.id ?? null;
}

async function multipartUploadFile(params: {
  name: string;
  mimeType: string;
  parentId: string;
  bytes: Uint8Array;
  existingFileId?: string | null;
}): Promise<string> {
  const token = cachedDriveAccessToken;
  if (!token) throw new Error('Connexion Google Drive requise.');

  const boundary = `carto_iso_drive_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const metadata: Record<string, unknown> = params.existingFileId
    ? { name: params.name, mimeType: params.mimeType }
    : { name: params.name, mimeType: params.mimeType, parents: [params.parentId] };

  const preamble = new TextEncoder().encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: ${params.mimeType}\r\n\r\n`,
  );
  const epilogue = new TextEncoder().encode(`\r\n--${boundary}--`);

  const body = new Uint8Array(preamble.byteLength + params.bytes.byteLength + epilogue.byteLength);
  body.set(preamble, 0);
  body.set(params.bytes, preamble.byteLength);
  body.set(epilogue, preamble.byteLength + params.bytes.byteLength);

  const url = params.existingFileId
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(params.existingFileId)}?uploadType=multipart&fields=id`
    : `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id`;

  let res = await fetch(url, {
    method: params.existingFileId ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  if (res.status === 429 || res.status >= 500) {
    await new Promise((r) => setTimeout(r, 1500));
    res = await fetch(url, {
      method: params.existingFileId ? 'PATCH' : 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    });
  }
  if (res.status === 401) {
    setDriveAccessToken(null, { expired: true });
    throw new Error('Session Google Drive expirée (limite 1 h Google).');
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Upload Drive échoué (${res.status}) ${t.slice(0, 120)}`);
  }
  const data = (await res.json()) as { id: string };
  return data.id;
}

async function fetchImageBytes(urlOrDataUrl: string): Promise<Uint8Array> {
  const res = await fetch(urlOrDataUrl);
  if (!res.ok) throw new Error(`Lecture image impossible (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Mirrors a single generated tile into Google Drive (Atelier Carto ISO 3D — Dalles/tiles/<filename>).
 * Non-destructive: filenames embed the content SHA-256 prefix, so identical files are skipped automatically.
 */
export async function mirrorTileToGoogleDrive(
  meta: PublishedTileMeta,
  sourceUrl?: string,
): Promise<boolean> {
  if (!isDriveAutoSyncEnabled()) return false;
  try {
    const filename = meta.imageUrl.split('/').pop() || `${meta.key}.jpg`;
    if (uploadedFilenameCache.has(filename)) return true;

    const { tilesId } = await ensureDriveWorkspaceFolders();
    const existingId = await findFileInFolder(filename, tilesId);
    if (existingId) {
      uploadedFilenameCache.add(filename);
      lastDriveError = null;
      emitStatus();
      return true;
    }

    const bytes = await fetchImageBytes(sourceUrl || meta.imageUrl);
    if (bytes.byteLength < 1000) return false;
    const mimeType = filename.endsWith('.png') ? 'image/png' : 'image/jpeg';
    await multipartUploadFile({
      name: filename,
      mimeType,
      parentId: tilesId,
      bytes,
    });
    uploadedFilenameCache.add(filename);
    lastDriveError = null;
    writeDrivePref({ lastSyncedAt: new Date().toISOString() });
    emitStatus();
    return true;
  } catch (err) {
    lastDriveError = err instanceof Error ? err.message : 'Erreur d’envoi vers Google Drive.';
    emitStatus();
    console.warn('[DriveSync] mirrorTile failed:', err);
    return false;
  }
}

export async function writePortableCatalogToGoogleDrive(
  catalog: TileCatalogResponse,
): Promise<string> {
  const { rootId, folderUrl } = await ensureDriveWorkspaceFolders();
  const portableTiles: Record<string, PublishedTileMeta> = {};
  const list = Object.values(catalog.tiles);
  for (const t of list) {
    const fname = t.imageUrl.split('/').pop() || `${t.key}.jpg`;
    portableTiles[t.key] = { ...t, imageUrl: `tiles/${fname}` };
  }
  const portable = {
    format: 'carto-iso-portable-v1',
    exportedAt: new Date().toISOString(),
    projection: 'EPSG:2154',
    scaleMetersPerPixel: 0.25,
    projectedSpanM: TILE_PROJECTED_SPAN_M,
    activeDaProfileId: catalog.activeDaProfileId,
    tileCount: list.length,
    totalApiCostUsd: catalog.totalApiCostUsd,
    tiles: portableTiles,
  };
  const existingCatalogId = await findFileInFolder('catalog.json', rootId);
  const bytes = new TextEncoder().encode(JSON.stringify(portable, null, 2));
  await multipartUploadFile({
    name: 'catalog.json',
    mimeType: 'application/json',
    parentId: rootId,
    bytes,
    existingFileId: existingCatalogId,
  });
  return folderUrl;
}

/**
 * Bulk sync of all catalog tiles + portable catalog.json to Google Drive.
 * Call ONLY after explicit user confirmation!
 */
export async function syncAllCatalogToGoogleDrive(
  catalog: TileCatalogResponse,
  onProgress?: (done: number, total: number) => void,
): Promise<{ uploaded: number; skipped: number; folderUrl: string }> {
  const { tilesId, folderUrl } = await ensureDriveWorkspaceFolders();

  // List existing filenames in tiles/ folder once to avoid redundant uploads
  const existingNames = new Set<string>();
  let pageToken: string | undefined;
  do {
    const q = `'${tilesId}' in parents and trashed=false`;
    const url =
      `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(name)&pageSize=1000` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const page = await driveJsonFetch<{
      nextPageToken?: string;
      files?: Array<{ name: string }>;
    }>(url);
    for (const f of page.files ?? []) {
      existingNames.add(f.name);
      uploadedFilenameCache.add(f.name);
    }
    pageToken = page.nextPageToken;
  } while (pageToken);

  const list = Object.values(catalog.tiles);
  let uploaded = 0;
  let skipped = 0;

  for (let i = 0; i < list.length; i++) {
    const meta = list[i];
    const filename = meta.imageUrl.split('/').pop() || `${meta.key}.jpg`;
    if (existingNames.has(filename)) {
      skipped++;
      onProgress?.(i + 1, list.length);
      continue;
    }
    const bytes = await fetchImageBytes(meta.imageUrl);
    if (bytes.byteLength >= 1000) {
      const mimeType = filename.endsWith('.png') ? 'image/png' : 'image/jpeg';
      await multipartUploadFile({
        name: filename,
        mimeType,
        parentId: tilesId,
        bytes,
      });
      uploadedFilenameCache.add(filename);
      uploaded++;
    }
    onProgress?.(i + 1, list.length);
  }

  await writePortableCatalogToGoogleDrive(catalog);
  writeDrivePref({
    lastSyncedAt: new Date().toISOString(),
    lastKnownDriveCount: uploadedFilenameCache.size,
    folderUrl,
  });
  emitStatus();
  return { uploaded, skipped, folderUrl };
}

function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

/**
 * Reads saved tiles from Google Drive (Atelier Carto ISO 3D — Dalles/tiles + catalog.json)
 * so they can be restored cleanly into PostgreSQL.
 */
export async function fetchSavedTilesFromGoogleDrive(
  onProgress?: (done: number, total: number) => void,
): Promise<{
  activeDaProfileId: string;
  tiles: Array<{
    sectorId: string;
    centerE: number;
    centerN: number;
    view: MapOrientation;
    variantId: TileVariantId;
    daProfileId: string;
    engine: PublishedTileMeta['engine'];
    resolutionPx: number;
    dataUrl: string;
    costUsd?: number;
    label?: string;
    projectNotes?: string;
    overlapStepM?: number;
  }>;
}> {
  const token = cachedDriveAccessToken;
  if (!token) throw new Error('Connexion Google Drive requise.');

  const { rootId, tilesId } = await ensureDriveWorkspaceFolders();

  // Optional catalog.json metadata map
  const metaByFilename = new Map<string, PublishedTileMeta>();
  let activeDaProfileId = 'ligne-claire-gironde-master';
  const catalogId = await findFileInFolder('catalog.json', rootId);
  if (catalogId) {
    const catRes = await fetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(catalogId)}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (catRes.ok) {
      const parsed = (await catRes.json().catch(() => null)) as {
        activeDaProfileId?: string;
        tiles?: Record<string, PublishedTileMeta>;
      } | null;
      if (parsed?.activeDaProfileId) activeDaProfileId = parsed.activeDaProfileId;
      for (const meta of Object.values(parsed?.tiles ?? {})) {
        const fname = meta.imageUrl.split('/').pop();
        if (fname) metaByFilename.set(fname, meta);
      }
    }
  }

  // List all tile image files in tiles/
  const files: Array<{ id: string; name: string }> = [];
  let pageToken: string | undefined;
  do {
    const q = `'${tilesId}' in parents and trashed=false`;
    const url =
      `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name)&pageSize=1000` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const page = await driveJsonFetch<{
      nextPageToken?: string;
      files?: Array<{ id: string; name: string }>;
    }>(url);
    for (const f of page.files ?? []) {
      if (/\.(jpg|png)$/i.test(f.name)) files.push(f);
    }
    pageToken = page.nextPageToken;
  } while (pageToken);

  const tileFileRe =
    /^(E(\d+)_N(\d+))_(SE|NE|SO|NO|PLAN)_(base|project)_([a-fA-F0-9]{6,16})\.(jpg|png)$/;
  const results = [];

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const meta = metaByFilename.get(f.name);
    const m = tileFileRe.exec(f.name);
    if (!meta && !m) {
      onProgress?.(i + 1, files.length);
      continue;
    }

    const imgRes = await fetch(`${DRIVE_API_BASE}/files/${encodeURIComponent(f.id)}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!imgRes.ok) {
      onProgress?.(i + 1, files.length);
      continue;
    }
    const bytes = new Uint8Array(await imgRes.arrayBuffer());
    const mimeType = f.name.endsWith('.png') ? 'image/png' : 'image/jpeg';
    const dataUrl = bytesToDataUrl(bytes, mimeType);

    if (meta) {
      results.push({
        sectorId: meta.sectorId || 'emprise-1-lege',
        centerE: meta.centerE,
        centerN: meta.centerN,
        view: meta.view,
        variantId: meta.variantId,
        daProfileId: meta.daProfileId || activeDaProfileId,
        engine: meta.engine || 'gemini-1k',
        resolutionPx: meta.resolutionPx || TILE_NATIVE_PX,
        dataUrl,
        costUsd: meta.costUsd,
        label: meta.label,
        projectNotes: meta.projectNotes,
        overlapStepM: meta.overlapStepM,
      });
    } else if (m) {
      const centerE = Number(m[2]);
      const centerN = Number(m[3]);
      lambert93ToWgs84(centerE, centerN); // sanity check valid coords
      results.push({
        sectorId: 'emprise-1-lege',
        centerE,
        centerN,
        view: m[4] as MapOrientation,
        variantId: m[5] as TileVariantId,
        daProfileId: activeDaProfileId,
        engine: 'gemini-1k' as const,
        resolutionPx: TILE_NATIVE_PX,
        dataUrl,
        costUsd: 0.0336,
        label: `Dalle ${centerE} / ${centerN}`,
        overlapStepM: 208,
      });
    }
    onProgress?.(i + 1, files.length);
  }

  return { activeDaProfileId, tiles: results };
}
