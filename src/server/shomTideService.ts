import fs from 'node:fs';
import path from 'node:path';

export type ShomHarborCode = 'ARCACHON_EYRAC' | 'CAP_FERRET';

export interface ShomTideEvent {
  /** Calendar date in Europe/Paris (YYYY-MM-DD) */
  date: string;
  type: 'PM' | 'BM';
  /** Official SHOM legal time string "HH:MM" */
  timeStr: string;
  /** Decimal local legal hour [0..24) */
  hour: number;
  /** Exact UTC epoch milliseconds for accurate cross-midnight interpolation */
  epochMs: number;
  /** Official SHOM height in meters above Zéro Hydrographique (ZH) */
  heightM: number;
  /** Official French tidal coefficient (20..120) on PM events, null on BM */
  coeff: number | null;
}

export interface ShomHarborTideTable {
  port: ShomHarborCode;
  portLabel: string;
  /** Official SHOM RAM conversion offset: Z_IGN69 = Z_ZH + zhToIgn69M (e.g. -1.98 m at Arcachon Eyrac) */
  zhToIgn69M: number;
  fetchedAt: string;
  source: 'shom-officiel';
  events: ShomTideEvent[];
}

export interface ShomArcachonTidesResponse {
  fetchedAt: string;
  source: 'shom-officiel';
  harbors: Record<ShomHarborCode, ShomHarborTideTable>;
}

const CACHE_DIR = path.resolve(process.cwd(), '.tile-cache', 'shom-tides');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const HARBOR_META: Record<ShomHarborCode, { label: string; zhToIgn69M: number }> = {
  ARCACHON_EYRAC: { label: 'Arcachon (Eyrac)', zhToIgn69M: -1.98 },
  CAP_FERRET: { label: 'Cap Ferret', zhToIgn69M: -2.07 },
};

const CACHE_TTL_MS = 3 * 60 * 60 * 1000; // Refresh official SHOM 7-day tables every 3 hours
const memoryCache = new Map<ShomHarborCode, { ts: number; data: ShomHarborTideTable }>();

/**
 * Exact Europe/Paris UTC offset (+1 CET winter / +2 CEST summer) for a given local date & hour.
 */
function getParisUtcOffsetHours(year: number, month: number, day: number, localHour: number): number {
  const lastSunday = (m: number): number => {
    const d = new Date(Date.UTC(year, m, 0)); // last day of month m (1-indexed)
    return d.getUTCDate() - d.getUTCDay();
  };
  const marchSun = lastSunday(3);
  const octSun = lastSunday(10);
  if (month > 3 && month < 10) return 2;
  if (month < 3 || month > 10) return 1;
  if (month === 3) {
    return day > marchSun || (day === marchSun && localHour >= 2) ? 2 : 1;
  }
  return day < octSun || (day === octSun && localHour < 3) ? 2 : 1;
}

function parisLocalToEpochMs(dateIso: string, hour: number): number {
  const [y, m, d] = dateIso.split('-').map(Number);
  const offsetH = getParisUtcOffsetHours(y, m, d, hour);
  return Math.round(Date.UTC(y, m - 1, d, 0, 0, 0) + (hour - offsetH) * 3600_000);
}

/**
 * Parses the official SHOM HDM 7-day vignette script into exact structured PM/BM tide events.
 */
function parseShomVignetteJs(jsBody: string, port: ShomHarborCode): ShomTideEvent[] {
  // Reconstruct the HTML written by ifrm.document.write('...')
  const chunks: string[] = [];
  const writeRe = /ifrm\.document\.write\((['"])([\s\S]*?)\1\);/g;
  let match: RegExpExecArray | null;
  while ((match = writeRe.exec(jsBody)) !== null) {
    chunks.push(match[2].replace(/\\'/g, "'").replace(/\\"/g, '"'));
  }
  const html = chunks.join('\n');

  const events: ShomTideEvent[] = [];
  // Split by DD/MM/YYYY date headers inside the official SHOM tables
  const dateHeaderRe = /(\d{2})\/(\d{2})\/(\d{4})/g;
  const dateMatches: Array<{ dateIso: string; index: number }> = [];
  let dm: RegExpExecArray | null;
  while ((dm = dateHeaderRe.exec(html)) !== null) {
    const dateIso = `${dm[3]}-${dm[2]}-${dm[1]}`;
    dateMatches.push({ dateIso, index: dm.index });
  }

  const rowRe =
    /<tr[^>]*>\s*<td[^>]*>\s*(PM|BM)\s*<\/td>\s*<td[^>]*>\s*(\d{2}):(\d{2})\s*<\/td>\s*<td[^>]*>\s*([0-9]+(?:[.,][0-9]+)?)\s*<\/td>\s*<td[^>]*>\s*([0-9]{2,3}|---|-)\s*<\/td>\s*<\/tr>/gi;

  const seenKeys = new Set<string>();
  for (let i = 0; i < dateMatches.length; i++) {
    const startIdx = dateMatches[i].index;
    const endIdx = i + 1 < dateMatches.length ? dateMatches[i + 1].index : html.length;
    const slice = html.slice(startIdx, endIdx);
    const dateIso = dateMatches[i].dateIso;

    rowRe.lastIndex = 0;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(slice)) !== null) {
      const type = rm[1].toUpperCase() === 'PM' ? 'PM' : 'BM';
      const hh = Number(rm[2]);
      const mm = Number(rm[3]);
      const heightM = Number(rm[4].replace(',', '.'));
      const coeffRaw = Number(rm[5]);
      if (!Number.isFinite(hh) || !Number.isFinite(mm) || !Number.isFinite(heightM)) continue;

      const timeStr = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      const key = `${dateIso}_${type}_${timeStr}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const hour = hh + mm / 60;
      events.push({
        date: dateIso,
        type,
        timeStr,
        hour: Number(hour.toFixed(4)),
        epochMs: parisLocalToEpochMs(dateIso, hour),
        heightM: Number(heightM.toFixed(2)),
        coeff: Number.isFinite(coeffRaw) && coeffRaw >= 20 && coeffRaw <= 120 ? Math.round(coeffRaw) : null,
      });
    }
  }

  events.sort((a, b) => a.epochMs - b.epochMs);
  if (events.length < 4) {
    throw new Error(`Parsing SHOM incomplet pour ${port} (${events.length} événements).`);
  }
  return events;
}

async function fetchShomHarborTable(port: ShomHarborCode): Promise<ShomHarborTideTable> {
  const now = Date.now();
  const mem = memoryCache.get(port);
  if (mem && now - mem.ts < CACHE_TTL_MS) {
    return mem.data;
  }

  const cachePath = path.join(CACHE_DIR, `shom_${port}_v1.json`);
  if (fs.existsSync(cachePath)) {
    try {
      const stat = fs.statSync(cachePath);
      if (now - stat.mtimeMs < CACHE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as ShomHarborTideTable;
        if (Array.isArray(parsed.events) && parsed.events.length >= 4) {
          memoryCache.set(port, { ts: stat.mtimeMs, data: parsed });
          return parsed;
        }
      }
    } catch {
      // Refetch if cache unreadable
    }
  }

  // Strictly allowlisted official SHOM public HDM endpoint
  const url = `https://services.data.shom.fr/hdm/vignette/grande/${port}?locale=fr`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'AtelierCartoIso3D/1.0' },
    });
    if (!res.ok) {
      throw new Error(`SHOM HDM HTTP ${res.status}`);
    }
    const jsBody = await res.text();
    const events = parseShomVignetteJs(jsBody, port);
    const meta = HARBOR_META[port];
    const table: ShomHarborTideTable = {
      port,
      portLabel: meta.label,
      zhToIgn69M: meta.zhToIgn69M,
      fetchedAt: new Date(now).toISOString(),
      source: 'shom-officiel',
      events,
    };
    memoryCache.set(port, { ts: now, data: table });
    try {
      fs.writeFileSync(cachePath, JSON.stringify(table), 'utf-8');
    } catch {
      // Non-fatal disk cache write failure
    }
    return table;
  } catch (err) {
    // Graceful fallback to stale disk cache if SHOM temporarily unreachable
    if (fs.existsSync(cachePath)) {
      try {
        const stale = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as ShomHarborTideTable;
        if (Array.isArray(stale.events) && stale.events.length >= 4) {
          return stale;
        }
      } catch {
        // Ignore corrupt stale cache
      }
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function getShomArcachonTides(): Promise<ShomArcachonTidesResponse> {
  const [eyrac, ferret] = await Promise.all([
    fetchShomHarborTable('ARCACHON_EYRAC'),
    fetchShomHarborTable('CAP_FERRET'),
  ]);
  return {
    fetchedAt: new Date().toISOString(),
    source: 'shom-officiel',
    harbors: {
      ARCACHON_EYRAC: eyrac,
      CAP_FERRET: ferret,
    },
  };
}
