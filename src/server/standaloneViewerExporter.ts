import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Response } from 'express';
import { inArray } from 'drizzle-orm';
import sharp from 'sharp';
import { db } from '../db/index.ts';
import { tiles as tilesTable } from '../db/schema.ts';
import {
  listAllMosaicsFromDb,
  listCatalogFromDb,
  listMosaicFilesForFingerprint,
  saveMosaicToDb,
} from '../db/tilesRepo.ts';
import {
  projectLambertToScreenM,
  SECTOR_PRESETS,
  selectUnifiedCoverageTiles,
  TILE_PROJECTED_SPAN_M,
} from '../shared/lambert93.ts';
import type { MapOrientation, PublishedTileMeta } from '../shared/types.ts';

export type StandaloneExportMode = 'drive-pack' | 'full-webp' | 'shell-only';

// ============================================================================
// 1. PURE NODE STREAMING ZIP WRITER (Zero dependencies, flat RAM footprint)
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  return { time, date };
}

async function writeChunk(res: Response, chunk: Buffer): Promise<void> {
  if (!res.write(chunk)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('Client disconnected during ZIP stream'));
      };
      const cleanup = () => {
        res.off('drain', onDrain);
        res.off('error', onError);
        res.off('close', onClose);
      };
      res.once('drain', onDrain);
      res.once('error', onError);
      res.once('close', onClose);
    });
  }
}

interface ZipCentralEntry {
  nameBuf: Buffer;
  method: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
  dosTime: number;
  dosDate: number;
}

class StreamingZipWriter {
  private offset = 0;
  private entries: ZipCentralEntry[] = [];
  private readonly res: Response;
  private readonly dosTime: number;
  private readonly dosDate: number;

  constructor(res: Response) {
    this.res = res;
    const { time, date } = toDosTimeDate(new Date());
    this.dosTime = time;
    this.dosDate = date;
  }

  async addFile(entryPath: string, data: Buffer, compress = false): Promise<void> {
    const cleanName = entryPath.replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const crc = crc32(data);
    const uncompSize = data.length;
    const method = compress ? 8 : 0;
    const payload = compress ? zlib.deflateRawSync(data, { level: 6 }) : data;
    const compSize = payload.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(this.dosTime, 10);
    localHeader.writeUInt16LE(this.dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compSize, 18);
    localHeader.writeUInt32LE(uncompSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    const localOffset = this.offset;
    await writeChunk(this.res, localHeader);
    await writeChunk(this.res, nameBuf);
    await writeChunk(this.res, payload);
    this.offset += localHeader.length + nameBuf.length + payload.length;

    this.entries.push({
      nameBuf,
      method,
      crc,
      compSize,
      uncompSize,
      localOffset,
      dosTime: this.dosTime,
      dosDate: this.dosDate,
    });
  }

  async finalize(): Promise<void> {
    const cdStart = this.offset;
    let cdSize = 0;

    for (const e of this.entries) {
      const cdHeader = Buffer.alloc(46);
      cdHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
      cdHeader.writeUInt16LE(20, 4); // Version made by
      cdHeader.writeUInt16LE(20, 6); // Version needed
      cdHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
      cdHeader.writeUInt16LE(e.method, 10);
      cdHeader.writeUInt16LE(e.dosTime, 12);
      cdHeader.writeUInt16LE(e.dosDate, 14);
      cdHeader.writeUInt32LE(e.crc, 16);
      cdHeader.writeUInt32LE(e.compSize, 20);
      cdHeader.writeUInt32LE(e.uncompSize, 24);
      cdHeader.writeUInt16LE(e.nameBuf.length, 28);
      cdHeader.writeUInt16LE(0, 30); // Extra
      cdHeader.writeUInt16LE(0, 32); // Comment
      cdHeader.writeUInt16LE(0, 34); // Disk number
      cdHeader.writeUInt16LE(0, 36); // Internal attrs
      cdHeader.writeUInt32LE(0, 38); // External attrs
      cdHeader.writeUInt32LE(e.localOffset, 42);

      await writeChunk(this.res, cdHeader);
      await writeChunk(this.res, e.nameBuf);
      cdSize += cdHeader.length + e.nameBuf.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(this.entries.length, 8);
    eocd.writeUInt16LE(this.entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    eocd.writeUInt16LE(0, 20);

    await writeChunk(this.res, eocd);
  }
}

// ============================================================================
// 2. SEAMLESS 4-ORIENTATION OVERVIEW MOSAIC BUILDER (Reuses DB cache + sharp)
// ============================================================================

const OVERVIEW_CACHE_DIR = path.join(os.tmpdir(), 'carto_standalone_overviews_v2');
const SUPPORTED_VIEWS: readonly MapOrientation[] = ['SE', 'NO', 'SO', 'NE'];

interface OverviewClusterMeta {
  file: string;
  leftM: number;
  topM: number;
  widthM: number;
  heightM: number;
  pixelWidth: number;
  pixelHeight: number;
  tileCount: number;
}

interface ViewOverviewBundle {
  view: MapOrientation;
  originE: number;
  originN: number;
  minXM: number;
  maxXM: number;
  minYM: number;
  maxYM: number;
  tileCount: number;
  clusters: OverviewClusterMeta[];
  files: Array<{ zipPath: string; buffer: Buffer }>;
}

function computeViewBounds(
  unified: PublishedTileMeta[],
  view: MapOrientation,
): {
  originE: number;
  originN: number;
  minXM: number;
  maxXM: number;
  minYM: number;
  maxYM: number;
  projected: Array<{ tile: PublishedTileMeta; sx: number; syDown: number }>;
} {
  let sumE = 0;
  let sumN = 0;
  for (const t of unified) {
    sumE += t.centerE;
    sumN += t.centerN;
  }
  const originE = Math.round(sumE / Math.max(1, unified.length));
  const originN = Math.round(sumN / Math.max(1, unified.length));
  const halfM = TILE_PROJECTED_SPAN_M / 2;

  let minXM = Infinity;
  let maxXM = -Infinity;
  let minYM = Infinity;
  let maxYM = -Infinity;
  const projected: Array<{ tile: PublishedTileMeta; sx: number; syDown: number }> = [];

  for (const tile of unified) {
    const p = projectLambertToScreenM(tile.centerE - originE, tile.centerN - originN, view);
    if (p.sx - halfM < minXM) minXM = p.sx - halfM;
    if (p.sx + halfM > maxXM) maxXM = p.sx + halfM;
    if (p.syDown - halfM < minYM) minYM = p.syDown - halfM;
    if (p.syDown + halfM > maxYM) maxYM = p.syDown + halfM;
    projected.push({ tile, sx: p.sx, syDown: p.syDown });
  }

  return { originE, originN, minXM, maxXM, minYM, maxYM, projected };
}

function buildCosineFeatherKernel(size: number): Float32Array {
  const kernel = new Float32Array(size * size);
  const border = Math.max(4, Math.round(size * 0.2));
  const w1d = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const d = Math.min(i + 0.5, size - i - 0.5);
    if (d >= border) {
      w1d[i] = 1.0;
    } else {
      const t = Math.max(0, Math.min(1, d / border));
      // Smooth raised cosine taper, floored at 0.025 so outer single-tile borders stay opaque
      w1d[i] = 0.025 + 0.975 * (0.5 - 0.5 * Math.cos(Math.PI * t));
    }
  }
  for (let y = 0; y < size; y++) {
    const wy = w1d[y];
    const rowOff = y * size;
    for (let x = 0; x < size; x++) {
      kernel[rowOff + x] = wy * w1d[x];
    }
  }
  return kernel;
}

function computeUnifiedHash(unified: PublishedTileMeta[]): string {
  return crypto
    .createHash('sha1')
    .update(unified.map((t) => `${t.key}:${t.sha256}`).sort().join('|'))
    .digest('hex')
    .slice(0, 12);
}

async function stitchFeatheredOverviewWebp(
  unified: PublishedTileMeta[],
  view: MapOrientation,
): Promise<ViewOverviewBundle> {
  const bounds = computeViewBounds(unified, view);
  const spanW = Math.max(TILE_PROJECTED_SPAN_M, bounds.maxXM - bounds.minXM);
  const spanH = Math.max(TILE_PROJECTED_SPAN_M, bounds.maxYM - bounds.minYM);
  const hash = computeUnifiedHash(unified);
  const dbFingerprint = `standalone_v2_${view}_${unified.length}t_${hash}`;

  fs.mkdirSync(OVERVIEW_CACHE_DIR, { recursive: true });
  const cacheImgPath = path.join(OVERVIEW_CACHE_DIR, `${view}_${unified.length}_${hash}.webp`);
  const cacheMetaPath = path.join(OVERVIEW_CACHE_DIR, `${view}_${unified.length}_${hash}.json`);

  if (fs.existsSync(cacheImgPath) && fs.existsSync(cacheMetaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(cacheMetaPath, 'utf8')) as {
        pixelWidth: number;
        pixelHeight: number;
      };
      const buf = fs.readFileSync(cacheImgPath);
      if (buf.length > 2000 && meta.pixelWidth > 0 && meta.pixelHeight > 0) {
        const zipPath = `overviews/${view}_0.webp`;
        // Ensure persisted in DB as well for future container restarts
        saveMosaicToDb({
          fingerprint: dbFingerprint,
          view,
          manifestJson: JSON.stringify({
            savedAt: new Date().toISOString(),
            view,
            totalTilesBlended: unified.length,
            clusters: [
              {
                id: `cluster_0_${unified.length}t`,
                fileName: 'cluster_0.webp',
                leftM: 0,
                topM: 0,
                widthM: spanW,
                heightM: spanH,
                pixelWidth: meta.pixelWidth,
                pixelHeight: meta.pixelHeight,
                tileCount: unified.length,
              },
            ],
          }),
          files: [{ fileName: 'cluster_0.webp', mimeType: 'image/webp', imageBase64: buf.toString('base64') }],
        }).catch(() => {});
        return {
          view,
          originE: bounds.originE,
          originN: bounds.originN,
          minXM: bounds.minXM,
          maxXM: bounds.maxXM,
          minYM: bounds.minYM,
          maxYM: bounds.maxYM,
          tileCount: unified.length,
          clusters: [
            {
              file: zipPath,
              leftM: 0,
              topM: 0,
              widthM: spanW,
              heightM: spanH,
              pixelWidth: meta.pixelWidth,
              pixelHeight: meta.pixelHeight,
              tileCount: unified.length,
            },
          ],
          files: [{ zipPath, buffer: buf }],
        };
      }
    } catch {
      // Rebuild cleanly on cache read error
    }
  }

  // Max 3600 px on longest edge -> crisp full-territory overview (~2-4 MB WebP), fast build & safe RAM
  const maxDim = 3600;
  const pxPerM = Math.min(maxDim / Math.max(spanW, spanH), 2.0);
  const outW = Math.max(64, Math.ceil(spanW * pxPerM));
  const outH = Math.max(64, Math.ceil(spanH * pxPerM));
  const tilePx = Math.max(16, Math.round(TILE_PROJECTED_SPAN_M * pxPerM));
  const kernel = buildCosineFeatherKernel(tilePx);

  const totalPixels = outW * outH;
  const accR = new Float32Array(totalPixels);
  const accG = new Float32Array(totalPixels);
  const accB = new Float32Array(totalPixels);
  const accW = new Float32Array(totalPixels);

  const projByKey = new Map(bounds.projected.map((p) => [p.tile.key, p]));
  const keys = unified.map((t) => t.key);
  const halfM = TILE_PROJECTED_SPAN_M / 2;

  // Build batches and pipeline 3 DB fetches concurrently with sharp resizing
  const BATCH_SIZE = 16;
  const batches: string[][] = [];
  for (let i = 0; i < keys.length; i += BATCH_SIZE) {
    batches.push(keys.slice(i, i + BATCH_SIZE));
  }

  let nextBatchIdx = 0;
  const WORKER_COUNT = 3;
  const runWorker = async () => {
    while (nextBatchIdx < batches.length) {
      const idx = nextBatchIdx++;
      const batchKeys = batches[idx];
      const rows = await db
        .select({
          key: tilesTable.key,
          imageBase64: tilesTable.imageBase64,
        })
        .from(tilesTable)
        .where(inArray(tilesTable.key, batchKeys));

      const decoded = await Promise.all(
        rows.map(async (r) => {
          try {
            const rawBuf = Buffer.from(r.imageBase64, 'base64');
            const resized = await sharp(rawBuf)
              .resize(tilePx, tilePx, { fit: 'fill', kernel: sharp.kernel.lanczos2 })
              .removeAlpha()
              .raw()
              .toBuffer();
            return { key: r.key, rgb: resized };
          } catch {
            return null;
          }
        }),
      );

      for (const item of decoded) {
        if (!item) continue;
        const proj = projByKey.get(item.key);
        if (!proj) continue;
        const startX = Math.round((proj.sx - halfM - bounds.minXM) * pxPerM);
        const startY = Math.round((proj.syDown - halfM - bounds.minYM) * pxPerM);
        const rgb = item.rgb;

        for (let ty = 0; ty < tilePx; ty++) {
          const dy = startY + ty;
          if (dy < 0 || dy >= outH) continue;
          const dstRow = dy * outW;
          const kRow = ty * tilePx;
          const srcRow = ty * tilePx * 3;
          for (let tx = 0; tx < tilePx; tx++) {
            const dx = startX + tx;
            if (dx < 0 || dx >= outW) continue;
            const w = kernel[kRow + tx];
            const dstIdx = dstRow + dx;
            const srcIdx = srcRow + tx * 3;
            accR[dstIdx] += rgb[srcIdx] * w;
            accG[dstIdx] += rgb[srcIdx + 1] * w;
            accB[dstIdx] += rgb[srcIdx + 2] * w;
            accW[dstIdx] += w;
          }
        }
      }
    }
  };

  await Promise.all(Array.from({ length: WORKER_COUNT }, () => runWorker()));

  const rgba = Buffer.allocUnsafe(totalPixels * 4);
  for (let i = 0; i < totalPixels; i++) {
    const w = accW[i];
    const off = i * 4;
    if (w > 0.0005) {
      const inv = 1 / w;
      rgba[off] = Math.min(255, Math.max(0, Math.round(accR[i] * inv)));
      rgba[off + 1] = Math.min(255, Math.max(0, Math.round(accG[i] * inv)));
      rgba[off + 2] = Math.min(255, Math.max(0, Math.round(accB[i] * inv)));
      rgba[off + 3] = 255;
    } else {
      rgba[off] = 0;
      rgba[off + 1] = 0;
      rgba[off + 2] = 0;
      rgba[off + 3] = 0;
    }
  }

  const webpBuf = await sharp(rgba, {
    raw: { width: outW, height: outH, channels: 4 },
  })
    .webp({ quality: 85, effort: 3 })
    .toBuffer();

  try {
    fs.writeFileSync(cacheImgPath, webpBuf);
    fs.writeFileSync(cacheMetaPath, JSON.stringify({ pixelWidth: outW, pixelHeight: outH }));
  } catch {
    // non-fatal disk cache failure
  }

  // Persist into Cloud SQL mosaic_cache so repeat exports stay instant across restarts
  await saveMosaicToDb({
    fingerprint: dbFingerprint,
    view,
    manifestJson: JSON.stringify({
      savedAt: new Date().toISOString(),
      view,
      totalTilesBlended: unified.length,
      clusters: [
        {
          id: `cluster_0_${unified.length}t`,
          fileName: 'cluster_0.webp',
          leftM: 0,
          topM: 0,
          widthM: spanW,
          heightM: spanH,
          pixelWidth: outW,
          pixelHeight: outH,
          tileCount: unified.length,
        },
      ],
    }),
    files: [{ fileName: 'cluster_0.webp', mimeType: 'image/webp', imageBase64: webpBuf.toString('base64') }],
  }).catch(() => {});

  const zipPath = `overviews/${view}_0.webp`;
  return {
    view,
    originE: bounds.originE,
    originN: bounds.originN,
    minXM: bounds.minXM,
    maxXM: bounds.maxXM,
    minYM: bounds.minYM,
    maxYM: bounds.maxYM,
    tileCount: unified.length,
    clusters: [
      {
        file: zipPath,
        leftM: 0,
        topM: 0,
        widthM: spanW,
        heightM: spanH,
        pixelWidth: outW,
        pixelHeight: outH,
        tileCount: unified.length,
      },
    ],
    files: [{ zipPath, buffer: webpBuf }],
  };
}

async function resolveViewOverviews(
  unifiedByView: Map<MapOrientation, PublishedTileMeta[]>,
): Promise<Map<MapOrientation, ViewOverviewBundle>> {
  const result = new Map<MapOrientation, ViewOverviewBundle>();
  const cachedMosaics = await listAllMosaicsFromDb().catch(() => []);

  for (const view of SUPPORTED_VIEWS) {
    const unified = unifiedByView.get(view) ?? [];
    if (unified.length === 0) continue;

    // 1. Try exact up-to-date cached multi-band or standalone mosaic from Cloud SQL first (instant!)
    let reused: ViewOverviewBundle | null = null;
    const hash = computeUnifiedHash(unified);
    const exactStandaloneFp = `standalone_v2_${view}_${unified.length}t_${hash}`;
    const candidates = cachedMosaics.filter(
      (m) =>
        m.view === view &&
        (m.fingerprint === exactStandaloneFp ||
          m.fingerprint.startsWith(`v9_clean_coverage_${view}_${unified.length}t_`)),
    );

    for (const cand of candidates) {
      try {
        const parsed = JSON.parse(cand.manifestJson) as {
          totalTilesBlended?: number;
          clusters?: Array<{
            fileName: string;
            leftM: number;
            topM: number;
            widthM: number;
            heightM: number;
            pixelWidth: number;
            pixelHeight: number;
            tileCount: number;
          }>;
        };
        if (parsed.totalTilesBlended !== unified.length || !parsed.clusters?.length) continue;
        const dbFiles = await listMosaicFilesForFingerprint(cand.fingerprint);
        if (dbFiles.length < parsed.clusters.length) continue;

        const fileMap = new Map(dbFiles.map((f) => [f.fileName, f]));
        const clusters: OverviewClusterMeta[] = [];
        const files: Array<{ zipPath: string; buffer: Buffer }> = [];
        let ok = true;

        for (let idx = 0; idx < parsed.clusters.length; idx++) {
          const cl = parsed.clusters[idx];
          const f = fileMap.get(cl.fileName);
          if (!f) {
            ok = false;
            break;
          }
          const ext = path.extname(cl.fileName) || '.webp';
          const zipPath = `overviews/${view}_${idx}${ext}`;
          const buf = Buffer.from(f.imageBase64, 'base64');
          if (buf.length < 1000) {
            ok = false;
            break;
          }
          clusters.push({
            file: zipPath,
            leftM: cl.leftM,
            topM: cl.topM,
            widthM: cl.widthM,
            heightM: cl.heightM,
            pixelWidth: cl.pixelWidth,
            pixelHeight: cl.pixelHeight,
            tileCount: cl.tileCount,
          });
          files.push({ zipPath, buffer: buf });
        }

        if (ok && files.length > 0) {
          const bounds = computeViewBounds(unified, view);
          reused = {
            view,
            originE: bounds.originE,
            originN: bounds.originN,
            minXM: bounds.minXM,
            maxXM: bounds.maxXM,
            minYM: bounds.minYM,
            maxYM: bounds.maxYM,
            tileCount: unified.length,
            clusters,
            files,
          };
          break;
        }
      } catch {
        // Fallback to stitching
      }
    }

    if (reused) {
      result.set(view, reused);
    } else {
      const stitched = await stitchFeatheredOverviewWebp(unified, view);
      result.set(view, stitched);
    }
  }

  return result;
}

// ============================================================================
// 3. STANDALONE SELF-CONTAINED HTML VIEWER (Zero deps, zero AI Studio traces)
// ============================================================================

interface CompactCatalogPayload {
  title: string;
  subtitle: string;
  exportedAt: string;
  mode: StandaloneExportMode;
  daProfileId: string;
  tileSpanM: number;
  defaultView: MapOrientation;
  landmarks: Array<{ id: string; label: string; subtitle: string; E: number; N: number }>;
  views: Record<
    string,
    {
      originE: number;
      originN: number;
      minXM: number;
      maxXM: number;
      minYM: number;
      maxYM: number;
      tileCount: number;
      overviews: OverviewClusterMeta[];
      /** Compact tile tuples: [key, centerE, centerN, filename] */
      tiles: Array<[string, number, number, string]>;
    }
  >;
}

function buildStandaloneHtml(catalogPayload: CompactCatalogPayload): string {
  // Safely escape </script> if it ever appeared in labels
  const serializedCatalog = JSON.stringify(catalogPayload).replace(/<\/script/gi, '<\\/script');

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>${catalogPayload.title}</title>
  <meta name="description" content="${catalogPayload.subtitle}" />
  <style>
    :root {
      --bg: #111b25;
      --panel: rgba(255, 255, 255, 0.94);
      --panel-border: #d5dfe8;
      --text: #141e27;
      --muted: #556677;
      --accent: #1d5b79;
      --accent-soft: #e6f2f7;
      --hover: #eef4f8;
      --shadow: 0 10px 30px rgba(8, 17, 26, 0.22);
    }
    html.dark {
      --bg: #0c141d;
      --panel: rgba(19, 29, 39, 0.94);
      --panel-border: #263647;
      --text: #edf3f8;
      --muted: #8ea1b4;
      --accent: #4aa7cf;
      --accent-soft: rgba(74, 167, 207, 0.16);
      --hover: #1c2a38;
      --shadow: 0 12px 34px rgba(0, 0, 0, 0.45);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      -webkit-font-smoothing: antialiased;
      user-select: none;
      touch-action: none;
    }
    #stage {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      display: block;
      cursor: grab;
    }
    #stage.dragging { cursor: grabbing; }

    .tilt-top, .tilt-bottom {
      position: fixed;
      left: 0;
      right: 0;
      height: 15vh;
      pointer-events: none;
      z-index: 5;
      display: none;
    }
    .tilt-top {
      top: 0;
      -webkit-mask-image: linear-gradient(to bottom, #000 0%, transparent 100%);
      mask-image: linear-gradient(to bottom, #000 0%, transparent 100%);
    }
    .tilt-bottom {
      bottom: 0;
      -webkit-mask-image: linear-gradient(to top, #000 0%, transparent 100%);
      mask-image: linear-gradient(to top, #000 0%, transparent 100%);
    }

    .card {
      background: var(--panel);
      border: 1px solid var(--panel-border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
    }

    /* Top-Left Search */
    .top-left {
      position: fixed;
      top: 14px;
      left: 14px;
      z-index: 20;
      width: 310px;
      max-width: calc(100vw - 120px);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .search-box {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
    }
    .search-box svg { width: 15px; height: 15px; color: var(--muted); flex-shrink: 0; }
    .search-box input {
      width: 100%;
      border: none;
      outline: none;
      background: transparent;
      color: var(--text);
      font-size: 12.5px;
    }
    .search-box input::placeholder { color: var(--muted); }
    .search-results {
      overflow: hidden;
      display: none;
    }
    .search-results.open { display: block; }
    .search-item {
      width: 100%;
      text-align: left;
      border: none;
      background: transparent;
      color: var(--text);
      padding: 8px 12px;
      font-size: 12px;
      cursor: pointer;
      border-bottom: 1px solid var(--panel-border);
      display: block;
    }
    .search-item:last-child { border-bottom: none; }
    .search-item:hover { background: var(--hover); }
    .search-item small { display: block; font-size: 10px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, monospace; margin-top: 2px; }

    /* Top-Right Wind Rose & Theme */
    .top-right {
      position: fixed;
      top: 14px;
      right: 14px;
      z-index: 20;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
    }
    .icon-row { display: flex; gap: 6px; }
    .btn {
      border: 1px solid var(--panel-border);
      background: var(--panel);
      color: var(--text);
      border-radius: 10px;
      padding: 7px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      box-shadow: var(--shadow);
      transition: background 0.15s, border-color 0.15s;
    }
    .btn:hover { background: var(--hover); }
    .btn.primary {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
    }

    .compass-card {
      padding: 10px;
      width: 148px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 8px;
    }
    .compass-dial {
      position: relative;
      width: 72px;
      height: 72px;
      border-radius: 50%;
      border: 1px solid var(--panel-border);
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--hover);
    }
    .compass-needle {
      transition: transform 0.3s cubic-bezier(.22,1,.36,1);
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .compass-n {
      font-size: 9px;
      font-weight: 800;
      color: #d03c3c;
      letter-spacing: 0.04em;
      line-height: 1;
      margin-bottom: 1px;
    }
    .view-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 4px;
      width: 100%;
    }
    .view-btn {
      border: 1px solid var(--panel-border);
      background: transparent;
      color: var(--text);
      border-radius: 7px;
      padding: 5px 4px;
      font-size: 11px;
      font-weight: 700;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: center;
      line-height: 1.15;
    }
    .view-btn span { font-size: 9px; font-weight: 500; opacity: 0.72; font-family: ui-monospace, monospace; }
    .view-btn:hover { background: var(--hover); }
    .view-btn.active {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
    }
    .view-btn:disabled { opacity: 0.35; cursor: not-allowed; }

    /* Bottom-Left Info & Landmarks Panel */
    .bottom-left {
      position: fixed;
      bottom: 14px;
      left: 14px;
      z-index: 20;
      max-width: calc(100vw - 28px);
    }
    .dock {
      width: 300px;
      padding: 12px 13px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .dock.collapsed { display: none; }
    .dock-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }
    .dock-title { font-size: 13px; font-weight: 700; line-height: 1.25; }
    .dock-sub { font-size: 10.5px; color: var(--muted); font-family: ui-monospace, monospace; margin-top: 2px; }
    .dock-close {
      border: none;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      font-size: 16px;
      line-height: 1;
      padding: 2px 4px;
    }
    .section {
      border-top: 1px solid var(--panel-border);
      padding-top: 9px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .section-label {
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
    }
    .landmark-list {
      display: flex;
      flex-direction: column;
      gap: 3px;
      max-height: 140px;
      overflow-y: auto;
    }
    .landmark-btn {
      width: 100%;
      text-align: left;
      border: none;
      background: transparent;
      color: var(--text);
      padding: 6px 8px;
      border-radius: 7px;
      font-size: 12px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
    }
    .landmark-btn:hover { background: var(--hover); }
    .landmark-btn small { font-size: 10px; color: var(--muted); }

    .slider-row { display: flex; align-items: center; gap: 8px; }
    .slider-row input[type="range"] { flex: 1; accent-color: var(--accent); cursor: pointer; }
    .drive-box {
      font-size: 11px;
      color: var(--muted);
      line-height: 1.35;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .drive-btn {
      width: 100%;
      border: 1px dashed var(--accent);
      background: var(--accent-soft);
      color: var(--accent);
      border-radius: 8px;
      padding: 7px 9px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
    }
    .drive-btn:hover { filter: brightness(0.96); }
    #hdBadge {
      font-size: 10.5px;
      color: #1f7a4c;
      font-weight: 600;
      display: none;
    }
    html.dark #hdBadge { color: #5ce0a4; }

    /* Bottom-Right Zoom & Scale */
    .bottom-right {
      position: fixed;
      bottom: 14px;
      right: 14px;
      z-index: 20;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 7px;
    }
    .zoom-bar {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 4px;
    }
    .zoom-btn {
      border: none;
      background: transparent;
      color: var(--text);
      border-radius: 7px;
      padding: 5px 9px;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
    }
    .zoom-btn:hover { background: var(--hover); }
    .zoom-readout {
      font-size: 11px;
      font-family: ui-monospace, monospace;
      padding: 0 6px;
      min-width: 44px;
      text-align: center;
      color: var(--muted);
    }
    .scale-pill {
      background: rgba(16, 25, 34, 0.86);
      color: #ecf3f9;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 9px;
      padding: 6px 10px;
      font-size: 10.5px;
      font-family: ui-monospace, monospace;
      display: flex;
      align-items: center;
      gap: 9px;
    }
    .scale-line {
      height: 6px;
      border-left: 2px solid #7ad0f5;
      border-right: 2px solid #7ad0f5;
      border-bottom: 2px solid #7ad0f5;
      min-width: 40px;
    }
    #loadingToast {
      position: fixed;
      top: 14px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 30;
      background: rgba(16, 25, 34, 0.88);
      color: #fff;
      font-size: 12px;
      padding: 7px 14px;
      border-radius: 999px;
      display: none;
      pointer-events: none;
    }
    @media (max-width: 640px) {
      .dock { width: 264px; }
      .compass-card { width: 124px; padding: 8px; }
      .compass-dial { width: 54px; height: 54px; }
    }
  </style>
</head>
<body>
  <canvas id="stage"></canvas>
  <div id="tiltTop" class="tilt-top"></div>
  <div id="tiltBottom" class="tilt-bottom"></div>
  <div id="loadingToast">Chargement de la carte…</div>

  <!-- Top-Left BAN Address Search -->
  <div class="top-left">
    <div class="card search-box">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <input id="searchInput" type="text" placeholder="Rechercher une adresse (Lège, Arès…)…" autocomplete="off" />
    </div>
    <div id="searchResults" class="card search-results"></div>
  </div>

  <!-- Top-Right Wind Rose & Theme -->
  <div class="top-right">
    <div class="icon-row">
      <button id="themeBtn" class="btn" type="button" title="Mode clair / sombre">☀ / ☾</button>
    </div>
    <div class="card compass-card">
      <div class="compass-dial" title="Orientation du Nord géographique">
        <div id="compassNeedle" class="compass-needle">
          <div class="compass-n">N</div>
          <svg width="16" height="30" viewBox="0 0 16 30">
            <polygon points="8,1 13,15 8,12 3,15" fill="#d03c3c"/>
            <polygon points="8,29 13,15 8,18 3,15" fill="#647789"/>
          </svg>
        </div>
      </div>
      <div class="view-grid">
        <button class="view-btn" data-view="NO" type="button">NO<span id="cnt-NO">—</span></button>
        <button class="view-btn" data-view="NE" type="button">NE<span id="cnt-NE">—</span></button>
        <button class="view-btn" data-view="SO" type="button">SO<span id="cnt-SO">—</span></button>
        <button class="view-btn" data-view="SE" type="button">SE<span id="cnt-SE">—</span></button>
      </div>
    </div>
  </div>

  <!-- Bottom-Left Dock -->
  <div class="bottom-left">
    <button id="openDockBtn" class="btn" type="button" style="display:none">☰ Repères & options</button>
    <div id="dock" class="card dock">
      <div class="dock-header">
        <div>
          <div id="dockTitle" class="dock-title">Cartographie Isométrique</div>
          <div id="coordsReadout" class="dock-sub">E — · N —</div>
        </div>
        <button id="closeDockBtn" class="dock-close" type="button" title="Replier">×</button>
      </div>

      <div class="section">
        <div class="section-label"><span>Repères rapides</span><span id="viewInfoTag">SE</span></div>
        <div id="landmarkList" class="landmark-list"></div>
      </div>

      <div class="section">
        <div class="section-label"><span>Tilt-shift optique</span><span id="tiltVal">0%</span></div>
        <div class="slider-row">
          <input id="tiltSlider" type="range" min="0" max="100" step="5" value="0" />
        </div>
      </div>

      <div class="section">
        <div class="section-label"><span>Zoom 1:1 (dalles 0,25 m/px)</span></div>
        <div class="drive-box">
          <div id="hdBadge"></div>
          <label class="drive-btn" for="folderPicker">Charger un dossier tiles/ local (Google Drive)</label>
          <input id="folderPicker" type="file" webkitdirectory directory multiple style="display:none" />
        </div>
      </div>
    </div>
  </div>

  <!-- Bottom-Right Zoom & Scale -->
  <div class="bottom-right">
    <div class="card zoom-bar">
      <button id="zoomOutBtn" class="zoom-btn" type="button" title="Dézoomer">−</button>
      <span id="zoomReadout" class="zoom-readout">100%</span>
      <button id="zoomInBtn" class="zoom-btn" type="button" title="Zoomer">+</button>
      <button id="fitAllBtn" class="zoom-btn" type="button" title="Voir tout l'ensemble" style="font-size:11px">Tout</button>
    </div>
    <div class="scale-pill">
      <div id="scaleBar" class="scale-line"></div>
      <span id="scaleText">500 m</span>
      <span style="opacity:.65">·</span>
      <span id="resTag">Vue fusionnée HD</span>
    </div>
  </div>

  <script>
    window.__CARTO_CATALOG__ = ${serializedCatalog};
  </script>
  <script>
  (function () {
    'use strict';

    const CATALOG = window.__CARTO_CATALOG__;
    const TILE_SPAN_M = CATALOG.tileSpanM || 256;
    const HALF_M = TILE_SPAN_M / 2;

    // Exact IAG GRS80 / RGF93 Lambert-93 (EPSG:2154)
    const GRS80_E = 0.0818191910428158;
    const L93_LC = (3.0 * Math.PI) / 180.0;
    const L93_N = 0.725607765053267;
    const L93_C = 11754255.426096;
    const L93_XS = 700000.0;
    const L93_YS = 12655612.049876;

    function wgs84ToLambert93(lonDeg, latDeg) {
      const lon = (lonDeg * Math.PI) / 180;
      const lat = (latDeg * Math.PI) / 180;
      const s = Math.sin(lat);
      const L = 0.5 * Math.log((1 + s) / (1 - s)) - (GRS80_E / 2) * Math.log((1 + GRS80_E * s) / (1 - GRS80_E * s));
      const R = L93_C * Math.exp(-L93_N * L);
      const gamma = L93_N * (lon - L93_LC);
      return { E: L93_XS + R * Math.sin(gamma), N: L93_YS - R * Math.cos(gamma) };
    }

    const INV_SQRT2 = Math.SQRT1_2;
    const GROUND_UP_SCALE = Math.sqrt(3);
    const CAM_BASIS = {
      SE: { r: [INV_SQRT2, INV_SQRT2], u: [-INV_SQRT2 * GROUND_UP_SCALE, INV_SQRT2 * GROUND_UP_SCALE], deg: 45 },
      NE: { r: [-INV_SQRT2, INV_SQRT2], u: [-INV_SQRT2 * GROUND_UP_SCALE, -INV_SQRT2 * GROUND_UP_SCALE], deg: -45 },
      NO: { r: [-INV_SQRT2, -INV_SQRT2], u: [INV_SQRT2 * GROUND_UP_SCALE, -INV_SQRT2 * GROUND_UP_SCALE], deg: -135 },
      SO: { r: [INV_SQRT2, -INV_SQRT2], u: [INV_SQRT2 * GROUND_UP_SCALE, INV_SQRT2 * GROUND_UP_SCALE], deg: 135 },
    };

    function projectEN(dE, dN, view) {
      const b = CAM_BASIS[view] || CAM_BASIS.SE;
      const sx = dE * b.r[0] + dN * b.r[1];
      const u2 = b.u[0] * b.u[0] + b.u[1] * b.u[1];
      const syUp = (dE * b.u[0] + dN * b.u[1]) / u2;
      return { sx, syDown: -syUp };
    }

    function unprojectScreen(sx, syDown, view) {
      const b = CAM_BASIS[view] || CAM_BASIS.SE;
      const syUp = -syDown;
      return {
        dE: sx * b.r[0] + syUp * b.u[0],
        dN: sx * b.r[1] + syUp * b.u[1],
      };
    }

    // Pre-index projected tiles per view
    const VIEW_DATA = {};
    for (const v of ['SE', 'NO', 'SO', 'NE']) {
      const raw = CATALOG.views[v];
      if (!raw) continue;
      const tiles = (raw.tiles || []).map((t) => {
        const key = t[0], centerE = t[1], centerN = t[2], file = t[3];
        const p = projectEN(centerE - raw.originE, centerN - raw.originN, v);
        return { key, centerE, centerN, file, sx: p.sx, syDown: p.syDown };
      });
      tiles.sort((a, b) => a.syDown - b.syDown);
      VIEW_DATA[v] = { ...raw, projectedTiles: tiles };
    }

    // Canvas & State
    const canvas = document.getElementById('stage');
    const ctx = canvas.getContext('2d', { alpha: false });
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let viewW = window.innerWidth;
    let viewH = window.innerHeight;

    let currentView = VIEW_DATA[CATALOG.defaultView] ? CATALOG.defaultView : (Object.keys(VIEW_DATA)[0] || 'SE');
    let camSx = 0; // screen-space meters relative to view origin
    let camSy = 0;
    let pxPerM = 0.14; // current zoom scale (pixels per meter)
    let tiltStrength = 0;
    let rafPending = false;

    // Image caches
    const overviewImgCache = new Map(); // url -> { img, status }
    const tileImgCache = new Map(); // key -> { img, status, lastUsed }
    const localTileUrls = new Map(); // filename or keyPrefix -> objectURL
    let httpTilesStatus = location.protocol === 'file:' ? 'unavailable' : 'unknown'; // 'unknown' | 'ok' | 'unavailable'
    let httpFailStreak = 0;
    let activeTileLoads = 0;
    const MAX_CONCURRENT_TILE_LOADS = 8;
    const MAX_TILE_CACHE = 160;

    // Feathering offscreen helper for deep-zoom 1:1 tiles
    let featherMaskCanvas = null;
    function getFeatherMask(size) {
      if (featherMaskCanvas && featherMaskCanvas.width === size) return featherMaskCanvas;
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const g = c.getContext('2d');
      const imgData = g.createImageData(size, size);
      const data = imgData.data;
      const border = Math.max(8, Math.round(size * 0.14));
      const w1 = new Float32Array(size);
      for (let i = 0; i < size; i++) {
        const d = Math.min(i + 0.5, size - i - 0.5);
        w1[i] = d >= border ? 1 : (0.5 - 0.5 * Math.cos(Math.PI * (d / border)));
      }
      for (let y = 0; y < size; y++) {
        const wy = w1[y];
        for (let x = 0; x < size; x++) {
          const idx = (y * size + x) * 4;
          data[idx] = 255;
          data[idx + 1] = 255;
          data[idx + 2] = 255;
          data[idx + 3] = Math.round(255 * wy * w1[x]);
        }
      }
      g.putImageData(imgData, 0, 0);
      featherMaskCanvas = c;
      return c;
    }

    const tileScratch = document.createElement('canvas');
    tileScratch.width = 512;
    tileScratch.height = 512;
    const tileScratchCtx = tileScratch.getContext('2d');

    function scheduleRender() {
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        render();
      });
    }

    function resizeCanvas() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      viewW = window.innerWidth;
      viewH = window.innerHeight;
      canvas.width = Math.round(viewW * dpr);
      canvas.height = Math.round(viewH * dpr);
      scheduleRender();
    }
    window.addEventListener('resize', resizeCanvas);

    function loadOverviewImage(file) {
      let rec = overviewImgCache.get(file);
      if (rec) return rec;
      const img = new Image();
      rec = { img, status: 'loading' };
      overviewImgCache.set(file, rec);
      updateLoadingToast();
      img.onload = () => {
        rec.status = 'loaded';
        updateLoadingToast();
        scheduleRender();
      };
      img.onerror = () => {
        rec.status = 'error';
        updateLoadingToast();
      };
      img.src = file;
      return rec;
    }

    function updateLoadingToast() {
      const vd = VIEW_DATA[currentView];
      const toast = document.getElementById('loadingToast');
      if (!vd || !vd.overviews || vd.overviews.length === 0) {
        toast.style.display = 'none';
        return;
      }
      const anyLoading = vd.overviews.some((cl) => {
        const r = overviewImgCache.get(cl.file);
        return !r || r.status === 'loading';
      });
      toast.style.display = anyLoading ? 'block' : 'none';
    }

    function resolveTileSource(tile) {
      const localUrl = localTileUrls.get(tile.file) || localTileUrls.get(tile.key);
      if (localUrl) return { url: localUrl, isLocal: true };
      if (httpTilesStatus === 'unavailable') return null;
      return { url: 'tiles/' + tile.file, isLocal: false };
    }

    function pruneTileCache() {
      if (tileImgCache.size <= MAX_TILE_CACHE) return;
      const entries = Array.from(tileImgCache.entries()).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      const removeCount = tileImgCache.size - MAX_TILE_CACHE + 20;
      for (let i = 0; i < removeCount && i < entries.length; i++) {
        tileImgCache.delete(entries[i][0]);
      }
    }

    function requestTileImage(tile) {
      const existing = tileImgCache.get(tile.key);
      if (existing) {
        existing.lastUsed = performance.now();
        return existing;
      }
      const src = resolveTileSource(tile);
      if (!src || activeTileLoads >= MAX_CONCURRENT_TILE_LOADS) return null;

      const img = new Image();
      const rec = { img, status: 'loading', lastUsed: performance.now() };
      tileImgCache.set(tile.key, rec);
      activeTileLoads++;

      img.onload = () => {
        activeTileLoads = Math.max(0, activeTileLoads - 1);
        rec.status = 'loaded';
        if (!src.isLocal) {
          httpTilesStatus = 'ok';
          httpFailStreak = 0;
          updateHdBadge();
        }
        pruneTileCache();
        scheduleRender();
      };
      img.onerror = () => {
        activeTileLoads = Math.max(0, activeTileLoads - 1);
        rec.status = 'error';
        if (!src.isLocal && httpTilesStatus === 'unknown') {
          httpFailStreak++;
          if (httpFailStreak >= 3) {
            httpTilesStatus = 'unavailable';
          }
        }
      };
      img.src = src.url;
      return rec;
    }

    function updateHdBadge() {
      const el = document.getElementById('hdBadge');
      if (localTileUrls.size > 0) {
        el.textContent = '✓ ' + localTileUrls.size + ' dalles locales 1:1 actives (0,25 m/px)';
        el.style.display = 'block';
      } else if (httpTilesStatus === 'ok') {
        el.textContent = '✓ Dalles 1:1 (0,25 m/px) chargées automatiquement en zoom';
        el.style.display = 'block';
      } else {
        el.style.display = 'none';
      }
    }

    function render() {
      const vd = VIEW_DATA[currentView];
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const isDark = document.documentElement.classList.contains('dark');
      ctx.fillStyle = isDark ? '#0c141d' : '#16222e';
      ctx.fillRect(0, 0, viewW, viewH);

      if (!vd) {
        ctx.restore();
        return;
      }

      const cx = viewW / 2;
      const cy = viewH / 2;
      const worldToX = (sx) => cx + (sx - camSx) * pxPerM;
      const worldToY = (sy) => cy + (sy - camSy) * pxPerM;

      // 1. Draw Tier 0 seamless fused overview mosaic(s)
      const hasOverviews = vd.overviews && vd.overviews.length > 0;
      if (hasOverviews) {
        for (const cl of vd.overviews) {
          const rec = loadOverviewImage(cl.file);
          if (rec.status === 'loaded') {
            const x = worldToX(vd.minXM + cl.leftM);
            const y = worldToY(vd.minYM + cl.topM);
            const w = cl.widthM * pxPerM;
            const h = cl.heightM * pxPerM;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(rec.img, x, y, w, h);
          }
        }
      }

      // 2. Draw Tier 1 crisp 1024x1024 individual tiles when zoomed in OR when no overview exists (shell-only)
      const wantTiles = !hasOverviews || (pxPerM >= 0.9 && (localTileUrls.size > 0 || httpTilesStatus !== 'unavailable'));
      let drawnHdTiles = 0;

      if (wantTiles && vd.projectedTiles.length > 0) {
        const visMinX = camSx - (viewW / 2) / pxPerM - TILE_SPAN_M;
        const visMaxX = camSx + (viewW / 2) / pxPerM + TILE_SPAN_M;
        const visMinY = camSy - (viewH / 2) / pxPerM - TILE_SPAN_M;
        const visMaxY = camSy + (viewH / 2) / pxPerM + TILE_SPAN_M;

        const visible = [];
        for (let i = 0; i < vd.projectedTiles.length; i++) {
          const t = vd.projectedTiles[i];
          if (t.sx >= visMinX && t.sx <= visMaxX && t.syDown >= visMinY && t.syDown <= visMaxY) {
            visible.push(t);
          }
        }

        // Prioritize tiles closest to viewport center
        visible.sort((a, b) => Math.hypot(a.sx - camSx, a.syDown - camSy) - Math.hypot(b.sx - camSx, b.syDown - camSy));
        const budget = hasOverviews ? 28 : 48;
        const toDraw = visible.slice(0, budget);
        toDraw.sort((a, b) => a.syDown - b.syDown);

        const useFeather = hasOverviews || toDraw.length > 1;
        const mask = useFeather ? getFeatherMask(512) : null;

        for (const t of toDraw) {
          const rec = requestTileImage(t);
          if (!rec || rec.status !== 'loaded') continue;
          const x = worldToX(t.sx - HALF_M);
          const y = worldToY(t.syDown - HALF_M);
          const size = TILE_SPAN_M * pxPerM;

          if (useFeather && mask) {
            tileScratchCtx.clearRect(0, 0, 512, 512);
            tileScratchCtx.globalCompositeOperation = 'source-over';
            tileScratchCtx.drawImage(rec.img, 0, 0, 512, 512);
            tileScratchCtx.globalCompositeOperation = 'destination-in';
            tileScratchCtx.drawImage(mask, 0, 0, 512, 512);
            tileScratchCtx.globalCompositeOperation = 'source-over';
            ctx.drawImage(tileScratch, x, y, size, size);
          } else {
            ctx.drawImage(rec.img, x, y, size, size);
          }
          drawnHdTiles++;
        }
      }

      ctx.restore();
      updateHud(drawnHdTiles);
    }

    function updateHud(drawnHdTiles) {
      const vd = VIEW_DATA[currentView];
      if (!vd) return;
      const off = unprojectScreen(camSx, camSy, currentView);
      const curE = Math.round(vd.originE + off.dE);
      const curN = Math.round(vd.originN + off.dN);

      document.getElementById('coordsReadout').textContent = 'E ' + curE + ' · N ' + curN + ' (EPSG:2154)';
      document.getElementById('viewInfoTag').textContent = currentView + ' · ' + vd.tileCount + ' dalles';
      document.getElementById('zoomReadout').textContent = Math.round((pxPerM / 1.5) * 100) + '%';
      document.getElementById('resTag').textContent =
        drawnHdTiles > 0 ? 'Dalles HD 1:1 (0,25 m/px)' : 'Mosaïque fusionnée HD';

      // Dynamic metric scale bar
      const candidatesM = [25, 50, 100, 200, 250, 500, 1000, 2000, 5000];
      let bestM = 500;
      for (const m of candidatesM) {
        const px = m * pxPerM;
        if (px >= 56 && px <= 165) {
          bestM = m;
          break;
        }
        if (px < 56) bestM = m;
      }
      const barPx = Math.max(36, Math.min(180, Math.round(bestM * pxPerM)));
      document.getElementById('scaleBar').style.width = barPx + 'px';
      document.getElementById('scaleText').textContent = bestM >= 1000 ? (bestM / 1000) + ' km' : bestM + ' m';

      // Tilt-shift auto attenuation when zoomed in
      const atten = Math.max(0, 1 - Math.max(0, pxPerM - 1.4) / 2.2);
      const blurPx = (tiltStrength * 6.5 * atten).toFixed(2);
      const topEl = document.getElementById('tiltTop');
      const botEl = document.getElementById('tiltBottom');
      if (parseFloat(blurPx) > 0.25) {
        topEl.style.display = 'block';
        botEl.style.display = 'block';
        topEl.style.backdropFilter = 'blur(' + blurPx + 'px)';
        topEl.style.webkitBackdropFilter = 'blur(' + blurPx + 'px)';
        botEl.style.backdropFilter = 'blur(' + blurPx + 'px)';
        botEl.style.webkitBackdropFilter = 'blur(' + blurPx + 'px)';
      } else {
        topEl.style.display = 'none';
        botEl.style.display = 'none';
      }
    }

    function fitAll() {
      const vd = VIEW_DATA[currentView];
      if (!vd) return;
      const spanW = Math.max(TILE_SPAN_M, vd.maxXM - vd.minXM);
      const spanH = Math.max(TILE_SPAN_M, vd.maxYM - vd.minYM);
      const availW = Math.max(260, viewW - 80);
      const availH = Math.max(260, viewH - 80);
      pxPerM = Math.max(0.03, Math.min(availW / spanW, availH / spanH, 2.5));
      camSx = (vd.minXM + vd.maxXM) / 2;
      camSy = (vd.minYM + vd.maxYM) / 2;
      scheduleRender();
    }

    function flyToEN(E, N, targetPxPerM) {
      const vd = VIEW_DATA[currentView];
      if (!vd) return;
      const p = projectEN(E - vd.originE, N - vd.originN, currentView);
      camSx = p.sx;
      camSy = p.syDown;
      if (typeof targetPxPerM === 'number') {
        pxPerM = Math.max(0.03, Math.min(5.5, targetPxPerM));
      }
      scheduleRender();
    }

    function setView(nextView, preserveGroundCenter) {
      if (!VIEW_DATA[nextView]) return;
      let groundE = null, groundN = null;
      if (preserveGroundCenter && VIEW_DATA[currentView]) {
        const prev = VIEW_DATA[currentView];
        const off = unprojectScreen(camSx, camSy, currentView);
        groundE = prev.originE + off.dE;
        groundN = prev.originN + off.dN;
      }

      currentView = nextView;
      const b = CAM_BASIS[currentView] || CAM_BASIS.SE;
      document.getElementById('compassNeedle').style.transform = 'rotate(' + b.deg + 'deg)';
      document.querySelectorAll('.view-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.view === currentView);
      });

      if (groundE !== null && groundN !== null) {
        const vd = VIEW_DATA[currentView];
        const p = projectEN(groundE - vd.originE, groundN - vd.originN, currentView);
        camSx = p.sx;
        camSy = p.syDown;
        scheduleRender();
      } else {
        fitAll();
      }
      updateLoadingToast();
    }

    function zoomAt(factor, clientX, clientY) {
      const nextPxPerM = Math.max(0.03, Math.min(5.5, pxPerM * factor));
      if (nextPxPerM === pxPerM) return;
      const dx = clientX - viewW / 2;
      const dy = clientY - viewH / 2;
      const worldX = camSx + dx / pxPerM;
      const worldY = camSy + dy / pxPerM;
      pxPerM = nextPxPerM;
      camSx = worldX - dx / pxPerM;
      camSy = worldY - dy / pxPerM;
      scheduleRender();
    }

    // Mouse / Pointer pan & pinch-to-zoom
    const pointers = new Map();
    let lastPinchDist = null;
    let dragLast = null;

    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) {
        dragLast = { x: e.clientX, y: e.clientY };
        canvas.classList.add('dragging');
      } else {
        dragLast = null;
        lastPinchDist = null;
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (pointers.size === 1 && dragLast) {
        const dx = e.clientX - dragLast.x;
        const dy = e.clientY - dragLast.y;
        dragLast = { x: e.clientX, y: e.clientY };
        camSx -= dx / pxPerM;
        camSy -= dy / pxPerM;
        scheduleRender();
      } else if (pointers.size === 2) {
        const pts = Array.from(pointers.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        if (lastPinchDist && lastPinchDist > 10) {
          zoomAt(dist / lastPinchDist, midX, midY);
        }
        lastPinchDist = dist;
      }
    });

    function endPointer(e) {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) lastPinchDist = null;
      if (pointers.size === 0) {
        dragLast = null;
        canvas.classList.remove('dragging');
      } else if (pointers.size === 1) {
        const only = Array.from(pointers.values())[0];
        dragLast = { x: only.x, y: only.y };
      }
    }
    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);

    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      zoomAt(factor, e.clientX, e.clientY);
    }, { passive: false });

    // UI Controls
    document.getElementById('dockTitle').textContent = CATALOG.title;
    document.querySelectorAll('.view-btn').forEach((btn) => {
      const v = btn.dataset.view;
      const vd = VIEW_DATA[v];
      const cntEl = document.getElementById('cnt-' + v);
      if (vd) {
        cntEl.textContent = vd.tileCount + ' d.';
        btn.addEventListener('click', () => setView(v, true));
      } else {
        cntEl.textContent = '0';
        btn.disabled = true;
      }
    });

    document.getElementById('zoomInBtn').addEventListener('click', () => zoomAt(1.35, viewW / 2, viewH / 2));
    document.getElementById('zoomOutBtn').addEventListener('click', () => zoomAt(1 / 1.35, viewW / 2, viewH / 2));
    document.getElementById('fitAllBtn').addEventListener('click', fitAll);

    document.getElementById('themeBtn').addEventListener('click', () => {
      document.documentElement.classList.toggle('dark');
      scheduleRender();
    });

    document.getElementById('closeDockBtn').addEventListener('click', () => {
      document.getElementById('dock').classList.add('collapsed');
      document.getElementById('openDockBtn').style.display = 'inline-flex';
    });
    document.getElementById('openDockBtn').addEventListener('click', () => {
      document.getElementById('dock').classList.remove('collapsed');
      document.getElementById('openDockBtn').style.display = 'none';
    });

    document.getElementById('tiltSlider').addEventListener('input', (e) => {
      const val = Number(e.target.value) || 0;
      tiltStrength = val / 100;
      document.getElementById('tiltVal').textContent = val + '%';
      scheduleRender();
    });

    // Landmarks
    const lmContainer = document.getElementById('landmarkList');
    for (const lm of (CATALOG.landmarks || [])) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'landmark-btn';
      b.innerHTML = '<strong>' + lm.label + '</strong><small>' + lm.subtitle + '</small>';
      b.addEventListener('click', () => flyToEN(lm.E, lm.N, Math.max(pxPerM, 1.3)));
      lmContainer.appendChild(b);
    }

    // Local Google Drive tiles/ folder loader (works even on file://!)
    document.getElementById('folderPicker').addEventListener('change', (e) => {
      const files = e.target.files;
      if (!files || files.length === 0) return;
      for (const u of localTileUrls.values()) {
        try { URL.revokeObjectURL(u); } catch {}
      }
      localTileUrls.clear();
      tileImgCache.clear();

      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (!/\.(jpg|jpeg|webp|png)$/i.test(f.name)) continue;
        const url = URL.createObjectURL(f);
        localTileUrls.set(f.name, url);
        // Also index by canonical key prefix (e.g. E363952_N6422089_SE_base)
        const m = f.name.match(/^(E\d+_N\d+_(?:SE|NO|NE|SO|PLAN)_[a-z0-9-]+)/i);
        if (m) localTileUrls.set(m[1], url);
      }
      updateHdBadge();
      if (pxPerM < 1.1) {
        pxPerM = 1.4;
      }
      scheduleRender();
    });

    // BAN IGN Public Address Search (zero API key, open CORS)
    const searchInput = document.getElementById('searchInput');
    const searchResultsEl = document.getElementById('searchResults');
    let searchTimer = null;

    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim();
      clearTimeout(searchTimer);
      if (q.length < 3) {
        searchResultsEl.classList.remove('open');
        searchResultsEl.innerHTML = '';
        return;
      }
      searchTimer = setTimeout(async () => {
        try {
          const resp = await fetch('https://api-adresse.data.gouv.fr/search/?q=' + encodeURIComponent(q) + '&limit=5');
          if (!resp.ok) return;
          const json = await resp.json();
          const feats = json.features || [];
          searchResultsEl.innerHTML = '';
          if (feats.length === 0) {
            searchResultsEl.classList.remove('open');
            return;
          }
          for (const feat of feats) {
            const coords = feat.geometry && feat.geometry.coordinates;
            if (!coords) continue;
            const l93 = wgs84ToLambert93(coords[0], coords[1]);
            const label = (feat.properties && feat.properties.label) || q;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'search-item';
            btn.innerHTML = label + '<small>E ' + Math.round(l93.E) + ' · N ' + Math.round(l93.N) + '</small>';
            btn.addEventListener('click', () => {
              flyToEN(l93.E, l93.N, Math.max(pxPerM, 1.8));
              searchInput.value = label;
              searchResultsEl.classList.remove('open');
            });
            searchResultsEl.appendChild(btn);
          }
          searchResultsEl.classList.add('open');
        } catch {
          // Offline / no network
        }
      }, 220);
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (document.activeElement === searchInput) return;
      if (e.key === '+' || e.key === '=') zoomAt(1.3, viewW / 2, viewH / 2);
      else if (e.key === '-') zoomAt(1 / 1.3, viewW / 2, viewH / 2);
      else if (e.key === '0') fitAll();
      else if (e.key.toLowerCase() === 'r') {
        const order = ['SE', 'NE', 'NO', 'SO'].filter((v) => VIEW_DATA[v]);
        const idx = order.indexOf(currentView);
        if (order.length > 1) setView(order[(idx + 1) % order.length], true);
      }
    });

    // Boot
    resizeCanvas();
    setView(currentView, false);
  })();
  </script>
</body>
</html>`;
}

function buildReadmeText(mode: StandaloneExportMode, totalTiles: number, viewSummary: string): string {
  return [
    '====================================================================',
    '  VISIONNEUSE CARTOGRAPHIQUE ISOMÉTRIQUE AUTONOME (HORS AI STUDIO)',
    '====================================================================',
    '',
    `Mode d'export : ${mode}`,
    `Couverture    : ${totalTiles} dalles (${viewSummary})`,
    'Projection    : RGF93 / Lambert-93 (EPSG:2154) · 256 m / dalle (0,25 m/px)',
    '',
    '1. PARTAGER EN LIGNE EN 30 SECONDES (SANS SERVEUR NI CODE)',
    '--------------------------------------------------------------------',
    '- Netlify Drop (gratuit, URL privée) :',
    '    Ouvrez https://app.netlify.com/drop et glissez directement',
    '    ce dossier décompressé (ou le fichier .zip) dans la page.',
    '- Vercel / Cloudflare Pages / GitHub Pages / votre serveur web :',
    '    Téléversez simplement le contenu de ce dossier (index.html à la racine).',
    '',
    '2. OUVRIR SUR VOTRE ORDINATEUR (MAC / WINDOWS)',
    '--------------------------------------------------------------------',
    '- Double-cliquez directement sur "index.html" (fonctionne hors ligne).',
    '- Ou lancez un petit serveur local dans ce dossier :',
    '    python3 -m http.server 8080   puis ouvrez http://localhost:8080',
    '',
    '3. BRANCHER VOS 3 054 DALLES DÉJÀ SUR GOOGLE DRIVE (ZOOM 1:1 0,25 m/px)',
    '--------------------------------------------------------------------',
    'Les noms de fichiers de cette visionneuse sont 100 % identiques à',
    'votre dossier Google Drive "Atelier Carto ISO 3D — Dalles/tiles/".',
    '',
    '- Pour un hébergement web 1:1 :',
    '    Copiez votre dossier "tiles/" (depuis Google Drive) juste à côté',
    '    de "index.html". Dès que vous zoomez, les dalles 1024×1024 natives',
    '    se chargent automatiquement par-dessus la mosaïque fusionnée.',
    '- Pour une consultation locale instantanée sans copie :',
    '    Ouvrez "index.html", puis cliquez sur',
    '    « Charger un dossier tiles/ local (Google Drive) » en bas à gauche',
    '    et sélectionnez votre dossier "tiles" synchronisé.',
    '',
    'Raccourcis clavier : +/- (zoom), 0 (tout voir), R (pivoter de 90°).',
    '',
  ].join('\n');
}

// ============================================================================
// 4. MAIN STREAMING EXPORT ENTRYPOINT
// ============================================================================

export async function streamStandaloneViewerZip(
  res: Response,
  mode: StandaloneExportMode = 'drive-pack',
): Promise<void> {
  const catalog = await listCatalogFromDb();
  const allBase = Object.values(catalog.tiles).filter((t) => t.variantId === 'base');

  const unifiedByView = new Map<MapOrientation, PublishedTileMeta[]>();
  for (const v of SUPPORTED_VIEWS) {
    const raw = allBase.filter((t) => t.view === v);
    const unified = selectUnifiedCoverageTiles(raw, v);
    if (unified.length > 0) {
      unifiedByView.set(v, unified);
    }
  }

  // Build or reuse fused HD overviews for drive-pack and full-webp modes
  const overviews =
    mode === 'shell-only' ? new Map<MapOrientation, ViewOverviewBundle>() : await resolveViewOverviews(unifiedByView);

  // Build compact catalog payload
  const viewsPayload: CompactCatalogPayload['views'] = {};
  const tilesToTranscode: Array<{ key: string; zipFile: string }> = [];
  let totalUnified = 0;

  for (const v of SUPPORTED_VIEWS) {
    const unified = unifiedByView.get(v) ?? [];
    if (unified.length === 0) continue;
    totalUnified += unified.length;
    const ov = overviews.get(v);
    const bounds = ov
      ? {
          originE: ov.originE,
          originN: ov.originN,
          minXM: ov.minXM,
          maxXM: ov.maxXM,
          minYM: ov.minYM,
          maxYM: ov.maxYM,
        }
      : computeViewBounds(unified, v);

    const compactTiles: Array<[string, number, number, string]> = [];
    for (const t of unified) {
      const origFilename = t.imageUrl.split('/').pop() || `${t.key}.jpg`;
      if (mode === 'full-webp') {
        const webpName = origFilename.replace(/\.(jpg|jpeg|png)$/i, '.webp');
        compactTiles.push([t.key, t.centerE, t.centerN, webpName]);
        tilesToTranscode.push({ key: t.key, zipFile: `tiles/${webpName}` });
      } else {
        compactTiles.push([t.key, t.centerE, t.centerN, origFilename]);
      }
    }

    viewsPayload[v] = {
      originE: bounds.originE,
      originN: bounds.originN,
      minXM: bounds.minXM,
      maxXM: bounds.maxXM,
      minYM: bounds.minYM,
      maxYM: bounds.maxYM,
      tileCount: unified.length,
      overviews: ov?.clusters ?? [],
      tiles: compactTiles,
    };
  }

  const defaultView: MapOrientation = viewsPayload.SE
    ? 'SE'
    : ((Object.keys(viewsPayload)[0] as MapOrientation | undefined) ?? 'SE');

  const landmarks = SECTOR_PRESETS[0].witnessTiles.map((w) => ({
    id: w.id,
    label: w.label,
    subtitle: w.subtitle,
    E: w.centerE,
    N: w.centerN,
  }));

  const payload: CompactCatalogPayload = {
    title: 'Gironde Isométrique — Lège-Cap-Ferret & Bassin',
    subtitle: 'Visionneuse cartographique autonome (4 orientations · Lambert-93)',
    exportedAt: new Date().toISOString(),
    mode,
    daProfileId: catalog.activeDaProfileId,
    tileSpanM: TILE_PROJECTED_SPAN_M,
    defaultView,
    landmarks,
    views: viewsPayload,
  };

  const viewSummary = SUPPORTED_VIEWS.filter((v) => viewsPayload[v])
    .map((v) => `${v}: ${viewsPayload[v].tileCount}`)
    .join(', ');

  const dateStr = new Date().toISOString().slice(0, 10);
  const modeSuffix = mode === 'full-webp' ? 'complet-1-1' : mode === 'shell-only' ? 'drive-shell' : 'autonome-hd';
  const zipFilename = `visionneuse-gironde-${modeSuffix}-${dateStr}.zip`;

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${zipFilename}"`);
  res.setHeader('Cache-Control', 'no-store');

  const zip = new StreamingZipWriter(res);

  const html = buildStandaloneHtml(payload);
  const readme = buildReadmeText(mode, totalUnified, viewSummary);

  await zip.addFile('index.html', Buffer.from(html, 'utf8'), true);
  await zip.addFile('catalog.json', Buffer.from(JSON.stringify(payload, null, 2), 'utf8'), true);
  await zip.addFile('README.txt', Buffer.from(readme, 'utf8'), true);

  // Add seamless HD overview WebP files for all 4 orientations
  for (const ov of overviews.values()) {
    for (const f of ov.files) {
      await zip.addFile(f.zipPath, f.buffer, false);
    }
  }

  // If full-webp mode, stream all unified 1024×1024 tiles transcoded cleanly to WebP q=82
  if (mode === 'full-webp' && tilesToTranscode.length > 0) {
    const BATCH = 20;
    for (let i = 0; i < tilesToTranscode.length; i += BATCH) {
      const slice = tilesToTranscode.slice(i, i + BATCH);
      const keyToZip = new Map(slice.map((s) => [s.key, s.zipFile]));
      const rows = await db
        .select({ key: tilesTable.key, imageBase64: tilesTable.imageBase64 })
        .from(tilesTable)
        .where(inArray(tilesTable.key, slice.map((s) => s.key)));

      const converted = await Promise.all(
        rows.map(async (r) => {
          const zipFile = keyToZip.get(r.key);
          if (!zipFile) return null;
          try {
            const raw = Buffer.from(r.imageBase64, 'base64');
            const webp = await sharp(raw).webp({ quality: 82, effort: 3 }).toBuffer();
            return { zipFile, buf: webp };
          } catch {
            return null;
          }
        }),
      );

      for (const item of converted) {
        if (!item) continue;
        await zip.addFile(item.zipFile, item.buf, false);
      }
    }
  }

  await zip.finalize();
  res.end();
}
