/**
 * Persistent bounded IndexedDB cache for raw IGN/SHOM tile payloads (DSM, vectors, regional atlas, bathy, ortho).
 * Makes page reloads and returning to previously visited sectors near-instant (5-15 ms from local SSD instead of network).
 */

const DB_NAME = 'carto_gironde_tiles_v15';
const DB_VERSION = 1;
const STORE_NAME = 'blobs';
const MAX_ENTRIES = 520;

interface CachedRecord {
  key: string;
  ts: number;
  value: ArrayBuffer | Blob | unknown;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let writeCount = 0;

function openTileDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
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
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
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

async function pruneOldEntries(db: IDBDatabase): Promise<void> {
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const countReq = store.count();
    countReq.onsuccess = () => {
      const total = countReq.result;
      if (total <= MAX_ENTRIES) return;
      let toDelete = total - Math.floor(MAX_ENTRIES * 0.85);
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
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const rec: CachedRecord = { key, ts: Date.now(), value };
    tx.objectStore(STORE_NAME).put(rec);
    writeCount++;
    if (writeCount % 40 === 0) {
      void pruneOldEntries(db);
    }
  } catch {
    // Ignore quota exceeded / private browsing mode errors gracefully
  }
}
