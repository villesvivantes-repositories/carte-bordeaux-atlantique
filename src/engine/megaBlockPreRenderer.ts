import {
  applyHomogeneousDAToCanvas,
  getRealIgnIsoRenderer,
  loadSameOriginImage,
} from './realIgnIsoRenderer';
import { fetchIgnTileBundle } from '../lib/api';
import {
  TILE_NATIVE_PX,
  TILE_PROJECTED_SPAN_M,
  type PlannedMegaBlock,
} from '../shared/lambert93';
import type { DAProfile, IgnTileBundle, MapOrientation } from '../shared/types';

export interface UploadedBgJobItem {
  orderIndex: number;
  blockKey: string;
  view: MapOrientation;
  mode: '2k' | '1k' | 'water-only';
  payload: {
    blockCenterE: number;
    blockCenterN: number;
    megaBaseJpegB64?: string;
    quadrants: Array<{
      tileId: string;
      centerE: number;
      centerN: number;
      gridX: 0 | 1;
      gridY: 0 | 1;
      slot: 'NO' | 'NE' | 'SO' | 'SE';
      baseJpegB64: string;
      isPureWater: boolean;
      panoramaxUrls: string[];
    }>;
  };
}

function isPureOpenWaterCanvas(
  canvas: HTMLCanvasElement,
  bundle: IgnTileBundle,
  treeCount: number,
): boolean {
  if (
    bundle.stats.buildingCount > 0 ||
    bundle.stats.roadCount > 0 ||
    bundle.stats.parkingCount > 0 ||
    bundle.stats.bdForetZoneCount > 0 ||
    bundle.stats.vegetationZoneCount > 0 ||
    treeCount > 0 ||
    bundle.stats.mntMaxM > 1.2
  ) {
    return false;
  }
  if (bundle.stats.waterSurfaceCount > 0) return true;
  const S = 32;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return false;
  ctx.drawImage(canvas, 0, 0, S, S);
  const data = ctx.getImageData(0, 0, S, S).data;
  let bluePx = 0;
  const N = S * S;
  for (let i = 0; i < N; i++) {
    const o = i * 4;
    if (data[o + 2] > 90 && data[o + 2] - data[o] > 20 && data[o + 2] >= data[o + 1] - 12) {
      bluePx++;
    }
  }
  return bluePx / N >= 0.78;
}

function stripDataUrlPrefix(dataUrl: string): string {
  const idx = dataUrl.indexOf(',');
  return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
}

/**
 * Fetches IGN bundles ONCE for a PlannedMegaBlock, renders its 3D IGN base canvases
 * for every pending viewPlan (with exact opposite-view 180° quadrant alignment),
 * and produces compact JPEG payloads ready for persistent server / Colab Pro execution.
 */
export async function preRenderMegaBlockForQueue(params: {
  blk: PlannedMegaBlock;
  startOrderIndex: number;
  daProfile: DAProfile;
  skipEmptyOpenWater: boolean;
  alreadyRenderedKeys?: Set<string>;
  cancelCheck?: () => boolean;
}): Promise<UploadedBgJobItem[]> {
  const { blk, daProfile, skipEmptyOpenWater, alreadyRenderedKeys, cancelCheck } = params;
  const pendingViewPlans = blk.viewPlans.filter(
    (vp) => !alreadyRenderedKeys?.has(`${blk.blockKey}__${vp.view}`),
  );
  if (pendingViewPlans.length === 0) return [];

  const needsFull2x2 = pendingViewPlans.some((vp) => vp.mode === '2k' || vp.activeQuadIds.length > 1);
  const requiredQuadIds = new Set<string>();
  if (needsFull2x2) {
    for (const q of blk.quadrants) requiredQuadIds.add(q.tileId);
  } else {
    for (const vp of pendingViewPlans) {
      for (const id of vp.activeQuadIds) requiredQuadIds.add(id);
    }
  }

  const loadedByTileId = new Map<
    string,
    {
      q: PlannedMegaBlock['quadrants'][number];
      bundleData: IgnTileBundle;
      orthoImg: HTMLImageElement;
    }
  >();

  for (const q of blk.quadrants) {
    if (!requiredQuadIds.has(q.tileId)) continue;
    if (cancelCheck?.()) return [];
    let loaded: { bundleData: IgnTileBundle; orthoImg: HTMLImageElement } | null = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (cancelCheck?.()) return [];
      try {
        const bundleData = await fetchIgnTileBundle(q.centerE, q.centerN);
        const orthoImg = await loadSameOriginImage(bundleData.orthoUrl);
        loaded = { bundleData, orthoImg };
        break;
      } catch (err) {
        if (attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, attempt * 4000));
      }
    }
    if (loaded) loadedByTileId.set(q.tileId, { q, ...loaded });
  }

  const renderer = getRealIgnIsoRenderer();
  const outItems: UploadedBgJobItem[] = [];
  let orderIndex = params.startOrderIndex;

  for (const vp of pendingViewPlans) {
    if (cancelCheck?.()) break;
    const targetView = vp.view;
    const activeIdSet = new Set(vp.activeQuadIds);
    const isOpposite = targetView !== blk.primaryView;

    const quadLayout = blk.quadrants
      .filter((q) => loadedByTileId.has(q.tileId))
      .map((q) => ({
        ...loadedByTileId.get(q.tileId)!,
        gx: (isOpposite ? 1 - q.gridX : q.gridX) as 0 | 1,
        gy: (isOpposite ? 1 - q.gridY : q.gridY) as 0 | 1,
      }));

    const renderedMap = new Map<string, HTMLCanvasElement>();
    const pureWaterIds = new Set<string>();

    for (const item of quadLayout) {
      const rendered = renderer.renderTile({
        bundle: item.bundleData,
        orthoImage: item.orthoImg,
        view: targetView,
        resolutionPx: TILE_NATIVE_PX,
        frustumSpanM: TILE_PROJECTED_SPAN_M,
        renderLayer: 'rebuilt-3d',
      });
      renderedMap.set(item.q.tileId, rendered.canvas);
      if (skipEmptyOpenWater && isPureOpenWaterCanvas(rendered.canvas, item.bundleData, rendered.treeCount)) {
        pureWaterIds.add(item.q.tileId);
      }
    }

    const activeItems = quadLayout.filter((item) => activeIdSet.has(item.q.tileId));
    if (activeItems.length === 0) continue;

    const nonWaterCount = activeItems.filter((i) => !pureWaterIds.has(i.q.tileId)).length;
    const effectiveMode: '2k' | '1k' | 'water-only' =
      nonWaterCount === 0 ? 'water-only' : nonWaterCount === 1 ? '1k' : '2k';

    let megaBaseJpegB64: string | undefined;
    if (effectiveMode === '2k') {
      const megaCanvas = document.createElement('canvas');
      megaCanvas.width = TILE_NATIVE_PX * 2;
      megaCanvas.height = TILE_NATIVE_PX * 2;
      const mctx = megaCanvas.getContext('2d');
      if (mctx) {
        for (const item of quadLayout) {
          const c = renderedMap.get(item.q.tileId);
          if (c) {
            mctx.drawImage(
              c,
              item.gx * TILE_NATIVE_PX,
              item.gy * TILE_NATIVE_PX,
              TILE_NATIVE_PX,
              TILE_NATIVE_PX,
            );
          }
        }
        megaBaseJpegB64 = stripDataUrlPrefix(megaCanvas.toDataURL('image/jpeg', 0.88));
      }
    }

    const quadrants = activeItems.map((item) => {
      const baseC = renderedMap.get(item.q.tileId)!;
      const isPureWater = pureWaterIds.has(item.q.tileId);
      const outCanvas = isPureWater
        ? applyHomogeneousDAToCanvas(baseC, daProfile, TILE_NATIVE_PX, true)
        : baseC;
      return {
        tileId: item.q.tileId,
        centerE: item.q.centerE,
        centerN: item.q.centerN,
        gridX: item.gx,
        gridY: item.gy,
        slot: item.q.slot,
        baseJpegB64: stripDataUrlPrefix(outCanvas.toDataURL('image/jpeg', isPureWater ? 0.93 : 0.86)),
        isPureWater,
        panoramaxUrls: item.bundleData.panoramaxPhotos.map((p) => p.thumbUrl).slice(0, 4),
      };
    });

    outItems.push({
      orderIndex: orderIndex++,
      blockKey: blk.blockKey,
      view: targetView,
      mode: effectiveMode,
      payload: {
        blockCenterE: blk.blockCenterE,
        blockCenterN: blk.blockCenterN,
        megaBaseJpegB64,
        quadrants,
      },
    });
  }

  return outItems;
}
