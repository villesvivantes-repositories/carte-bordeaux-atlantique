import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GoogleGenAI } from '@google/genai';
import {
  claimNextPendingBgItem,
  finishBgJobItem,
  updateBgJobStatus,
  type BgJobItemPayload,
  type BgJobSummary,
} from '../db/bgJobsRepo.ts';
import { setActiveDaProfileId, upsertTileInDb } from '../db/tilesRepo.ts';
import { getDAProfileById } from '../shared/daProfiles.js';
import {
  TILE_NATIVE_PX,
  TILE_PROJECTED_SPAN_M,
  lambert93ToWgs84,
  makeTileId,
} from '../shared/lambert93.js';
import type { MapOrientation, PublishedTileMeta } from '../shared/types.js';
import {
  sliceMega2kQuadrant,
  verifyGeminiTileFidelityBuffer,
  type ServerTileFidelityReport,
} from './serverFidelityAndSlice.ts';

export interface BgRunnerDeps {
  getGeminiClient: () => GoogleGenAI | null;
  getStyleMasterInline: () => { data: string; mimeType: string } | null;
  fetchPanoramaxRefImages: (
    providedUrls: string[] | undefined,
    tileId: string | null,
    maxPhotos?: number,
  ) => Promise<Array<{ data: string; mimeType: string }>>;
  tilesDir: string;
  cacheRoot: string;
  onTilePublished?: (meta: PublishedTileMeta, daProfileId: string) => void;
}

export interface BgTickResult {
  processed: boolean;
  busy?: boolean;
  jobId?: string;
  view?: string;
  mode?: string;
  publishedCount?: number;
  costUsd?: number;
  error?: string;
  job?: BgJobSummary | null;
}

function buildStylizePrompt(params: {
  spanM: 256 | 512;
  targetPx: number;
  view: MapOrientation;
  styleDirective: string;
  panoramaxCount: number;
  extraStrictNote?: string;
}): string {
  const { spanM, targetPx, view, styleDirective, panoramaxCount, extraStrictNote } = params;
  const isPlan = view === 'PLAN';
  const panoramaxRuleBlock =
    panoramaxCount > 0
      ? [
          `- IMAGE #3${panoramaxCount > 1 ? ' & IMAGE #4' : ''} = REAL LOCAL STREET-LEVEL PANORAMAX ARCHITECTURAL MATERIAL REFERENCE FOR THIS EXACT TILE (STRICTLY PALETTE & MATERIAL GUIDE — NEVER copy camera angle, perspective, sky, parked cars, utility poles, or street layout!).`,
          '  * Extract and apply the REAL local architectural finishes seen on these street photos onto the buildings, fences, and roofs of IMAGE #2: exact sunlit plaster/render tint (white, cream, pale ochre, warm sand), Cap-Ferret / Arcachon dark or weathered pine timber cladding (bardages bois), blonde Gironde limestone (pierre blonde), painted shutter colors (volets bleus, verts, blancs, bordeaux, bois), local garden walls & wooden fences (clôtures, murets, ganivelles), and local roof tile hues & types (tuiles canal romanes, ardoise, zinc, toits plats).',
          '  * Keep 100% of the building footprints, heights, roof silhouettes, sparse window openings, roads, and tree positions STRICTLY LOCKED pixel-for-pixel to IMAGE #2 at exact 0.25 m/px scale.',
        ]
      : [];

  const megaTilePrecisionNote =
    spanM === 512
      ? 'ULTRA-CRISP 2K MEGA-TILE LOCK (512m x 512m = 2048x2048px = EXACT 0.25 m/px): Because this single 2K frame covers a 2x2 block (512m wide) that will be sliced cleanly into 1024x1024 quadrants, maintain IDENTICAL razor-sharp 1px Franco-Belgian Ligne Claire ink precision, identical sunlit palette, and exact 1:1 pixel alignment across ALL FOUR quadrants from center to outer edges — ZERO softness, ZERO edge vignetting or color drift, ZERO simplified blobs, ZERO seams across the center.'
      : '';

  return [
    `Render a strict 1:1 metric stylized cartographic ${spanM === 512 ? '2x2 mega-tile' : 'tile'} (${spanM}m x ${spanM}m at ${targetPx}x${targetPx}px = exact 0.25 m/px, orthographic ${isPlan ? '90-degree top-down plan' : '35.264-degree isometric'}).`,
    ...(megaTilePrecisionNote ? [megaTilePrecisionNote] : []),
    ...(extraStrictNote ? [extraStrictNote] : []),
    '- IMAGE #1 = STYLE & SCALE BENCHMARK (Bordeaux Ligne Claire micro-pixel craft at 0.25 m/px). Match its EXACT distant aerial scale, luminous sunlit palette, crisp 1px charcoal ink outlines, roof tile texture, paving, and sculpted miniature foliage craft. DO NOT copy IMAGE #1’s dense 18th-century Haussmannian window density onto other buildings!',
    '- IMAGE #2 = AUTHORITATIVE IGN + CADASTRE + OSM 3D LoD2 GEOMETRY & SCALE LOCK. Every building, roof, blind wall, road, path, water body, ocean coastline, beach, dune, parking lot, tree, boat, vehicle, cyclist, pedestrian, and beach parasol in IMAGE #2 is already rendered in exact 3D Lambert-93 coordinates at EXACT 0.25 m/px scale.',
    ...panoramaxRuleBlock,
    'STRICT RULES:',
    `1. ABSOLUTE 0.25 m/px SCALE LOCK & SENSE OF IMMENSITY ON VAST SURFACES: Every tile MUST match the exact miniature high-altitude engraving fineness of IMAGE #1. At exact 0.25 m/px (on this ${targetPx}px image covering ${spanM}m): a house is ONLY 35-55px wide, a mature Maritime Pine canopy is ONLY 20-34px wide, a car is 16px long, a person is 4x7px, a 2-lane road is 24px wide. CRITICAL FOR OCEAN, BEACH, DUNE, SALT MARSH, FOREST & SPARSE TILES: NEVER zoom in, NEVER draw chunky thick cartoon lines or oversized foreground trees, and NEVER invent buildings, piers, boardwalks, parking lots, or dirt tracks that are NOT in IMAGE #2!`,
    '2. MASTER-GRADE MICRO-TEXTURED FOLIAGE & SURFACES EVERYWHERE (ZERO SMOOTH PLASTIC BLOBS!): EVERY Maritime Pine crown (Pinus pinaster) and deciduous crown MUST be richly textured at 0.25 m/px with fine micro-scale needle tufts, clustered sunlit leaves, dappled micro-shadows, crisp 1px scalloped ink edges, and slender warm reddish pine trunks peeking out along forest tracks/edges. EVERY ground surface MUST carry fine Ligne Claire micro-grain and subtle stippling at uniform miniature scale across the entire tile.',
    '3. STRICT PURE WATER, OCEAN, BASSIN D’ARCACHON (HIGH TIDE) & HARBOR LOCK: Follow IMAGE #2 PIXEL-FOR-PIXEL — NEVER invent cliffs, dry mud canyons, desert dunes, raised sandy islands, dirt roads, lighthouses, or asphalt parking lots! Keep Atlantic bathymetry luminous and smooth with whisper-thin 1px scalloped white surf-foam lace ONLY along the real beach shoreline in IMAGE #2. On the Bassin d’Arcachon (at HIGH TIDE), keep the Bassin water 100% FLAT, calm, luminous turquoise-cerulean.',
    '4. STRICT LIDAR HD TREE & SALT-MARSH LOCK: Every single tree in IMAGE #2 comes strictly from IGN LiDAR HD canopy heights (MNS - MNT). NEVER invent new trees, bushes, dense woods, or oversized umbrella pines where IMAGE #2 shows calm water, flat treeless salt marsh, sandy beaches, meadows, dunes, or bare ground!',
    '5. STRICT GEOREFERENCED 3D LOCK FOR BOATS, VEHICLES, CYCLISTS, PEDESTRIANS & PARASOLS: Render ONLY the exact boats, vehicles, pedestrians, cyclists, and beach parasols visible in IMAGE #2 at their EXACT pixel coordinates, headings, silhouettes, and colors.',
    '6. REALISTIC, SOBER FACADE OPENINGS: Keep gable ends, party walls, garages, sheds, annexes, oyster cabins, warehouses, and commercial buildings CLEAN AND SOLID with ZERO invented windows. On single-story villas and houses, draw ONLY sparse, modest, realistically spaced windows matching IMAGE #2.',
    '7. ZERO GEOMETRIC DRIFT OR URBAN HALLUCINATION: Keep EVERY building footprint, street axis, roundabout, cul-de-sac, path, shoreline contour, sandy beach, tidal creek, harbor basin, pool, parking, and LiDAR tree cluster in its EXACT pixel position and EXACT size from IMAGE #2.',
    '8. BRIGHT SUNLIT HIGH-KEY COLORS — UNIFORM ACROSS ALL TILES: Match the exact global palette of IMAGE #1 on every tile: bright terracotta roofs (#EA783C), luminous cream sunlit plaster/limestone facades (#FAF0D6), warm sandstone sidewalks (#EFE6D5), clean light-grey asphalt (#889099), luminous sunlit Atlantic & high-tide Bassin turquoise-cerulean water (#489BB5 / #72C2CC), olive-sage flat coastal Prés Salés (#B5C787), pale golden Aquitaine beach sand (#F1E4C2), bright sunlit foliage, soft warm shadows.',
    '9. AUTHENTIC GIRONDE / LANDES TREES — ZERO ALPINE "SAPINS": Keep all conifers as miniature flat-topped Landes Maritime Pines (Pinus pinaster).',
    `10. ART DIRECTION: ${styleDirective}`,
    '11. Full-bleed edge-to-edge cartographic tile: ZERO text, ZERO labels, ZERO borders, ZERO white margins.',
  ].join('\n');
}

async function callGeminiTileInternal(params: {
  deps: BgRunnerDeps;
  baseJpegB64: string;
  spanM: 256 | 512;
  view: MapOrientation;
  daProfileId: string;
  model: string;
  customPromptDirective?: string | null;
  extraStrictNote?: string;
  usePanoramaxMaterials: boolean;
  panoramaxUrls: string[];
  tileIdForPano: string | null;
}): Promise<{ outputBuf: Buffer; outputMime: string; costUsd: number; panoramaxUsedCount: number }> {
  const { deps, spanM, view } = params;
  const ai = deps.getGeminiClient();
  if (!ai) {
    throw new Error('Clé API Gemini absente côté serveur (GEMINI_API_KEY).');
  }

  const targetSize: '1K' | '2K' = spanM === 512 ? '2K' : '1K';
  const targetPx = spanM === 512 ? 2048 : 1024;
  const selectedModel =
    spanM === 512
      ? 'gemini-nano-banana-2.1'
      : params.model === 'gemini-3.1-flash-lite-image'
        ? 'gemini-3.1-flash-lite-image'
        : 'gemini-nano-banana-2.1';

  const da = getDAProfileById(params.daProfileId || 'ligne-claire-gironde-master');
  const styleDirective = params.customPromptDirective?.trim() || da.stylePromptDirective;

  const parts: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> = [];
  const styleMaster = deps.getStyleMasterInline();
  if (styleMaster) parts.push({ inlineData: styleMaster });
  parts.push({ inlineData: { data: params.baseJpegB64, mimeType: 'image/jpeg' } });

  const panoramaxRefs =
    params.usePanoramaxMaterials !== false
      ? await deps.fetchPanoramaxRefImages(params.panoramaxUrls, params.tileIdForPano, 2)
      : [];
  for (const panoImg of panoramaxRefs) {
    parts.push({ inlineData: panoImg });
  }

  parts.push({
    text: buildStylizePrompt({
      spanM,
      targetPx,
      view,
      styleDirective,
      panoramaxCount: panoramaxRefs.length,
      extraStrictNote: params.extraStrictNote,
    }),
  });

  const config =
    selectedModel === 'gemini-nano-banana-2.1'
      ? { imageConfig: { aspectRatio: '1:1' as const, imageSize: targetSize } }
      : { imageConfig: { aspectRatio: '1:1' as const } };

  const startMs = Date.now();
  const TIMEOUT_MS = targetSize === '2K' ? 60_000 : 55_000;
  const response = await Promise.race([
    ai.models.generateContent({
      model: selectedModel,
      contents: { parts },
      config,
    }),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`Délai dépassé (${Math.round(TIMEOUT_MS / 1000)} s) sur ${selectedModel}.`)),
        TIMEOUT_MS,
      ),
    ),
  ]);

  let outputBase64: string | null = null;
  let outputMime = 'image/png';
  for (const part of response.candidates?.[0]?.content?.parts ?? []) {
    if (part.inlineData?.data) {
      outputBase64 = part.inlineData.data;
      outputMime = part.inlineData.mimeType ?? 'image/png';
      break;
    }
  }

  const logPath = path.join(deps.cacheRoot, 'stylize-events.jsonl');
  if (!outputBase64) {
    const finishReason = response.candidates?.[0]?.finishReason ?? 'NO_IMAGE';
    try {
      fs.appendFileSync(
        logPath,
        `${JSON.stringify({ at: new Date().toISOString(), ok: false, status: 502, tileId: params.tileIdForPano, view, model: selectedModel, durationMs: Date.now() - startMs, err: `BG ${finishReason}` })}\n`,
      );
    } catch {
      // Non-fatal
    }
    throw new Error(`Le modèle Gemini n’a retourné aucune image (${finishReason}).`);
  }

  try {
    fs.appendFileSync(
      logPath,
      `${JSON.stringify({ at: new Date().toISOString(), ok: true, status: 200, tileId: params.tileIdForPano, view, model: selectedModel, durationMs: Date.now() - startMs, source: 'bg-runner' })}\n`,
    );
  } catch {
    // Non-fatal
  }

  return {
    outputBuf: Buffer.from(outputBase64, 'base64'),
    outputMime,
    costUsd: targetSize === '2K' ? 0.0504 : 0.0336,
    panoramaxUsedCount: panoramaxRefs.length,
  };
}

export function createAutonomousBgRunner(deps: BgRunnerDeps) {
  let activeTickPromise: Promise<BgTickResult> | null = null;
  let serverLoopRunning = false;
  let serverLoopConsecutiveErrors = 0;

  const persistTileBuffer = async (params: {
    sectorId: string;
    centerE: number;
    centerN: number;
    view: MapOrientation;
    daProfileId: string;
    engine: PublishedTileMeta['engine'];
    buf: Buffer;
    mimeType: string;
    costUsd: number;
    label: string;
    overlapStepM: number;
    panoramaxUsedCount?: number;
    userId: number;
  }): Promise<PublishedTileMeta> => {
    const cE = Math.round(params.centerE);
    const cN = Math.round(params.centerN);
    const tileId = makeTileId(cE, cN);
    const safeKey = `${tileId}_${params.view}_base`.replace(/[^a-zA-Z0-9_-]/g, '');
    const sha256 = crypto.createHash('sha256').update(params.buf).digest('hex');
    const ext = params.mimeType.includes('png') ? 'png' : 'jpg';
    const filename = `${safeKey}_${sha256.slice(0, 10)}.${ext}`;

    fs.mkdirSync(deps.tilesDir, { recursive: true });
    fs.writeFileSync(path.join(deps.tilesDir, filename), params.buf);

    const wgs = lambert93ToWgs84(cE, cN);
    const now = new Date().toISOString();
    const meta: PublishedTileMeta = {
      key: safeKey,
      tileId,
      sectorId: params.sectorId || 'emprise-1-lege',
      centerE: cE,
      centerN: cN,
      centerLon: Number(wgs.lon.toFixed(6)),
      centerLat: Number(wgs.lat.toFixed(6)),
      projectedSpanM: TILE_PROJECTED_SPAN_M,
      overlapStepM: params.overlapStepM,
      panoramaxUsedCount:
        params.panoramaxUsedCount && params.panoramaxUsedCount > 0
          ? params.panoramaxUsedCount
          : undefined,
      view: params.view,
      variantId: 'base',
      daProfileId: params.daProfileId,
      engine: params.engine,
      resolutionPx: TILE_NATIVE_PX,
      sha256,
      costUsd: Number(params.costUsd.toFixed(4)),
      label: params.label,
      generatedAt: now,
      imageUrl: `/api/tiles/file/${filename}`,
    };

    await Promise.all([
      setActiveDaProfileId(params.daProfileId),
      upsertTileInDb({
        meta,
        filename,
        mimeType: params.mimeType,
        imageBase64: params.buf.toString('base64'),
        userId: params.userId,
      }),
    ]);

    deps.onTilePublished?.(meta, params.daProfileId);
    return meta;
  };

  const executeClaimedItem = async (filterUserId?: number): Promise<BgTickResult> => {
    const claimed = await claimNextPendingBgItem(filterUserId);
    if (!claimed) {
      return { processed: false };
    }

    const { job, item } = claimed;
    const targetView = item.view as MapOrientation;
    let payload: BgJobItemPayload;
    try {
      payload = JSON.parse(item.payloadJson) as BgJobItemPayload;
    } catch {
      const updated = await finishBgJobItem({
        itemId: item.id,
        jobId: job.id,
        status: 'failed',
        errorMessage: 'Payload bloc corrompu.',
      });
      return { processed: true, jobId: job.id, view: targetView, mode: item.mode, error: 'Payload corrompu', job: updated };
    }

    const quadrants = Array.isArray(payload.quadrants) ? payload.quadrants : [];
    if (quadrants.length === 0) {
      const updated = await finishBgJobItem({
        itemId: item.id,
        jobId: job.id,
        status: 'skipped',
        clearPayload: true,
      });
      return { processed: true, jobId: job.id, view: targetView, mode: item.mode, publishedCount: 0, costUsd: 0, job: updated };
    }

    try {
      const waterQuads = quadrants.filter((q) => q.isPureWater);
      const geminiQuads = quadrants.filter((q) => !q.isPureWater);
      let totalCost = 0;
      let publishedCount = 0;

      // 1. Publish pure open-water quadrants at $0 immediately
      for (const wq of waterQuads) {
        const buf = Buffer.from(wq.baseJpegB64, 'base64');
        await persistTileBuffer({
          sectorId: job.sectorId,
          centerE: wq.centerE,
          centerN: wq.centerN,
          view: targetView,
          daProfileId: job.daProfileId,
          engine: 'gemini-2k',
          buf,
          mimeType: 'image/jpeg',
          costUsd: 0,
          label: `Dalle ${wq.centerE} / ${wq.centerN} (pleine eau 0 $)`,
          overlapStepM: job.overlapStepM,
          userId: job.userId,
        });
        publishedCount++;
      }

      // 2. Single non-water quadrant -> economical 1K targeted call ($0.0336) with fidelity guard
      if (geminiQuads.length === 1) {
        const q = geminiQuads[0];
        const baseBuf = Buffer.from(q.baseJpegB64, 'base64');
        let best = await callGeminiTileInternal({
          deps,
          baseJpegB64: q.baseJpegB64,
          spanM: 256,
          view: targetView,
          daProfileId: job.daProfileId,
          model: job.model,
          customPromptDirective: job.customPromptDirective,
          usePanoramaxMaterials: job.usePanoramaxMaterials,
          panoramaxUrls: q.panoramaxUrls ?? [],
          tileIdForPano: q.tileId,
        });
        totalCost += best.costUsd;
        let report = await verifyGeminiTileFidelityBuffer(baseBuf, best.outputBuf);

        if (!report.ok) {
          try {
            const retry = await callGeminiTileInternal({
              deps,
              baseJpegB64: q.baseJpegB64,
              spanM: 256,
              view: targetView,
              daProfileId: job.daProfileId,
              model: job.model,
              customPromptDirective: job.customPromptDirective,
              extraStrictNote: `CRITICAL CORRECTION ON RETRY (${report.reason}): Maintain 100% PIXEL-FOR-PIXEL alignment of EVERY shoreline, building footprint, road, and LiDAR tree cluster with IMAGE #2 at exact 0.25 m/px — zero orientation flip, zero blur, zero hallucination!`,
              usePanoramaxMaterials: job.usePanoramaxMaterials,
              panoramaxUrls: q.panoramaxUrls ?? [],
              tileIdForPano: q.tileId,
            });
            totalCost += retry.costUsd;
            const retryRep = await verifyGeminiTileFidelityBuffer(baseBuf, retry.outputBuf);
            if (retryRep.ok || retryRep.structuralCorr > report.structuralCorr) {
              best = retry;
              report = retryRep;
            }
          } catch {
            // Keep first pass if retry fails
          }
        }

        await persistTileBuffer({
          sectorId: job.sectorId,
          centerE: q.centerE,
          centerN: q.centerN,
          view: targetView,
          daProfileId: job.daProfileId,
          engine: 'gemini-1k',
          buf: best.outputBuf,
          mimeType: best.outputMime,
          costUsd: totalCost,
          label: `Dalle ${q.centerE} / ${q.centerN}`,
          overlapStepM: job.overlapStepM,
          panoramaxUsedCount: best.panoramaxUsedCount,
          userId: job.userId,
        });
        publishedCount++;
      } else if (geminiQuads.length >= 2) {
        // 3. 2–4 non-water quadrants -> Native 2K Mega-Tile ($0.0504) + Sharp slicing + per-quadrant fidelity guard
        if (!payload.megaBaseJpegB64) {
          throw new Error('Base 2K Mega-Dalle manquante dans le bloc.');
        }

        const panoPool = Array.from(
          new Set(geminiQuads.flatMap((q) => q.panoramaxUrls ?? [])),
        ).slice(0, 6);
        const blockTileId = makeTileId(payload.blockCenterE, payload.blockCenterN);

        const sliceAndEval2K = async (extraStrictNote?: string) => {
          const res2k = await callGeminiTileInternal({
            deps,
            baseJpegB64: payload.megaBaseJpegB64!,
            spanM: 512,
            view: targetView,
            daProfileId: job.daProfileId,
            model: 'gemini-nano-banana-2.1',
            customPromptDirective: job.customPromptDirective,
            extraStrictNote,
            usePanoramaxMaterials: job.usePanoramaxMaterials,
            panoramaxUrls: panoPool,
            tileIdForPano: blockTileId,
          });
          const slices = new Map<
            string,
            { buf: Buffer; report: ServerTileFidelityReport }
          >();
          for (const q of geminiQuads) {
            const sliced = await sliceMega2kQuadrant(res2k.outputBuf, q.gridX, q.gridY);
            const baseBuf = Buffer.from(q.baseJpegB64, 'base64');
            const rep = await verifyGeminiTileFidelityBuffer(baseBuf, sliced.jpegBuf);
            slices.set(q.tileId, { buf: sliced.jpegBuf, report: rep });
          }
          return {
            costUsd: res2k.costUsd,
            panoramaxUsedCount: res2k.panoramaxUsedCount,
            slices,
          };
        };

        const pass1 = await sliceAndEval2K();
        totalCost += pass1.costUsd;
        const bestSlices = new Map(pass1.slices);
        let failedIds = geminiQuads
          .filter((q) => !(bestSlices.get(q.tileId)?.report.ok))
          .map((q) => q.tileId);

        // If >=2 quadrants drifted, one strict-lock 2K retry ($0.0504) is cheaper & more coherent than 2-4x 1K repairs
        if (failedIds.length >= 2) {
          try {
            const pass2 = await sliceAndEval2K(
              'CRITICAL CORRECTION ON 2K RETRY: Previous 2x2 mega-tile drifted from IMAGE #2! Maintain 100% PIXEL-FOR-PIXEL alignment of EVERY shoreline, building footprint, road, and LiDAR tree cluster across ALL FOUR quadrants at razor-sharp 0.25 m/px miniature Ligne Claire precision — zero blur, zero orientation flip, zero invented structures!',
            );
            totalCost += pass2.costUsd;
            for (const q of geminiQuads) {
              const prev = bestSlices.get(q.tileId);
              const next = pass2.slices.get(q.tileId);
              if (!next) continue;
              if (
                !prev ||
                (next.report.ok && !prev.report.ok) ||
                (next.report.ok === prev.report.ok &&
                  next.report.structuralCorr > prev.report.structuralCorr)
              ) {
                bestSlices.set(q.tileId, next);
              }
            }
          } catch {
            // Proceed to targeted 1K fallback for stubborn quadrants
          }
        }

        const perQuadBaseCost = totalCost / geminiQuads.length;
        for (const q of geminiQuads) {
          const slice = bestSlices.get(q.tileId);
          let finalBuf = slice?.buf;
          let finalMime = 'image/jpeg';
          let finalCost = perQuadBaseCost;
          let engine: PublishedTileMeta['engine'] = 'gemini-2k';

          if (!slice || !slice.report.ok) {
            try {
              const repair = await callGeminiTileInternal({
                deps,
                baseJpegB64: q.baseJpegB64,
                spanM: 256,
                view: targetView,
                daProfileId: job.daProfileId,
                model: job.model,
                customPromptDirective: job.customPromptDirective,
                extraStrictNote:
                  'CRITICAL TARGETED 1K REPAIR: Maintain 100% PIXEL-FOR-PIXEL alignment with IMAGE #2 at exact 0.25 m/px miniature Ligne Claire precision.',
                usePanoramaxMaterials: job.usePanoramaxMaterials,
                panoramaxUrls: q.panoramaxUrls ?? [],
                tileIdForPano: q.tileId,
              });
              finalBuf = repair.outputBuf;
              finalMime = repair.outputMime;
              finalCost += repair.costUsd;
              totalCost += repair.costUsd;
              engine = 'gemini-1k';
            } catch {
              // Keep best 2K slice if 1K repair fails
            }
          }

          if (!finalBuf) continue;
          await persistTileBuffer({
            sectorId: job.sectorId,
            centerE: q.centerE,
            centerN: q.centerN,
            view: targetView,
            daProfileId: job.daProfileId,
            engine,
            buf: finalBuf,
            mimeType: finalMime,
            costUsd: finalCost,
            label: `Dalle ${q.centerE} / ${q.centerN} (2×2)`,
            overlapStepM: job.overlapStepM,
            panoramaxUsedCount: pass1.panoramaxUsedCount,
            userId: job.userId,
          });
          publishedCount++;
        }
      }

      const updated = await finishBgJobItem({
        itemId: item.id,
        jobId: job.id,
        status: 'done',
        costUsd: Number(totalCost.toFixed(4)),
        publishedCount,
        errorMessage: null,
        clearPayload: true,
      });

      return {
        processed: true,
        jobId: job.id,
        view: targetView,
        mode: item.mode,
        publishedCount,
        costUsd: Number(totalCost.toFixed(4)),
        job: updated,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erreur traitement bloc en arrière-plan.';
      const lower = msg.toLowerCase();
      const isDailyQuota =
        lower.includes('quota journalier') ||
        lower.includes('per_day') ||
        lower.includes('requests per day');

      if (isDailyQuota) {
        await finishBgJobItem({
          itemId: item.id,
          jobId: job.id,
          status: 'pending',
          errorMessage: msg.slice(0, 240),
        });
        const paused = await updateBgJobStatus(job.id, 'paused', msg.slice(0, 260));
        return {
          processed: true,
          jobId: job.id,
          view: targetView,
          mode: item.mode,
          publishedCount: 0,
          costUsd: 0,
          error: msg,
          job: paused,
        };
      }

      // Automatic catch-up retry up to 5 attempts before marking failed
      const nextStatus: 'pending' | 'failed' = item.attempts < 5 ? 'pending' : 'failed';
      const updated = await finishBgJobItem({
        itemId: item.id,
        jobId: job.id,
        status: nextStatus,
        errorMessage: msg.slice(0, 240),
      });
      return {
        processed: true,
        jobId: job.id,
        view: targetView,
        mode: item.mode,
        publishedCount: 0,
        costUsd: 0,
        error: msg,
        job: updated,
      };
    }
  };

  /**
   * Serialized single-item execution shared safely by both the in-process server loop (Piste 1)
   * and external Colab Pro /api/bg-worker/tick calls (Piste 2).
   */
  const tickOnce = async (filterUserId?: number): Promise<BgTickResult> => {
    if (activeTickPromise) {
      // Wait for the in-flight item to finish so Colab ticks never spin tightly
      const inFlight = await activeTickPromise;
      return { ...inFlight, busy: true };
    }
    activeTickPromise = executeClaimedItem(filterUserId).finally(() => {
      activeTickPromise = null;
    });
    return activeTickPromise;
  };

  /**
   * Starts the autonomous in-process background worker loop on the Node.js server (Piste 1).
   * Runs cleanly until all active jobs complete or pause — no browser tab required!
   */
  const kickServerLoop = () => {
    if (serverLoopRunning) return;
    serverLoopRunning = true;
    void (async () => {
      try {
        while (true) {
          const res = await tickOnce();
          if (!res.processed) break;
          if (res.error) {
            serverLoopConsecutiveErrors++;
            const waitMs = Math.min(60_000, 12_000 * serverLoopConsecutiveErrors);
            await new Promise((r) => setTimeout(r, waitMs));
          } else {
            serverLoopConsecutiveErrors = 0;
            await new Promise((r) => setTimeout(r, 1500));
          }
        }
      } catch (err) {
        console.error('[BgRunner] Loop error:', err);
      } finally {
        serverLoopRunning = false;
      }
    })();
  };

  return {
    tickOnce,
    kickServerLoop,
    isServerLoopRunning: () => serverLoopRunning,
  };
}
