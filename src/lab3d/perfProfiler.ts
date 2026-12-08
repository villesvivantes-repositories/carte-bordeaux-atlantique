/**
 * Opt-in live performance profiler activated ONLY when `?perf=1` is present in the URL.
 * Instruments fetch bytes/latency, createImageBitmap decode time, WebGL2 texImage2D / generateMipmap
 * main-thread blocking time, Long Tasks (>50ms), and RAF FPS / frame-delta histograms.
 */

type NetCategory =
  | 'manifest'
  | 'mw_sm'
  | 'mw_4k'
  | 'synth_nrm'
  | 'synth_hao'
  | 'synth_alb'
  | 'api'
  | 'other';

interface NetBucket {
  count: number;
  ok: number;
  err: number;
  bytes: number;
  totalMs: number;
  maxMs: number;
}

interface DimBucket {
  count: number;
  totalMs: number;
  maxMs: number;
}

function classifyUrl(url: string): NetCategory {
  if (url.includes('/manifest.json')) return 'manifest';
  if (url.includes('/miniworld-tiles/') && url.includes('/sm/')) return 'mw_sm';
  if (url.includes('/miniworld-tiles/') && (url.includes('/md/') || url.includes('/lg/'))) return 'mw_sm';
  if (url.includes('/miniworld-tiles/')) return 'mw_4k';
  if (url.includes('/synth/') && url.includes('_nrm.')) return 'synth_nrm';
  if (url.includes('/synth/') && url.includes('_hao.')) return 'synth_hao';
  if (url.includes('/synth/') && url.includes('_alb.')) return 'synth_alb';
  if (url.includes('/api/')) return 'api';
  return 'other';
}

function isRelevantNetworkUrl(url: string): boolean {
  return (
    url.includes('b-cdn.net') ||
    url.includes('/miniworld-tiles/') ||
    url.includes('/synth/') ||
    url.includes('/api/') ||
    url.includes('/data/')
  );
}

function dimKey(w: number, h: number): string {
  const m = Math.max(w || 0, h || 0);
  if (m >= 3000) return '4096';
  if (m >= 1800) return '2048';
  if (m >= 900) return '1024';
  if (m >= 600) return '768';
  if (m >= 400) return '512';
  return `${w}x${h}`;
}

export function installPerfProfilerIfEnabled(): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams(window.location.search);
  if (params.get('perf') !== '1') return;
  if ((window as unknown as { __perfProfilerInstalled?: boolean }).__perfProfilerInstalled) return;
  (window as unknown as { __perfProfilerInstalled?: boolean }).__perfProfilerInstalled = true;

  const navStart = performance.now();
  const netBuckets: Record<NetCategory, NetBucket> = {
    manifest: { count: 0, ok: 0, err: 0, bytes: 0, totalMs: 0, maxMs: 0 },
    mw_sm: { count: 0, ok: 0, err: 0, bytes: 0, totalMs: 0, maxMs: 0 },
    mw_4k: { count: 0, ok: 0, err: 0, bytes: 0, totalMs: 0, maxMs: 0 },
    synth_nrm: { count: 0, ok: 0, err: 0, bytes: 0, totalMs: 0, maxMs: 0 },
    synth_hao: { count: 0, ok: 0, err: 0, bytes: 0, totalMs: 0, maxMs: 0 },
    synth_alb: { count: 0, ok: 0, err: 0, bytes: 0, totalMs: 0, maxMs: 0 },
    api: { count: 0, ok: 0, err: 0, bytes: 0, totalMs: 0, maxMs: 0 },
    other: { count: 0, ok: 0, err: 0, bytes: 0, totalMs: 0, maxMs: 0 },
  };

  let inFlightNet = 0;
  let lastNetEndMs = 0;

  // Decode stats
  const decodeByDim = new Map<string, DimBucket>();
  let decodeCount = 0;
  let decodeTotalMs = 0;
  let decodeMaxMs = 0;

  // WebGL upload stats
  const texByDim = new Map<string, DimBucket>();
  let texCount = 0;
  let texTotalMs = 0;
  let texMaxMs = 0;
  let mipCount = 0;
  let mipTotalMs = 0;
  let mipMaxMs = 0;
  let vramUploadedBytes = 0;

  // Milestones (ms since navStart)
  let firstTexMs: number | null = null;
  let first512TexMs: number | null = null;
  let first4kTexMs: number | null = null;
  let lastTexMs: number | null = null;
  let last4kTexMs: number | null = null;

  // Long tasks
  let longTaskCount = 0;
  let longTaskTotalMs = 0;
  let longTaskMaxMs = 0;

  // Frame deltas
  let frameDeltas: number[] = [];
  let lastRafTs = performance.now();

  const bumpDim = (map: Map<string, DimBucket>, key: string, dt: number) => {
    let b = map.get(key);
    if (!b) {
      b = { count: 0, totalMs: 0, maxMs: 0 };
      map.set(key, b);
    }
    b.count++;
    b.totalMs += dt;
    if (dt > b.maxMs) b.maxMs = dt;
  };

  // 1. Instrument fetch()
  const origFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!isRelevantNetworkUrl(url)) {
      return origFetch(input, init);
    }
    const cat = classifyUrl(url);
    const bucket = netBuckets[cat];
    bucket.count++;
    inFlightNet++;
    const t0 = performance.now();
    try {
      const res = await origFetch(input, init);
      const dt = performance.now() - t0;
      bucket.totalMs += dt;
      if (dt > bucket.maxMs) bucket.maxMs = dt;
      if (res.ok) bucket.ok++;
      else bucket.err++;

      const cl = Number(res.headers.get('content-length') || 0);
      let countedBytes = false;
      if (Number.isFinite(cl) && cl > 0) {
        bucket.bytes += cl;
        countedBytes = true;
      }

      // Wrap blob() and arrayBuffer() to count exact bytes when content-length header is absent/CORS-hidden
      const origBlob = res.blob.bind(res);
      res.blob = async () => {
        const b = await origBlob();
        if (!countedBytes) {
          bucket.bytes += b.size;
          countedBytes = true;
        }
        lastNetEndMs = performance.now() - navStart;
        return b;
      };
      const origAb = res.arrayBuffer.bind(res);
      res.arrayBuffer = async () => {
        const ab = await origAb();
        if (!countedBytes) {
          bucket.bytes += ab.byteLength;
          countedBytes = true;
        }
        lastNetEndMs = performance.now() - navStart;
        return ab;
      };
      lastNetEndMs = performance.now() - navStart;
      return res;
    } catch (e) {
      bucket.err++;
      throw e;
    } finally {
      inFlightNet--;
    }
  };

  // 2. Instrument createImageBitmap()
  if (typeof window.createImageBitmap === 'function') {
    const origCib = window.createImageBitmap.bind(window);
    window.createImageBitmap = (async (...args: unknown[]) => {
      const t0 = performance.now();
      const bmp = await (origCib as (...a: unknown[]) => Promise<ImageBitmap>)(...args);
      const dt = performance.now() - t0;
      decodeCount++;
      decodeTotalMs += dt;
      if (dt > decodeMaxMs) decodeMaxMs = dt;
      const dk = dimKey(bmp?.width ?? 0, bmp?.height ?? 0);
      bumpDim(decodeByDim, dk, dt);
      return bmp;
    }) as typeof window.createImageBitmap;
  }

  // 3. Instrument WebGL texImage2D, texSubImage2D & generateMipmap (Three.js r187 WebGL2 uses texSubImage2D!)
  const recordTexUpload = (w: number, h: number, dt: number) => {
    if (w < 64 || h < 64) return;
    const nowRel = performance.now() - navStart;
    if (firstTexMs === null) firstTexMs = nowRel;
    lastTexMs = nowRel;
    const dk = dimKey(w, h);
    if ((dk === '512' || dk === '1024') && first512TexMs === null) first512TexMs = nowRel;
    if (dk === '4096') {
      if (first4kTexMs === null) first4kTexMs = nowRel;
      last4kTexMs = nowRel;
    }
    texCount++;
    texTotalMs += dt;
    if (dt > texMaxMs) texMaxMs = dt;
    bumpDim(texByDim, dk, dt);
    vramUploadedBytes += w * h * 4;
  };

  const wrapGlProto = (proto: WebGLRenderingContext | WebGL2RenderingContext | undefined) => {
    if (!proto) return;
    const origTexImage2D = proto.texImage2D;
    if (origTexImage2D) {
      proto.texImage2D = function (this: WebGLRenderingContext, ...args: unknown[]) {
        const t0 = performance.now();
        const ret = (origTexImage2D as (...a: unknown[]) => unknown).apply(this, args);
        const dt = performance.now() - t0;
        let w = 0;
        let h = 0;
        if (args.length === 6) {
          const src = args[5] as { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number } | null;
          w = src?.width ?? src?.naturalWidth ?? 0;
          h = src?.height ?? src?.naturalHeight ?? 0;
        } else if (args.length >= 9) {
          w = Number(args[3]) || 0;
          h = Number(args[4]) || 0;
        }
        recordTexUpload(w, h, dt);
        return ret;
      } as typeof proto.texImage2D;
    }

    const origTexSubImage2D = proto.texSubImage2D;
    if (origTexSubImage2D) {
      proto.texSubImage2D = function (this: WebGLRenderingContext, ...args: unknown[]) {
        const t0 = performance.now();
        const ret = (origTexSubImage2D as (...a: unknown[]) => unknown).apply(this, args);
        const dt = performance.now() - t0;
        let w = 0;
        let h = 0;
        // 7 args: (target, level, xoffset, yoffset, format, type, source)
        // 9+ args: (target, level, xoffset, yoffset, width, height, format, type, pixels)
        if (args.length === 7) {
          const src = args[6] as { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number } | null;
          w = src?.width ?? src?.naturalWidth ?? 0;
          h = src?.height ?? src?.naturalHeight ?? 0;
        } else if (args.length >= 9) {
          w = Number(args[4]) || 0;
          h = Number(args[5]) || 0;
        }
        recordTexUpload(w, h, dt);
        return ret;
      } as typeof proto.texSubImage2D;
    }

    const origGenMip = proto.generateMipmap;
    if (origGenMip) {
      proto.generateMipmap = function (this: WebGLRenderingContext, target: number) {
        const t0 = performance.now();
        const ret = origGenMip.call(this, target);
        const dt = performance.now() - t0;
        mipCount++;
        mipTotalMs += dt;
        if (dt > mipMaxMs) mipMaxMs = dt;
        return ret;
      };
    }
  };

  if (typeof WebGL2RenderingContext !== 'undefined') wrapGlProto(WebGL2RenderingContext.prototype);
  if (typeof WebGLRenderingContext !== 'undefined') wrapGlProto(WebGLRenderingContext.prototype);

  // 4. PerformanceObserver for Long Tasks (> 50ms)
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTaskCount++;
          longTaskTotalMs += entry.duration;
          if (entry.duration > longTaskMaxMs) longTaskMaxMs = entry.duration;
        }
      });
      obs.observe({ entryTypes: ['longtask'] });
    } catch {
      // Ignore unsupported longtask observer
    }
  }

  // 5. RAF frame timing sampler
  const rafTick = (now: number) => {
    const dt = now - lastRafTs;
    lastRafTs = now;
    if (dt > 0 && dt < 5000) {
      frameDeltas.push(dt);
      if (frameDeltas.length > 600) frameDeltas.shift();
    }
    requestAnimationFrame(rafTick);
  };
  requestAnimationFrame(rafTick);

  // 6. Render compact readable HUD overlay
  const mountHud = () => {
    const el = document.createElement('div');
    el.id = 'perf-hud';
    el.style.cssText = [
      'position:fixed',
      'top:56px',
      'right:10px',
      'z-index:99999',
      'width:400px',
      'max-height:85vh',
      'overflow:auto',
      'background:rgba(12,17,23,0.92)',
      'color:#e6edf3',
      'font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace',
      'padding:10px 12px',
      'border-radius:10px',
      'border:1px solid rgba(255,255,255,0.18)',
      'box-shadow:0 8px 28px rgba(0,0,0,0.45)',
      'pointer-events:auto',
    ].join(';');

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:6px;';
    header.innerHTML = '<strong style="color:#7ee787">PERF PROFILER (?perf=1)</strong>';

    const btnWrap = document.createElement('div');
    btnWrap.style.cssText = 'display:flex;gap:4px;';

    const resetFpsBtn = document.createElement('button');
    resetFpsBtn.textContent = 'Reset FPS';
    resetFpsBtn.style.cssText =
      'background:#238636;color:#fff;border:0;border-radius:5px;padding:3px 7px;cursor:pointer;font:10px ui-monospace,monospace;';
    resetFpsBtn.onclick = () => {
      frameDeltas = [];
      lastRafTs = performance.now();
    };

    const clearIdbBtn = document.createElement('button');
    clearIdbBtn.textContent = 'Clear IDB & Reload';
    clearIdbBtn.style.cssText =
      'background:#da3633;color:#fff;border:0;border-radius:5px;padding:3px 7px;cursor:pointer;font:10px ui-monospace,monospace;';
    clearIdbBtn.onclick = () => {
      try {
        window.localStorage.removeItem('mw_manifest_swr_v2');
      } catch {
        // ignore
      }
      const req = indexedDB.deleteDatabase('carto_gironde_tiles_v16');
      req.onsuccess = () => window.location.reload();
      req.onerror = () => window.location.reload();
      req.onblocked = () => window.location.reload();
    };

    btnWrap.appendChild(resetFpsBtn);
    btnWrap.appendChild(clearIdbBtn);
    header.appendChild(btnWrap);

    const pre = document.createElement('pre');
    pre.id = 'perf-hud-body';
    pre.style.cssText = 'margin:0;white-space:pre-wrap;word-break:break-word;';
    el.appendChild(header);
    el.appendChild(pre);
    document.body.appendChild(el);

    const fmtMs = (v: number | null) => (v === null ? '-' : `${Math.round(v)} ms`);
    const fmtMb = (b: number) => `${(b / (1024 * 1024)).toFixed(2)} MB`;

    const update = () => {
      const elapsed = performance.now() - navStart;
      let totalReq = 0;
      let totalBytes = 0;
      const netLines: string[] = [];
      for (const [k, b] of Object.entries(netBuckets) as Array<[NetCategory, NetBucket]>) {
        if (b.count === 0) continue;
        totalReq += b.count;
        totalBytes += b.bytes;
        const avg = Math.round(b.totalMs / Math.max(1, b.count));
        netLines.push(
          `  ${k.padEnd(10)} n=${String(b.count).padEnd(3)} err=${b.err} ${fmtMb(b.bytes).padStart(8)} avg=${avg}ms max=${Math.round(b.maxMs)}ms`,
        );
      }

      const decLines = Array.from(decodeByDim.entries())
        .map(([k, b]) => `${k}:${b.count}(sum=${Math.round(b.totalMs)}ms,max=${Math.round(b.maxMs)}ms)`)
        .join(' | ');
      const texLines = Array.from(texByDim.entries())
        .map(([k, b]) => `${k}:${b.count}(sum=${Math.round(b.totalMs)}ms,max=${Math.round(b.maxMs)}ms)`)
        .join(' | ');

      let fpsStr = '-';
      if (frameDeltas.length >= 2) {
        const sorted = [...frameDeltas].sort((a, b) => a - b);
        const avgDt = frameDeltas.reduce((s, v) => s + v, 0) / frameDeltas.length;
        const p50 = sorted[Math.floor(sorted.length * 0.5)];
        const p95 = sorted[Math.floor(sorted.length * 0.95)];
        const maxDt = sorted[sorted.length - 1];
        const gt20 = frameDeltas.filter((d) => d > 20).length;
        const gt50 = frameDeltas.filter((d) => d > 50).length;
        const gt100 = frameDeltas.filter((d) => d > 100).length;
        fpsStr =
          `avg=${(1000 / Math.max(1, avgDt)).toFixed(1)} FPS | n=${frameDeltas.length}\n` +
          `  dt p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${maxDt.toFixed(1)}ms\n` +
          `  jank >20ms:${gt20} >50ms:${gt50} >100ms:${gt100}`;
      }

      pre.textContent = [
        `Elapsed: ${Math.round(elapsed)} ms | DPR: ${window.devicePixelRatio} | InFlight: ${inFlightNet}`,
        `Milestones:`,
        `  1st texImage2D : ${fmtMs(firstTexMs)}`,
        `  1st 512px tile : ${fmtMs(first512TexMs)}`,
        `  1st 4K tile    : ${fmtMs(first4kTexMs)}`,
        `  Last texImage2D: ${fmtMs(lastTexMs)} (last 4K: ${fmtMs(last4kTexMs)})`,
        `  Last net done  : ${fmtMs(lastNetEndMs || null)}`,
        `Network: ${totalReq} req | ${fmtMb(totalBytes)}`,
        ...netLines,
        `createImageBitmap: n=${decodeCount} sum=${Math.round(decodeTotalMs)}ms max=${Math.round(decodeMaxMs)}ms`,
        `  ${decLines || '-'}`,
        `WebGL texImage2D: n=${texCount} sum=${Math.round(texTotalMs)}ms max=${Math.round(texMaxMs)}ms | ~VRAM=${fmtMb(vramUploadedBytes)}`,
        `  ${texLines || '-'}`,
        `WebGL genMipmap : n=${mipCount} sum=${Math.round(mipTotalMs)}ms max=${Math.round(mipMaxMs)}ms`,
        `LongTasks(>50ms): n=${longTaskCount} sum=${Math.round(longTaskTotalMs)}ms max=${Math.round(longTaskMaxMs)}ms`,
        `Frames: ${fpsStr}`,
      ].join('\n');
    };

    window.setInterval(update, 350);
    update();
  };

  if (document.body) {
    mountHud();
  } else {
    window.addEventListener('DOMContentLoaded', mountHud, { once: true });
  }
}
