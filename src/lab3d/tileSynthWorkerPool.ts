import type { MapOrientation } from '../shared/types';
import {
  synthesizeIgnVectorMultipass,
  type DecodedBathyPack,
  type DecodedDsmPack,
  type VectorLayerPackClient,
} from './ignMultipassSynthesizer';
import type { MultipassOrientationBitmaps } from './multipassZipLoader';
import type { TileSynthWorkerRequest, TileSynthWorkerResponse } from './tileSynth.worker';

export interface TileSynthJobInput {
  tileId: string;
  synthCacheKey?: string;
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  bathy: DecodedBathyPack | null;
  orthoImg: HTMLImageElement | null;
  orientation: MapOrientation;
  reliefScale: number;
  canvasSize: number;
  globalMinMnt: number;
  globalMaxElevSpan: number;
  seamlessPadM: number;
  signal?: AbortSignal;
}

interface PendingJob {
  resolve: (bitmaps: MultipassOrientationBitmaps) => void;
  reject: (err: Error) => void;
  aborted: boolean;
}

interface WorkerSlot {
  worker: Worker;
  knownTiles: Set<string>;
  inFlight: number;
}

function supportsOffscreenWorker2D(): boolean {
  if (
    typeof window === 'undefined' ||
    typeof Worker === 'undefined' ||
    typeof OffscreenCanvas === 'undefined' ||
    typeof createImageBitmap !== 'function'
  ) {
    return false;
  }
  try {
    const test = new OffscreenCanvas(4, 4);
    return Boolean(test.getContext('2d'));
  } catch {
    return false;
  }
}

export class TileSynthWorkerPool {
  private slots: WorkerSlot[] = [];
  private pending = new Map<number, PendingJob>();
  private nextJobId = 1;
  private workerFailed = false;
  private readonly enabled: boolean;

  constructor(poolSize?: number) {
    this.enabled = supportsOffscreenWorker2D();
    if (!this.enabled) return;

    const hw = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    const count = Math.max(2, Math.min(8, poolSize ?? hw - 1));
    for (let i = 0; i < count; i++) {
      try {
        const w = new Worker(new URL('./tileSynth.worker.ts', import.meta.url), { type: 'module' });
        const slot: WorkerSlot = {
          worker: w,
          knownTiles: new Set(),
          inFlight: 0,
        };
        w.onmessage = (ev: MessageEvent<TileSynthWorkerResponse>) => {
          slot.inFlight = Math.max(0, slot.inFlight - 1);
          const resp = ev.data;
          const job = this.pending.get(resp.jobId);
          if (!job) {
            resp.albedo?.close();
            resp.normal?.close();
            resp.heightAo?.close();
            return;
          }
          this.pending.delete(resp.jobId);
          if (job.aborted) {
            resp.albedo?.close();
            resp.normal?.close();
            resp.heightAo?.close();
            job.reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (!resp.ok || !resp.albedo || !resp.normal || !resp.heightAo) {
            resp.albedo?.close();
            resp.normal?.close();
            resp.heightAo?.close();
            job.reject(new Error(resp.error || 'Worker synth failed'));
            return;
          }
          job.resolve({
            albedo: resp.albedo,
            normal: resp.normal,
            heightAo: resp.heightAo,
          });
        };
        w.onerror = () => {
          this.workerFailed = true;
          slot.inFlight = 0;
        };
        this.slots.push(slot);
      } catch {
        this.workerFailed = true;
        break;
      }
    }
  }

  public async synthesize(input: TileSynthJobInput): Promise<MultipassOrientationBitmaps> {
    if (input.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    if (!this.enabled || this.workerFailed || this.slots.length === 0) {
      return synthesizeIgnVectorMultipass({
        dsm: input.dsm,
        vectors: input.vectors,
        orthoImg: input.orthoImg,
        bathy: input.bathy,
        orientation: input.orientation,
        reliefScale: input.reliefScale,
        canvasSize: input.canvasSize,
        globalMinMnt: input.globalMinMnt,
        globalMaxElevSpan: input.globalMaxElevSpan,
        seamlessPadM: input.seamlessPadM,
      });
    }

    // Prefer worker that already holds this tile's decoded payload; otherwise pick the least-busy worker for full parallelism!
    let slot = this.slots.find((s) => s.knownTiles.has(input.tileId));
    if (!slot) {
      slot = this.slots[0];
      for (let i = 1; i < this.slots.length; i++) {
        if (this.slots[i].inFlight < slot.inFlight) {
          slot = this.slots[i];
        }
      }
    }
    const sendPayload = !slot.knownTiles.has(input.tileId);

    const runAttempt = async (includePayload: boolean): Promise<MultipassOrientationBitmaps> => {
      if (input.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      let orthoBitmap: ImageBitmap | null = null;
      if (includePayload && input.orthoImg && input.orthoImg.naturalWidth > 32 && input.orthoImg.naturalHeight > 32) {
        try {
          orthoBitmap = await createImageBitmap(input.orthoImg);
        } catch {
          orthoBitmap = null;
        }
      }

      if (input.signal?.aborted) {
        orthoBitmap?.close();
        throw new DOMException('Aborted', 'AbortError');
      }

      const jobId = this.nextJobId++;
      const msg: TileSynthWorkerRequest = {
        type: 'synth',
        jobId,
        tileId: input.tileId,
        synthCacheKey: input.synthCacheKey,
        ...(includePayload
          ? {
              payload: {
                dsm: input.dsm,
                vectors: input.vectors,
                bathy: input.bathy,
                orthoBitmap,
              },
            }
          : {}),
        orientation: input.orientation,
        reliefScale: input.reliefScale,
        canvasSize: input.canvasSize,
        globalMinMnt: input.globalMinMnt,
        globalMaxElevSpan: input.globalMaxElevSpan,
        seamlessPadM: input.seamlessPadM,
      };

      if (includePayload) {
        slot.knownTiles.add(input.tileId);
        // Mirror worker's 40-tile LRU bound locally so we re-send if evicted
        if (slot.knownTiles.size > 38) {
          const oldest = slot.knownTiles.values().next().value;
          if (oldest) slot.knownTiles.delete(oldest);
        }
      }

      return new Promise<MultipassOrientationBitmaps>((resolve, reject) => {
        const pendingJob: PendingJob = { resolve, reject, aborted: false };
        this.pending.set(jobId, pendingJob);

        if (input.signal) {
          const onAbort = () => {
            pendingJob.aborted = true;
          };
          input.signal.addEventListener('abort', onAbort, { once: true });
        }

        slot.inFlight++;
        if (orthoBitmap) {
          slot.worker.postMessage(msg, [orthoBitmap]);
        } else {
          slot.worker.postMessage(msg);
        }
      });
    };

    try {
      return await runAttempt(sendPayload);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      // If the worker evicted the tile from its LRU before our message arrived, retry once with full payload
      if (!sendPayload && err instanceof Error && err.message === 'MISSING_TILE_PAYLOAD') {
        slot.knownTiles.delete(input.tileId);
        return await runAttempt(true);
      }
      // Fallback safely to main-thread synthesis if worker throws unexpectedly
      return synthesizeIgnVectorMultipass({
        dsm: input.dsm,
        vectors: input.vectors,
        orthoImg: input.orthoImg,
        bathy: input.bathy,
        orientation: input.orientation,
        reliefScale: input.reliefScale,
        canvasSize: input.canvasSize,
        globalMinMnt: input.globalMinMnt,
        globalMaxElevSpan: input.globalMaxElevSpan,
        seamlessPadM: input.seamlessPadM,
      });
    }
  }

  public dispose() {
    for (const s of this.slots) {
      s.worker.terminate();
      s.knownTiles.clear();
    }
    this.slots = [];
    for (const [, job] of this.pending) {
      job.reject(new DOMException('Disposed', 'AbortError'));
    }
    this.pending.clear();
  }
}

export function closeMultipassBitmaps(bm: MultipassOrientationBitmaps) {
  if (typeof ImageBitmap !== 'undefined') {
    if (bm.albedo instanceof ImageBitmap) bm.albedo.close();
    if (bm.normal instanceof ImageBitmap) bm.normal.close();
    if (bm.heightAo instanceof ImageBitmap) bm.heightAo.close();
  }
}
