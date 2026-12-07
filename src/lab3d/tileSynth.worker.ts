/// <reference lib="webworker" />
import type { MapOrientation } from '../shared/types';
import {
  synthesizeIgnVectorMultipass,
  type DecodedBathyPack,
  type DecodedDsmPack,
  type VectorLayerPackClient,
} from './ignMultipassSynthesizer';
import { idbPutSynthTile } from './tileIndexedDbCache';

export interface WorkerRegisterTileMsg {
  type: 'synth';
  jobId: number;
  tileId: string;
  /** Optional persistent IndexedDB cache key for synthesized multipass bitmaps */
  synthCacheKey?: string;
  /** Only sent when this worker does not yet hold the tile's raw payload */
  payload?: {
    dsm: DecodedDsmPack;
    vectors: VectorLayerPackClient;
    bathy: DecodedBathyPack | null;
    orthoBitmap: ImageBitmap | null;
  };
  orientation: MapOrientation;
  reliefScale: number;
  canvasSize: number;
  globalMinMnt: number;
  globalMaxElevSpan: number;
  seamlessPadM: number;
}

export interface WorkerEvictTileMsg {
  type: 'evict';
  tileId: string;
}

export type TileSynthWorkerRequest = WorkerRegisterTileMsg | WorkerEvictTileMsg;

export interface TileSynthWorkerResponse {
  jobId: number;
  ok: boolean;
  albedo?: ImageBitmap;
  normal?: ImageBitmap;
  heightAo?: ImageBitmap;
  error?: string;
}

interface CachedWorkerTile {
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  bathy: DecodedBathyPack | null;
  orthoBitmap: ImageBitmap | null;
}

const MAX_WORKER_TILE_CACHE = 40;
const tileCache = new Map<string, CachedWorkerTile>();

function touchOrStoreTile(tileId: string, entry: CachedWorkerTile) {
  const prev = tileCache.get(tileId);
  if (prev && prev !== entry) {
    prev.orthoBitmap?.close();
    tileCache.delete(tileId);
  }
  tileCache.set(tileId, entry);
  while (tileCache.size > MAX_WORKER_TILE_CACHE) {
    const oldestKey = tileCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = tileCache.get(oldestKey);
    evicted?.orthoBitmap?.close();
    tileCache.delete(oldestKey);
  }
}

interface PendingPersistItem {
  key: string;
  albCanvas: OffscreenCanvas;
  nrmCanvas: OffscreenCanvas;
  haoCanvas: OffscreenCanvas;
}

const persistQueue: PendingPersistItem[] = [];
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persisting = false;

async function drainPersistQueue() {
  if (persisting || persistQueue.length === 0) return;
  persisting = true;
  try {
    const item = persistQueue.shift();
    if (item && typeof item.albCanvas.convertToBlob === 'function') {
      const [albBlob, nrmBlob, haoBlob] = await Promise.all([
        item.albCanvas.convertToBlob({ type: 'image/webp', quality: 0.9 }),
        item.nrmCanvas.convertToBlob({ type: 'image/png' }),
        item.haoCanvas.convertToBlob({ type: 'image/png' }),
      ]);
      await idbPutSynthTile(item.key, {
        albedo: albBlob,
        normal: nrmBlob,
        heightAo: haoBlob,
      });
    }
  } catch {
    // Non-fatal background cache write
  } finally {
    persisting = false;
    if (persistQueue.length > 0) {
      persistTimer = setTimeout(() => {
        persistTimer = null;
        void drainPersistQueue();
      }, 60);
    }
  }
}

function schedulePersist(item: PendingPersistItem) {
  if (persistQueue.length >= 96) {
    persistQueue.shift();
  }
  persistQueue.push(item);
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  // Wait until burst synthesis finishes before encoding WebP/PNG to IndexedDB, without dropping the viewport's tiles!
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void drainPersistQueue();
  }, 220);
}

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = async (ev: MessageEvent<TileSynthWorkerRequest>) => {
  const msg = ev.data;
  if (msg.type === 'evict') {
    const existing = tileCache.get(msg.tileId);
    if (existing) {
      existing.orthoBitmap?.close();
      tileCache.delete(msg.tileId);
    }
    return;
  }

  // Pause background blob encoding while active synthesis jobs are arriving
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }

  try {
    let entry = tileCache.get(msg.tileId);
    if (msg.payload) {
      entry = msg.payload;
      touchOrStoreTile(msg.tileId, entry);
    } else if (entry) {
      // Refresh LRU order
      tileCache.delete(msg.tileId);
      tileCache.set(msg.tileId, entry);
    }

    if (!entry) {
      const resp: TileSynthWorkerResponse = {
        jobId: msg.jobId,
        ok: false,
        error: 'MISSING_TILE_PAYLOAD',
      };
      ctx.postMessage(resp);
      return;
    }

    const bitmaps = synthesizeIgnVectorMultipass({
      dsm: entry.dsm,
      vectors: entry.vectors,
      orthoImg: entry.orthoBitmap,
      bathy: entry.bathy,
      orientation: msg.orientation,
      reliefScale: msg.reliefScale,
      canvasSize: msg.canvasSize,
      globalMinMnt: msg.globalMinMnt,
      globalMaxElevSpan: msg.globalMaxElevSpan,
      seamlessPadM: msg.seamlessPadM,
    });

    const albCanvas = bitmaps.albedo as OffscreenCanvas;
    const nrmCanvas = bitmaps.normal as OffscreenCanvas;
    const haoCanvas = bitmaps.heightAo as OffscreenCanvas;

    // WebGL2 ignores UNPACK_FLIP_Y_WEBGL for ImageBitmap, so bake flipY + straight alpha directly at creation!
    const [albedo, normal, heightAo] = await Promise.all([
      createImageBitmap(albCanvas, { imageOrientation: 'flipY', premultiplyAlpha: 'none' }),
      createImageBitmap(nrmCanvas, { imageOrientation: 'flipY', premultiplyAlpha: 'none' }),
      createImageBitmap(haoCanvas, { imageOrientation: 'flipY', premultiplyAlpha: 'none' }),
    ]);

    const resp: TileSynthWorkerResponse = {
      jobId: msg.jobId,
      ok: true,
      albedo,
      normal,
      heightAo,
    };
    // Deliver GPU-ready ImageBitmaps immediately for zero-latency paint!
    ctx.postMessage(resp, [albedo, normal, heightAo]);

    // Queue IndexedDB persistence ONLY after burst synthesis settles (zero worker contention!)
    if (msg.synthCacheKey && msg.canvasSize <= 1024 && typeof albCanvas.convertToBlob === 'function') {
      schedulePersist({
        key: msg.synthCacheKey,
        albCanvas,
        nrmCanvas,
        haoCanvas,
      });
    } else if (persistQueue.length > 0 && !persisting) {
      persistTimer = setTimeout(() => {
        persistTimer = null;
        void drainPersistQueue();
      }, 350);
    }
  } catch (err) {
    const resp: TileSynthWorkerResponse = {
      jobId: msg.jobId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    ctx.postMessage(resp);
  }
};
