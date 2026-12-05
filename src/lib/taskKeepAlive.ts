// Unthrottled Web Worker timer + active-task keep-alive heartbeat + Screen Wake Lock + beforeunload guard.
// Keeps long-running cartography batches running smoothly even when the browser tab is in the background.

type PendingTimer = {
  resolve: () => void;
  fallbackId?: number;
};

let timerWorker: Worker | null = null;
let workerFailed = false;
let nextTimerId = 1;
const pendingTimers = new Map<number, PendingTimer>();
const heartbeatListeners = new Set<() => void>();
let heartbeatActive = false;

function getTimerWorker(): Worker | null {
  if (workerFailed || typeof window === 'undefined' || typeof Worker === 'undefined') {
    return null;
  }
  if (timerWorker) return timerWorker;

  try {
    const workerSource = `
      let hbId = null;
      const timers = new Map();
      self.onmessage = function (ev) {
        const msg = ev.data || {};
        if (msg.type === 'sleep') {
          const tid = setTimeout(() => {
            timers.delete(msg.id);
            self.postMessage({ type: 'wake', id: msg.id });
          }, Math.max(0, Number(msg.ms) || 0));
          timers.set(msg.id, tid);
        } else if (msg.type === 'heartbeat-start') {
          if (hbId !== null) clearInterval(hbId);
          const intervalMs = Math.max(5000, Number(msg.intervalMs) || 20000);
          hbId = setInterval(() => {
            self.postMessage({ type: 'heartbeat' });
          }, intervalMs);
        } else if (msg.type === 'heartbeat-stop') {
          if (hbId !== null) {
            clearInterval(hbId);
            hbId = null;
          }
        }
      };
    `;
    const blob = new Blob([workerSource], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    URL.revokeObjectURL(url);

    worker.onmessage = (ev: MessageEvent<{ type?: string; id?: number }>) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'wake' && typeof msg.id === 'number') {
        const entry = pendingTimers.get(msg.id);
        if (entry) {
          pendingTimers.delete(msg.id);
          if (entry.fallbackId !== undefined) window.clearTimeout(entry.fallbackId);
          entry.resolve();
        }
      } else if (msg.type === 'heartbeat') {
        for (const fn of heartbeatListeners) {
          try {
            fn();
          } catch {
            // ignore listener errors
          }
        }
      }
    };

    worker.onerror = () => {
      workerFailed = true;
      timerWorker = null;
      for (const [id, entry] of pendingTimers.entries()) {
        pendingTimers.delete(id);
        if (entry.fallbackId === undefined) {
          entry.resolve();
        }
      }
    };

    timerWorker = worker;
    return worker;
  } catch {
    workerFailed = true;
    return null;
  }
}

/**
 * Unthrottled sleep backed by a Web Worker so background browser tabs
 * do not stall between tiles or during API cooldown waves.
 */
export function workerSleep(ms: number): Promise<void> {
  const safeMs = Math.max(0, Math.round(ms));
  if (safeMs === 0) return Promise.resolve();
  const worker = getTimerWorker();
  if (!worker) {
    return new Promise((resolve) => window.setTimeout(resolve, safeMs));
  }
  return new Promise((resolve) => {
    const id = nextTimerId++;
    // Safety fallback in case worker terminates unexpectedly
    const fallbackId = window.setTimeout(() => {
      if (pendingTimers.has(id)) {
        pendingTimers.delete(id);
        resolve();
      }
    }, safeMs + 8000);
    pendingTimers.set(id, { resolve, fallbackId });
    worker.postMessage({ type: 'sleep', id, ms: safeMs });
  });
}

let activeTaskCount = 0;
let wakeLockSentinel: { release: () => Promise<void> } | null = null;
let fallbackHeartbeatId: number | null = null;
let originalDocTitle: string | null = null;

function pingServerKeepAlive(): void {
  if (typeof fetch === 'undefined') return;
  fetch(`/api/keepalive?active=1&t=${Date.now()}`, {
    method: 'GET',
    cache: 'no-store',
    keepalive: true,
  }).catch(() => {
    // Non-fatal network hiccup; next tick will retry
  });
}

async function acquireWakeLock(): Promise<void> {
  if (typeof navigator === 'undefined') return;
  try {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    if (nav.wakeLock && !wakeLockSentinel && document.visibilityState === 'visible') {
      wakeLockSentinel = await nav.wakeLock.request('screen');
    }
  } catch {
    // Optional browser capability
  }
}

function releaseWakeLock(): void {
  if (wakeLockSentinel) {
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    sentinel.release().catch(() => {});
  }
}

function handleVisibilityChange(): void {
  if (activeTaskCount > 0 && document.visibilityState === 'visible') {
    void acquireWakeLock();
    pingServerKeepAlive();
  }
}

function handleBeforeUnload(ev: BeforeUnloadEvent): void {
  if (activeTaskCount > 0) {
    ev.preventDefault();
    ev.returnValue = '';
  }
}

const onWorkerHeartbeat = () => {
  if (activeTaskCount > 0) {
    pingServerKeepAlive();
  }
};

export function updateActiveTaskTitle(label: string | null): void {
  if (typeof document === 'undefined') return;
  if (label && activeTaskCount > 0) {
    if (originalDocTitle === null) {
      originalDocTitle = document.title;
    }
    document.title = `⏳ ${label} · Atelier Dalles 3D`;
  } else if (activeTaskCount === 0 && originalDocTitle !== null) {
    document.title = originalDocTitle;
    originalDocTitle = null;
  }
}

/**
 * Keeps the dev server, Screen Wake Lock, and browser event loop active
 * for the duration of a running task. Returns a disposer function.
 */
export function startTaskKeepAlive(initialLabel?: string): () => void {
  activeTaskCount++;

  if (activeTaskCount === 1) {
    if (typeof document !== 'undefined') {
      if (originalDocTitle === null) originalDocTitle = document.title;
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', handleBeforeUnload);
    }
    void acquireWakeLock();
    pingServerKeepAlive();

    const worker = getTimerWorker();
    if (worker) {
      heartbeatListeners.add(onWorkerHeartbeat);
      if (!heartbeatActive) {
        heartbeatActive = true;
        worker.postMessage({ type: 'heartbeat-start', intervalMs: 20_000 });
      }
    } else if (typeof window !== 'undefined') {
      fallbackHeartbeatId = window.setInterval(pingServerKeepAlive, 20_000);
    }
  }

  if (initialLabel) {
    updateActiveTaskTitle(initialLabel);
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    if (activeTaskCount === 0) {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeunload', handleBeforeUnload);
      }
      releaseWakeLock();
      heartbeatListeners.delete(onWorkerHeartbeat);
      if (heartbeatActive && timerWorker) {
        heartbeatActive = false;
        timerWorker.postMessage({ type: 'heartbeat-stop' });
      }
      if (fallbackHeartbeatId !== null && typeof window !== 'undefined') {
        window.clearInterval(fallbackHeartbeatId);
        fallbackHeartbeatId = null;
      }
      updateActiveTaskTitle(null);
    }
  };
}
