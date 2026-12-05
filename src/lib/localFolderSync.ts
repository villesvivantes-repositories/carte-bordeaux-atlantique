import type { PublishedTileMeta, TileCatalogResponse } from '../shared/types';

// Minimal TypeScript definitions for the Chromium File System Access API
interface FsWritableStream {
  write(data: Blob | ArrayBuffer | Uint8Array | string): Promise<void>;
  close(): Promise<void>;
}

interface FsFileHandle {
  createWritable(): Promise<FsWritableStream>;
}

interface FsDirectoryHandle {
  name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FsDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FsFileHandle>;
}

declare global {
  interface Window {
    showDirectoryPicker?: (options?: {
      id?: string;
      mode?: 'read' | 'readwrite';
      startIn?: 'desktop' | 'documents' | 'downloads';
    }) => Promise<FsDirectoryHandle>;
  }
}

let linkedRootDir: FsDirectoryHandle | null = null;
let linkedTilesDir: FsDirectoryHandle | null = null;

export function isLocalFolderSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export function getLinkedFolderName(): string | null {
  return linkedRootDir?.name ?? null;
}

export function unlinkLocalFolder(): void {
  linkedRootDir = null;
  linkedTilesDir = null;
}

export async function pickLocalBackupFolder(): Promise<string> {
  if (!isLocalFolderSupported() || !window.showDirectoryPicker) {
    throw new Error(
      'Votre navigateur ne prend pas en charge la sauvegarde directe sur dossier (utilisez Chrome ou Edge, ou utilisez « Exporter .tar »).',
    );
  }
  const dir = await window.showDirectoryPicker({
    id: 'carto-dalles-mac-backup',
    mode: 'readwrite',
    startIn: 'desktop',
  });
  const tilesDir = await dir.getDirectoryHandle('tiles', { create: true });
  linkedRootDir = dir;
  linkedTilesDir = tilesDir;
  return dir.name;
}

async function dataUrlToBytes(dataUrl: string): Promise<Uint8Array> {
  const res = await fetch(dataUrl);
  return new Uint8Array(await res.arrayBuffer());
}

export async function mirrorTileToLocalFolder(
  meta: PublishedTileMeta,
  sourceUrl?: string,
): Promise<boolean> {
  if (!linkedTilesDir) return false;
  try {
    const filename = meta.imageUrl.split('/').pop() || `${meta.key}.jpg`;
    const url = sourceUrl || meta.imageUrl;
    const bytes = await dataUrlToBytes(url);
    if (bytes.byteLength < 1000) return false;
    const fh = await linkedTilesDir.getFileHandle(filename, { create: true });
    const writable = await fh.createWritable();
    await writable.write(bytes);
    await writable.close();
    return true;
  } catch {
    return false;
  }
}

export async function writePortableCatalogToLocalFolder(
  catalog: TileCatalogResponse,
): Promise<boolean> {
  if (!linkedRootDir) return false;
  try {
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
      activeDaProfileId: catalog.activeDaProfileId,
      tileCount: list.length,
      totalApiCostUsd: catalog.totalApiCostUsd,
      tiles: portableTiles,
    };
    const fh = await linkedRootDir.getFileHandle('catalog.json', { create: true });
    const writable = await fh.createWritable();
    await writable.write(JSON.stringify(portable, null, 2));
    await writable.close();
    return true;
  } catch {
    return false;
  }
}

export async function syncCatalogToLocalFolder(
  catalog: TileCatalogResponse,
  onProgress?: (done: number, total: number) => void,
): Promise<number> {
  if (!linkedRootDir || !linkedTilesDir) return 0;
  const list = Object.values(catalog.tiles);
  let saved = 0;
  for (let i = 0; i < list.length; i++) {
    const ok = await mirrorTileToLocalFolder(list[i]);
    if (ok) saved++;
    onProgress?.(i + 1, list.length);
  }
  await writePortableCatalogToLocalFolder(catalog);
  return saved;
}
