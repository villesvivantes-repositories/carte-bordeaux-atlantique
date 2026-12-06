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
  /** Lower number = higher priority (0..50 visible center-out, 100+ prefetch ring, 500+ idle prewarm). */
  priority?: number;
  signal?: AbortSignal;
}

interface PendingJob {
  resolve: (bitmaps: MultipassOrientationBitmaps) => void;
  reject: (err: Error) => void;
  aborted: boolean;
  input: TileSynthJobInput;
  sentPayload: boolean;
  slot: WorkerSlot;
  cleanupAbort?: () => void;
}

interface QueuedJob {
  input: TileSynthJobInput;
  priority: number;
  seq: number;
  resolve: (bitmaps: MultipassOrientationBitmaps) => void;
  reject: (err: Error) => void;
  cancelled: boolean;
  cleanupAbort?: () => void;
}

interface WorkerSlot {
  worker: Worker;
  knownTiles: Set<string>;
  busy: boolean;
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
  private queue: QueuedJob[] = [];
  private nextJobId = 1;
  private nextQueueSeq = 1;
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
          busy: false,
        };
        w.onmessage = (ev: MessageEvent<TileSynthWorkerResponse>) => {
          slot.busy = false;
          const resp = ev.data;
          const job = this.pending.get(resp.jobId);
          if (!job) {
            resp.albedo?.close();
            resp.normal?.close();
            resp.heightAo?.close();
            this.pumpQueue();
            return;
          }
          this.pending.delete(resp.jobId);
          job.cleanupAbort?.();

          if (job.aborted) {
            resp.albedo?.close();
            resp.normal?.close();
            resp.heightAo?.close();
            job.reject(new DOMException('Aborted', 'AbortError'));
            this.pumpQueue();
            return;
          }

          if (!resp.ok || !resp.albedo || !resp.normal || !resp.heightAo) {
            resp.albedo?.close();
            resp.normal?.close();
            resp.heightAo?.close();
            // Worker evicted tile from its LRU before message arrived -> re-enqueue once with full payload
            if (!job.sentPayload && resp.error === 'MISSING_TILE_PAYLOAD') {
              slot.knownTiles.delete(job.input.tileId);
              this.dispatchToSlot(slot, job.input, job.resolve, job.reject, true);
              return;
            }
            job.reject(new Error(resp.error || 'Worker synth failed'));
            this.pumpQueue();
            return;
          }

          job.resolve({
            albedo: resp.albedo,
            normal: resp.normal,
            heightAo: resp.heightAo,
          });
          this.pumpQueue();
        };
        w.onerror = () => {
          this.workerFailed = true;
          slot.busy = false;
          this.pumpQueue();
        };
        this.slots.push(slot);
      } catch {
        this.workerFailed = true;
        break;
      }
    }
  }

  private pickNextQueuedJobForSlot(slot: WorkerSlot): QueuedJob | null {
    // Prune any cancelled / aborted jobs first so workers NEVER execute stale viewport tiles!
    let bestIdx = -1;
    let bestPriority = Infinity;
    let bestHasCache = false;
    let bestSeq = Infinity;

    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i];
      if (q.cancelled || q.input.signal?.aborted) {
        this.queue.splice(i, 1);
        q.cleanupAbort?.();
        if (!q.cancelled) {
          q.cancelled = true;
          q.reject(new DOMException('Aborted', 'AbortError'));
        }
      }
    }

    for (let i = 0; i < this.queue.length; i++) {
      const q = this.queue[i];
      const hasCache = slot.knownTiles.has(q.input.tileId);
      // Strict priority tier first; within a tight priority band (<= 2), prefer worker that already holds this tile's payload
      const better =
        bestIdx < 0 ||
        q.priority < bestPriority - 2 ||
        (Math.abs(q.priority - bestPriority) <= 2 &&
          ((hasCache && !bestHasCache) ||
            (hasCache === bestHasCache && (q.priority < bestPriority || (q.priority === bestPriority && q.seq < bestSeq)))));
      if (better) {
        bestIdx = i;
        bestPriority = q.priority;
        bestHasCache = hasCache;
        bestSeq = q.seq;
      }
    }

    if (bestIdx < 0) return null;
    const [picked] = this.queue.splice(bestIdx, 1);
    picked.cleanupAbort?.();
    return picked;
  }

  private pumpQueue() {
    if (this.workerFailed || this.queue.length === 0) return;

    // Assign idle workers one job at a time (strictly 1 in-flight per worker -> instant preemption & zero FIFO pileup!)
    for (const slot of this.slots) {
      if (slot.busy) continue;
      if (this.queue.length === 0) break;

      // Check if an idle worker already holds the top-priority job's tile payload
      const picked = this.pickNextQueuedJobForSlot(slot);
      if (!picked) break;
      const includePayload = !slot.knownTiles.has(picked.input.tileId);
      this.dispatchToSlot(slot, picked.input, picked.resolve, picked.reject, includePayload);
    }
  }

  private dispatchToSlot(
    slot: WorkerSlot,
    input: TileSynthJobInput,
    resolve: (bitmaps: MultipassOrientationBitmaps) => void,
    reject: (err: Error) => void,
    includePayload: boolean,
  ) {
    slot.busy = true;

    void (async () => {
      try {
        if (input.signal?.aborted) {
          slot.busy = false;
          reject(new DOMException('Aborted', 'AbortError'));
          this.pumpQueue();
          return;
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
          slot.busy = false;
          reject(new DOMException('Aborted', 'AbortError'));
          this.pumpQueue();
          return;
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

        const pendingJob: PendingJob = {
          resolve,
          reject,
          aborted: false,
          input,
          sentPayload: includePayload,
          slot,
        };

        if (input.signal) {
          const onAbort = () => {
            pendingJob.aborted = true;
          };
          input.signal.addEventListener('abort', onAbort, { once: true });
          pendingJob.cleanupAbort = () => input.signal?.removeEventListener('abort', onAbort);
        }

        this.pending.set(jobId, pendingJob);
        if (orthoBitmap) {
          slot.worker.postMessage(msg, [orthoBitmap]);
        } else {
          slot.worker.postMessage(msg);
        }
      } catch (err) {
        slot.busy = false;
        reject(err instanceof Error ? err : new Error(String(err)));
        this.pumpQueue();
      }
    })();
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

    try {
      return await new Promise<MultipassOrientationBitmaps>((resolve, reject) => {
        // Fast path: if an idle worker already holds this tile's decoded payload (or any worker is idle & queue empty), dispatch immediately!
        if (this.queue.length === 0) {
          const cachedIdle = this.slots.find((s) => !s.busy && s.knownTiles.has(input.tileId));
          const anyIdle = cachedIdle ?? this.slots.find((s) => !s.busy);
          if (anyIdle) {
            const includePayload = !anyIdle.knownTiles.has(input.tileId);
            this.dispatchToSlot(anyIdle, input, resolve, reject, includePayload);
            return;
          }
        }

        // Otherwise hold in main-thread priority queue so stale jobs cancel cleanly before touching any worker!
        const qJob: QueuedJob = {
          input,
          priority: input.priority ?? 50,
          seq: this.nextQueueSeq++,
          resolve,
          reject,
          cancelled: false,
        };

        if (input.signal) {
          const onAbort = () => {
            if (qJob.cancelled) return;
            qJob.cancelled = true;
            const idx = this.queue.indexOf(qJob);
            if (idx >= 0) this.queue.splice(idx, 1);
            reject(new DOMException('Aborted', 'AbortError'));
          };
          input.signal.addEventListener('abort', onAbort, { once: true });
          qJob.cleanupAbort = () => input.signal?.removeEventListener('abort', onAbort);
        }

        this.queue.push(qJob);
        this.pumpQueue();
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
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
    for (const q of this.queue) {
      q.cancelled = true;
      q.cleanupAbort?.();
      q.reject(new DOMException('Disposed', 'AbortError'));
    }
    this.queue = [];
    for (const s of this.slots) {
      s.worker.terminate();
      s.knownTiles.clear();
      s.busy = false;
    }
    this.slots = [];
    for (const [, job] of this.pending) {
      job.cleanupAbort?.();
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
