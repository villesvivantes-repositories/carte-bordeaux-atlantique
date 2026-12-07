/**
 * Persistent bounded IndexedDB cache for BOTH:
 * 1. Raw IGN/SHOM tile payloads ('blobs' store: DSM, vectors, regional atlas, bathy, ortho)
 * 2. Pre-synthesized GPU-ready multipass bitmaps ('synth' store: albedo WebP + normal PNG + heightAo PNG)
 *
 * Caching synthesized multipass bitmaps on local SSD skips heavy CPU Canvas2D rasterization on page reload
 * and when revisiting sectors (restores a tile in ~4 ms via createImageBitmap instead of ~300-800 ms synthesis).
 */

const DB_NAME = 'carto_gironde_tiles_v16';
const DB_VERSION = 1;
const BLOB_STORE = 'blobs';
const SYNTH_STORE = 'synth';
const MAX_BLOB_ENTRIES = 4000;
const MAX_SYNTH_ENTRIES = 2000;

interface CachedRecord {
  key: string;
  ts: number;
  value: ArrayBuffer | Blob | unknown;
}

export interface CachedSynthBlobs {
  albedo: Blob;
  normal: Blob;
  heightAo: Blob;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let blobWriteCount = 0;
let synthWriteCount = 0;

function openTileDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(BLOB_STORE)) {
          const store = db.createObjectStore(BLOB_STORE, { keyPath: 'key' });
          store.createIndex('by_ts', 'ts');
        }
        if (!db.objectStoreNames.contains(SYNTH_STORE)) {
          const store = db.createObjectStore(SYNTH_STORE, { keyPath: 'key' });
          store.createIndex('by_ts', 'ts');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export async function idbGetTile<T>(key: string): Promise<T | null> {
  const db = await openTileDb();
  if (!db) return null;
  return new Promise<T | null>((resolve) => {
    try {
      const tx = db.transaction(BLOB_STORE, 'readonly');
      const req = tx.objectStore(BLOB_STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result as CachedRecord | undefined;
        resolve(rec ? (rec.value as T) : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function idbGetSynthTile(key: string): Promise<CachedSynthBlobs | null> {
  const db = await openTileDb();
  if (!db) return null;
  return new Promise<CachedSynthBlobs | null>((resolve) => {
    try {
      const tx = db.transaction(SYNTH_STORE, 'readonly');
      const req = tx.objectStore(SYNTH_STORE).get(key);
      req.onsuccess = () => {
        const rec = req.result as CachedRecord | undefined;
        const val = rec?.value as Partial<CachedSynthBlobs> | undefined;
        if (val && val.albedo instanceof Blob && val.normal instanceof Blob && val.heightAo instanceof Blob) {
          resolve(val as CachedSynthBlobs);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function pruneOldEntries(db: IDBDatabase, storeName: string, maxEntries: number): Promise<void> {
  try {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    const countReq = store.count();
    countReq.onsuccess = () => {
      const total = countReq.result;
      if (total <= maxEntries) return;
      let toDelete = total - Math.floor(maxEntries * 0.85);
      const idx = store.index('by_ts');
      const cursorReq = idx.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || toDelete <= 0) return;
        cursor.delete();
        toDelete--;
        cursor.continue();
      };
    };
  } catch {
    // Non-fatal cache pruning failure
  }
}

export async function idbPutTile(key: string, value: ArrayBuffer | Blob | unknown): Promise<void> {
  const db = await openTileDb();
  if (!db) return;
  try {
    const tx = db.transaction(BLOB_STORE, 'readwrite');
    const rec: CachedRecord = { key, ts: Date.now(), value };
    tx.objectStore(BLOB_STORE).put(rec);
    blobWriteCount++;
    if (blobWriteCount % 50 === 0) {
      void pruneOldEntries(db, BLOB_STORE, MAX_BLOB_ENTRIES);
    }
  } catch {
    // Ignore quota exceeded / private browsing mode errors gracefully
  }
}

export async function idbPutSynthTile(key: string, blobs: CachedSynthBlobs): Promise<void> {
  const db = await openTileDb();
  if (!db) return;
  try {
    const tx = db.transaction(SYNTH_STORE, 'readwrite');
    const rec: CachedRecord = { key, ts: Date.now(), value: blobs };
    tx.objectStore(SYNTH_STORE).put(rec);
    synthWriteCount++;
    if (synthWriteCount % 25 === 0) {
      void pruneOldEntries(db, SYNTH_STORE, MAX_SYNTH_ENTRIES);
    }
  } catch {
    // Ignore quota exceeded / private browsing mode errors gracefully
  }
}
