import { and, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import { db, withDbRetry } from './index.ts';
import { appSettings, mosaicCache, mosaicClusterFiles, tiles } from './schema.ts';
import type { MapOrientation, PublishedTileMeta, TileCatalogResponse, TileVariantId } from '../shared/types.ts';

export interface PersistTileRecordInput {
  meta: PublishedTileMeta;
  filename: string;
  mimeType: string;
  imageBase64: string;
  userId?: number;
}

export async function getActiveDaProfileId(): Promise<string> {
  try {
    const rows = await withDbRetry(
      () =>
        db
          .select({ value: appSettings.value })
          .from(appSettings)
          .where(eq(appSettings.key, 'active_da_profile_id'))
          .limit(1),
      'getActiveDaProfileId',
    );
    return rows[0]?.value || 'ligne-claire-gironde-master';
  } catch (error) {
    console.error('Failed to read active DA profile setting:', error);
    throw new Error('Failed to load catalog settings.', { cause: error });
  }
}

export async function setActiveDaProfileId(profileId: string): Promise<void> {
  try {
    await withDbRetry(
      () =>
        db
          .insert(appSettings)
          .values({
            key: 'active_da_profile_id',
            value: profileId,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: appSettings.key,
            set: {
              value: profileId,
              updatedAt: new Date(),
            },
          }),
      'setActiveDaProfileId',
    );
  } catch (error) {
    console.error('Failed to update active DA profile setting:', error);
    throw new Error('Failed to save profile settings.', { cause: error });
  }
}

export async function listCatalogFromDb(): Promise<TileCatalogResponse> {
  try {
    const [activeDaProfileId, rows] = await Promise.all([
      getActiveDaProfileId(),
      withDbRetry(
        () =>
          db
            .select({
          key: tiles.key,
          tileId: tiles.tileId,
          sectorId: tiles.sectorId,
          centerE: tiles.centerE,
          centerN: tiles.centerN,
          centerLon: tiles.centerLon,
          centerLat: tiles.centerLat,
          projectedSpanM: tiles.projectedSpanM,
          overlapStepM: tiles.overlapStepM,
          panoramaxUsedCount: tiles.panoramaxUsedCount,
          view: tiles.view,
          variantId: tiles.variantId,
          daProfileId: tiles.daProfileId,
          engine: tiles.engine,
          resolutionPx: tiles.resolutionPx,
          sha256: tiles.sha256,
          costUsd: tiles.costUsd,
          label: tiles.label,
          projectNotes: tiles.projectNotes,
          filename: tiles.filename,
          generatedAt: tiles.generatedAt,
        })
        .from(tiles)
        .where(eq(tiles.archived, false)),
        'listCatalogFromDb',
      ),
    ]);

    const tileMap: Record<string, PublishedTileMeta> = {};
    let totalCost = 0;
    let latestPublishedAt = new Date().toISOString();
    let hasPublishedAt = false;

    for (const r of rows) {
      totalCost += r.costUsd || 0;
      if (!hasPublishedAt || r.generatedAt > latestPublishedAt) {
        latestPublishedAt = r.generatedAt;
        hasPublishedAt = true;
      }
      tileMap[r.key] = {
        key: r.key,
        tileId: r.tileId,
        sectorId: r.sectorId,
        centerE: r.centerE,
        centerN: r.centerN,
        centerLon: r.centerLon,
        centerLat: r.centerLat,
        projectedSpanM: r.projectedSpanM,
        overlapStepM: r.overlapStepM ?? undefined,
        panoramaxUsedCount: r.panoramaxUsedCount ?? undefined,
        view: r.view as MapOrientation,
        variantId: r.variantId as TileVariantId,
        daProfileId: r.daProfileId,
        engine: r.engine as PublishedTileMeta['engine'],
        resolutionPx: r.resolutionPx,
        sha256: r.sha256,
        costUsd: r.costUsd,
        label: r.label ?? undefined,
        projectNotes: r.projectNotes ?? undefined,
        generatedAt: r.generatedAt,
        imageUrl: `/api/tiles/file/${r.filename}`,
      };
    }

    return {
      activeDaProfileId,
      publishedAt: latestPublishedAt,
      tileCount: rows.length,
      totalApiCostUsd: Number(totalCost.toFixed(4)),
      tiles: tileMap,
    };
  } catch (error) {
    console.error('Failed to list catalog from database:', error);
    throw new Error('Failed to load tile catalog.', { cause: error });
  }
}

export async function upsertTileInDb(input: PersistTileRecordInput): Promise<void> {
  const { meta, filename, mimeType, imageBase64, userId } = input;
  try {
    await withDbRetry(
      () =>
        db
          .insert(tiles)
          .values({
            key: meta.key,
            tileId: meta.tileId,
            sectorId: meta.sectorId,
            centerE: meta.centerE,
            centerN: meta.centerN,
            centerLon: meta.centerLon,
            centerLat: meta.centerLat,
            projectedSpanM: meta.projectedSpanM,
            overlapStepM: meta.overlapStepM ?? null,
            panoramaxUsedCount: meta.panoramaxUsedCount ?? null,
            view: meta.view,
            variantId: meta.variantId,
            daProfileId: meta.daProfileId,
            engine: meta.engine,
            resolutionPx: meta.resolutionPx,
            sha256: meta.sha256,
            costUsd: meta.costUsd ?? 0,
            label: meta.label ?? null,
            projectNotes: meta.projectNotes ?? null,
            filename,
            mimeType,
            imageBase64,
            archived: false,
            userId: userId ?? null,
            generatedAt: meta.generatedAt,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: tiles.key,
            set: {
              tileId: sql`excluded.tile_id`,
              sectorId: sql`excluded.sector_id`,
              centerE: sql`excluded.center_e`,
              centerN: sql`excluded.center_n`,
              centerLon: sql`excluded.center_lon`,
              centerLat: sql`excluded.center_lat`,
              projectedSpanM: sql`excluded.projected_span_m`,
              overlapStepM: sql`excluded.overlap_step_m`,
              panoramaxUsedCount: sql`excluded.panoramax_used_count`,
              view: sql`excluded.view`,
              variantId: sql`excluded.variant_id`,
              daProfileId: sql`excluded.da_profile_id`,
              engine: sql`excluded.engine`,
              resolutionPx: sql`excluded.resolution_px`,
              sha256: sql`excluded.sha256`,
              costUsd: sql`excluded.cost_usd`,
              label: sql`excluded.label`,
              projectNotes: sql`excluded.project_notes`,
              filename: sql`excluded.filename`,
              mimeType: sql`excluded.mime_type`,
              imageBase64: sql`excluded.image_base64`,
              archived: false,
              userId: sql`excluded.user_id`,
              generatedAt: sql`excluded.generated_at`,
              updatedAt: new Date(),
            },
          }),
      `upsertTileInDb(${meta.key})`,
    );
  } catch (error) {
    console.error('Failed to persist tile to database:', error);
    throw new Error('Failed to save tile.', { cause: error });
  }
}

export async function getTileImageByFilename(
  filename: string,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  try {
    const rows = await db
      .select({
        imageBase64: tiles.imageBase64,
        mimeType: tiles.mimeType,
      })
      .from(tiles)
      .where(eq(tiles.filename, filename))
      .limit(1);
    if (!rows[0]) return null;
    return {
      buffer: Buffer.from(rows[0].imageBase64, 'base64'),
      mimeType: rows[0].mimeType || 'image/jpeg',
    };
  } catch (error) {
    console.error('Failed to read tile image from database:', error);
    throw new Error('Failed to load tile image.', { cause: error });
  }
}

export async function getTileImageByKey(
  key: string,
): Promise<{ filename: string; buffer: Buffer; mimeType: string } | null> {
  try {
    const rows = await db
      .select({
        filename: tiles.filename,
        imageBase64: tiles.imageBase64,
        mimeType: tiles.mimeType,
      })
      .from(tiles)
      .where(eq(tiles.key, key))
      .limit(1);
    if (!rows[0]) return null;
    return {
      filename: rows[0].filename,
      buffer: Buffer.from(rows[0].imageBase64, 'base64'),
      mimeType: rows[0].mimeType || 'image/jpeg',
    };
  } catch (error) {
    console.error('Failed to read tile image by key from database:', error);
    throw new Error('Failed to load tile image.', { cause: error });
  }
}

const OPPOSITE_ISO_VIEW: Partial<Record<MapOrientation, MapOrientation>> = {
  SE: 'NO',
  NO: 'SE',
  NE: 'SO',
  SO: 'NE',
};

export async function findNearestCrossViewTileImage(params: {
  centerE: number;
  centerN: number;
  excludeView: MapOrientation;
  variantId?: TileVariantId;
  maxDistM?: number;
}): Promise<{
  view: MapOrientation;
  tileId: string;
  distM: number;
  mimeType: string;
  imageBase64: string;
} | null> {
  const { centerE, centerN, excludeView, variantId = 'base', maxDistM = 140 } = params;
  if (excludeView === 'PLAN') return null;

  try {
    // 1. Lightweight spatial metadata search (zero base64 transfer during filtering)
    const candidates = await withDbRetry(
      () =>
        db
          .select({
            key: tiles.key,
            tileId: tiles.tileId,
            view: tiles.view,
            centerE: tiles.centerE,
            centerN: tiles.centerN,
          })
          .from(tiles)
          .where(
            and(
              eq(tiles.archived, false),
              eq(tiles.variantId, variantId),
              ne(tiles.view, excludeView),
              ne(tiles.view, 'PLAN'),
              gte(tiles.centerE, Math.round(centerE - maxDistM)),
              lte(tiles.centerE, Math.round(centerE + maxDistM)),
              gte(tiles.centerN, Math.round(centerN - maxDistM)),
              lte(tiles.centerN, Math.round(centerN + maxDistM)),
            ),
          )
          .limit(24),
      'findNearestCrossViewTileCandidates',
    );

    if (candidates.length === 0) return null;

    const oppositeView = OPPOSITE_ISO_VIEW[excludeView];
    let best: (typeof candidates)[number] | null = null;
    let bestScore = Infinity;
    let bestDist = Infinity;

    for (const c of candidates) {
      const dist = Math.hypot(c.centerE - centerE, c.centerN - centerN);
      if (dist > maxDistM) continue;
      // Strongly prefer the exact 180-degree opposite tile (shares 100% identical footprint!), then nearest 90-degree view
      const score = c.view === oppositeView ? dist * 0.5 : dist;
      if (score < bestScore) {
        bestScore = score;
        bestDist = dist;
        best = c;
      }
    }

    if (!best) return null;

    // 2. Fetch imageBase64 for the single winning reference tile only
    const rows = await withDbRetry(
      () =>
        db
          .select({
            mimeType: tiles.mimeType,
            imageBase64: tiles.imageBase64,
          })
          .from(tiles)
          .where(eq(tiles.key, best.key))
          .limit(1),
      `findNearestCrossViewTileImage(${best.key})`,
    );

    if (!rows[0]?.imageBase64) return null;
    // Skip oversized raw images (> 1.4 MB base64) to keep Gemini request latency fast
    if (rows[0].imageBase64.length > 1_400_000) return null;

    return {
      view: best.view as MapOrientation,
      tileId: best.tileId,
      distM: Math.round(bestDist),
      mimeType: rows[0].mimeType || 'image/jpeg',
      imageBase64: rows[0].imageBase64,
    };
  } catch (error) {
    console.warn('[CrossViewRef] lookup skipped due to DB warning:', error);
    return null;
  }
}

export async function archiveTileKeysInDb(keys: string[]): Promise<number> {
  if (keys.length === 0) return 0;
  try {
    const updated = await db
      .update(tiles)
      .set({ archived: true, updatedAt: new Date() })
      .where(inArray(tiles.key, keys))
      .returning({ key: tiles.key });
    return updated.length;
  } catch (error) {
    console.error('Failed to archive duplicate tile keys:', error);
    throw new Error('Failed to archive duplicate tiles.', { cause: error });
  }
}

export async function clearAllTilesInDb(): Promise<void> {
  try {
    await db.delete(mosaicClusterFiles);
    await db.delete(mosaicCache);
    await db.delete(tiles);
  } catch (error) {
    console.error('Failed to clear catalog in database:', error);
    throw new Error('Failed to reset tile catalog.', { cause: error });
  }
}

export async function getMosaicManifestFromDb(fingerprint: string): Promise<string | null> {
  try {
    const rows = await db
      .select({ manifestJson: mosaicCache.manifestJson })
      .from(mosaicCache)
      .where(eq(mosaicCache.fingerprint, fingerprint))
      .limit(1);
    return rows[0]?.manifestJson ?? null;
  } catch (error) {
    console.error('Failed to read mosaic manifest from database:', error);
    throw new Error('Failed to load cached mosaic.', { cause: error });
  }
}

export async function getMosaicClusterFileFromDb(
  fingerprint: string,
  fileName: string,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  try {
    const rows = await db
      .select({
        imageBase64: mosaicClusterFiles.imageBase64,
        mimeType: mosaicClusterFiles.mimeType,
      })
      .from(mosaicClusterFiles)
      .where(
        and(
          eq(mosaicClusterFiles.fingerprint, fingerprint),
          eq(mosaicClusterFiles.fileName, fileName),
        ),
      )
      .limit(1);
    if (!rows[0]) return null;
    return {
      buffer: Buffer.from(rows[0].imageBase64, 'base64'),
      mimeType: rows[0].mimeType || 'image/jpeg',
    };
  } catch (error) {
    console.error('Failed to read mosaic cluster image from database:', error);
    throw new Error('Failed to load mosaic cluster.', { cause: error });
  }
}

export async function saveMosaicToDb(params: {
  fingerprint: string;
  view: string;
  manifestJson: string;
  files: Array<{ fileName: string; mimeType: string; imageBase64: string }>;
}): Promise<void> {
  try {
    await db
      .insert(mosaicCache)
      .values({
        fingerprint: params.fingerprint,
        view: params.view,
        manifestJson: params.manifestJson,
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: mosaicCache.fingerprint,
        set: {
          view: params.view,
          manifestJson: params.manifestJson,
          createdAt: new Date(),
        },
      });

    for (const f of params.files) {
      const id = `${params.fingerprint}/${f.fileName}`;
      await db
        .insert(mosaicClusterFiles)
        .values({
          id,
          fingerprint: params.fingerprint,
          fileName: f.fileName,
          mimeType: f.mimeType,
          imageBase64: f.imageBase64,
        })
        .onConflictDoUpdate({
          target: mosaicClusterFiles.id,
          set: {
            mimeType: f.mimeType,
            imageBase64: f.imageBase64,
          },
        });
    }
  } catch (error) {
    console.error('Failed to save mosaic cache to database:', error);
    throw new Error('Failed to persist mosaic cache.', { cause: error });
  }
}

export async function listAllMosaicsFromDb(): Promise<
  Array<{ fingerprint: string; view: string; manifestJson: string }>
> {
  try {
    return await db
      .select({
        fingerprint: mosaicCache.fingerprint,
        view: mosaicCache.view,
        manifestJson: mosaicCache.manifestJson,
      })
      .from(mosaicCache);
  } catch (error) {
    console.error('Failed to list cached mosaics:', error);
    throw new Error('Failed to list cached mosaics.', { cause: error });
  }
}

export async function listMosaicFilesForFingerprint(
  fingerprint: string,
): Promise<Array<{ fileName: string; mimeType: string; imageBase64: string }>> {
  try {
    return await db
      .select({
        fileName: mosaicClusterFiles.fileName,
        mimeType: mosaicClusterFiles.mimeType,
        imageBase64: mosaicClusterFiles.imageBase64,
      })
      .from(mosaicClusterFiles)
      .where(eq(mosaicClusterFiles.fingerprint, fingerprint));
  } catch (error) {
    console.error('Failed to list mosaic cluster files:', error);
    throw new Error('Failed to list mosaic cluster files.', { cause: error });
  }
}
