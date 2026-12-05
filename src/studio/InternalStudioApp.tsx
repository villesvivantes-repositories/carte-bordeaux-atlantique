import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  Camera,
  CheckCircle2,
  Cloud,
  Coins,
  Download,
  ExternalLink,
  FolderSync,
  Grid2x2,
  Layers,
  LogOut,
  Moon,
  Palette,
  RefreshCw,
  Ruler,
  Server,
  Sparkles,
  SplitSquareHorizontal,
  Square,
  Sun,
  Trash2,
  Upload,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  applyHomogeneousDAToCanvas,
  getRealIgnIsoRenderer,
  loadSameOriginImage,
} from '../engine/realIgnIsoRenderer';
import {
  auditMosaicVisualAnomalies,
  verifyGeminiTileFidelity,
  type TileFidelityReport,
} from '../engine/tileFidelityGuard';
import { buildSeamlessBlendedMosaic } from '../engine/mosaicSeamBlender';
import {
  STYLE_MASTER_URL,
  controlBgJobApi,
  createBgJobApi,
  downloadPortableArchive,
  fetchIgnTileBundle,
  fetchPanoramaxAvailability,
  fetchTileCatalog,
  importPortableArchive,
  pruneDuplicateTiles,
  publishTilesToCatalog,
  resetPublishedCatalog,
  runGeminiTileStylize,
  uploadBgJobItemsApi,
  type PublishTilePayload,
} from '../lib/api';
import { preRenderMegaBlockForQueue } from '../engine/megaBlockPreRenderer';
import { useAuth } from '../lib/AuthContext';
import {
  isLocalFolderSupported,
  pickLocalBackupFolder,
  syncCatalogToLocalFolder,
  writePortableCatalogToLocalFolder,
} from '../lib/localFolderSync';
import {
  DRIVE_ROOT_FOLDER_NAME,
  ensureDriveWorkspaceFolders,
  fetchSavedTilesFromGoogleDrive,
  onDriveSyncStatusChange,
  syncAllCatalogToGoogleDrive,
} from '../lib/googleDriveSync';
import {
  startTaskKeepAlive,
  updateActiveTaskTitle,
  workerSleep,
} from '../lib/taskKeepAlive';
import {
  clearBatchCheckpoint,
  loadBatchCheckpoint,
  saveBatchCheckpoint,
  touchBatchCheckpoint,
  type ActiveBatchCheckpoint,
} from '../lib/batchCheckpoint';
import { DA_PROFILES, getDAProfileById } from '../shared/daProfiles';
import {
  METERS_PER_PIXEL,
  SECTOR_PRESETS,
  TILE_NATIVE_PX,
  TILE_OVERLAP_STEP_M,
  TILE_PROJECTED_SPAN_M,
  getCameraDirection,
  getSeamless2x2Centers,
  isTileFootprintCovered,
  makeTileId,
  planOptimalMegaBlocksForTargets,
  projectFootprintToTargetView,
  projectLambertToScreenM,
  selectUnifiedCoverageTiles,
  type MegaBlockViewPlan,
  type PlannedMegaBlock,
} from '../shared/lambert93';
import type {
  DAProfile,
  ForestSpeciesClass,
  IgnTileBundle,
  MapOrientation,
  TileCatalogResponse,
} from '../shared/types';
import { LambertGridSelector, type SelectedTileItem } from './LambertGridSelector';
import { AssembledMosaicViewer, type AssembledTileEntry } from './AssembledMosaicViewer';
import { BackgroundQueuePanel } from './BackgroundQueuePanel';

interface InternalStudioAppProps {
  onBackToPublicViewer: () => void;
  onOpenLidarLab?: (centerE?: number, centerN?: number) => void;
  darkMode: boolean;
  onToggleDarkMode: () => void;
}

type StudioTab = 'tile' | 'da' | 'grid2x2' | 'budget';
type StageViewMode = 'ortho' | 'rebuilt' | 'masks' | 'curtain' | 'stylized';

const ALL_VIEWS: MapOrientation[] = ['SE', 'NE', 'SO', 'NO', 'PLAN'];

// Pure reusable interior-hole detector in screen-space meters (handles mixed 208 m + 256 m lattices)
function detectInteriorHolesForTiles(
  tiles: Array<{ centerE: number; centerN: number; overlapStepM?: number }>,
  view: MapOrientation,
  stepM: number,
): Array<{ col: number; row: number; centerE: number; centerN: number; tileId: string }> {
  if (tiles.length < 4) return [];
  const anchor = tiles.find((c) => c.overlapStepM === TILE_OVERLAP_STEP_M) ?? tiles[0];
  const allProjected = tiles.map((c) =>
    projectLambertToScreenM(c.centerE - anchor.centerE, c.centerN - anchor.centerN, view),
  );

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of allProjected) {
    if (p.sx - 128 < minX) minX = p.sx - 128;
    if (p.sx + 128 > maxX) maxX = p.sx + 128;
    if (p.syDown - 128 < minY) minY = p.syDown - 128;
    if (p.syDown + 128 > maxY) maxY = p.syDown + 128;
  }

  const isCovered = (x: number, y: number, halfSpan = 130): boolean => {
    for (let i = 0; i < allProjected.length; i++) {
      const p = allProjected[i];
      if (Math.abs(x - p.sx) <= halfSpan && Math.abs(y - p.syDown) <= halfSpan) {
        return true;
      }
    }
    return false;
  };

  const sampleStep = 8;
  const uncoveredPts: Array<{ x: number; y: number }> = [];
  for (let y = minY + 24; y <= maxY - 24; y += sampleStep) {
    for (let x = minX + 24; x <= maxX - 24; x += sampleStep) {
      if (isCovered(x, y, 130)) continue;
      const hBridge = isCovered(x - 80, y, 128) && isCovered(x + 80, y, 128);
      const vBridge = isCovered(x, y - 80, 128) && isCovered(x, y + 80, 128);
      if (hBridge || vBridge) {
        uncoveredPts.push({ x, y });
      }
    }
  }
  if (uncoveredPts.length === 0) return [];

  const remaining = new Uint8Array(uncoveredPts.length);
  remaining.fill(1);
  const { screenRightEN, screenUpEN } = getCameraDirection(view);
  const holes: Array<{ col: number; row: number; centerE: number; centerN: number; tileId: string }> =
    [];

  const maxHoles = 40;
  while (holes.length < maxHoles) {
    let firstIdx = -1;
    for (let i = 0; i < uncoveredPts.length; i++) {
      if (remaining[i]) {
        firstIdx = i;
        break;
      }
    }
    if (firstIdx < 0) break;

    const seed = uncoveredPts[firstIdx];
    let minPx = seed.x;
    let maxPx = seed.x;
    let minPy = seed.y;
    let maxPy = seed.y;
    for (let i = 0; i < uncoveredPts.length; i++) {
      if (!remaining[i]) continue;
      const pt = uncoveredPts[i];
      if (
        pt.x >= seed.x - 16 &&
        pt.x <= seed.x + 216 &&
        pt.y >= seed.y - 16 &&
        pt.y <= seed.y + 216
      ) {
        if (pt.x < minPx) minPx = pt.x;
        if (pt.x > maxPx) maxPx = pt.x;
        if (pt.y < minPy) minPy = pt.y;
        if (pt.y > maxPy) maxPy = pt.y;
      }
    }
    const cx = (minPx + maxPx) * 0.5;
    const cy = (minPy + maxPy) * 0.5;

    let coveredNow = 0;
    for (let i = 0; i < uncoveredPts.length; i++) {
      if (!remaining[i]) continue;
      const pt = uncoveredPts[i];
      if (Math.abs(pt.x - cx) <= 116 && Math.abs(pt.y - cy) <= 116) {
        remaining[i] = 0;
        coveredNow++;
      }
    }
    if (coveredNow === 0) {
      remaining[firstIdx] = 0;
      continue;
    }

    const syUp = -cy;
    const centerE = Math.round(anchor.centerE + cx * screenRightEN[0] + syUp * screenUpEN[0]);
    const centerN = Math.round(anchor.centerN + cx * screenRightEN[1] + syUp * screenUpEN[1]);
    holes.push({
      col: Math.round(cx / stepM),
      row: Math.round(cy / stepM),
      centerE,
      centerN,
      tileId: makeTileId(centerE, centerN),
    });
  }

  return holes;
}

function makeViewTileKey(v: MapOrientation, tileId: string): string {
  return `${v}:${tileId}`;
}

function parseViewTileKey(
  rawKey: string,
  fallbackView: MapOrientation,
): { tileView: MapOrientation; tileId: string } {
  const idx = rawKey.indexOf(':');
  if (idx > 0) {
    const maybeView = rawKey.slice(0, idx) as MapOrientation;
    if (ALL_VIEWS.includes(maybeView)) {
      return { tileView: maybeView, tileId: rawKey.slice(idx + 1) };
    }
  }
  return { tileView: fallbackView, tileId: rawKey };
}

function isPureOpenWaterRender(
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
  // Offshore Atlantic Ocean often has waterSurfaceCount === 0 in IGN BD TOPO; verify rendered pixels are blue water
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
    const r = data[o];
    const g = data[o + 1];
    const b = data[o + 2];
    if (b > 90 && b - r > 20 && b >= g - 12) bluePx++;
  }
  return bluePx / N >= 0.78;
}

export function InternalStudioApp({
  onBackToPublicViewer,
  onOpenLidarLab,
  darkMode,
  onToggleDarkMode,
}: InternalStudioAppProps) {
  const {
    user,
    loading: authLoading,
    authError,
    driveConnected,
    driveAutoSync,
    driveAutoSyncWanted,
    driveTokenExpired,
    signInWithGoogle,
    connectGoogleDrive,
    toggleDriveAutoSync,
    signOutUser,
  } = useAuth();
  const [exportingArchive, setExportingArchive] = useState(false);
  const [importingArchive, setImportingArchive] = useState(false);
  const [linkedMacFolder, setLinkedMacFolder] = useState<string | null>(null);
  const [syncingMacFolder, setSyncingMacFolder] = useState(false);
  const [driveModalOpen, setDriveModalOpen] = useState(false);
  const [drivePendingConfirm, setDrivePendingConfirm] = useState<
    null | 'enable_auto' | 'sync_all' | 'sync_and_auto' | 'restore'
  >(null);
  const [driveBusyLabel, setDriveBusyLabel] = useState<string | null>(null);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [driveFolderUrl, setDriveFolderUrl] = useState<string | null>(null);
  const [driveSyncedCount, setDriveSyncedCount] = useState(0);
  const [runningMegaTile, setRunningMegaTile] = useState(false);
  const [skipEmptyOpenWater, setSkipEmptyOpenWater] = useState(true);
  const [pendingResumeCheckpoint, setPendingResumeCheckpoint] =
    useState<ActiveBatchCheckpoint | null>(null);
  const [resumeCountdownSec, setResumeCountdownSec] = useState(0);
  const [autoTriggerResumeNonce, setAutoTriggerResumeNonce] = useState(0);
  const resumeCheckedRef = useRef(false);
  const archiveInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return onDriveSyncStatusChange((status) => {
      setDriveSyncedCount(status.syncedCount);
      if (status.folderUrl) setDriveFolderUrl(status.folderUrl);
      if (status.lastError) {
        setDriveError(status.lastError);
      } else if (status.connected) {
        setDriveError(null);
      }
    });
  }, []);

  const [activeTab, setActiveTab] = useState<StudioTab>('tile');
  const [sectorId, setSectorId] = useState(SECTOR_PRESETS[0].id);
  const sector = useMemo(
    () => SECTOR_PRESETS.find((s) => s.id === sectorId) ?? SECTOR_PRESETS[0],
    [sectorId],
  );

  // Active 256m Lambert-93 tile center (defaults to Bourg de Lège-Cap-Ferret Mairie)
  const [selectedE, setSelectedE] = useState(SECTOR_PRESETS[0].witnessTiles[0].centerE);
  const [selectedN, setSelectedN] = useState(SECTOR_PRESETS[0].witnessTiles[0].centerN);
  const [selectedLabel, setSelectedLabel] = useState(SECTOR_PRESETS[0].witnessTiles[0].label);

  // Active orientation & pipeline stage view (defaults directly to crisp stylized Ligne Claire / Gemini Master view)
  const [view, setView] = useState<MapOrientation>('SE');
  const [stageMode, setStageMode] = useState<StageViewMode>('stylized');
  const [zoomMode, setZoomMode] = useState<'fit' | '100' | '200'>('fit');
  const [curtainRatio, setCurtainRatio] = useState(0.5);
  const curtainRef = useRef<HTMLDivElement | null>(null);
  const draggingCurtainRef = useRef(false);

  // Live IGN tile bundle & rendered stage outputs
  const [bundle, setBundle] = useState<IgnTileBundle | null>(null);
  const [loadingTile, setLoadingTile] = useState(true);
  const [tileError, setTileError] = useState<string | null>(null);

  const [rebuiltCanvas, setRebuiltCanvas] = useState<HTMLCanvasElement | null>(null);
  const [rebuiltUrl, setRebuiltUrl] = useState<string | null>(null);
  const [masksUrl, setMasksUrl] = useState<string | null>(null);
  const [orthoTruthUrl, setOrthoTruthUrl] = useState<string | null>(null);
  const [previewStyledUrl, setPreviewStyledUrl] = useState<string | null>(null);
  const [rebuiltMetrics, setRebuiltMetrics] = useState<{
    treeCount: number;
    speciesCounts: Record<ForestSpeciesClass, number>;
    carCount: number;
  } | null>(null);

  // Catalog & DA state
  const [catalog, setCatalog] = useState<TileCatalogResponse | null>(null);
  const [daProfile, setDaProfile] = useState<DAProfile>(DA_PROFILES[0]);
  const [customStylePrompt, setCustomStylePrompt] = useState(DA_PROFILES[0].stylePromptDirective);
  const [geminiModel, setGeminiModel] = useState<
    'gemini-nano-banana-2.1' | 'gemini-3.1-flash-lite-image'
  >('gemini-nano-banana-2.1');
  const [geminiSize, setGeminiSize] = useState<'1K' | '2K'>('1K');

  // Gemini generation states
  const [stylizing, setStylizing] = useState(false);
  const [stylizeElapsedSec, setStylizeElapsedSec] = useState(0);
  const [stylizeStatus, setStylizeStatus] = useState<string | null>(null);
  const [stylizeError, setStylizeError] = useState<string | null>(null);
  const [projectPrompt, setProjectPrompt] = useState(
    SECTOR_PRESETS[0].witnessTiles[0].defaultProjectPrompt,
  );
  const [projectCurtainRatio, setProjectCurtainRatio] = useState(0.5);
  const [generatingProject, setGeneratingProject] = useState(false);

  // Multi-tile zone selection, Level 2 overlap lattice (48 m overlap / 208 m step), Panoramax lever & batch queue
  const [overlapEnabled, setOverlapEnabled] = useState(true);
  const [usePanoramaxMaterials, setUsePanoramaxMaterials] = useState(true);
  const activeStepM = overlapEnabled ? TILE_OVERLAP_STEP_M : TILE_PROJECTED_SPAN_M;
  const [selectedZoneTiles, setSelectedZoneTiles] = useState<SelectedTileItem[]>([]);
  const [zoneDims, setZoneDims] = useState<{ cols: number; rows: number }>({ cols: 0, rows: 0 });
  const [batchOverwriteExisting, setBatchOverwriteExisting] = useState(false);
  const [zoneGenerateAll4Iso, setZoneGenerateAll4Iso] = useState(false);
  const [zoneUseMegaTile2x2, setZoneUseMegaTile2x2] = useState(true);
  const [pruningDuplicates, setPruningDuplicates] = useState(false);
  const [bgQueueRefreshNonce, setBgQueueRefreshNonce] = useState(0);
  const [queueingBg, setQueueingBg] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    kind: 'publish3d' | 'gemini' | 'panoramax' | 'holes' | 'repair' | 'view_clone' | 'full_pipeline';
    done: number;
    total: number;
    currentLabel: string;
    phase?: string;
  } | null>(null);
  const [cloneBatchLimit, setCloneBatchLimit] = useState<number>(0);
  const batchCancelRef = useRef(false);
  const [auditProgress, setAuditProgress] = useState<{ done: number; total: number } | null>(null);
  const [flaggedAnomalies, setFlaggedAnomalies] = useState<
    Array<{
      view: MapOrientation;
      tileId: string;
      centerE: number;
      centerN: number;
      slot: string;
      overlapStepM?: number;
      reason: string;
    }>
  >([]);
  const [pickRepairMode, setPickRepairMode] = useState(false);
  // Composite view-scoped keys `${view}:${tileId}` so switching orientations never leaks red boxes onto another view
  const [repairSelectedIds, setRepairSelectedIds] = useState<Set<string>>(() => new Set());
  const mosaicLoadSeqRef = useRef(0);
  const [repairPreset, setRepairPreset] = useState<
    'strict' | 'bassin_estran' | 'scale_trees' | 'water_port' | 'buildings_ground'
  >('strict');
  const [repairScope, setRepairScope] = useState<'active' | 'all_iso'>('all_iso');
  const [directTargetTileInput, setDirectTargetTileInput] = useState('');
  const [focusTileRequest, setFocusTileRequest] = useState<{
    tileId: string;
    nonce: number;
  } | null>(null);

  // Seamless 2x2 / Selected Multi-Tile Zone OR All Published Catalog Assembled Mosaic
  const [mosaicSource, setMosaicSource] = useState<'zone' | 'published'>('published');
  const [publishedLatticeFilter, setPublishedLatticeFilter] = useState<'unified' | 'overlap208' | 'legacy256'>('unified');
  const [panoramaxAvail, setPanoramaxAvail] = useState<Record<string, number>>({});
  const [panoramaxOnlyWithPhotos, setPanoramaxOnlyWithPhotos] = useState(true);
  const [grid2x2Loading, setGrid2x2Loading] = useState(false);
  const [grid2x2Error, setGrid2x2Error] = useState<string | null>(null);
  const [grid2x2ShowSeams, setGrid2x2ShowSeams] = useState(false);
  const [grid2x2Cells, setGrid2x2Cells] = useState<
    Array<{
      slot: string;
      centerE: number;
      centerN: number;
      tileId: string;
      rebuiltUrl: string;
      styledUrl: string;
      buildingCount: number;
      treeCount: number;
      isGemini: boolean;
      overlapStepM?: number;
      panoramaxUsedCount?: number;
    }>
  >([]);
  const [grid2x2CellsView, setGrid2x2CellsView] = useState<MapOrientation>('SE');
  const [gridStylizingSlot, setGridStylizingSlot] = useState<string | null>(null);

  // Publishing & Budget Simulator
  const [publishing, setPublishing] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);
  const [simKm2, setSimKm2] = useState(78.7);
  const [simIncludePlan, setSimIncludePlan] = useState(true);
  const [simIncludeOverlap, setSimIncludeOverlap] = useState(true);

  useEffect(() => {
    fetchTileCatalog()
      .then((cat) => {
        setCatalog(cat);
        const p = getDAProfileById(cat.activeDaProfileId);
        setDaProfile(p);
        setCustomStylePrompt(p.stylePromptDirective);
      })
      .catch(() => {});
  }, []);

  // Keep server, Wake Lock, and Web Worker event loop active whenever ANY task is running
  const isAnyTaskActive = Boolean(
    batchProgress ||
      stylizing ||
      generatingProject ||
      auditProgress ||
      pruningDuplicates ||
      publishing ||
      gridStylizingSlot ||
      runningMegaTile ||
      driveBusyLabel ||
      syncingMacFolder ||
      exportingArchive ||
      importingArchive,
  );

  useEffect(() => {
    if (!isAnyTaskActive) return;
    const stop = startTaskKeepAlive('Tâche active');
    return () => stop();
  }, [isAnyTaskActive]);

  useEffect(() => {
    if (!isAnyTaskActive) {
      updateActiveTaskTitle(null);
      return;
    }
    if (batchProgress) {
      updateActiveTaskTitle(`${batchProgress.done}/${batchProgress.total}`);
    } else if (driveBusyLabel) {
      updateActiveTaskTitle('Synchro Drive');
    } else if (stylizing) {
      updateActiveTaskTitle('Style Master');
    } else {
      updateActiveTaskTitle('Tâche en cours');
    }
  }, [isAnyTaskActive, batchProgress, driveBusyLabel, stylizing]);

  // Detect interrupted zone batch after an app pause/reload and offer 5s automatic resume
  useEffect(() => {
    if (!catalog || !user || resumeCheckedRef.current) return;
    resumeCheckedRef.current = true;
    const cp = loadBatchCheckpoint();
    if (!cp) return;
    setSelectedZoneTiles(cp.selectedZoneTiles);
    setZoneDims(cp.zoneDims);
    setView(cp.view);
    setZoneGenerateAll4Iso(cp.zoneGenerateAll4Iso);
    setZoneUseMegaTile2x2(cp.zoneUseMegaTile2x2);
    setOverlapEnabled(cp.overlapEnabled);
    setBatchOverwriteExisting(cp.batchOverwriteExisting);
    setPendingResumeCheckpoint(cp);
    setResumeCountdownSec(5);
  }, [catalog, user]);

  useEffect(() => {
    if (!pendingResumeCheckpoint) return;
    if (resumeCountdownSec <= 0) {
      setPendingResumeCheckpoint(null);
      setAutoTriggerResumeNonce((n) => n + 1);
      return;
    }
    const timer = window.setTimeout(() => {
      setResumeCountdownSec((s) => Math.max(0, s - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [pendingResumeCheckpoint, resumeCountdownSec]);

  // Fetch complete real IGN + Cadastre + BD Forêt v2 + Panoramax bundle when tile changes
  useEffect(() => {
    let cancelled = false;
    setLoadingTile(true);
    setTileError(null);

    fetchIgnTileBundle(selectedE, selectedN)
      .then((b) => {
        if (cancelled) return;
        setBundle(b);
        setLoadingTile(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setTileError(err instanceof Error ? err.message : 'Erreur chargement données IGN.');
        setLoadingTile(false);
      });

    return () => {
      cancelled = true;
    };
  }, [selectedE, selectedN]);

  // Render full 3D LoD2 Reconstructed Scene + Semantic Masks + Ortho Truth whenever bundle/view changes
  useEffect(() => {
    if (!bundle) return;
    let cancelled = false;

    loadSameOriginImage(bundle.orthoUrl)
      .then((orthoImg) => {
        if (cancelled) return;
        const renderer = getRealIgnIsoRenderer();

        const rebuiltOut = renderer.renderTile({
          bundle,
          orthoImage: orthoImg,
          view,
          resolutionPx: TILE_NATIVE_PX,
          frustumSpanM: TILE_PROJECTED_SPAN_M,
          renderLayer: 'rebuilt-3d',
        });
        setRebuiltCanvas(rebuiltOut.canvas);
        setRebuiltUrl(rebuiltOut.canvas.toDataURL('image/jpeg', 0.94));
        setRebuiltMetrics({
          treeCount: rebuiltOut.treeCount,
          speciesCounts: rebuiltOut.speciesCounts,
          carCount: rebuiltOut.carCount,
        });

        const maskOut = renderer.renderTile({
          bundle,
          orthoImage: orthoImg,
          view,
          resolutionPx: 512,
          frustumSpanM: TILE_PROJECTED_SPAN_M,
          renderLayer: 'semantic-mask',
        });
        setMasksUrl(maskOut.canvas.toDataURL('image/png'));

        const orthoOut = renderer.renderTile({
          bundle,
          orthoImage: orthoImg,
          view,
          resolutionPx: 768,
          frustumSpanM: TILE_PROJECTED_SPAN_M,
          renderLayer: 'ortho-truth',
        });
        setOrthoTruthUrl(orthoOut.canvas.toDataURL('image/jpeg', 0.9));
      })
      .catch((err) => {
        if (cancelled) return;
        setTileError(err instanceof Error ? err.message : 'Erreur reconstruction 3D.');
      });

    return () => {
      cancelled = true;
    };
  }, [bundle, view]);

  const currentTileId = makeTileId(selectedE, selectedN);
  const persistedBaseTile = catalog?.tiles[`${currentTileId}_${view}_base`] ?? null;
  const persistedProjectTile = catalog?.tiles[`${currentTileId}_${view}_projet`] ?? null;
  const hasGeminiForCurrent =
    persistedBaseTile !== null && persistedBaseTile.engine !== 'ign-3d-rebuilt';

  // Apply homogeneous DA grading to persisted Gemini render OR clean Ligne Claire preview of rebuilt 3D scene
  useEffect(() => {
    let cancelled = false;

    if (hasGeminiForCurrent && persistedBaseTile) {
      loadSameOriginImage(persistedBaseTile.imageUrl)
        .then((img) => {
          if (cancelled) return;
          const graded = applyHomogeneousDAToCanvas(img, daProfile, TILE_NATIVE_PX, false);
          setPreviewStyledUrl(graded.toDataURL('image/jpeg', 0.94));
        })
        .catch(() => {
          if (!cancelled) setPreviewStyledUrl(persistedBaseTile.imageUrl);
        });
    } else if (rebuiltCanvas) {
      const graded = applyHomogeneousDAToCanvas(rebuiltCanvas, daProfile, TILE_NATIVE_PX, true);
      setPreviewStyledUrl(graded.toDataURL('image/jpeg', 0.94));
    }

    return () => {
      cancelled = true;
    };
  }, [
    hasGeminiForCurrent,
    persistedBaseTile,
    rebuiltCanvas,
    daProfile.id,
    daProfile.pixelSize,
    daProfile.outlineStrength,
    daProfile.saturation,
    daProfile.warmth,
    daProfile.sunContrast,
    daProfile.paletteSteps,
  ]);

  const handleSelectSector = (newSectorId: string) => {
    const next = SECTOR_PRESETS.find((s) => s.id === newSectorId);
    if (!next) return;
    setSectorId(next.id);
    const first = next.witnessTiles[0];
    setSelectedE(first.centerE);
    setSelectedN(first.centerN);
    setSelectedLabel(first.label);
    setProjectPrompt(first.defaultProjectPrompt);
    setSimKm2(next.areaKm2);
    setSelectedZoneTiles([]);
    setZoneDims({ cols: 0, rows: 0 });
  };

  const handleSelectZoneTiles = (tiles: SelectedTileItem[], cols: number, rows: number) => {
    setSelectedZoneTiles(tiles);
    setZoneDims({ cols, rows });
    if (tiles.length > 1) {
      setMosaicSource('zone');
    }
  };

  const handleSelectTile = (centerE: number, centerN: number, label?: string) => {
    setSelectedE(centerE);
    setSelectedN(centerN);
    setSelectedLabel(label || `Dalle E ${Math.round(centerE)} / N ${Math.round(centerN)}`);
    const matchingWitness = sector.witnessTiles.find(
      (w) => Math.abs(w.centerE - centerE) < 128 && Math.abs(w.centerN - centerN) < 128,
    );
    if (matchingWitness) setProjectPrompt(matchingWitness.defaultProjectPrompt);
    setStylizeError(null);
    setStylizeStatus(null);
  };

  useEffect(() => {
    if (!stylizing) {
      setStylizeElapsedSec(0);
      return;
    }
    const t0 = Date.now();
    const id = window.setInterval(() => {
      setStylizeElapsedSec(Math.floor((Date.now() - t0) / 1000));
    }, 500);
    return () => window.clearInterval(id);
  }, [stylizing]);

  // Geometric & semantic fidelity guard: checks Gemini output against authoritative 3D IGN base (< 10 ms)
  // and automatically retries once with an explicit anti-hallucination lock if drift/island/forest-erasure is detected.
  const stylizeBaseWithFidelityGuard = async (
    payload: Parameters<typeof runGeminiTileStylize>[0],
    onRetryNotice?: (reason: string) => void,
  ): Promise<{
    res: Awaited<ReturnType<typeof runGeminiTileStylize>>;
    fidelity: TileFidelityReport;
    retried: boolean;
  }> => {
    const firstRes = await runGeminiTileStylize(payload);
    const firstCheck = await verifyGeminiTileFidelity(payload.baseImageDataUrl, firstRes.dataUrl);
    if (firstCheck.ok) {
      return { res: firstRes, fidelity: firstCheck, retried: false };
    }

    onRetryNotice?.(firstCheck.reason ?? 'Dérive géométrique détectée');
    const strictLockSuffix =
      'CRITICAL CORRECTION ON RETRY: Previous attempt drifted from IMAGE #2! DO NOT redraw, rescale, or invent road layouts, buildings, oval subdivisions, sandy islands, or blank sand squares. Trace EVERY road, building footprint, water edge, and LiDAR tree cluster PIXEL-FOR-PIXEL at the EXACT position and size shown in IMAGE #2, with rich Master-scale foliage micro-texture!';
    const retryDirective = payload.customPromptDirective?.trim()
      ? `${payload.customPromptDirective.trim()}\n${strictLockSuffix}`
      : strictLockSuffix;

    try {
      const retryRes = await runGeminiTileStylize({
        ...payload,
        customPromptDirective: retryDirective,
      });
      const retryCheck = await verifyGeminiTileFidelity(payload.baseImageDataUrl, retryRes.dataUrl);
      // Keep retry if it passed or scored better than the first attempt
      const retryBetter =
        retryCheck.ok ||
        retryCheck.structuralCorr > firstCheck.structuralCorr ||
        retryCheck.waterHallucinationRatio < firstCheck.waterHallucinationRatio;
      return {
        res: retryBetter ? retryRes : firstRes,
        fidelity: retryBetter ? retryCheck : firstCheck,
        retried: true,
      };
    } catch {
      return { res: firstRes, fidelity: firstCheck, retried: true };
    }
  };

  // Send 2-IMAGE VECTOR-LOCKED CONDITIONING (Style Master + 100% IGN/OSM 3D LoD2) to Gemini Image!
  const handleRunGeminiStylize = async () => {
    if (!rebuiltCanvas || stylizing) return;
    setStylizing(true);
    setStylizeError(null);
    setStylizeStatus(
      `Application Style Master (${geminiModel}) sur la géométrie vectorielle IGN + OSM (${currentTileId} · ${view})…`,
    );

    try {
      const rebuiltDataUrl = rebuiltCanvas.toDataURL('image/jpeg', 0.88);
      const { res, fidelity, retried } = await stylizeBaseWithFidelityGuard(
        {
          mode: 'stylize-base',
          baseImageDataUrl: rebuiltDataUrl,
          sectorId: sector.id,
          centerE: selectedE,
          centerN: selectedN,
          label: selectedLabel,
          view,
          daProfileId: daProfile.id,
          model: geminiModel,
          imageSize: geminiSize,
          customPromptDirective: customStylePrompt,
          autoPersist: true,
          overlapStepM: activeStepM,
          usePanoramaxMaterials,
          panoramaxUrls: bundle?.panoramaxPhotos.map((p) => p.thumbUrl),
        },
        (reason) =>
          setStylizeStatus(
            `Contrôle IGN : ${reason} — relance automatique avec verrou géométrique strict…`,
          ),
      );

      // Immediately display returned Style Master render in Stage 5 without waiting for catalog refetch
      setPreviewStyledUrl(res.dataUrl);
      setStageMode('stylized');
      const panoNote =
        res.panoramaxUsedCount > 0 ? ` · Panoramax ×${res.panoramaxUsedCount}` : '';
      const guardNote = retried
        ? fidelity.ok
          ? ' · Corrigée auto par garde-fou IGN'
          : ` · Alerte garde-fou (${fidelity.reason})`
        : ` · Fidélité IGN ${Math.round(fidelity.structuralCorr * 100)}%`;
      setStylizeStatus(
        `Dalle ${currentTileId} (${view}) stylisée (Style Master${panoNote}${guardNote}) en ${(res.durationMs / 1000).toFixed(1)} s · Coût $${res.costUsd.toFixed(4)} · SHA-256 ${res.sha256.slice(0, 10)}.`,
      );
      fetchTileCatalog()
        .then((freshCat) => setCatalog(freshCat))
        .catch(() => {});
    } catch (err) {
      setStylizeError(err instanceof Error ? err.message : 'Échec stylisation Gemini.');
      setStylizeStatus(null);
    } finally {
      setStylizing(false);
    }
  };

  const handleGenerateProjectVariant = async () => {
    if (generatingProject) return;
    const sourceUrl = persistedBaseTile?.imageUrl ?? previewStyledUrl ?? rebuiltUrl;
    if (!sourceUrl) return;

    setGeneratingProject(true);
    setStylizeError(null);
    try {
      const img = await loadSameOriginImage(sourceUrl);
      const c = document.createElement('canvas');
      c.width = TILE_NATIVE_PX;
      c.height = TILE_NATIVE_PX;
      c.getContext('2d')?.drawImage(img, 0, 0, TILE_NATIVE_PX, TILE_NATIVE_PX);

      const res = await runGeminiTileStylize({
        mode: 'edit-project',
        baseImageDataUrl: c.toDataURL('image/jpeg', 0.94),
        sectorId: sector.id,
        centerE: selectedE,
        centerN: selectedN,
        label: selectedLabel,
        view,
        daProfileId: daProfile.id,
        model: geminiModel,
        imageSize: geminiSize,
        projectPrompt,
        autoPersist: true,
      });

      const freshCat = await fetchTileCatalog();
      setCatalog(freshCat);
      setBanner(
        `Variante Projet générée par remplacement de dalle (${currentTileId} · ${view}) · Coût $${res.costUsd.toFixed(4)}.`,
      );
    } catch (err) {
      setStylizeError(err instanceof Error ? err.message : 'Erreur génération Projet.');
    } finally {
      setGeneratingProject(false);
    }
  };

  const handlePublishCurrentTile = async () => {
    if (!previewStyledUrl || publishing) return;
    setPublishing(true);
    setBanner(null);
    try {
      const updated = await publishTilesToCatalog(daProfile.id, [
        {
          sectorId: sector.id,
          centerE: selectedE,
          centerN: selectedN,
          view,
          variantId: 'base',
          daProfileId: daProfile.id,
          engine: hasGeminiForCurrent ? persistedBaseTile!.engine : 'ign-3d-rebuilt',
          resolutionPx: TILE_NATIVE_PX,
          dataUrl: previewStyledUrl,
          costUsd: hasGeminiForCurrent ? persistedBaseTile!.costUsd : 0,
          label: selectedLabel,
          overlapStepM: activeStepM,
        },
      ]);
      setCatalog(updated);
      setBanner(`Dalle ${currentTileId} (${view} · 256 m à 0,25 m/px) publiée dans la Visionneuse.`);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : 'Erreur publication.');
    } finally {
      setPublishing(false);
    }
  };

  // Batch build & publish 3D LoD2 + Ligne Claire for ALL tiles in the selected zone
  const handleBatchPublishZone3D = async () => {
    if (selectedZoneTiles.length === 0 || batchProgress) return;
    batchCancelRef.current = false;
    setStylizeError(null);
    const total = selectedZoneTiles.length;
    setBatchProgress({
      kind: 'publish3d',
      done: 0,
      total,
      currentLabel: selectedZoneTiles[0].tileId,
    });

    try {
      const renderer = getRealIgnIsoRenderer();
      const payload: PublishTilePayload[] = [];
      for (let i = 0; i < total; i++) {
        if (batchCancelRef.current) break;
        const t = selectedZoneTiles[i];
        setBatchProgress({ kind: 'publish3d', done: i, total, currentLabel: t.tileId });
        const b = await fetchIgnTileBundle(t.centerE, t.centerN);
        const ortho = await loadSameOriginImage(b.orthoUrl);
        const out = renderer.renderTile({
          bundle: b,
          orthoImage: ortho,
          view,
          resolutionPx: TILE_NATIVE_PX,
          frustumSpanM: TILE_PROJECTED_SPAN_M,
          renderLayer: 'rebuilt-3d',
        });
        const graded = applyHomogeneousDAToCanvas(out.canvas, daProfile, TILE_NATIVE_PX, true);
        payload.push({
          sectorId: sector.id,
          centerE: t.centerE,
          centerN: t.centerN,
          view,
          variantId: 'base',
          daProfileId: daProfile.id,
          engine: 'ign-3d-rebuilt',
          resolutionPx: TILE_NATIVE_PX,
          dataUrl: graded.toDataURL('image/jpeg', 0.92),
          costUsd: 0,
          label: t.label,
          overlapStepM: activeStepM,
        });
      }
      if (payload.length > 0) {
        const updated = await publishTilesToCatalog(daProfile.id, payload);
        setCatalog(updated);
        setBanner(
          `Zone de ${payload.length} dalle(s) (${view}) reconstruite en 3D LoD2 et publiée dans la Visionneuse.`,
        );
      }
    } catch (err) {
      setStylizeError(err instanceof Error ? err.message : 'Erreur publication lot 3D.');
    } finally {
      setBatchProgress(null);
    }
  };

  const zoneBatchGroups = useMemo(() => {
    if (selectedZoneTiles.length === 0) {
      return [] as Array<{
        tileId: string;
        centerE: number;
        centerN: number;
        label: string;
        views: MapOrientation[];
      }>;
    }
    if (!zoneGenerateAll4Iso) {
      return selectedZoneTiles.map((t) => ({
        tileId: t.tileId,
        centerE: t.centerE,
        centerN: t.centerN,
        label: t.label,
        views: [view],
      }));
    }

    // 2 exact 1-to-1 opposite isometric lattices: Lattice A (SE <-> NO) + Lattice B (NE <-> SO)
    // Fetching each IGN bundle ONCE per geographic tile produces both opposite views coherently before final fusion.
    const latticeA =
      view === 'SE' || view === 'NO'
        ? selectedZoneTiles.map((t) => ({
            tileId: t.tileId,
            centerE: t.centerE,
            centerN: t.centerN,
            label: t.label,
          }))
        : projectFootprintToTargetView(selectedZoneTiles, view, 'SE', activeStepM).map((t) => ({
            ...t,
            label: `Dalle ${t.centerE} / ${t.centerN}`,
          }));

    const latticeB =
      view === 'NE' || view === 'SO'
        ? selectedZoneTiles.map((t) => ({
            tileId: t.tileId,
            centerE: t.centerE,
            centerN: t.centerN,
            label: t.label,
          }))
        : projectFootprintToTargetView(selectedZoneTiles, view, 'NE', activeStepM).map((t) => ({
            ...t,
            label: `Dalle ${t.centerE} / ${t.centerN}`,
          }));

    // Interleave Lattice A (SE/NO) and Lattice B (NE/SO) by 500 m geographic sector so ALL 4 views
    // progress together evenly across the map instead of finishing SE+NO before touching NE+SO!
    const combined = [
      ...latticeA.map((t) => ({ ...t, views: ['SE', 'NO'] as MapOrientation[] })),
      ...latticeB.map((t) => ({ ...t, views: ['NE', 'SO'] as MapOrientation[] })),
    ];
    combined.sort((a, b) => {
      const secNA = Math.floor(a.centerN / 500);
      const secNB = Math.floor(b.centerN / 500);
      if (secNA !== secNB) return secNB - secNA;
      const secEA = Math.floor(a.centerE / 500);
      const secEB = Math.floor(b.centerE / 500);
      if (secEA !== secEB) return secEA - secEB;
      return b.centerN - a.centerN || a.centerE - b.centerE;
    });
    return combined;
  }, [selectedZoneTiles, zoneGenerateAll4Iso, view, activeStepM]);

  const existingGeminiByView = useMemo(() => {
    const map = new Map<MapOrientation, Array<{ tileId: string; centerE: number; centerN: number }>>();
    for (const v of ALL_VIEWS) map.set(v, []);
    for (const t of Object.values(catalog?.tiles ?? {})) {
      if (t.variantId !== 'base' || t.engine === 'ign-3d-rebuilt') continue;
      map.get(t.view)?.push({ tileId: t.tileId, centerE: t.centerE, centerN: t.centerN });
    }
    return map;
  }, [catalog]);

  const zoneGeminiStats = useMemo(() => {
    let totalSlots = 0;
    let alreadyDone = 0;
    for (const g of zoneBatchGroups) {
      for (const v of g.views) {
        totalSlots++;
        const existingForView = existingGeminiByView.get(v) ?? [];
        if (isTileFootprintCovered(g, existingForView, v)) {
          alreadyDone++;
        }
      }
    }
    const pending = Math.max(0, totalSlots - alreadyDone);
    return { alreadyDone, pending, totalSlots };
  }, [zoneBatchGroups, existingGeminiByView]);

  const zoneMegaPlan = useMemo(() => {
    const blockStepM = overlapEnabled ? 464 : TILE_PROJECTED_SPAN_M * 2; // 464 m = 48 m Level-2 outer overlap, 0 internal seam
    const targetsByView = new Map<
      MapOrientation,
      Array<{ tileId: string; centerE: number; centerN: number }>
    >();
    for (const g of zoneBatchGroups) {
      for (const v of g.views) {
        const list = targetsByView.get(v) ?? [];
        list.push({ tileId: g.tileId, centerE: g.centerE, centerN: g.centerN });
        targetsByView.set(v, list);
      }
    }
    return planOptimalMegaBlocksForTargets({
      targetsByView,
      footprintTiles: selectedZoneTiles,
      footprintView: view,
      existingByView: existingGeminiByView,
      blockStepM,
      overwrite: batchOverwriteExisting,
    });
  }, [
    zoneBatchGroups,
    selectedZoneTiles,
    view,
    existingGeminiByView,
    batchOverwriteExisting,
    overlapEnabled,
  ]);

  // Batch Gemini Style Master across the selected zone (1 view or all 4 isometric views per tile before fusion)
  const handleBatchStylizeZoneGemini = async () => {
    if (selectedZoneTiles.length === 0 || batchProgress || stylizing) return;
    if (zoneUseMegaTile2x2) {
      await handleBatchStylizeZoneMega2x2();
      return;
    }
    batchCancelRef.current = false;
    setStylizeError(null);

    // Clone live coverage list per view so tiles generated during this batch also prevent intra-batch duplicates
    const liveCoveredByView = new Map<
      MapOrientation,
      Array<{ tileId: string; centerE: number; centerN: number }>
    >();
    for (const v of ALL_VIEWS) {
      liveCoveredByView.set(v, [...(existingGeminiByView.get(v) ?? [])]);
    }

    const activeGroups = zoneBatchGroups
      .map((g) => {
        const pendingViews = batchOverwriteExisting
          ? g.views
          : g.views.filter((v) => {
              const coveredList = liveCoveredByView.get(v) ?? [];
              return !isTileFootprintCovered(g, coveredList, v);
            });
        return { ...g, pendingViews };
      })
      .filter((g) => g.pendingViews.length > 0);

    const total = activeGroups.reduce((s, g) => s + g.pendingViews.length, 0);
    const skippedCount = Math.max(0, zoneGeminiStats.totalSlots - total);
    if (total === 0) {
      clearBatchCheckpoint();
      setBanner(
        zoneGenerateAll4Iso
          ? `Toute la zone (${zoneGeminiStats.totalSlots} emplacements, 4 vues iso SE/NO/NE/SO) est déjà couverte par des dalles stylisées. Cochez « Écraser » pour régénérer.`
          : `Toute la zone (${selectedZoneTiles.length} dalles · ${view}) est déjà couverte par des dalles stylisées. Cochez « Écraser » si vous souhaitez régénérer.`,
      );
      return;
    }

    saveBatchCheckpoint({
      selectedZoneTiles,
      zoneDims,
      view,
      zoneGenerateAll4Iso,
      zoneUseMegaTile2x2: false,
      overlapEnabled,
      batchOverwriteExisting,
    });

    let processed = 0;
    let completed = 0;
    let failedCount = 0;
    let consecutiveFailures = 0;
    let cooldownWaves = 0;
    let hardAborted = false;
    let lastFatalErr = '';
    let totalCost = 0;
    const retryLaterQueue: Array<{
      tileId: string;
      centerE: number;
      centerN: number;
      label: string;
      targetView: MapOrientation;
    }> = [];

    const waitCancellable = async (seconds: number, labelPrefix: string) => {
      for (let rem = seconds; rem > 0; rem--) {
        if (batchCancelRef.current) return;
        setBatchProgress({
          kind: 'gemini',
          done: processed,
          total,
          currentLabel: `${labelPrefix} · reprise auto dans ${rem}s`,
        });
        await workerSleep(1000);
      }
    };

    // Request Screen Wake Lock so the browser tab stays awake across multi-hour runs
    let wakeLock: { release: () => Promise<void> } | null = null;
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
      };
      if (nav.wakeLock) {
        wakeLock = await nav.wakeLock.request('screen');
      }
    } catch {
      // Optional browser capability
    }

    setBatchProgress({
      kind: 'gemini',
      done: 0,
      total,
      currentLabel: `${activeGroups[0].tileId} (${activeGroups[0].pendingViews[0]})`,
    });

    try {
      const renderer = getRealIgnIsoRenderer();

      const fetchIgnWithRetry = async (
        centerE: number,
        centerN: number,
        tileId: string,
      ): Promise<{ bundleData: IgnTileBundle; orthoImg: HTMLImageElement }> => {
        let lastErr: unknown = null;
        for (let ignTry = 1; ignTry <= 2; ignTry++) {
          if (batchCancelRef.current) throw new Error('Lot interrompu.');
          try {
            const bundleData = await fetchIgnTileBundle(centerE, centerN);
            const orthoImg = await loadSameOriginImage(bundleData.orthoUrl);
            return { bundleData, orthoImg };
          } catch (err) {
            lastErr = err;
            if (ignTry < 2 && !batchCancelRef.current) {
              await waitCancellable(6, `${tileId} · nouvel essai IGN`);
            }
          }
        }
        throw lastErr instanceof Error ? lastErr : new Error('Erreur chargement IGN.');
      };

      const runOneTileView = async (
        g: { tileId: string; centerE: number; centerN: number; label: string },
        bundleData: IgnTileBundle,
        orthoImg: HTMLImageElement,
        targetView: MapOrientation,
        passLabel: string,
      ): Promise<{ ok: boolean; errMsg: string }> => {
        setBatchProgress({
          kind: 'gemini',
          done: processed,
          total,
          currentLabel: `${passLabel}${g.tileId} (${targetView})`,
        });
        let lastTileErr = '';
        for (let attempt = 1; attempt <= 3; attempt++) {
          if (batchCancelRef.current) return { ok: false, errMsg: 'Lot interrompu.' };
          try {
            const out = renderer.renderTile({
              bundle: bundleData,
              orthoImage: orthoImg,
              view: targetView,
              resolutionPx: TILE_NATIVE_PX,
              frustumSpanM: TILE_PROJECTED_SPAN_M,
              renderLayer: 'rebuilt-3d',
            });
            const isPureEmptyOpenWater =
              skipEmptyOpenWater &&
              bundleData.stats.buildingCount === 0 &&
              bundleData.stats.roadCount === 0 &&
              bundleData.stats.parkingCount === 0 &&
              bundleData.stats.bdForetZoneCount === 0 &&
              bundleData.stats.vegetationZoneCount === 0 &&
              bundleData.stats.waterSurfaceCount > 0 &&
              bundleData.stats.mntMaxM <= 1.2 &&
              out.treeCount === 0;
            if (isPureEmptyOpenWater) {
              const localWater = applyHomogeneousDAToCanvas(
                out.canvas,
                daProfile,
                TILE_NATIVE_PX,
                true,
              );
              const updatedCat = await publishTilesToCatalog(daProfile.id, [
                {
                  sectorId: sector.id,
                  centerE: g.centerE,
                  centerN: g.centerN,
                  view: targetView,
                  variantId: 'base',
                  daProfileId: daProfile.id,
                  engine: 'gemini-1k',
                  resolutionPx: TILE_NATIVE_PX,
                  dataUrl: localWater.toDataURL('image/jpeg', 0.94),
                  costUsd: 0,
                  label: `${g.label} (pleine eau 0 $)`,
                  overlapStepM: activeStepM,
                },
              ]);
              setCatalog(updatedCat);
              liveCoveredByView.get(targetView)?.push({
                tileId: g.tileId,
                centerE: g.centerE,
                centerN: g.centerN,
              });
              completed++;
              consecutiveFailures = 0;
              cooldownWaves = 0;
              return { ok: true, errMsg: '' };
            }
            if (!batchOverwriteExisting) {
              const liveList = liveCoveredByView.get(targetView) ?? [];
              if (isTileFootprintCovered(g, liveList, targetView)) {
                return { ok: true, errMsg: '' };
              }
            }
            const { res } = await stylizeBaseWithFidelityGuard({
              mode: 'stylize-base',
              baseImageDataUrl: out.canvas.toDataURL('image/jpeg', 0.88),
              sectorId: sector.id,
              centerE: g.centerE,
              centerN: g.centerN,
              label: g.label,
              view: targetView,
              daProfileId: daProfile.id,
              model: geminiModel,
              imageSize: geminiSize,
              customPromptDirective: customStylePrompt,
              autoPersist: true,
              overlapStepM: activeStepM,
              usePanoramaxMaterials,
              panoramaxUrls: bundleData.panoramaxPhotos.map((p) => p.thumbUrl),
            });
            liveCoveredByView.get(targetView)?.push({
              tileId: g.tileId,
              centerE: g.centerE,
              centerN: g.centerN,
            });
            completed++;
            consecutiveFailures = 0;
            cooldownWaves = 0;
            totalCost += res.costUsd;
            if (res.persistedMeta) {
              const meta = res.persistedMeta;
              setCatalog((prev) => {
                if (!prev) return prev;
                const nextTiles = { ...prev.tiles, [meta.key]: meta };
                const list = Object.values(nextTiles);
                return {
                  ...prev,
                  tiles: nextTiles,
                  tileCount: list.length,
                  totalApiCostUsd: Number(
                    list.reduce((s, item) => s + (item.costUsd || 0), 0).toFixed(4),
                  ),
                  publishedAt: meta.generatedAt,
                };
              });
            }
            if (g.centerE === selectedE && g.centerN === selectedN && targetView === view) {
              setPreviewStyledUrl(res.dataUrl);
              setStageMode('stylized');
            }
            touchBatchCheckpoint();
            if (!batchCancelRef.current) {
              await workerSleep(1500);
            }
            return { ok: true, errMsg: '' };
          } catch (err) {
            lastTileErr = err instanceof Error ? err.message : 'Erreur Gemini.';
            const lowerErr = lastTileErr.toLowerCase();
            if (
              lowerErr.includes('quota journalier') ||
              lowerErr.includes('per_day') ||
              lowerErr.includes('requests per day')
            ) {
              hardAborted = true;
              lastFatalErr = lastTileErr;
              setStylizeError(
                `${lastTileErr} (${completed}/${total} générées sur ce lot, ${skippedCount} déjà sauvegardées).`,
              );
              return { ok: false, errMsg: lastTileErr };
            }
            const shortCause = lowerErr.includes('429') || lowerErr.includes('quota') || lowerErr.includes('resource_exhausted')
              ? 'quota 429'
              : lowerErr.includes('503') || lowerErr.includes('high demand') || lowerErr.includes('overloaded') || lowerErr.includes('unavailable')
                ? 'surcharge Gemini 503'
                : lowerErr.includes('aucune image') || lowerErr.includes('no_image') || lowerErr.includes('image_other')
                  ? 'réponse sans image'
                  : lowerErr.includes('délai') || lowerErr.includes('timeout')
                    ? 'délai dépassé'
                    : lastTileErr.slice(0, 48);
            if (attempt < 3 && !batchCancelRef.current) {
              const isQuotaOrOverload =
                shortCause === 'quota 429' || shortCause === 'surcharge Gemini 503';
              const delaySec = isQuotaOrOverload
                ? attempt === 1
                  ? 12
                  : 25
                : attempt === 1
                  ? 6
                  : 15;
              await waitCancellable(
                delaySec,
                `${g.tileId} (${targetView} · ${shortCause} · essai ${attempt + 1}/3)`,
              );
            }
          }
        }
        return { ok: false, errMsg: lastTileErr };
      };

      const triggerCooldownIfNeeded = async (errMsg: string): Promise<boolean> => {
        if (hardAborted) return true;
        if (consecutiveFailures < 3) return false;
        cooldownWaves++;
        const lowerErr = errMsg.toLowerCase();
        const shortCause = lowerErr.includes('429') || lowerErr.includes('quota') || lowerErr.includes('resource_exhausted')
          ? 'quota 429'
          : lowerErr.includes('503') || lowerErr.includes('high demand') || lowerErr.includes('overloaded') || lowerErr.includes('unavailable')
            ? 'surcharge Gemini 503'
            : lowerErr.includes('aucune image')
              ? 'réponse sans image'
              : errMsg.slice(0, 56);
        if (cooldownWaves > 15) {
          hardAborted = true;
          lastFatalErr = errMsg;
          setStylizeError(
            `Lot mis en pause après 15 cycles de récupération (${completed}/${total} générées, ${skippedCount} déjà sauvegardées) : ${errMsg}. Relancez « Reprendre » pour continuer exactement où vous en étiez.`,
          );
          return true;
        }
        const pauseSec = Math.min(180, 40 + (cooldownWaves - 1) * 20);
        consecutiveFailures = 0;
        await waitCancellable(pauseSec, `Pause API #${cooldownWaves}/15 (${shortCause})`);
        return false;
      };

      outer: for (const g of activeGroups) {
        if (batchCancelRef.current) break;

        // Fetch IGN + Ortho ONCE for all pending orientations sharing this exact tile coordinate
        let bundleData: IgnTileBundle | null = null;
        let orthoImg: HTMLImageElement | null = null;
        try {
          const loaded = await fetchIgnWithRetry(g.centerE, g.centerN, g.tileId);
          bundleData = loaded.bundleData;
          orthoImg = loaded.orthoImg;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Erreur chargement IGN.';
          for (const targetView of g.pendingViews) {
            retryLaterQueue.push({
              tileId: g.tileId,
              centerE: g.centerE,
              centerN: g.centerN,
              label: g.label,
              targetView,
            });
          }
          failedCount += g.pendingViews.length;
          processed += g.pendingViews.length;
          consecutiveFailures++;
          if (await triggerCooldownIfNeeded(errMsg)) break outer;
          continue;
        }

        for (const targetView of g.pendingViews) {
          if (batchCancelRef.current) break outer;
          const outcome = await runOneTileView(g, bundleData, orthoImg, targetView, '');
          processed++;
          if (!outcome.ok && !batchCancelRef.current) {
            failedCount++;
            consecutiveFailures++;
            retryLaterQueue.push({
              tileId: g.tileId,
              centerE: g.centerE,
              centerN: g.centerN,
              label: g.label,
              targetView,
            });
            if (await triggerCooldownIfNeeded(outcome.errMsg)) break outer;
          }
        }
      }

      // Automatic catch-up pass for any tiles that failed during transient Gemini spikes
      if (!batchCancelRef.current && !hardAborted && retryLaterQueue.length > 0) {
        await waitCancellable(20, `Rattrapage auto (${retryLaterQueue.length} dalles)`);
        const ignCache = new Map<string, { bundleData: IgnTileBundle; orthoImg: HTMLImageElement }>();
        for (const item of retryLaterQueue) {
          if (batchCancelRef.current) break;
          try {
            let loaded = ignCache.get(item.tileId);
            if (!loaded) {
              loaded = await fetchIgnWithRetry(item.centerE, item.centerN, item.tileId);
              ignCache.set(item.tileId, loaded);
            }
            const outcome = await runOneTileView(
              item,
              loaded.bundleData,
              loaded.orthoImg,
              item.targetView,
              'Rattrapage · ',
            );
            if (outcome.ok) {
              failedCount = Math.max(0, failedCount - 1);
            } else {
              consecutiveFailures++;
              if (await triggerCooldownIfNeeded(outcome.errMsg)) break;
            }
          } catch {
            // Keep failedCount as-is; user can click Reprendre later if still failing
          }
        }
      }

      fetchTileCatalog()
        .then((freshCat) => setCatalog(freshCat))
        .catch(() => {});

      if (!hardAborted) {
        const suffix =
          failedCount > 0
            ? ` · ${failedCount} en échec (cliquez « Reprendre » pour ne relancer que celles-ci)`
            : '';
        const skipNote = skippedCount > 0 ? ` (+ ${skippedCount} déjà en cache)` : '';
        const modeLabel = zoneGenerateAll4Iso ? '4 vues iso SE/NO/NE/SO' : view;
        const cancelNote = batchCancelRef.current ? ' (interrompu manuellement)' : '';
        setBanner(
          `Lot Style Master${cancelNote} : ${completed}/${total} dalles (${modeLabel}) générées, vérifiées et sauvegardées${skipNote} · Coût $${totalCost.toFixed(4)}${suffix}.`,
        );
      } else if (lastFatalErr) {
        console.warn('Zone batch halted after 15 cooldown waves:', lastFatalErr);
      }
    } finally {
      if (failedCount === 0 && !hardAborted && !batchCancelRef.current) {
        clearBatchCheckpoint();
      }
      if (wakeLock) {
        wakeLock.release().catch(() => {});
      }
      setBatchProgress(null);
    }
  };

  const allPublishedForView = useMemo(
    () =>
      Object.values(catalog?.tiles ?? {}).filter(
        (t) => t.view === view && t.variantId === 'base',
      ),
    [catalog, view],
  );

  const publishedOverlap208Count = useMemo(
    () => allPublishedForView.filter((t) => t.overlapStepM === TILE_OVERLAP_STEP_M).length,
    [allPublishedForView],
  );
  const publishedLegacy256Count = useMemo(
    () => allPublishedForView.filter((t) => !t.overlapStepM || t.overlapStepM === TILE_PROJECTED_SPAN_M).length,
    [allPublishedForView],
  );

  const unifiedPublishedForView = useMemo(
    () => selectUnifiedCoverageTiles(allPublishedForView, view),
    [allPublishedForView, view],
  );

  // Count 100%-buried legacy 256 m duplicates hidden underneath Level-2 (208 m) tiles across all views
  const totalBuriedDuplicates = useMemo(() => {
    const allBase = Object.values(catalog?.tiles ?? {}).filter((t) => t.variantId === 'base');
    let buried = 0;
    for (const v of ALL_VIEWS) {
      const forV = allBase.filter((t) => t.view === v);
      if (forV.length === 0) continue;
      const kept = selectUnifiedCoverageTiles(forV, v);
      buried += Math.max(0, forV.length - kept.length);
    }
    return buried;
  }, [catalog]);

  const handlePruneDuplicateTiles = async () => {
    if (pruningDuplicates || batchProgress || stylizing || totalBuriedDuplicates === 0) return;
    setPruningDuplicates(true);
    setGrid2x2Error(null);
    try {
      const res = await pruneDuplicateTiles();
      setCatalog(res.catalog);
      setBanner(
        res.removedCount > 0
          ? `${res.removedCount} doublon(s) recouvert(s) archivé(s) sans perte visuelle · ${res.remainingCount} dalles uniques conservées.`
          : 'Aucun doublon recouvert à nettoyer.',
      );
    } catch (err) {
      setGrid2x2Error(
        err instanceof Error ? err.message : 'Erreur lors du nettoyage des doublons.',
      );
    } finally {
      setPruningDuplicates(false);
    }
  };

  // Default: unified full territory footprint (all Level 2 208 m tiles + all non-buried 256 m tiles covering gaps & surrounding zones)
  const publishedForView = useMemo(() => {
    if (publishedLatticeFilter === 'overlap208' && publishedOverlap208Count > 0) {
      return allPublishedForView.filter((t) => t.overlapStepM === TILE_OVERLAP_STEP_M);
    }
    if (publishedLatticeFilter === 'legacy256' && publishedLegacy256Count > 0) {
      return allPublishedForView.filter(
        (t) => !t.overlapStepM || t.overlapStepM === TILE_PROJECTED_SPAN_M,
      );
    }
    return unifiedPublishedForView;
  }, [
    allPublishedForView,
    unifiedPublishedForView,
    publishedLatticeFilter,
    publishedOverlap208Count,
    publishedLegacy256Count,
  ]);

  // Query cached Panoramax street photo availability whenever the assembled mosaic changes
  useEffect(() => {
    if (activeTab !== 'grid2x2' || grid2x2Cells.length === 0) return;
    let cancelled = false;
    fetchPanoramaxAvailability(grid2x2Cells.map((c) => c.tileId)).then((counts) => {
      if (!cancelled) setPanoramaxAvail(counts);
    });
    return () => {
      cancelled = true;
    };
  }, [activeTab, grid2x2Cells]);

  const publishedSyncKey = useMemo(
    () =>
      `${view}|${publishedLatticeFilter}|${publishedForView.map((t) => `${t.tileId}:${t.imageUrl}`).join(',')}`,
    [view, publishedLatticeFilter, publishedForView],
  );

  // Synchronous published mosaic cells for >20 tiles so switching SE <-> SO <-> NO <-> NE
  // NEVER renders stale tiles from the previous orientation under the new view's projection!
  const syncPublishedCells = useMemo(() => {
    if (mosaicSource !== 'published' || publishedForView.length <= 20) return null;
    return publishedForView.map((t, idx) => ({
      slot: `#${idx + 1}`,
      centerE: t.centerE,
      centerN: t.centerN,
      tileId: t.tileId,
      rebuiltUrl: '',
      styledUrl: t.imageUrl,
      buildingCount: 0,
      treeCount: 0,
      isGemini: t.engine !== 'ign-3d-rebuilt',
      overlapStepM: t.overlapStepM,
      panoramaxUsedCount: t.panoramaxUsedCount,
    }));
  }, [mosaicSource, publishedForView]);

  const effectiveMosaicCells = useMemo(() => {
    if (syncPublishedCells) return syncPublishedCells;
    return grid2x2CellsView === view ? grid2x2Cells : [];
  }, [syncPublishedCells, grid2x2Cells, grid2x2CellsView, view]);

  // Load real mosaic: either published tiles for active view, OR selected zone / seamless 2x2
  const handleLoad2x2Grid = useCallback(async () => {
    const reqSeq = ++mosaicLoadSeqRef.current;
    // When viewing "Dalles publiées" on an orientation with 0 tiles yet (e.g. NO/NE/SO before generation),
    // do NOT fall back to a confusing 4-tile raw 3D 2x2 preview — show the clean empty-state CTA to generate that view!
    if (mosaicSource === 'published' && publishedForView.length === 0) {
      setGrid2x2Cells([]);
      setGrid2x2CellsView(view);
      setGrid2x2Loading(false);
      setGrid2x2Error(null);
      return;
    }

    const usePublished = mosaicSource === 'published' && publishedForView.length > 0;
    // For large published mosaics (> 20 tiles), syncPublishedCells already provides the exact view-locked cells synchronously!
    if (usePublished && publishedForView.length > 20) {
      const fastCells = publishedForView.map((t, idx) => ({
        slot: `#${idx + 1}`,
        centerE: t.centerE,
        centerN: t.centerN,
        tileId: t.tileId,
        rebuiltUrl: '',
        styledUrl: t.imageUrl,
        buildingCount: 0,
        treeCount: 0,
        isGemini: t.engine !== 'ign-3d-rebuilt',
        overlapStepM: t.overlapStepM,
        panoramaxUsedCount: t.panoramaxUsedCount,
      }));
      setGrid2x2Cells(fastCells);
      setGrid2x2CellsView(view);
      setGrid2x2Loading(false);
      setGrid2x2Error(null);
      return;
    }

    // Never flash a full-screen spinner or unmount AssembledMosaicViewer when refreshing published catalog!
    if (!usePublished) {
      setGrid2x2Loading(true);
    }
    setGrid2x2Error(null);
    try {
      const useZone = !usePublished && selectedZoneTiles.length > 1;
      const targets = usePublished
        ? publishedForView.map((t, idx) => ({
            slot: `#${idx + 1}`,
            centerE: t.centerE,
            centerN: t.centerN,
            tileId: t.tileId,
          }))
        : useZone
          ? selectedZoneTiles.map((t, idx) => ({
              slot:
                zoneDims.cols > 0 && typeof t.row === 'number' && typeof t.col === 'number'
                  ? `L${t.row + 1}·C${t.col + 1}`
                  : `#${idx + 1}`,
              centerE: t.centerE,
              centerN: t.centerN,
              tileId: t.tileId,
            }))
          : getSeamless2x2Centers(selectedE, selectedN, view, activeStepM).map((c) => ({
              slot: c.slot,
              centerE: c.centerE,
              centerN: c.centerN,
              tileId: c.tileId,
            }));

      const renderer = getRealIgnIsoRenderer();
      const thumbPx = targets.length > 36 ? 256 : targets.length > 9 ? 384 : 512;
      const skipRebuiltForPublished = targets.length > 20;
      const results: typeof grid2x2Cells = [];
      // Sequential live IGN fetches prevent Géoplateforme rate-limiting (zero 0m MNT timeouts!)
      const chunkSize = skipRebuiltForPublished ? 16 : 1;
      for (let i = 0; i < targets.length; i += chunkSize) {
        const chunk = targets.slice(i, i + chunkSize);
        const chunkOut = await Promise.all(
          chunk.map(async (c) => {
            const persisted = catalog?.tiles[`${c.tileId}_${view}_base`];
            const isGemini = Boolean(persisted && persisted.engine !== 'ign-3d-rebuilt');
            if (skipRebuiltForPublished && persisted) {
              return {
                slot: c.slot,
                centerE: c.centerE,
                centerN: c.centerN,
                tileId: c.tileId,
                rebuiltUrl: '',
                styledUrl: persisted.imageUrl,
                buildingCount: 0,
                treeCount: 0,
                isGemini,
                overlapStepM: persisted.overlapStepM,
                panoramaxUsedCount: persisted.panoramaxUsedCount,
              };
            }
            const b = await fetchIgnTileBundle(c.centerE, c.centerN);
            const ortho = await loadSameOriginImage(b.orthoUrl);
            const out = renderer.renderTile({
              bundle: b,
              orthoImage: ortho,
              view,
              resolutionPx: thumbPx,
              frustumSpanM: TILE_PROJECTED_SPAN_M,
              renderLayer: 'rebuilt-3d',
            });
            const rUrl = out.canvas.toDataURL('image/jpeg', 0.88);
            const styledUrl =
              isGemini && persisted
                ? persisted.imageUrl
                : applyHomogeneousDAToCanvas(out.canvas, daProfile, thumbPx, true).toDataURL(
                    'image/jpeg',
                    0.88,
                  );
            return {
              slot: c.slot,
              centerE: c.centerE,
              centerN: c.centerN,
              tileId: c.tileId,
              rebuiltUrl: rUrl,
              styledUrl,
              buildingCount: b.stats.buildingCount,
              treeCount: out.treeCount,
              isGemini,
              overlapStepM: persisted?.overlapStepM,
              panoramaxUsedCount: persisted?.panoramaxUsedCount,
            };
          }),
        );
        if (mosaicLoadSeqRef.current !== reqSeq) return;
        results.push(...chunkOut);
      }
      if (mosaicLoadSeqRef.current === reqSeq) {
        setGrid2x2Cells(results);
        setGrid2x2CellsView(view);
      }
    } catch (err) {
      if (mosaicLoadSeqRef.current === reqSeq) {
        setGrid2x2Error(err instanceof Error ? err.message : 'Erreur chargement mosaïque.');
      }
    } finally {
      if (mosaicLoadSeqRef.current === reqSeq) {
        setGrid2x2Loading(false);
      }
    }
  }, [
    mosaicSource,
    publishedForView,
    selectedE,
    selectedN,
    selectedZoneTiles,
    zoneDims.cols,
    view,
    activeStepM,
    catalog,
    daProfile,
  ]);

  // Published mode: ONLY reload mosaic cells when the published tile set or view actually changes — NEVER on tile click or mid-batch!
  useEffect(() => {
    if (activeTab !== 'grid2x2' || mosaicSource !== 'published' || batchProgress) return;
    handleLoad2x2Grid();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, mosaicSource, publishedSyncKey, Boolean(batchProgress)]);

  // Zone / 2x2 mode: reload when zone selection or focal tile changes
  useEffect(() => {
    if (activeTab !== 'grid2x2' || mosaicSource !== 'zone' || batchProgress) return;
    handleLoad2x2Grid();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, mosaicSource, view, activeStepM, selectedE, selectedN, selectedZoneTiles, Boolean(batchProgress)]);

  // Batch Panoramax local architectural material conditioning over the assembled mosaic (automatically followed by Level 2 homogenization!)
  const assembledPanoramaxQueue = useMemo(() => {
    return grid2x2Cells.filter((c) => {
      const alreadyEnriched = (c.panoramaxUsedCount ?? 0) > 0;
      if (alreadyEnriched) return false;
      if (panoramaxOnlyWithPhotos) {
        return (panoramaxAvail[c.tileId] ?? 0) > 0;
      }
      return true;
    });
  }, [grid2x2Cells, panoramaxAvail, panoramaxOnlyWithPhotos]);

  const handleBatchPanoramaxEnrichAssembled = async () => {
    if (assembledPanoramaxQueue.length === 0 || batchProgress || stylizing) return;
    batchCancelRef.current = false;
    setGrid2x2Error(null);

    const queue = assembledPanoramaxQueue;
    const total = queue.length;
    let completed = 0;
    let failedCount = 0;
    let consecutiveFailures = 0;
    let totalCost = 0;

    setBatchProgress({
      kind: 'panoramax',
      done: 0,
      total,
      currentLabel: queue[0].tileId,
    });

    try {
      const renderer = getRealIgnIsoRenderer();
      for (let i = 0; i < total; i++) {
        if (batchCancelRef.current) break;
        const cell = queue[i];
        setBatchProgress({
          kind: 'panoramax',
          done: i,
          total,
          currentLabel: `${cell.slot} (${cell.tileId})`,
        });

        let ok = false;
        let lastErr = '';
        for (let attempt = 1; attempt <= 2; attempt++) {
          if (batchCancelRef.current) break;
          try {
            const b = await fetchIgnTileBundle(cell.centerE, cell.centerN);
            const ortho = await loadSameOriginImage(b.orthoUrl);
            const fullOut = renderer.renderTile({
              bundle: b,
              orthoImage: ortho,
              view,
              resolutionPx: TILE_NATIVE_PX,
              frustumSpanM: TILE_PROJECTED_SPAN_M,
              renderLayer: 'rebuilt-3d',
            });
            const { res } = await stylizeBaseWithFidelityGuard({
              mode: 'stylize-base',
              baseImageDataUrl: fullOut.canvas.toDataURL('image/jpeg', 0.88),
              sectorId: sector.id,
              centerE: cell.centerE,
              centerN: cell.centerN,
              label: `${selectedLabel} (${cell.slot})`,
              view,
              daProfileId: daProfile.id,
              model: geminiModel,
              imageSize: geminiSize,
              customPromptDirective: customStylePrompt,
              autoPersist: true,
              overlapStepM: cell.overlapStepM ?? activeStepM,
              usePanoramaxMaterials: true,
              panoramaxUrls: b.panoramaxPhotos.map((p) => p.thumbUrl),
            });
            completed++;
            consecutiveFailures = 0;
            totalCost += res.costUsd;
            ok = true;
            break;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : 'Erreur Panoramax + Gemini.';
            if (attempt < 2 && !batchCancelRef.current) {
              await new Promise((r) => setTimeout(r, 7000));
            }
          }
        }

        if (!ok && !batchCancelRef.current) {
          failedCount++;
          consecutiveFailures++;
          if (consecutiveFailures >= 5) {
            setGrid2x2Error(
              `Passe Panoramax mise en pause après 5 erreurs (${completed}/${total} enrichies) : ${lastErr}. Relancez pour reprendre exactement où vous en étiez.`,
            );
            break;
          }
        }
      }

      const freshCat = await fetchTileCatalog().catch(() => null);
      if (freshCat) setCatalog(freshCat);

      if (consecutiveFailures < 5) {
        setBanner(
          `Enrichissement Panoramax + Homogénéisation Niveau 2 terminé : ${completed}/${total} dalles enrichies (matériaux réels locaux · géométrie 3D IGN verrouillée) · Coût $${totalCost.toFixed(4)}${failedCount > 0 ? ` · ${failedCount} en échec` : ''}.`,
        );
      }
    } finally {
      setBatchProgress(null);
    }
  };

  // Detect EVERY real uncovered interior hole across ALL 4 isometric views (SE, SO, NO, NE) simultaneously!
  const detectedMissingHolesAll4 = useMemo(() => {
    const stepM =
      mosaicSource === 'published' && publishedLatticeFilter === 'legacy256'
        ? TILE_PROJECTED_SPAN_M
        : TILE_OVERLAP_STEP_M;
    const allOut: Array<{
      view: MapOrientation;
      tileId: string;
      centerE: number;
      centerN: number;
    }> = [];

    if (mosaicSource !== 'published' || !catalog) {
      for (const h of detectInteriorHolesForTiles(grid2x2Cells, view, stepM)) {
        allOut.push({ view, ...h });
      }
      return allOut;
    }

    const isoViews: MapOrientation[] = ['SE', 'SO', 'NO', 'NE'];
    const allBase = Object.values(catalog.tiles).filter((t) => t.variantId === 'base');
    for (const v of isoViews) {
      const forV = allBase.filter((t) => t.view === v);
      if (forV.length < 2) continue;
      const filtered =
        publishedLatticeFilter === 'overlap208'
          ? forV.filter((t) => t.overlapStepM === TILE_OVERLAP_STEP_M)
          : publishedLatticeFilter === 'legacy256'
            ? forV.filter((t) => !t.overlapStepM || t.overlapStepM === TILE_PROJECTED_SPAN_M)
            : selectUnifiedCoverageTiles(forV, v);
      for (const h of detectInteriorHolesForTiles(filtered, v, stepM)) {
        allOut.push({ view: v, ...h });
      }
    }
    return allOut;
  }, [catalog, grid2x2Cells, mosaicSource, publishedLatticeFilter, view]);

  // Active-view subset for cyan dashed indicators on the map canvas
  const detectedMissingHoles = useMemo(
    () => detectedMissingHolesAll4.filter((h) => h.view === view),
    [detectedMissingHolesAll4, view],
  );

  // 1-click unified hole fill across ALL 4 orientations (reuses IGN fetches on opposite pairs + $0 pure ocean)
  const handleFillDetectedHoles = async () => {
    if (batchProgress || stylizing || detectedMissingHolesAll4.length === 0) return;
    const queue = [...detectedMissingHolesAll4];
    const stepM =
      mosaicSource === 'published' && publishedLatticeFilter === 'legacy256'
        ? TILE_PROJECTED_SPAN_M
        : TILE_OVERLAP_STEP_M;

    batchCancelRef.current = false;
    setGrid2x2Error(null);
    let completed = 0;
    let totalCost = 0;
    const touchedViews = new Set<MapOrientation>();
    const bundleCache = new Map<string, { bundle: IgnTileBundle; ortho: HTMLImageElement }>();

    setBatchProgress({
      kind: 'holes',
      done: 0,
      total: queue.length,
      currentLabel: `${queue[0].tileId} (${queue[0].view})`,
    });

    try {
      const renderer = getRealIgnIsoRenderer();
      for (let i = 0; i < queue.length; i++) {
        if (batchCancelRef.current) break;
        const h = queue[i];
        setBatchProgress({
          kind: 'holes',
          done: i,
          total: queue.length,
          currentLabel: `${h.tileId} (${h.view})`,
        });
        try {
          const coordKey = `${Math.round(h.centerE)}_${Math.round(h.centerN)}`;
          let loaded = bundleCache.get(coordKey);
          if (!loaded) {
            const b = await fetchIgnTileBundle(h.centerE, h.centerN);
            const ortho = await loadSameOriginImage(b.orthoUrl);
            loaded = { bundle: b, ortho };
            bundleCache.set(coordKey, loaded);
          }
          const out = renderer.renderTile({
            bundle: loaded.bundle,
            orthoImage: loaded.ortho,
            view: h.view,
            resolutionPx: TILE_NATIVE_PX,
            frustumSpanM: TILE_PROJECTED_SPAN_M,
            renderLayer: 'rebuilt-3d',
          });

          if (skipEmptyOpenWater && isPureOpenWaterRender(out.canvas, loaded.bundle, out.treeCount)) {
            const localWater = applyHomogeneousDAToCanvas(out.canvas, daProfile, TILE_NATIVE_PX, true);
            await publishTilesToCatalog(daProfile.id, [
              {
                sectorId: sector.id,
                centerE: h.centerE,
                centerN: h.centerN,
                view: h.view,
                variantId: 'base',
                daProfileId: daProfile.id,
                engine: 'gemini-1k',
                resolutionPx: TILE_NATIVE_PX,
                dataUrl: localWater.toDataURL('image/jpeg', 0.94),
                costUsd: 0,
                label: `Dalle ${h.centerE} / ${h.centerN} (pleine eau 0 $)`,
                overlapStepM: stepM,
              },
            ]);
            completed++;
            touchedViews.add(h.view);
            continue;
          }

          const { res } = await stylizeBaseWithFidelityGuard({
            mode: 'stylize-base',
            baseImageDataUrl: out.canvas.toDataURL('image/jpeg', 0.88),
            sectorId: sector.id,
            centerE: h.centerE,
            centerN: h.centerN,
            label: `Dalle ${h.centerE} / ${h.centerN}`,
            view: h.view,
            daProfileId: daProfile.id,
            model: geminiModel,
            imageSize: geminiSize,
            customPromptDirective: customStylePrompt,
            autoPersist: true,
            overlapStepM: stepM,
            usePanoramaxMaterials,
            panoramaxUrls: loaded.bundle.panoramaxPhotos.map((p) => p.thumbUrl),
          });
          completed++;
          totalCost += res.costUsd;
          touchedViews.add(h.view);
          if (!batchCancelRef.current) await workerSleep(1200);
        } catch (err) {
          setGrid2x2Error(
            err instanceof Error ? err.message : `Échec sur trou ${h.tileId} (${h.view}).`,
          );
        }
      }

      // Refresh catalog ONCE at the end so mosaic fusion runs a single time and saves cleanly to disk cache!
      const freshCat = await fetchTileCatalog().catch(() => null);
      if (freshCat) setCatalog(freshCat);
      const vLabel = Array.from(touchedViews).join(' · ') || view;
      setBanner(
        `Comblement terminé sur 4 orientations (${vLabel}) : ${completed}/${queue.length} trous comblés · Coût $${totalCost.toFixed(4)}.`,
      );
    } finally {
      setBatchProgress(null);
    }
  };

  // Active-view anomaly map & repair selection set (strictly scoped to active `view` so switching orientations NEVER leaks overlays!)
  const flaggedTileReasons = useMemo(() => {
    const m = new Map<string, string>();
    for (const a of flaggedAnomalies) {
      if (a.view === view) m.set(a.tileId, a.reason);
    }
    return m;
  }, [flaggedAnomalies, view]);

  const repairSelectedTileIdsForActiveView = useMemo(() => {
    const s = new Set<string>();
    const prefix = `${view}:`;
    for (const k of repairSelectedIds) {
      if (k.startsWith(prefix)) s.add(k.slice(prefix.length));
    }
    return s;
  }, [repairSelectedIds, view]);

  const toggleRepairTile = useCallback(
    (tile: { tileId: string }) => {
      const key = makeViewTileKey(view, tile.tileId);
      setRepairSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    },
    [view],
  );

  // Ultra-fast (100% free) visual & ocean/Port d'Arès anomaly detector across ALL 4 isometric views in 1 single pass!
  const handleAuditMosaicAnomalies = async () => {
    if (auditProgress || batchProgress) return;
    const isoViews: MapOrientation[] = ['SE', 'SO', 'NO', 'NE'];
    const allBase = Object.values(catalog?.tiles ?? {}).filter((t) => t.variantId === 'base');
    const perViewInputs: Array<{
      targetView: MapOrientation;
      tiles: Array<{
        tileId: string;
        centerE: number;
        centerN: number;
        styledUrl: string;
        overlapStepM?: number;
      }>;
    }> = [];

    if (mosaicSource === 'published' && allBase.length > 0) {
      for (const v of isoViews) {
        const forV = allBase.filter((t) => t.view === v);
        if (forV.length === 0) continue;
        const unified =
          publishedLatticeFilter === 'overlap208'
            ? forV.filter((t) => t.overlapStepM === TILE_OVERLAP_STEP_M)
            : publishedLatticeFilter === 'legacy256'
              ? forV.filter((t) => !t.overlapStepM || t.overlapStepM === TILE_PROJECTED_SPAN_M)
              : selectUnifiedCoverageTiles(forV, v);
        perViewInputs.push({
          targetView: v,
          tiles: unified.map((t) => ({
            tileId: t.tileId,
            centerE: t.centerE,
            centerN: t.centerN,
            styledUrl: t.imageUrl,
            overlapStepM: t.overlapStepM,
          })),
        });
      }
    } else if (grid2x2Cells.length > 0) {
      perViewInputs.push({
        targetView: view,
        tiles: grid2x2Cells.map((c) => ({
          tileId: c.tileId,
          centerE: c.centerE,
          centerN: c.centerN,
          styledUrl: c.styledUrl,
          overlapStepM: c.overlapStepM,
        })),
      });
    }

    const totalTilesToAudit = perViewInputs.reduce((s, p) => s + p.tiles.length, 0);
    if (totalTilesToAudit === 0) return;

    setGrid2x2Error(null);
    setFlaggedAnomalies([]);
    setAuditProgress({ done: 0, total: totalTilesToAudit });

    try {
      const portResp = await fetch('/api/studio/port-tiles')
        .then((r) => (r.ok ? (r.json() as Promise<{ portTileIds?: string[] }>) : { portTileIds: [] }))
        .catch(() => ({ portTileIds: [] as string[] }));
      const portSet = new Set(portResp.portTileIds ?? []);

      const found: typeof flaggedAnomalies = [];
      const perViewCounts: Record<string, number> = {};
      let completedOffset = 0;

      const oppositeMap: Partial<Record<MapOrientation, MapOrientation>> = {
        SE: 'NO',
        NO: 'SE',
        NE: 'SO',
        SO: 'NE',
      };
      const bucketMapByView = new Map(
        perViewInputs.map((b) => [
          b.targetView,
          new Map(
            b.tiles.map((c) => [
              c.tileId,
              {
                tileId: c.tileId,
                centerE: c.centerE,
                centerN: c.centerN,
                styledUrl: c.styledUrl,
              },
            ]),
          ),
        ]),
      );

      for (const bucket of perViewInputs) {
        const oppView = oppositeMap[bucket.targetView];
        const oppTilesMap = oppView ? bucketMapByView.get(oppView) : undefined;
        const visualAnomalies = await auditMosaicVisualAnomalies(
          bucket.tiles.map((c) => ({
            tileId: c.tileId,
            centerE: c.centerE,
            centerN: c.centerN,
            styledUrl: c.styledUrl,
          })),
          bucket.targetView,
          portSet,
          (done) => setAuditProgress({ done: completedOffset + done, total: totalTilesToAudit }),
          oppTilesMap,
        );
        completedOffset += bucket.tiles.length;

        const byId = new Map(bucket.tiles.map((c, idx) => [c.tileId, { ...c, slot: `#${idx + 1}` }]));
        perViewCounts[bucket.targetView] = visualAnomalies.length;
        for (const a of visualAnomalies) {
          const cell = byId.get(a.tileId);
          if (!cell) continue;
          found.push({
            view: bucket.targetView,
            tileId: cell.tileId,
            centerE: cell.centerE,
            centerN: cell.centerN,
            slot: cell.slot,
            overlapStepM: cell.overlapStepM,
            reason: a.reason,
          });
        }
      }

      setFlaggedAnomalies(found);
      // Automatically pre-select all detected anomalous tiles across ALL 4 views (view-scoped keys!)
      setRepairSelectedIds(new Set(found.map((f) => makeViewTileKey(f.view, f.tileId))));

      const breakdown = perViewInputs
        .map((p) => `${p.targetView} : ${perViewCounts[p.targetView] ?? 0}`)
        .join(' · ');
      setBanner(
        found.length === 0
          ? `Audit visuel 4 orientations terminé (${totalTilesToAudit} dalles analysées) : aucune anomalie majeure détectée.`
          : `Audit 4 orientations terminé (${totalTilesToAudit} dalles) : ${found.length} anomalie(s) détectée(s) (${breakdown}) — surlignées par vue sur la carte, prêtes à être corrigées en 1 clic.`,
      );
    } finally {
      setAuditProgress(null);
    }
  };

  const publishedIsoViews = useMemo(() => {
    const isoViews: MapOrientation[] = ['SE', 'SO', 'NO', 'NE'];
    const tilesList = Object.values(catalog?.tiles ?? {});
    return isoViews.filter((v) => tilesList.some((t) => t.view === v && t.variantId === 'base'));
  }, [catalog]);

  // Reference footprint & per-orientation coverage for all 4 isometric views (SE, SO, NO, NE)
  const isoCoverageSummary = useMemo(() => {
    const isoViews: MapOrientation[] = ['SE', 'SO', 'NO', 'NE'];
    const allBase = Object.values(catalog?.tiles ?? {}).filter((t) => t.variantId === 'base');
    const byView = new Map<MapOrientation, typeof allBase>();
    for (const v of isoViews) {
      byView.set(v, allBase.filter((t) => t.view === v));
    }
    // Lock canonical reference orientation to SE whenever SE has published tiles
    // (fallback NO -> NE -> SO only if SE is empty) so completing NE/SO on the 208 m grid
    // NEVER flips refView to NE and NEVER triggers a phantom ping-pong loop back onto SE/NO!
    const canonicalOrder: MapOrientation[] = ['SE', 'NO', 'NE', 'SO'];
    const refView: MapOrientation =
      canonicalOrder.find((v) => (byView.get(v)?.length ?? 0) > 0) ?? 'SE';
    const refTiles = byView.get(refView) ?? [];

    const perView = isoViews.map((v) => {
      const existing = byView.get(v) ?? [];
      const unifiedExistingCount = selectUnifiedCoverageTiles(existing, v).length;
      if (refTiles.length === 0) {
        return {
          view: v,
          publishedCount: unifiedExistingCount,
          coveredCount: 0,
          targetTotal: 0,
          pendingTiles: [] as Array<{ tileId: string; centerE: number; centerN: number }>,
        };
      }
      if (v === refView) {
        return {
          view: v,
          publishedCount: unifiedExistingCount,
          coveredCount: unifiedExistingCount,
          targetTotal: unifiedExistingCount,
          pendingTiles: [] as Array<{ tileId: string; centerE: number; centerN: number }>,
        };
      }
      const targetGrid = projectFootprintToTargetView(
        refTiles,
        refView,
        v,
        TILE_OVERLAP_STEP_M,
      );
      const existingGeminiForView = existing.filter((t) => t.engine !== 'ign-3d-rebuilt');
      const pendingTiles = targetGrid.filter(
        (t) => !isTileFootprintCovered(t, existingGeminiForView, v),
      );
      const coveredCount = Math.max(0, targetGrid.length - pendingTiles.length);
      return {
        view: v,
        publishedCount: unifiedExistingCount,
        coveredCount,
        targetTotal: targetGrid.length,
        pendingTiles,
      };
    });

    const refUniqueCount = selectUnifiedCoverageTiles(refTiles, refView).length;
    return { refView, refCount: refUniqueCount, refTiles, perView };
  }, [catalog]);

  // Economical hybrid 2K/1K Mega-Tile plan for completing all missing tiles across all 4 isometric views
  const pipelineMegaPlan = useMemo(() => {
    const targetsByView = new Map<
      MapOrientation,
      Array<{ tileId: string; centerE: number; centerN: number }>
    >();
    for (const pv of isoCoverageSummary.perView) {
      if (pv.pendingTiles.length > 0) {
        targetsByView.set(pv.view, pv.pendingTiles);
      }
    }
    return planOptimalMegaBlocksForTargets({
      targetsByView,
      footprintTiles: isoCoverageSummary.refTiles,
      footprintView: isoCoverageSummary.refView,
      existingByView: existingGeminiByView,
      blockStepM: 464,
      overwrite: false,
    });
  }, [isoCoverageSummary, existingGeminiByView]);

  // Resumable 1-click generator for NO, NE, or SO (individually OR in exact 1-to-1 opposite pairs e.g. NE + SO)
  // Every tile is automatically fidelity-checked and persisted/published directly to the Public Viewer before final fusion!
  const handleGenerateIsoViewFromReference = async (
    targetView: MapOrientation,
    limit = 0,
    pairedOpposite = false,
  ) => {
    if (batchProgress || stylizing) return;
    const oppositeMap: Partial<Record<MapOrientation, MapOrientation>> = {
      SE: 'NO',
      NO: 'SE',
      NE: 'SO',
      SO: 'NE',
    };
    const oppositeView = pairedOpposite ? oppositeMap[targetView] : undefined;
    const targetViews: MapOrientation[] = oppositeView ? [targetView, oppositeView] : [targetView];

    const entryPrimary = isoCoverageSummary.perView.find((p) => p.view === targetView);
    const entryOpposite = oppositeView
      ? isoCoverageSummary.perView.find((p) => p.view === oppositeView)
      : undefined;

    // Build per-coordinate work items so IGN + Ortho is fetched ONCE per geographic tile for both opposite views
    const byTileId = new Map<
      string,
      { tileId: string; centerE: number; centerN: number; views: MapOrientation[] }
    >();
    const addPending = (
      list: Array<{ tileId: string; centerE: number; centerN: number }> | undefined,
      v: MapOrientation,
    ) => {
      if (!list) return;
      for (const item of list) {
        const existing = byTileId.get(item.tileId);
        if (existing) {
          if (!existing.views.includes(v)) existing.views.push(v);
        } else {
          byTileId.set(item.tileId, { ...item, views: [v] });
        }
      }
    };
    addPending(entryPrimary?.pendingTiles, targetView);
    if (oppositeView) addPending(entryOpposite?.pendingTiles, oppositeView);

    const allCoordItems = Array.from(byTileId.values());
    if (allCoordItems.length === 0) return;

    const coordQueue = limit > 0 ? allCoordItems.slice(0, limit) : allCoordItems;
    const totalImages = coordQueue.reduce((sum, item) => sum + item.views.length, 0);
    batchCancelRef.current = false;
    setGrid2x2Error(null);
    let processed = 0;
    let completed = 0;
    let failedCount = 0;
    let consecutiveFailures = 0;
    let totalCost = 0;

    setBatchProgress({
      kind: 'view_clone',
      done: 0,
      total: totalImages,
      currentLabel: `${coordQueue[0].tileId} (${coordQueue[0].views[0]})`,
    });

    try {
      const renderer = getRealIgnIsoRenderer();
      outer: for (const t of coordQueue) {
        if (batchCancelRef.current) break;

        // Single IGN + Ortho fetch shared across opposite views on the exact same 1-to-1 lattice
        let b: IgnTileBundle;
        let ortho: HTMLImageElement;
        try {
          b = await fetchIgnTileBundle(t.centerE, t.centerN);
          ortho = await loadSameOriginImage(b.orthoUrl);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Erreur chargement IGN.';
          failedCount += t.views.length;
          processed += t.views.length;
          consecutiveFailures++;
          if (consecutiveFailures >= 5) {
            setGrid2x2Error(
              `Génération ${targetViews.join(' + ')} mise en pause après 5 erreurs consécutives (${completed}/${totalImages} publiées) : ${errMsg}. Cliquez à nouveau pour reprendre exactement où vous en étiez.`,
            );
            break outer;
          }
          continue;
        }

        for (const v of t.views) {
          if (batchCancelRef.current) break outer;
          setBatchProgress({
            kind: 'view_clone',
            done: processed,
            total: totalImages,
            currentLabel: `${t.tileId} (${v})`,
          });

          let ok = false;
          let lastErr = '';
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (batchCancelRef.current) break outer;
            try {
              const out = renderer.renderTile({
                bundle: b,
                orthoImage: ortho,
                view: v,
                resolutionPx: TILE_NATIVE_PX,
                frustumSpanM: TILE_PROJECTED_SPAN_M,
                renderLayer: 'rebuilt-3d',
              });
              const { res } = await stylizeBaseWithFidelityGuard({
                mode: 'stylize-base',
                baseImageDataUrl: out.canvas.toDataURL('image/jpeg', 0.88),
                sectorId: sector.id,
                centerE: t.centerE,
                centerN: t.centerN,
                label: `Dalle ${t.centerE} / ${t.centerN}`,
                view: v,
                daProfileId: daProfile.id,
                model: geminiModel,
                imageSize: geminiSize,
                customPromptDirective: customStylePrompt,
                autoPersist: true,
                overlapStepM: TILE_OVERLAP_STEP_M,
                usePanoramaxMaterials,
                panoramaxUrls: b.panoramaxPhotos.map((p) => p.thumbUrl),
              });
              completed++;
              consecutiveFailures = 0;
              totalCost += res.costUsd;
              ok = true;
              break;
            } catch (err) {
              lastErr = err instanceof Error ? err.message : 'Erreur Gemini.';
              if (attempt < 2 && !batchCancelRef.current) {
                setBatchProgress({
                  kind: 'view_clone',
                  done: processed,
                  total: totalImages,
                  currentLabel: `${t.tileId} (${v} · nouvel essai…)`,
                });
                await new Promise((r) => setTimeout(r, 7000));
              }
            }
          }

          processed++;
          if (!ok && !batchCancelRef.current) {
            failedCount++;
            consecutiveFailures++;
            if (consecutiveFailures >= 5) {
              setGrid2x2Error(
                `Génération ${targetViews.join(' + ')} mise en pause après 5 erreurs consécutives (${completed}/${totalImages} publiées) : ${lastErr}. Cliquez à nouveau pour reprendre exactement où vous en étiez.`,
              );
              break outer;
            }
          }
        }
      }

      const freshCat = await fetchTileCatalog().catch(() => null);
      if (freshCat) setCatalog(freshCat);
      setView(targetView);
      setMosaicSource('published');

      if (consecutiveFailures < 5) {
        const totalPendingBefore =
          (entryPrimary?.pendingTiles.length ?? 0) + (entryOpposite?.pendingTiles.length ?? 0);
        const rem = Math.max(0, totalPendingBefore - completed);
        const labelViews = oppositeView ? `Paire ${targetView} + ${oppositeView}` : `Vue ${targetView}`;
        setBanner(
          `${labelViews} : ${completed}/${totalImages} dalles générées, vérifiées (garde-fou IGN) et publiées dans la Visionneuse · Coût $${totalCost.toFixed(4)}${rem > 0 ? ` · ${rem} restantes (reprise automatique)` : ' · Couverture complète ✓'}${failedCount > 0 ? ` · ${failedCount} en échec` : ''}.`,
        );
      }
    } finally {
      setBatchProgress(null);
    }
  };

  // 1-CLICK FULL AUTOMATED 4-VIEW PIPELINE:
  // Phase 1: Prune 100%-buried legacy duplicates
  // Phase 2: Generate all remaining tiles across the 4 isometric views (SE, NO, NE, SO) by 1-to-1 opposite pairs with IGN fidelity guard
  // Phase 3: Detect & fill any interior holes + audit inter-tile visual coherence & auto-repair critical anomalies across all 4 views
  // Phase 4: Run 3-band multi-scale fusion + global radiometric homogenization & save permanently to disk cache for all 4 views
  const handleRunFull4ViewPipeline = async () => {
    if (batchProgress || stylizing || isoCoverageSummary.refCount === 0) return;
    batchCancelRef.current = false;
    setGrid2x2Error(null);

    const isoViews: MapOrientation[] = ['SE', 'NO', 'NE', 'SO'];
    const strictRepairDirective = [
      customStylePrompt,
      'CORRECTION STRICTE : respecte au pixel près la géométrie IGN/Cadastre/OSM, les hauteurs LiDAR HD exactes et la micro-texture fine de la référence Master (aucun lissage, aucune hallucination, aucun lotissement inventé).',
    ]
      .filter(Boolean)
      .join(' ');

    let prunedCount = 0;
    let generatedCount = 0;
    let holesFilledCount = 0;
    let anomaliesRepairedCount = 0;
    let fusedViewsCount = 0;
    let failedCount = 0;
    let totalCost = 0;
    let stoppedByError = false;

    let wakeLock: { release: () => Promise<void> } | null = null;
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
      };
      if (nav.wakeLock) {
        wakeLock = await nav.wakeLock.request('screen').catch(() => null);
      }

      const sleepCancellable = async (
        seconds: number,
        phase: string,
        done: number,
        total: number,
        reason: string,
      ) => {
        for (let s = seconds; s > 0; s--) {
          if (batchCancelRef.current) return;
          setBatchProgress({
            kind: 'full_pipeline',
            phase,
            done,
            total,
            currentLabel: `${reason} · reprise auto dans ${s} s`,
          });
          await workerSleep(1000);
        }
      };

      const mergePersistedTileLive = (
        meta: NonNullable<Awaited<ReturnType<typeof runGeminiTileStylize>>['persistedMeta']>,
      ) => {
        setCatalog((prev) => {
          if (!prev) return prev;
          const nextTiles = { ...prev.tiles, [meta.key]: meta };
          const list = Object.values(nextTiles);
          return {
            ...prev,
            tiles: nextTiles,
            tileCount: list.length,
            totalApiCostUsd: Number(
              list.reduce((s, item) => s + (item.costUsd || 0), 0).toFixed(4),
            ),
            publishedAt: meta.generatedAt,
          };
        });
      };

      // PHASE 1: Clean buried legacy duplicates before building/fusing
      let workingCatalog = catalog;
      if (totalBuriedDuplicates > 0) {
        setBatchProgress({
          kind: 'full_pipeline',
          phase: 'Étape 1/4 · Nettoyage doublons',
          done: 0,
          total: 1,
          currentLabel: `${totalBuriedDuplicates} doublons recouverts`,
        });
        const pruneRes = await pruneDuplicateTiles();
        prunedCount = pruneRes.removedCount;
        workingCatalog = pruneRes.catalog;
        setCatalog(pruneRes.catalog);
      }
      if (batchCancelRef.current) return;

      // PHASE 2: Generate all pending tiles across SE/NO and NE/SO using optimal hybrid 2K Mega-Tile + auto-1K packing
      // Strictly clipped to the canonical reference footprint (SE) with full per-quadrant IGN fidelity guard.
      const allBase0 = Object.values(workingCatalog?.tiles ?? {}).filter(
        (t) => t.variantId === 'base',
      );
      const canonicalOrder: MapOrientation[] = ['SE', 'NO', 'NE', 'SO'];
      const refView: MapOrientation =
        canonicalOrder.find((v) => allBase0.some((t) => t.view === v)) ?? 'SE';
      const refTiles = allBase0.filter((t) => t.view === refView);

      const liveCoveredByView = new Map<
        MapOrientation,
        Array<{ tileId?: string; centerE: number; centerN: number }>
      >();
      const phase2TargetsByView = new Map<
        MapOrientation,
        Array<{ tileId: string; centerE: number; centerN: number }>
      >();

      for (const v of isoViews) {
        const existingGeminiForView = allBase0
          .filter((t) => t.view === v && t.engine !== 'ign-3d-rebuilt')
          .map((t) => ({ tileId: t.tileId, centerE: t.centerE, centerN: t.centerN }));
        liveCoveredByView.set(v, [...existingGeminiForView]);

        const grid =
          v === refView
            ? selectUnifiedCoverageTiles(refTiles, refView).map((t) => ({
                tileId: t.tileId,
                centerE: t.centerE,
                centerN: t.centerN,
              }))
            : projectFootprintToTargetView(refTiles, refView, v, TILE_OVERLAP_STEP_M);

        const pending = grid.filter((item) => !isTileFootprintCovered(item, existingGeminiForView, v));
        if (pending.length > 0) phase2TargetsByView.set(v, pending);
      }

      const phase2Plan = planOptimalMegaBlocksForTargets({
        targetsByView: phase2TargetsByView,
        footprintTiles: refTiles,
        footprintView: refView,
        existingByView: liveCoveredByView,
        blockStepM: 464,
        overwrite: false,
      });

      const phase2Total = phase2Plan.totalCalls;
      const renderer = getRealIgnIsoRenderer();

      if (phase2Total > 0) {
        let processed = 0;
        let consecutiveFailures = 0;
        let cooldownWaves = 0;
        const MAX_COOLDOWN_WAVES = 12;
        const retryLaterBlocks: PlannedMegaBlock[] = [];

        const runMegaBlockList = async (list: PlannedMegaBlock[], isCatchUpPass: boolean) => {
          const phaseLabel = isCatchUpPass
            ? 'Étape 2/4 · Rattrapage blocs en échec'
            : 'Étape 2/4 · Génération 4 vues (Méga-Dalles 2K/1K + garde-fou IGN)';

          for (let bi = 0; bi < list.length; bi++) {
            if (batchCancelRef.current) return;
            const blk = list[bi];
            const needsFull2x2 = blk.viewPlans.some((vp) => vp.mode === '2k');
            const requiredQuadIds = new Set<string>();
            if (needsFull2x2) {
              for (const q of blk.quadrants) requiredQuadIds.add(q.tileId);
            } else {
              for (const vp of blk.viewPlans) {
                for (const id of vp.activeQuadIds) requiredQuadIds.add(id);
              }
            }

            // Fetch required IGN bundles ONCE per block (shared across opposite views SE<->NO or NE<->SO)
            const loadedByTileId = new Map<
              string,
              {
                q: (typeof blk.quadrants)[number];
                bundleData: IgnTileBundle;
                orthoImg: HTMLImageElement;
              }
            >();
            let ignErr = '';
            try {
              for (const q of blk.quadrants) {
                if (!requiredQuadIds.has(q.tileId)) continue;
                if (batchCancelRef.current) return;
                let loaded: { bundleData: IgnTileBundle; orthoImg: HTMLImageElement } | null = null;
                for (let ignTry = 1; ignTry <= 3; ignTry++) {
                  if (batchCancelRef.current) return;
                  try {
                    const bundleData = await fetchIgnTileBundle(q.centerE, q.centerN);
                    const orthoImg = await loadSameOriginImage(bundleData.orthoUrl);
                    loaded = { bundleData, orthoImg };
                    break;
                  } catch (err) {
                    ignErr = err instanceof Error ? err.message : 'Erreur chargement IGN.';
                    if (ignTry < 3) {
                      await sleepCancellable(
                        ignTry * 5,
                        phaseLabel,
                        Math.min(processed, phase2Total),
                        phase2Total,
                        `${q.tileId} (IGN essai ${ignTry}/3)`,
                      );
                    }
                  }
                }
                if (!loaded) throw new Error(ignErr || `Erreur chargement IGN ${q.tileId}`);
                loadedByTileId.set(q.tileId, { q, ...loaded });
              }
            } catch (err) {
              ignErr = err instanceof Error ? err.message : 'Erreur chargement IGN.';
              if (!isCatchUpPass) {
                retryLaterBlocks.push(blk);
                processed += blk.viewPlans.length;
              } else {
                failedCount += blk.viewPlans.length;
              }
              consecutiveFailures++;
              if (consecutiveFailures >= 3) {
                if (cooldownWaves < MAX_COOLDOWN_WAVES) {
                  cooldownWaves++;
                  consecutiveFailures = 0;
                  const waitSec = Math.min(180, 35 + cooldownWaves * 20);
                  await sleepCancellable(
                    waitSec,
                    phaseLabel,
                    Math.min(processed, phase2Total),
                    phase2Total,
                    `Pause anti-surcharge #${cooldownWaves} (${ignErr.slice(0, 48)})`,
                  );
                  if (!batchCancelRef.current) {
                    if (!isCatchUpPass) {
                      retryLaterBlocks.pop();
                      processed = Math.max(0, processed - blk.viewPlans.length);
                    } else {
                      failedCount = Math.max(0, failedCount - blk.viewPlans.length);
                    }
                    bi--;
                  }
                  continue;
                }
                stoppedByError = true;
                setGrid2x2Error(
                  `Pipeline mis en pause après ${MAX_COOLDOWN_WAVES} cycles de récupération (${generatedCount} dalles sauvegardées) : ${ignErr}. Relancez le bouton pour reprendre exactement où vous en étiez.`,
                );
                return;
              }
              continue;
            }

            const failedViewPlans: typeof blk.viewPlans = [];
            for (const vp of blk.viewPlans) {
              if (batchCancelRef.current) return;
              const targetV = vp.view;
              const liveList = liveCoveredByView.get(targetV) ?? [];
              const activeUncoveredIds = vp.activeQuadIds.filter((id) => {
                const entry = loadedByTileId.get(id);
                return entry ? !isTileFootprintCovered(entry.q, liveList, targetV) : false;
              });

              if (activeUncoveredIds.length === 0) {
                if (!isCatchUpPass) processed++;
                continue;
              }

              setBatchProgress({
                kind: 'full_pipeline',
                phase: phaseLabel,
                done: Math.min(processed, phase2Total),
                total: phase2Total,
                currentLabel: `${activeUncoveredIds.length > 1 ? 'Méga-Dalle 2K' : 'Dalle 1K'} (${targetV} · ${activeUncoveredIds.length} dalle${activeUncoveredIds.length > 1 ? 's' : ''})`,
              });

              let ok = false;
              let lastErr = '';
              for (let attempt = 1; attempt <= 3; attempt++) {
                if (batchCancelRef.current) return;
                try {
                  const resExec = await executeSmartMegaBlockView({
                    blk,
                    targetView: targetV,
                    activeQuadIds: activeUncoveredIds,
                    loadedByTileId,
                    renderer,
                    targetStepMeta: TILE_OVERLAP_STEP_M,
                  });
                  for (const saved of resExec.savedTiles) {
                    liveList.push({
                      tileId: saved.tileId,
                      centerE: saved.centerE,
                      centerN: saved.centerN,
                    });
                  }
                  if (resExec.updatedCatalog) {
                    setCatalog(resExec.updatedCatalog);
                  } else if (resExec.persistedMeta) {
                    mergePersistedTileLive(resExec.persistedMeta);
                  }
                  generatedCount += resExec.savedTiles.length;
                  totalCost += resExec.costUsd;
                  consecutiveFailures = 0;
                  cooldownWaves = 0;
                  ok = true;
                  break;
                } catch (err) {
                  lastErr = err instanceof Error ? err.message : 'Erreur Gemini.';
                  if (attempt < 3 && !batchCancelRef.current) {
                    const retryWaitSec = attempt === 1 ? 6 : 15;
                    await sleepCancellable(
                      retryWaitSec,
                      phaseLabel,
                      Math.min(processed, phase2Total),
                      phase2Total,
                      `Bloc ${targetV} · essai ${attempt}/3`,
                    );
                  }
                }
              }

              if (!isCatchUpPass) processed++;
              if (!ok && !batchCancelRef.current) {
                failedViewPlans.push(vp);
                consecutiveFailures++;
                if (consecutiveFailures >= 3) {
                  if (cooldownWaves < MAX_COOLDOWN_WAVES) {
                    cooldownWaves++;
                    consecutiveFailures = 0;
                    const waitSec = Math.min(180, 40 + cooldownWaves * 20);
                    await sleepCancellable(
                      waitSec,
                      phaseLabel,
                      Math.min(processed, phase2Total),
                      phase2Total,
                      `Backend/API occupé · pause #${cooldownWaves}`,
                    );
                  } else {
                    stoppedByError = true;
                    setGrid2x2Error(
                      `Pipeline mis en pause après ${MAX_COOLDOWN_WAVES} cycles de récupération (${generatedCount} dalles sauvegardées) : ${lastErr}. Relancez le bouton pour reprendre exactement où vous en étiez.`,
                    );
                    return;
                  }
                }
              }
            }

            if (failedViewPlans.length > 0) {
              if (!isCatchUpPass) {
                retryLaterBlocks.push({ ...blk, viewPlans: failedViewPlans });
              } else {
                failedCount += failedViewPlans.length;
              }
            }
          }
        };

        await runMegaBlockList(phase2Plan.blocks, false);
        if (!batchCancelRef.current && !stoppedByError && retryLaterBlocks.length > 0) {
          await runMegaBlockList(retryLaterBlocks, true);
        }
      }

      if (batchCancelRef.current || stoppedByError) {
        const partialCat = await fetchTileCatalog().catch(() => null);
        if (partialCat) setCatalog(partialCat);
        if (!stoppedByError) {
          setBanner(
            `Pipeline mis en pause (${generatedCount} dalles générées · $${totalCost.toFixed(4)}). Relancez « Tout lancer » pour reprendre automatiquement.`,
          );
        }
        return;
      }

      // PHASE 3: Check & fill interior holes + visual coherence audit & auto-repair across all 4 views
      const freshAfterGen = await fetchTileCatalog().catch(() => workingCatalog);
      const portResp = await fetch('/api/studio/port-tiles')
        .then((r) => (r.ok ? (r.json() as Promise<{ portTileIds?: string[] }>) : { portTileIds: [] }))
        .catch(() => ({ portTileIds: [] as string[] }));
      const portSet = new Set(portResp.portTileIds ?? []);

      for (let vi = 0; vi < isoViews.length; vi++) {
        if (batchCancelRef.current) break;
        const v = isoViews[vi];
        const allForV = Object.values(freshAfterGen?.tiles ?? {}).filter(
          (t) => t.view === v && t.variantId === 'base',
        );
        const unifiedForV = selectUnifiedCoverageTiles(allForV, v);
        if (unifiedForV.length < 4) continue;

        // 3a) Detect & fill any interior holes
        setBatchProgress({
          kind: 'full_pipeline',
          phase: `Étape 3/4 · Contrôle trous & cohérence (${v})`,
          done: vi,
          total: isoViews.length,
          currentLabel: `Recherche de trous sur ${v} (${unifiedForV.length} dalles)`,
        });
        const holes = detectInteriorHolesForTiles(unifiedForV, v, TILE_OVERLAP_STEP_M);
        for (let hi = 0; hi < holes.length; hi++) {
          if (batchCancelRef.current) break;
          const h = holes[hi];
          setBatchProgress({
            kind: 'full_pipeline',
            phase: `Étape 3/4 · Comblement trous (${v})`,
            done: hi,
            total: holes.length,
            currentLabel: `${h.tileId} (${v})`,
          });
          try {
            const b = await fetchIgnTileBundle(h.centerE, h.centerN);
            const ortho = await loadSameOriginImage(b.orthoUrl);
            const out = renderer.renderTile({
              bundle: b,
              orthoImage: ortho,
              view: v,
              resolutionPx: TILE_NATIVE_PX,
              frustumSpanM: TILE_PROJECTED_SPAN_M,
              renderLayer: 'rebuilt-3d',
            });
            const { res } = await stylizeBaseWithFidelityGuard({
              mode: 'stylize-base',
              baseImageDataUrl: out.canvas.toDataURL('image/jpeg', 0.88),
              sectorId: sector.id,
              centerE: h.centerE,
              centerN: h.centerN,
              label: `Dalle ${h.centerE} / ${h.centerN}`,
              view: v,
              daProfileId: daProfile.id,
              model: geminiModel,
              imageSize: geminiSize,
              customPromptDirective: customStylePrompt,
              autoPersist: true,
              overlapStepM: TILE_OVERLAP_STEP_M,
              usePanoramaxMaterials,
              panoramaxUrls: b.panoramaxPhotos.map((p) => p.thumbUrl),
            });
            holesFilledCount++;
            totalCost += res.costUsd;
          } catch {
            failedCount++;
          }
        }
        if (batchCancelRef.current) break;

        // 3b) Visual coherence + cross-view 180° audit across the view + strict auto-repair of flagged anomalies (capped at 20/view)
        const oppViewForAudit: MapOrientation | undefined =
          v === 'NO' ? 'SE' : v === 'SE' ? 'NO' : v === 'SO' ? 'NE' : v === 'NE' ? 'SO' : undefined;
        const oppTilesForAudit = oppViewForAudit
          ? new Map(
              selectUnifiedCoverageTiles(
                Object.values(freshAfterGen?.tiles ?? {}).filter(
                  (t) => t.view === oppViewForAudit && t.variantId === 'base',
                ),
                oppViewForAudit,
              ).map((t) => [
                t.tileId,
                {
                  tileId: t.tileId,
                  centerE: t.centerE,
                  centerN: t.centerN,
                  styledUrl: t.imageUrl,
                },
              ]),
            )
          : undefined;
        const anomalies = await auditMosaicVisualAnomalies(
          unifiedForV.map((t) => ({
            tileId: t.tileId,
            centerE: t.centerE,
            centerN: t.centerN,
            styledUrl: t.imageUrl,
          })),
          v,
          portSet,
          (done, total) =>
            setBatchProgress({
              kind: 'full_pipeline',
              phase: `Étape 3/4 · Audit cohérence (${v})`,
              done,
              total,
              currentLabel: `Vérification ${v} (${done}/${total})`,
            }),
          oppTilesForAudit,
        );

        const toRepair = anomalies.slice(0, 20);
        const tileById = new Map(unifiedForV.map((t) => [t.tileId, t]));
        for (let ai = 0; ai < toRepair.length; ai++) {
          if (batchCancelRef.current) break;
          const anom = toRepair[ai];
          const meta = tileById.get(anom.tileId);
          if (!meta) continue;
          setBatchProgress({
            kind: 'full_pipeline',
            phase: `Étape 3/4 · Réparation cohérence (${v})`,
            done: ai,
            total: toRepair.length,
            currentLabel: `${meta.tileId} (${v})`,
          });
          try {
            const b = await fetchIgnTileBundle(meta.centerE, meta.centerN, true);
            const ortho = await loadSameOriginImage(b.orthoUrl);
            const out = renderer.renderTile({
              bundle: b,
              orthoImage: ortho,
              view: v,
              resolutionPx: TILE_NATIVE_PX,
              frustumSpanM: TILE_PROJECTED_SPAN_M,
              renderLayer: 'rebuilt-3d',
            });
            const { res } = await stylizeBaseWithFidelityGuard({
              mode: 'stylize-base',
              baseImageDataUrl: out.canvas.toDataURL('image/jpeg', 0.88),
              sectorId: sector.id,
              centerE: meta.centerE,
              centerN: meta.centerN,
              label: `Dalle ${meta.centerE} / ${meta.centerN}`,
              view: v,
              daProfileId: daProfile.id,
              model: geminiModel,
              imageSize: geminiSize,
              customPromptDirective: strictRepairDirective,
              autoPersist: true,
              overlapStepM: meta.overlapStepM ?? TILE_OVERLAP_STEP_M,
              usePanoramaxMaterials,
              panoramaxUrls: b.panoramaxPhotos.map((p) => p.thumbUrl),
            });
            anomaliesRepairedCount++;
            totalCost += res.costUsd;
          } catch {
            failedCount++;
          }
        }
      }

      if (batchCancelRef.current) {
        const partialCat = await fetchTileCatalog().catch(() => null);
        if (partialCat) setCatalog(partialCat);
        setBanner(
          `Pipeline mis en pause après vérification (${generatedCount} dalles, ${holesFilledCount} trous, ${anomaliesRepairedCount} corrections · $${totalCost.toFixed(4)}).`,
        );
        return;
      }

      // PHASE 4: Single final 3-band fusion + radiometric homogenization & disk cache across all 4 isometric views!
      const finalCatalog = await fetchTileCatalog().catch(() => freshAfterGen);
      if (finalCatalog) {
        for (let vi = 0; vi < isoViews.length; vi++) {
          if (batchCancelRef.current) break;
          const v = isoViews[vi];
          const unifiedForV = selectUnifiedCoverageTiles(
            Object.values(finalCatalog.tiles).filter((t) => t.view === v && t.variantId === 'base'),
            v,
          );
          if (unifiedForV.length < 2) continue;
          setBatchProgress({
            kind: 'full_pipeline',
            phase: `Étape 4/4 · Fusion & homogénéisation (${vi + 1}/${isoViews.length})`,
            done: vi,
            total: isoViews.length,
            currentLabel: `Vue ${v} (${unifiedForV.length} dalles → cache disque)`,
          });
          try {
            await buildSeamlessBlendedMosaic(
              unifiedForV.map((t) => ({
                key: t.key,
                tileId: t.tileId,
                centerE: t.centerE,
                centerN: t.centerN,
                imageUrl: t.imageUrl,
                isGemini: t.engine !== 'ign-3d-rebuilt',
              })),
              v,
              undefined,
              { unifyOcean: true },
            );
            fusedViewsCount++;
          } catch {
            // Non-fatal: individual view will still blend on demand
          }
        }
        setCatalog(finalCatalog);
      }

      setMosaicSource('published');
      const parts: string[] = [];
      if (prunedCount > 0) parts.push(`${prunedCount} doublons archivés`);
      if (generatedCount > 0) parts.push(`${generatedCount} dalles générées`);
      parts.push(`${holesFilledCount} trou(s) comblé(s)`);
      parts.push(`${anomaliesRepairedCount} anomalie(s) corrigée(s)`);
      parts.push(`${fusedViewsCount}/4 vues fusionnées & homogénéisées en cache disque`);
      if (failedCount > 0) parts.push(`${failedCount} en échec`);
      setBanner(
        `Pipeline complet terminé : ${parts.join(' · ')} · Coût $${totalCost.toFixed(4)}.`,
      );
    } finally {
      if (wakeLock) {
        wakeLock.release().catch(() => {});
      }
      setBatchProgress(null);
    }
  };

  // Resolve concrete repair jobs across all 4 isometric orientations (supports `${view}:${tileId}` keys)
  const buildRepairJobs = useCallback(
    (rawKeys: string[]) => {
      const catalogList = Object.values(catalog?.tiles ?? {});
      const catalogByViewTile = new Map<string, (typeof catalogList)[number]>();
      for (const ct of catalogList) {
        if (ct.variantId === 'base') {
          catalogByViewTile.set(makeViewTileKey(ct.view, ct.tileId), ct);
        }
      }
      const cellById = new Map(grid2x2Cells.map((c) => [c.tileId, c]));

      const jobs: Array<{
        sourceKey: string;
        tileId: string;
        centerE: number;
        centerN: number;
        targetView: MapOrientation;
        overlapStepM: number;
      }> = [];
      const seenKeys = new Set<string>();

      const pushJob = (job: (typeof jobs)[number]) => {
        const k = `${job.tileId}_${job.targetView}`;
        if (seenKeys.has(k)) return;
        seenKeys.add(k);
        jobs.push(job);
      };

      const isoViews: MapOrientation[] = ['SE', 'SO', 'NO', 'NE'];

      for (const rawKey of rawKeys) {
        const { tileView, tileId } = parseViewTileKey(rawKey, view);
        const catHit = catalogByViewTile.get(makeViewTileKey(tileView, tileId));
        const cellHit = tileView === view ? cellById.get(tileId) : undefined;
        const centerE = catHit?.centerE ?? cellHit?.centerE;
        const centerN = catHit?.centerN ?? cellHit?.centerN;
        if (centerE === undefined || centerN === undefined) continue;

        const overlapStepM = catHit?.overlapStepM ?? cellHit?.overlapStepM ?? TILE_OVERLAP_STEP_M;
        pushJob({
          sourceKey: makeViewTileKey(tileView, tileId),
          tileId,
          centerE,
          centerN,
          targetView: tileView,
          overlapStepM,
        });

        if (repairScope === 'all_iso') {
          for (const targetView of isoViews) {
            if (targetView === tileView) continue;
            // Match exact tileId first, else closest published tile in that isometric view within 140 m
            let bestMatch: (typeof catalogList)[number] | null = null;
            let bestDist = 141;
            for (const ct of catalogList) {
              if (ct.view !== targetView || ct.variantId !== 'base') continue;
              if (ct.tileId === tileId) {
                bestMatch = ct;
                bestDist = 0;
                break;
              }
              const d = Math.hypot(ct.centerE - centerE, ct.centerN - centerN);
              if (d < bestDist) {
                bestDist = d;
                bestMatch = ct;
              }
            }
            if (bestMatch) {
              pushJob({
                sourceKey: makeViewTileKey(targetView, bestMatch.tileId),
                tileId: bestMatch.tileId,
                centerE: bestMatch.centerE,
                centerN: bestMatch.centerN,
                targetView,
                overlapStepM: bestMatch.overlapStepM ?? TILE_OVERLAP_STEP_M,
              });
            }
          }
        }
      }

      return jobs;
    },
    [grid2x2Cells, catalog, view, repairScope],
  );

  const activeRepairJobsCount = useMemo(
    () => buildRepairJobs(Array.from(repairSelectedIds)).length,
    [buildRepairJobs, repairSelectedIds],
  );

  const handleTargetTileById = () => {
    const rawTokens = directTargetTileInput
      .split(/[\s,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (rawTokens.length === 0) return;

    const byUpper = new Map(grid2x2Cells.map((c) => [c.tileId.toUpperCase(), c]));
    const matched: typeof grid2x2Cells = [];
    const missing: string[] = [];
    for (const tok of rawTokens) {
      const hit = byUpper.get(tok);
      if (hit) matched.push(hit);
      else missing.push(tok);
    }

    if (matched.length === 0) {
      setGrid2x2Error(
        `ID introuvable dans la vue ${view} : ${missing.join(', ')}. Vérifiez l’identifiant (ex : E373614_N6415957).`,
      );
      return;
    }

    setGrid2x2Error(null);
    setRepairPreset('strict');
    setRepairSelectedIds((prev) => {
      const next = new Set(prev);
      for (const m of matched) next.add(makeViewTileKey(view, m.tileId));
      return next;
    });
    const first = matched[0];
    handleSelectTile(first.centerE, first.centerN, first.tileId);
    setFocusTileRequest({ tileId: first.tileId, nonce: Date.now() });
    setDirectTargetTileInput('');
    setBanner(
      `${matched.length} dalle(s) ciblée(s) et centrée(s) : ${matched.map((m) => m.tileId).join(', ')}. Cliquez sur « Régénérer » pour corriger.`,
    );
  };

  // Targeted regeneration of ALL selected / flagged tiles (active view or all 4 isometric views) with ONE single fusion at the end!
  const handleRepairSelectedTiles = async (explicitTileIds?: string[]) => {
    if (batchProgress || stylizing) return;
    const ids = explicitTileIds ?? Array.from(repairSelectedIds);
    if (ids.length === 0) return;

    const jobs = buildRepairJobs(ids);
    if (jobs.length === 0) return;

    const presetDirectiveMap: Record<typeof repairPreset, string> = {
      strict:
        'CORRECTION STRICTE : respecte au pixel près la géométrie IGN/Cadastre/OSM, les hauteurs LiDAR HD exactes et la micro-texture fine de la référence Master (aucun lissage, aucune hallucination, aucun lotissement inventé).',
      bassin_estran:
        'CORRECTION BASSIN D’ARCACHON À MARÉE HAUTE : suivre IMAGE #2 au pixel près — eau bleu-azur calme et 100% plate remplissant tout le bassin jusqu’aux plages de sable doré d’Arès et de Saint-Brice, voiliers et pinasses miniatures sur l’eau de IMAGE #2. ZERO arbre dans l’eau, ZERO forêt, ZERO prairie ou parcelle verte sur le bassin, ZERO falaise, ZERO canyon de vase, ZERO îlot inventé.',
      scale_trees:
        'CORRECTION ÉCHELLE & ARBRES LIDAR HD : respecter impérativement l’échelle cartographique 0,25 m/px et les hauteurs exactes des houppiers LiDAR HD. Pins maritimes finement micro-texturés par bouquets d’aiguilles, ZERO gros nuage lisse ou arbre géant hors échelle.',
      water_port:
        'CORRECTION EAU / OCÉAN / PORT : respecter strictement les surfaces en eau IGN/OSM. Aucun faux parking, aucun banc de sable ni îlot inventé sur l’eau ou dans un bassin ostréicole.',
      buildings_ground:
        'CORRECTION BÂTIMENTS & SOL : supprimer tout carré beige flou ou texture incohérente. Suivre exactement les emprises cadastrales, les toitures tuiles canal girondines et les routes/forêts de la base 3D IGN.',
    };

    const effectiveDirective = [customStylePrompt, presetDirectiveMap[repairPreset]]
      .filter(Boolean)
      .join(' ');

    batchCancelRef.current = false;
    setGrid2x2Error(null);
    let completed = 0;
    let totalCost = 0;
    const repairedSourceIds = new Set<string>();
    const touchedViews = new Set<MapOrientation>();
    const bundleCache = new Map<string, { bundle: IgnTileBundle; ortho: HTMLImageElement }>();

    setBatchProgress({
      kind: 'repair',
      done: 0,
      total: jobs.length,
      currentLabel: `${jobs[0].tileId} (${jobs[0].targetView})`,
    });

    try {
      const renderer = getRealIgnIsoRenderer();
      for (let i = 0; i < jobs.length; i++) {
        if (batchCancelRef.current) break;
        const job = jobs[i];
        setBatchProgress({
          kind: 'repair',
          done: i,
          total: jobs.length,
          currentLabel: `${job.tileId} (${job.targetView})`,
        });
        try {
          const coordKey = `${Math.round(job.centerE)}_${Math.round(job.centerN)}`;
          let loaded = bundleCache.get(coordKey);
          if (!loaded) {
            // Force fresh IGN WFS ingestion once per coordinate (reused across SE/SO/NO/NE!)
            const b = await fetchIgnTileBundle(job.centerE, job.centerN, true);
            const ortho = await loadSameOriginImage(b.orthoUrl);
            loaded = { bundle: b, ortho };
            bundleCache.set(coordKey, loaded);
          }
          const out = renderer.renderTile({
            bundle: loaded.bundle,
            orthoImage: loaded.ortho,
            view: job.targetView,
            resolutionPx: TILE_NATIVE_PX,
            frustumSpanM: TILE_PROJECTED_SPAN_M,
            renderLayer: 'rebuilt-3d',
          });

          if (skipEmptyOpenWater && isPureOpenWaterRender(out.canvas, loaded.bundle, out.treeCount)) {
            const localWater = applyHomogeneousDAToCanvas(out.canvas, daProfile, TILE_NATIVE_PX, true);
            await publishTilesToCatalog(daProfile.id, [
              {
                sectorId: sector.id,
                centerE: job.centerE,
                centerN: job.centerN,
                view: job.targetView,
                variantId: 'base',
                daProfileId: daProfile.id,
                engine: 'gemini-1k',
                resolutionPx: TILE_NATIVE_PX,
                dataUrl: localWater.toDataURL('image/jpeg', 0.94),
                costUsd: 0,
                label: `Dalle ${job.centerE} / ${job.centerN} (pleine eau 0 $)`,
                overlapStepM: job.overlapStepM,
              },
            ]);
            completed++;
            repairedSourceIds.add(job.sourceKey);
            repairedSourceIds.add(makeViewTileKey(job.targetView, job.tileId));
            touchedViews.add(job.targetView);
            continue;
          }

          const { res } = await stylizeBaseWithFidelityGuard({
            mode: 'stylize-base',
            baseImageDataUrl: out.canvas.toDataURL('image/jpeg', 0.88),
            sectorId: sector.id,
            centerE: job.centerE,
            centerN: job.centerN,
            label: `Dalle ${job.centerE} / ${job.centerN}`,
            view: job.targetView,
            daProfileId: daProfile.id,
            model: geminiModel,
            imageSize: geminiSize,
            customPromptDirective: effectiveDirective,
            autoPersist: true,
            overlapStepM: job.overlapStepM,
            usePanoramaxMaterials,
            panoramaxUrls: loaded.bundle.panoramaxPhotos.map((p) => p.thumbUrl),
          });
          completed++;
          totalCost += res.costUsd;
          repairedSourceIds.add(job.sourceKey);
          repairedSourceIds.add(makeViewTileKey(job.targetView, job.tileId));
          touchedViews.add(job.targetView);
          if (!batchCancelRef.current) await workerSleep(1200);
        } catch (err) {
          setGrid2x2Error(
            err instanceof Error
              ? err.message
              : `Échec réparation ${job.tileId} (${job.targetView}).`,
          );
        }
      }

      if (repairedSourceIds.size > 0) {
        setFlaggedAnomalies((prev) =>
          prev.filter((a) => !repairedSourceIds.has(makeViewTileKey(a.view, a.tileId))),
        );
        setRepairSelectedIds((prev) => {
          const next = new Set(prev);
          for (const k of repairedSourceIds) next.delete(k);
          return next;
        });
      }

      // Refresh catalog ONCE at the end so mosaic blends a single time and caches permanently on disk!
      const freshCat = await fetchTileCatalog().catch(() => null);
      if (freshCat) setCatalog(freshCat);
      const viewsLabel = Array.from(touchedViews).join(', ') || view;
      setBanner(
        `Réparation terminée : ${completed}/${jobs.length} dalle(s) régénérée(s) sur vue(s) ${viewsLabel} (fusion unique puis mise en cache disque) · Coût $${totalCost.toFixed(4)}.`,
      );
    } finally {
      setBatchProgress(null);
    }
  };

  const handleStylizeGridCell = async (cell: (typeof grid2x2Cells)[number]) => {
    if (gridStylizingSlot) return;
    setGridStylizingSlot(cell.slot);
    setGrid2x2Error(null);
    try {
      const b = await fetchIgnTileBundle(cell.centerE, cell.centerN);
      const ortho = await loadSameOriginImage(b.orthoUrl);
      const renderer = getRealIgnIsoRenderer();
      const fullOut = renderer.renderTile({
        bundle: b,
        orthoImage: ortho,
        view,
        resolutionPx: TILE_NATIVE_PX,
        frustumSpanM: TILE_PROJECTED_SPAN_M,
        renderLayer: 'rebuilt-3d',
      });

      const { res, fidelity, retried } = await stylizeBaseWithFidelityGuard({
        mode: 'stylize-base',
        baseImageDataUrl: fullOut.canvas.toDataURL('image/jpeg', 0.88),
        sectorId: sector.id,
        centerE: cell.centerE,
        centerN: cell.centerN,
        label: `${selectedLabel} (${cell.slot})`,
        view,
        daProfileId: daProfile.id,
        model: geminiModel,
        imageSize: geminiSize,
        customPromptDirective: customStylePrompt,
        autoPersist: true,
        overlapStepM: cell.overlapStepM ?? activeStepM,
        usePanoramaxMaterials,
        panoramaxUrls: b.panoramaxPhotos.map((p) => p.thumbUrl),
      });

      const freshCat = await fetchTileCatalog();
      setCatalog(freshCat);
      setGrid2x2Cells((prev) =>
        prev.map((item) =>
          item.slot === cell.slot
            ? {
                ...item,
                styledUrl: res.persistedMeta?.imageUrl ?? res.dataUrl,
                isGemini: true,
                panoramaxUsedCount: res.panoramaxUsedCount,
              }
            : item,
        ),
      );
      const guardNote = retried
        ? fidelity.ok
          ? ' · Corrigée auto par garde-fou IGN'
          : ` · Alerte IGN (${fidelity.reason})`
        : ` · Fidélité IGN ${Math.round(fidelity.structuralCorr * 100)}%`;
      setBanner(
        `Cellule ${cell.slot} (${cell.tileId} · ${view}) stylisée via Gemini${res.panoramaxUsedCount > 0 ? ` + Panoramax ×${res.panoramaxUsedCount}` : ''}${guardNote} · Coût $${res.costUsd.toFixed(4)}.`,
      );
    } catch (err) {
      setGrid2x2Error(err instanceof Error ? err.message : 'Erreur stylisation cellule.');
    } finally {
      setGridStylizingSlot(null);
    }
  };

  const handlePublishGrid2x2 = async () => {
    if (grid2x2Cells.length === 0 || publishing) return;
    setPublishing(true);
    try {
      const payload: PublishTilePayload[] = [];
      for (const c of grid2x2Cells) {
        let dataUrl = c.styledUrl;
        if (!dataUrl.startsWith('data:image/')) {
          const img = await loadSameOriginImage(dataUrl);
          const cv = document.createElement('canvas');
          cv.width = TILE_NATIVE_PX;
          cv.height = TILE_NATIVE_PX;
          cv.getContext('2d')?.drawImage(img, 0, 0, TILE_NATIVE_PX, TILE_NATIVE_PX);
          dataUrl = cv.toDataURL('image/jpeg', 0.94);
        }
        payload.push({
          sectorId: sector.id,
          centerE: c.centerE,
          centerN: c.centerN,
          view,
          variantId: 'base',
          daProfileId: daProfile.id,
          engine: c.isGemini ? 'gemini-1k' : 'ign-3d-rebuilt',
          resolutionPx: TILE_NATIVE_PX,
          dataUrl,
          label: `${selectedLabel} · ${c.slot}`,
          overlapStepM: activeStepM,
        });
      }
      const updated = await publishTilesToCatalog(daProfile.id, payload);
      setCatalog(updated);
      setBanner(`Mosaïque de ${payload.length} dalles (${view}) publiée dans la Visionneuse.`);
    } catch (err) {
      setGrid2x2Error(err instanceof Error ? err.message : 'Échec publication mosaïque.');
    } finally {
      setPublishing(false);
    }
  };

  const handleExportManifest = () => {
    const manifest = {
      exportedAt: new Date().toISOString(),
      projection: 'EPSG:2154 (RGF93 / Lambert-93)',
      cameraTiltDeg: 35.26438968,
      scaleTarget: '256 m projected = 1024 px (0.25 m/px)',
      pipelineStages: [
        '1. IGN BD TOPO v3 + Cadastre + BD Forêt v2 + MNT/MNS + Panoramax',
        '2. Reconstruction 3D LoD2 (façades métriques, toitures en pente, surfaces propres, arbres 3D par essence)',
        '3. Masques sémantiques & protection parkings',
        '4. Stylisation IA verrouillée sur Style Master Bordeaux',
      ],
      styleMasterReference: STYLE_MASTER_URL,
      activeDAProfile: { ...daProfile, stylePromptDirective: customStylePrompt },
      publishedCatalog: catalog,
    };
    const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `manifeste_dalles_3d_lod2_${daProfile.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const costSim = useMemo(() => {
    const cellsPerKm2 = simIncludeOverlap ? 23 : 16;
    const viewsPerCell = simIncludePlan ? 5 : 4;
    const totalRenders = Math.round(simKm2 * cellsPerKm2 * viewsPerCell);
    return {
      cellsPerKm2,
      viewsPerCell,
      totalRenders,
      gemini1kRtUsd: totalRenders * 0.0336,
      gemini1kBatchUsd: totalRenders * 0.0168,
      gemini2kRtUsd: totalRenders * 0.0504,
      gemini2kBatchUsd: totalRenders * 0.0252,
    };
  }, [simKm2, simIncludePlan, simIncludeOverlap]);

  const publishedList = useMemo(() => Object.values(catalog?.tiles ?? {}), [catalog]);

  const updateCurtainFromPointer = (clientX: number) => {
    if (!curtainRef.current) return;
    const rect = curtainRef.current.getBoundingClientRect();
    setCurtainRatio(Math.max(0.05, Math.min(0.95, (clientX - rect.left) / rect.width)));
  };

  const handleExportArchive = async () => {
    if (exportingArchive || importingArchive) return;
    setExportingArchive(true);
    setStylizeError(null);
    try {
      const { fileName, sizeMb } = await downloadPortableArchive();
      setBanner(
        `Archive autonome téléchargée : ${fileName} (${sizeMb.toFixed(2)} Mo · catalog.json + dalles + mosaïques prêts pour GitHub / hébergement statique).`,
      );
    } catch (err) {
      setStylizeError(
        err instanceof Error ? err.message : 'Erreur lors de la création de l’archive .tar.',
      );
    } finally {
      setExportingArchive(false);
    }
  };

  const handleImportArchiveFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || importingArchive || exportingArchive) return;
    setImportingArchive(true);
    setStylizeError(null);
    try {
      const res = await importPortableArchive(file);
      setCatalog(res.catalog);
      if (linkedMacFolder) {
        void writePortableCatalogToLocalFolder(res.catalog);
      }
      setBanner(
        `Restauration terminée : ${res.importedCount} dalle(s) importée(s) depuis ${file.name} (${res.catalog.tileCount} dalles au catalogue).`,
      );
    } catch (err) {
      setStylizeError(
        err instanceof Error ? err.message : 'Erreur lors de la restauration de l’archive .tar.',
      );
    } finally {
      setImportingArchive(false);
    }
  };

  const handleConnectMacFolder = async () => {
    if (syncingMacFolder) return;
    setStylizeError(null);
    try {
      const folderName = await pickLocalBackupFolder();
      setLinkedMacFolder(folderName);
      if (catalog && catalog.tileCount > 0) {
        setSyncingMacFolder(true);
        const saved = await syncCatalogToLocalFolder(catalog);
        setBanner(
          `Dossier Mac « ${folderName} » connecté : ${saved} dalle(s) + catalog.json copiés. Chaque nouvelle dalle générée y sera désormais enregistrée automatiquement en temps réel.`,
        );
      } else {
        setBanner(
          `Dossier Mac « ${folderName} » connecté : chaque nouvelle dalle générée y sera enregistrée automatiquement en temps réel (en plus de la sauvegarde permanente).`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setStylizeError(
        err instanceof Error ? err.message : 'Impossible de connecter le dossier local.',
      );
    } finally {
      setSyncingMacFolder(false);
    }
  };

  // Shared economical & high-precision Mega-Tile 2x2 execution helper:
  // - Pure open-water quadrants rendered locally at $0 (never billed to Gemini!)
  // - Automatically downgrades to 1K ($0.0336) if only 1 non-water in-zone quadrant remains
  // - Runs native 2K ($0.0504) on 2–4 non-water quadrants, verifies native >=1800px resolution
  // - Audits every active quadrant via verifyGeminiTileFidelity:
  //     * 0 failures => publish immediately
  //     * 1 failure  => repair only that single quadrant in 1K (+$0.0336)
  //     * >=2 fails  => retry the 2K Mega-Tile ONCE (+$0.0504, cheaper than 2-4x 1K), keep best per quadrant,
  //                     then repair in 1K only any remaining stubborn quadrant
  const executeSmartMegaBlockView = async (params: {
    blk: PlannedMegaBlock;
    targetView: MapOrientation;
    activeQuadIds: string[];
    loadedByTileId: Map<
      string,
      {
        q: PlannedMegaBlock['quadrants'][number];
        bundleData: IgnTileBundle;
        orthoImg: HTMLImageElement;
      }
    >;
    renderer: ReturnType<typeof getRealIgnIsoRenderer>;
    targetStepMeta: number;
  }): Promise<{
    savedTiles: Array<{ tileId: string; centerE: number; centerN: number; dataUrl: string }>;
    costUsd: number;
    updatedCatalog?: TileCatalogResponse;
    persistedMeta?: Awaited<ReturnType<typeof runGeminiTileStylize>>['persistedMeta'];
    used2k: boolean;
    nativeWidth?: number;
    nativeHeight?: number;
  }> => {
    const { blk, targetView, activeQuadIds, loadedByTileId, renderer, targetStepMeta } = params;
    const activeIdSet = new Set(activeQuadIds);
    const isOpposite = targetView !== blk.primaryView;

    // Render all loaded quadrants for this block (full 4 quadrants when 2K context is needed, or just 1 for 1K)
    const renderedMap = new Map<string, HTMLCanvasElement>();
    const pureWaterIds = new Set<string>();
    const panoPool: string[] = [];

    const quadLayout = blk.quadrants
      .filter((q) => loadedByTileId.has(q.tileId))
      .map((q) => ({
        ...loadedByTileId.get(q.tileId)!,
        gx: (isOpposite ? 1 - q.gridX : q.gridX) as 0 | 1,
        gy: (isOpposite ? 1 - q.gridY : q.gridY) as 0 | 1,
      }));

    for (const item of quadLayout) {
      const out = renderer.renderTile({
        bundle: item.bundleData,
        orthoImage: item.orthoImg,
        view: targetView,
        resolutionPx: TILE_NATIVE_PX,
        frustumSpanM: TILE_PROJECTED_SPAN_M,
        renderLayer: 'rebuilt-3d',
      });
      renderedMap.set(item.q.tileId, out.canvas);
      if (skipEmptyOpenWater && isPureOpenWaterRender(out.canvas, item.bundleData, out.treeCount)) {
        pureWaterIds.add(item.q.tileId);
      }
      if (activeIdSet.has(item.q.tileId)) {
        for (const p of item.bundleData.panoramaxPhotos) {
          if (panoPool.length < 4) panoPool.push(p.thumbUrl);
        }
      }
    }

    const activeItems = quadLayout.filter((item) => activeIdSet.has(item.q.tileId));
    const waterItems = activeItems.filter((item) => pureWaterIds.has(item.q.tileId));
    const geminiItems = activeItems.filter((item) => !pureWaterIds.has(item.q.tileId));

    const buildWaterPayload = (item: (typeof activeItems)[number]): PublishTilePayload => {
      const baseC = renderedMap.get(item.q.tileId)!;
      const localWater = applyHomogeneousDAToCanvas(baseC, daProfile, TILE_NATIVE_PX, true);
      return {
        sectorId: sector.id,
        centerE: item.q.centerE,
        centerN: item.q.centerN,
        view: targetView,
        variantId: 'base',
        daProfileId: daProfile.id,
        engine: 'gemini-2k',
        resolutionPx: TILE_NATIVE_PX,
        dataUrl: localWater.toDataURL('image/jpeg', 0.94),
        costUsd: 0,
        label: `Dalle ${item.q.centerE} / ${item.q.centerN} (pleine eau 0 $)`,
        overlapStepM: targetStepMeta,
      };
    };

    // Case 0: 100% pure open water => $0 local render!
    if (geminiItems.length === 0) {
      const waterPayloads = waterItems.map(buildWaterPayload);
      const updatedCatalog = await publishTilesToCatalog(daProfile.id, waterPayloads);
      return {
        savedTiles: waterPayloads.map((p) => ({
          tileId: makeTileId(p.centerE, p.centerN),
          centerE: p.centerE,
          centerN: p.centerN,
          dataUrl: p.dataUrl,
        })),
        costUsd: 0,
        updatedCatalog,
        used2k: false,
      };
    }

    // Case 1: Only 1 single non-water in-zone quadrant => single 1K call ($0.0336 vs $0.0504 — saves 33%!)
    if (geminiItems.length === 1) {
      const sole = geminiItems[0];
      const soleCanvas = renderedMap.get(sole.q.tileId)!;
      const { res } = await stylizeBaseWithFidelityGuard({
        mode: 'stylize-base',
        baseImageDataUrl: soleCanvas.toDataURL('image/jpeg', 0.88),
        sectorId: sector.id,
        centerE: sole.q.centerE,
        centerN: sole.q.centerN,
        label: `Dalle ${sole.q.centerE} / ${sole.q.centerN}`,
        view: targetView,
        daProfileId: daProfile.id,
        model: geminiModel,
        imageSize: '1K',
        customPromptDirective: customStylePrompt,
        autoPersist: waterItems.length === 0,
        overlapStepM: targetStepMeta,
        usePanoramaxMaterials,
        panoramaxUrls: sole.bundleData.panoramaxPhotos.map((p) => p.thumbUrl),
      });

      if (waterItems.length > 0) {
        const payloads: PublishTilePayload[] = [
          ...waterItems.map(buildWaterPayload),
          {
            sectorId: sector.id,
            centerE: sole.q.centerE,
            centerN: sole.q.centerN,
            view: targetView,
            variantId: 'base',
            daProfileId: daProfile.id,
            engine: 'gemini-1k',
            resolutionPx: TILE_NATIVE_PX,
            dataUrl: res.dataUrl,
            costUsd: res.costUsd,
            label: `Dalle ${sole.q.centerE} / ${sole.q.centerN}`,
            overlapStepM: targetStepMeta,
          },
        ];
        const updatedCatalog = await publishTilesToCatalog(daProfile.id, payloads);
        return {
          savedTiles: payloads.map((p) => ({
            tileId: makeTileId(p.centerE, p.centerN),
            centerE: p.centerE,
            centerN: p.centerN,
            dataUrl: p.dataUrl,
          })),
          costUsd: res.costUsd,
          updatedCatalog,
          used2k: false,
        };
      }

      return {
        savedTiles: [
          {
            tileId: sole.q.tileId,
            centerE: sole.q.centerE,
            centerN: sole.q.centerN,
            dataUrl: res.dataUrl,
          },
        ],
        costUsd: res.costUsd,
        persistedMeta: res.persistedMeta,
        used2k: false,
      };
    }

    // Case 2: 2–4 non-water in-zone quadrants => single native 2K Mega-Tile call ($0.0504 total = $0.0126–$0.0252/tile!)
    const megaCanvas = document.createElement('canvas');
    megaCanvas.width = TILE_NATIVE_PX * 2;
    megaCanvas.height = TILE_NATIVE_PX * 2;
    const mctx = megaCanvas.getContext('2d');
    if (!mctx) throw new Error('Contexte canvas 2K indisponible.');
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

    const megaBaseDataUrl = megaCanvas.toDataURL('image/jpeg', 0.9);
    const sliceAndEvaluate2K = async (
      customDirectiveOverride?: string,
    ): Promise<{
      costUsd: number;
      nativeWidth: number;
      nativeHeight: number;
      slices: Map<string, { dataUrl: string; report: TileFidelityReport }>;
    }> => {
      const res2k = await runGeminiTileStylize({
        mode: 'stylize-base',
        baseImageDataUrl: megaBaseDataUrl,
        sectorId: sector.id,
        centerE: blk.blockCenterE,
        centerN: blk.blockCenterN,
        label: `Méga-Dalle 2×2 (${blk.blockCenterE}/${blk.blockCenterN})`,
        view: targetView,
        daProfileId: daProfile.id,
        model: 'gemini-nano-banana-2.1',
        imageSize: '2K',
        spanM: 512,
        customPromptDirective: customDirectiveOverride ?? customStylePrompt,
        autoPersist: false,
        usePanoramaxMaterials,
        panoramaxUrls: panoPool,
      });

      const styledImg = await loadSameOriginImage(res2k.dataUrl);
      if (styledImg.naturalWidth < 1800 || styledImg.naturalHeight < 1800) {
        throw new Error(
          `Résolution 2K insuffisante (${styledImg.naturalWidth}×${styledImg.naturalHeight} px au lieu de 2048×2048 px)`,
        );
      }

      const halfW = styledImg.naturalWidth / 2;
      const halfH = styledImg.naturalHeight / 2;
      const slices = new Map<string, { dataUrl: string; report: TileFidelityReport }>();

      for (const item of geminiItems) {
        const qCanvas = document.createElement('canvas');
        qCanvas.width = TILE_NATIVE_PX;
        qCanvas.height = TILE_NATIVE_PX;
        const qctx = qCanvas.getContext('2d');
        if (!qctx) continue;
        qctx.imageSmoothingEnabled = true;
        qctx.imageSmoothingQuality = 'high';
        qctx.drawImage(
          styledImg,
          item.gx * halfW,
          item.gy * halfH,
          halfW,
          halfH,
          0,
          0,
          TILE_NATIVE_PX,
          TILE_NATIVE_PX,
        );
        const dataUrl = qCanvas.toDataURL('image/jpeg', 0.95);
        const baseQuadCanvas = renderedMap.get(item.q.tileId)!;
        const report = await verifyGeminiTileFidelity(
          baseQuadCanvas.toDataURL('image/jpeg', 0.88),
          dataUrl,
        );
        slices.set(item.q.tileId, { dataUrl, report });
      }

      return {
        costUsd: res2k.costUsd,
        nativeWidth: styledImg.naturalWidth,
        nativeHeight: styledImg.naturalHeight,
        slices,
      };
    };

    const pass1 = await sliceAndEvaluate2K();
    let totalBlockCost = pass1.costUsd;
    const bestSlices = new Map(pass1.slices);
    let failedIds = geminiItems
      .filter((item) => {
        const s = bestSlices.get(item.q.tileId);
        return s ? !s.report.ok : true;
      })
      .map((item) => item.q.tileId);

    // If >=2 quadrants drifted in pass 1, a single strict-lock 2K retry ($0.0504) is BOTH cheaper AND more coherent than 2-4x 1K repairs
    if (failedIds.length >= 2 && !batchCancelRef.current) {
      const strict2kLock = [
        customStylePrompt?.trim(),
        'CRITICAL CORRECTION ON 2K RETRY: Previous 2x2 mega-tile drifted from IMAGE #2! Maintain 100% PIXEL-FOR-PIXEL alignment of EVERY shoreline, building footprint, road, and LiDAR tree cluster across ALL FOUR quadrants at razor-sharp 0.25 m/px miniature Ligne Claire precision — zero blur, zero orientation flip, zero invented structures!',
      ]
        .filter(Boolean)
        .join('\n');
      try {
        const pass2 = await sliceAndEvaluate2K(strict2kLock);
        totalBlockCost += pass2.costUsd;
        for (const item of geminiItems) {
          const prev = bestSlices.get(item.q.tileId);
          const next = pass2.slices.get(item.q.tileId);
          if (!next) continue;
          const nextBetter =
            !prev ||
            (next.report.ok && !prev.report.ok) ||
            (next.report.ok === prev.report.ok &&
              next.report.structuralCorr > prev.report.structuralCorr);
          if (nextBetter) bestSlices.set(item.q.tileId, next);
        }
        failedIds = geminiItems
          .filter((item) => {
            const s = bestSlices.get(item.q.tileId);
            return s ? !s.report.ok : true;
          })
          .map((item) => item.q.tileId);
      } catch {
        // Proceed to targeted 1K fallback for failed quadrants
      }
    }

    // Economical targeted 1K repair ONLY for any remaining stubborn quadrant(s)
    const perQuadBaseCost = Number((totalBlockCost / geminiItems.length).toFixed(4));
    const payloads: PublishTilePayload[] = waterItems.map(buildWaterPayload);

    for (const item of geminiItems) {
      const slice = bestSlices.get(item.q.tileId);
      let finalDataUrl = slice?.dataUrl ?? '';
      let finalCost = perQuadBaseCost;
      let engine: 'gemini-2k' | 'gemini-1k' = 'gemini-2k';

      if ((!slice || !slice.report.ok) && !batchCancelRef.current) {
        const baseQuadCanvas = renderedMap.get(item.q.tileId);
        if (baseQuadCanvas) {
          try {
            const fixed = await stylizeBaseWithFidelityGuard({
              mode: 'stylize-base',
              baseImageDataUrl: baseQuadCanvas.toDataURL('image/jpeg', 0.88),
              sectorId: sector.id,
              centerE: item.q.centerE,
              centerN: item.q.centerN,
              label: `Dalle ${item.q.centerE} / ${item.q.centerN}`,
              view: targetView,
              daProfileId: daProfile.id,
              model: geminiModel,
              imageSize: '1K',
              customPromptDirective: customStylePrompt,
              autoPersist: false,
              overlapStepM: targetStepMeta,
              usePanoramaxMaterials,
              panoramaxUrls: item.bundleData.panoramaxPhotos.map((p) => p.thumbUrl),
            });
            finalDataUrl = fixed.res.dataUrl;
            finalCost = Number((perQuadBaseCost + fixed.res.costUsd).toFixed(4));
            totalBlockCost += fixed.res.costUsd;
            engine = 'gemini-1k';
          } catch {
            // Keep best 2K slice if 1K repair fails
          }
        }
      }

      if (!finalDataUrl) continue;
      payloads.push({
        sectorId: sector.id,
        centerE: item.q.centerE,
        centerN: item.q.centerN,
        view: targetView,
        variantId: 'base',
        daProfileId: daProfile.id,
        engine,
        resolutionPx: TILE_NATIVE_PX,
        dataUrl: finalDataUrl,
        costUsd: finalCost,
        label: `Dalle ${item.q.centerE} / ${item.q.centerN} (2×2)`,
        overlapStepM: targetStepMeta,
      });
    }

    const updatedCatalog = await publishTilesToCatalog(daProfile.id, payloads);
    return {
      savedTiles: payloads.map((p) => ({
        tileId: makeTileId(p.centerE, p.centerN),
        centerE: p.centerE,
        centerN: p.centerN,
        dataUrl: p.dataUrl,
      })),
      costUsd: totalBlockCost,
      updatedCatalog,
      used2k: true,
      nativeWidth: pass1.nativeWidth,
      nativeHeight: pass1.nativeHeight,
    };
  };

  // 2x2 Mega-Tile 2K generator (512m x 512m at 2048x2048px = exact 0.25 m/px) with fidelity guard & water skip
  const handleMegaTile2x2Test = async () => {
    if (runningMegaTile || batchProgress || stylizing || publishing) return;
    setRunningMegaTile(true);
    setGrid2x2Error(null);
    setStylizeError(null);

    try {
      const centers = getSeamless2x2Centers(selectedE, selectedN, view, TILE_PROJECTED_SPAN_M);
      const existingForView = existingGeminiByView.get(view) ?? [];
      const activeCenters = batchOverwriteExisting
        ? centers
        : centers.filter(
            (c) =>
              !isTileFootprintCovered(
                { centerE: c.centerE, centerN: c.centerN, tileId: c.tileId },
                existingForView,
                view,
              ),
          );
      if (activeCenters.length === 0) {
        setBanner(
          `Zone 2×2 (${view}) déjà 100 % couverte par les dalles existantes — aucune nouvelle génération lancée. Cochez « Écraser » pour régénérer.`,
        );
        return;
      }

      const slotMap: Record<'TL' | 'TR' | 'BL' | 'BR', 'NO' | 'NE' | 'SO' | 'SE'> = {
        TL: 'NO',
        TR: 'NE',
        BL: 'SO',
        BR: 'SE',
      };
      const blk: PlannedMegaBlock = {
        blockKey: `single_${view}_${Math.round(selectedE)}_${Math.round(selectedN)}`,
        blockCenterE: Math.round(selectedE),
        blockCenterN: Math.round(selectedN),
        primaryView: view,
        quadrants: centers.map((c) => ({
          tileId: c.tileId,
          centerE: c.centerE,
          centerN: c.centerN,
          gridX: c.gridX as 0 | 1,
          gridY: c.gridY as 0 | 1,
          slot: slotMap[c.slot],
        })),
        viewPlans: [
          {
            view,
            activeQuadIds: activeCenters.map((c) => c.tileId),
            mode: activeCenters.length >= 2 ? '2k' : '1k',
          },
        ],
      };

      const needsFull2x2 = activeCenters.length >= 2;
      const quadsToFetch = needsFull2x2
        ? blk.quadrants
        : blk.quadrants.filter((q) => activeCenters.some((c) => c.tileId === q.tileId));

      const loadedByTileId = new Map<
        string,
        {
          q: PlannedMegaBlock['quadrants'][number];
          bundleData: IgnTileBundle;
          orthoImg: HTMLImageElement;
        }
      >();
      for (const q of quadsToFetch) {
        const bundleData = await fetchIgnTileBundle(q.centerE, q.centerN);
        const orthoImg = await loadSameOriginImage(bundleData.orthoUrl);
        loadedByTileId.set(q.tileId, { q, bundleData, orthoImg });
      }

      const resExec = await executeSmartMegaBlockView({
        blk,
        targetView: view,
        activeQuadIds: activeCenters.map((c) => c.tileId),
        loadedByTileId,
        renderer: getRealIgnIsoRenderer(),
        targetStepMeta: TILE_OVERLAP_STEP_M,
      });

      if (resExec.updatedCatalog) {
        setCatalog(resExec.updatedCatalog);
      } else {
        const freshCat = await fetchTileCatalog().catch(() => null);
        if (freshCat) setCatalog(freshCat);
      }
      setMosaicSource('published');
      if (resExec.savedTiles[0]) {
        const matchQ =
          resExec.savedTiles.find((p) => p.centerE === selectedE && p.centerN === selectedN) ??
          resExec.savedTiles[0];
        setPreviewStyledUrl(matchQ.dataUrl);
        setStageMode('stylized');
      }
      const perTileCost =
        resExec.savedTiles.length > 0 ? resExec.costUsd / resExec.savedTiles.length : 0;
      const resLabel =
        resExec.used2k && resExec.nativeWidth
          ? `512 m · ${resExec.nativeWidth}×${resExec.nativeHeight} px`
          : '1K ciblé';
      setBanner(
        `Méga-Dalle 2×2 (${resLabel}) vérifiée (garde-fou IGN) et publiée : ${resExec.savedTiles.length} dalle(s) ${view} · Coût total $${resExec.costUsd.toFixed(4)} ($${perTileCost.toFixed(4)}/dalle).`,
      );
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Échec de la génération Méga-Dalle 2×2 (2K).';
      setGrid2x2Error(msg);
      setStylizeError(msg);
    } finally {
      setRunningMegaTile(false);
    }
  };

  // Resilient Zone Batch in Smart Hybrid 2x2 Mega-Tile 2K / auto-1K mode:
  // Strictly clipped to the selected zone footprint (zero border overhang across all 4 views),
  // pure open water at $0, auto-1K on isolated edge tiles, and full per-quadrant IGN fidelity guard.
  const handleBatchStylizeZoneMega2x2 = async () => {
    if (selectedZoneTiles.length === 0 || batchProgress || stylizing) return;
    const { blocks, totalCalls } = zoneMegaPlan;
    if (totalCalls === 0) {
      clearBatchCheckpoint();
      setBanner(
        `Toute la zone est déjà couverte par des dalles stylisées. Cochez « Régénérer aussi… » pour écraser.`,
      );
      return;
    }

    saveBatchCheckpoint({
      selectedZoneTiles,
      zoneDims,
      view,
      zoneGenerateAll4Iso,
      zoneUseMegaTile2x2: true,
      overlapEnabled,
      batchOverwriteExisting,
    });

    batchCancelRef.current = false;
    setStylizeError(null);
    setGrid2x2Error(null);

    const liveCoveredByView = new Map<
      MapOrientation,
      Array<{ tileId: string; centerE: number; centerN: number }>
    >();
    for (const v of ALL_VIEWS) {
      liveCoveredByView.set(v, [...(existingGeminiByView.get(v) ?? [])]);
    }

    let processedCalls = 0;
    let completed2kCalls = 0;
    let completed1kCalls = 0;
    let publishedTilesCount = 0;
    let failedCalls = 0;
    let consecutiveFailures = 0;
    let cooldownWaves = 0;
    let hardAborted = false;
    let totalCost = 0;
    const MAX_COOLDOWN_WAVES = 20;

    const waitCancellable = async (seconds: number, labelPrefix: string) => {
      for (let rem = seconds; rem > 0; rem--) {
        if (batchCancelRef.current) return;
        setBatchProgress({
          kind: 'gemini',
          done: Math.min(processedCalls, totalCalls),
          total: totalCalls,
          currentLabel: `${labelPrefix} · reprise auto dans ${rem}s`,
        });
        await workerSleep(1000);
      }
    };

    // Wait cleanly without consuming blocks or cooldown waves if the laptop/browser goes offline
    const waitWhileOffline = async () => {
      while (
        typeof navigator !== 'undefined' &&
        navigator.onLine === false &&
        !batchCancelRef.current
      ) {
        await waitCancellable(10, 'Connexion interrompue · en attente du réseau');
      }
    };

    let wakeLock: { release: () => Promise<void> } | null = null;
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
      };
      if (nav.wakeLock) wakeLock = await nav.wakeLock.request('screen');
    } catch {
      // Optional
    }

    setBatchProgress({
      kind: 'gemini',
      done: 0,
      total: totalCalls,
      currentLabel: `Méga-Dalle 2×2 · bloc 1/${totalCalls}`,
    });

    const targetStepMeta = overlapEnabled ? TILE_OVERLAP_STEP_M : TILE_PROJECTED_SPAN_M;

    try {
      const renderer = getRealIgnIsoRenderer();

      const runMegaBlockPass = async (
        passBlocks: PlannedMegaBlock[],
        isCatchUpPass: boolean,
        passPrefix: string,
      ): Promise<PlannedMegaBlock[]> => {
        const failedBlocksForRetry: PlannedMegaBlock[] = [];

        outer: for (let bi = 0; bi < passBlocks.length; bi++) {
          if (batchCancelRef.current || hardAborted) break;
          await waitWhileOffline();
          if (batchCancelRef.current || hardAborted) break;

          const blk = passBlocks[bi];

          // Filter out views/quadrants already covered during this run before doing any IGN fetch
          const pendingViewPlans = blk.viewPlans
            .map((vp) => {
              const liveList = liveCoveredByView.get(vp.view) ?? [];
              const remainingQuadIds = batchOverwriteExisting
                ? vp.activeQuadIds
                : vp.activeQuadIds.filter((id) => {
                    const q = blk.quadrants.find((cand) => cand.tileId === id);
                    return q ? !isTileFootprintCovered(q, liveList, vp.view) : false;
                  });
              return { ...vp, activeQuadIds: remainingQuadIds };
            })
            .filter((vp) => vp.activeQuadIds.length > 0);

          if (pendingViewPlans.length === 0) {
            if (!isCatchUpPass) processedCalls += blk.viewPlans.length;
            continue;
          }

          // Only fetch all 4 IGN bundles when at least one pending view uses 2K; for lone 1K edge tiles, fetch only that 1 bundle!
          const needsFull2x2 = pendingViewPlans.some((vp) => vp.activeQuadIds.length > 1);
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

          try {
            for (const q of blk.quadrants) {
              if (!requiredQuadIds.has(q.tileId)) continue;
              if (batchCancelRef.current) break outer;
              let loaded: { bundleData: IgnTileBundle; orthoImg: HTMLImageElement } | null = null;
              for (let ignTry = 1; ignTry <= 3; ignTry++) {
                if (batchCancelRef.current) break outer;
                await waitWhileOffline();
                try {
                  const bundleData = await fetchIgnTileBundle(q.centerE, q.centerN);
                  const orthoImg = await loadSameOriginImage(bundleData.orthoUrl);
                  loaded = { bundleData, orthoImg };
                  break;
                } catch (err) {
                  if (ignTry >= 3) throw err;
                  await waitCancellable(
                    ignTry * 5,
                    `${passPrefix}${q.tileId} · nouvel essai IGN (${ignTry}/3)`,
                  );
                }
              }
              if (loaded) loadedByTileId.set(q.tileId, { q, ...loaded });
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : 'Erreur chargement IGN.';
            consecutiveFailures++;
            if (consecutiveFailures >= 2) {
              cooldownWaves++;
              if (cooldownWaves > MAX_COOLDOWN_WAVES) {
                failedBlocksForRetry.push({ ...blk, viewPlans: pendingViewPlans });
                hardAborted = true;
                setStylizeError(
                  `Lot Méga-Dalles mis en pause après ${MAX_COOLDOWN_WAVES} cycles : ${errMsg} (${publishedTilesCount} dalles sauvegardées). Cliquez « Reprendre » pour combler le reste.`,
                );
                break outer;
              }
              consecutiveFailures = 0;
              await waitCancellable(
                Math.min(180, 30 + (cooldownWaves - 1) * 20),
                `${passPrefix}Pause IGN #${cooldownWaves}/${MAX_COOLDOWN_WAVES}`,
              );
              // Retry the SAME block after the pause instead of burning through & skipping blocks during an outage!
              if (!batchCancelRef.current) {
                bi--;
                continue;
              }
            }
            // Queue this block for automatic catch-up pass — NEVER permanently discard it!
            failedBlocksForRetry.push({ ...blk, viewPlans: pendingViewPlans });
            if (!isCatchUpPass) processedCalls += pendingViewPlans.length;
            continue;
          }

          const failedViewPlansForThisBlock: MegaBlockViewPlan[] = [];

          for (const vp of pendingViewPlans) {
            if (batchCancelRef.current || hardAborted) break outer;
            const targetView = vp.view;
            const liveList = liveCoveredByView.get(targetView) ?? [];
            const activeUncoveredIds = batchOverwriteExisting
              ? vp.activeQuadIds.filter((id) => loadedByTileId.has(id))
              : vp.activeQuadIds.filter((id) => {
                  const entry = loadedByTileId.get(id);
                  return entry ? !isTileFootprintCovered(entry.q, liveList, targetView) : false;
                });

            if (activeUncoveredIds.length === 0) {
              if (!isCatchUpPass) processedCalls++;
              continue;
            }

            setBatchProgress({
              kind: 'gemini',
              done: Math.min(processedCalls, totalCalls),
              total: totalCalls,
              currentLabel: `${passPrefix}${activeUncoveredIds.length > 1 ? 'Méga-Dalle 2K' : 'Dalle 1K bordure'} (${targetView} · ${activeUncoveredIds.length} dalle${activeUncoveredIds.length > 1 ? 's' : ''})`,
            });

            let blockOk = false;
            let lastErr = '';
            for (let attempt = 1; attempt <= 3; attempt++) {
              if (batchCancelRef.current || hardAborted) break outer;
              await waitWhileOffline();
              try {
                const resExec = await executeSmartMegaBlockView({
                  blk,
                  targetView,
                  activeQuadIds: activeUncoveredIds,
                  loadedByTileId,
                  renderer,
                  targetStepMeta,
                });

                if (resExec.updatedCatalog) {
                  setCatalog(resExec.updatedCatalog);
                } else if (resExec.persistedMeta) {
                  const meta = resExec.persistedMeta;
                  setCatalog((prev) => {
                    if (!prev) return prev;
                    const nextTiles = { ...prev.tiles, [meta.key]: meta };
                    const list = Object.values(nextTiles);
                    return {
                      ...prev,
                      tiles: nextTiles,
                      tileCount: list.length,
                      totalApiCostUsd: Number(
                        list.reduce((s, it) => s + (it.costUsd || 0), 0).toFixed(4),
                      ),
                      publishedAt: meta.generatedAt,
                    };
                  });
                }

                for (const saved of resExec.savedTiles) {
                  liveList.push({
                    tileId: saved.tileId,
                    centerE: saved.centerE,
                    centerN: saved.centerN,
                  });
                  if (
                    saved.centerE === selectedE &&
                    saved.centerN === selectedN &&
                    targetView === view
                  ) {
                    setPreviewStyledUrl(saved.dataUrl);
                    setStageMode('stylized');
                  }
                }

                publishedTilesCount += resExec.savedTiles.length;
                if (resExec.used2k) completed2kCalls++;
                else if (resExec.costUsd > 0) completed1kCalls++;
                totalCost += resExec.costUsd;
                consecutiveFailures = 0;
                cooldownWaves = 0;
                blockOk = true;
                touchBatchCheckpoint();
                if (!batchCancelRef.current && resExec.costUsd > 0) {
                  await workerSleep(1500);
                }
                break;
              } catch (err) {
                lastErr = err instanceof Error ? err.message : 'Erreur Méga-Dalle 2K.';
                const lowerErr = lastErr.toLowerCase();
                if (
                  lowerErr.includes('quota journalier') ||
                  lowerErr.includes('per_day') ||
                  lowerErr.includes('requests per day')
                ) {
                  hardAborted = true;
                  setStylizeError(
                    `${lastErr} (${publishedTilesCount} dalles sauvegardées sur ce lot).`,
                  );
                  break outer;
                }
                if (attempt < 3 && !batchCancelRef.current) {
                  const isQuota =
                    lowerErr.includes('429') ||
                    lowerErr.includes('503') ||
                    lowerErr.includes('overloaded');
                  await waitCancellable(
                    isQuota ? (attempt === 1 ? 12 : 25) : attempt === 1 ? 6 : 15,
                    `${passPrefix}Méga-Dalle ${targetView} · essai ${attempt + 1}/3`,
                  );
                }
              }
            }

            if (!isCatchUpPass) processedCalls++;
            if (!blockOk && !batchCancelRef.current && !hardAborted) {
              failedViewPlansForThisBlock.push({
                ...vp,
                activeQuadIds: activeUncoveredIds,
              });
              consecutiveFailures++;
              if (consecutiveFailures >= 2) {
                cooldownWaves++;
                if (cooldownWaves > MAX_COOLDOWN_WAVES) {
                  hardAborted = true;
                  setStylizeError(
                    `Lot Méga-Dalles mis en pause après ${MAX_COOLDOWN_WAVES} cycles : ${lastErr} (${publishedTilesCount} dalles sauvegardées). Cliquez « Reprendre » pour combler le reste.`,
                  );
                  break outer;
                }
                consecutiveFailures = 0;
                await waitCancellable(
                  Math.min(180, 35 + (cooldownWaves - 1) * 20),
                  `${passPrefix}Pause API #${cooldownWaves}/${MAX_COOLDOWN_WAVES}`,
                );
              }
            }
          }

          if (failedViewPlansForThisBlock.length > 0) {
            failedBlocksForRetry.push({
              ...blk,
              viewPlans: failedViewPlansForThisBlock,
            });
          }
        }

        return failedBlocksForRetry;
      };

      // Main pass + up to 2 automatic catch-up passes so transient IGN/network hiccups NEVER leave holes!
      let remainingRetryBlocks = await runMegaBlockPass(blocks, false, '');
      for (let catchUpRound = 1; catchUpRound <= 2; catchUpRound++) {
        if (batchCancelRef.current || hardAborted || remainingRetryBlocks.length === 0) break;
        await waitCancellable(
          15,
          `Rattrapage auto #${catchUpRound}/2 (${remainingRetryBlocks.length} bloc${remainingRetryBlocks.length > 1 ? 's' : ''})`,
        );
        if (batchCancelRef.current || hardAborted) break;
        remainingRetryBlocks = await runMegaBlockPass(
          remainingRetryBlocks,
          true,
          `Rattrapage #${catchUpRound} · `,
        );
      }

      failedCalls = remainingRetryBlocks.reduce((s, b) => s + b.viewPlans.length, 0);

      fetchTileCatalog()
        .then((freshCat) => setCatalog(freshCat))
        .catch(() => {});

      if (!hardAborted) {
        const failNote =
          failedCalls > 0 ? ` · ${failedCalls} bloc(s) en échec (cliquez Reprendre)` : '';
        const cancelNote = batchCancelRef.current ? ' (interrompu manuellement)' : '';
        const callSummary = [
          completed2kCalls > 0 ? `${completed2kCalls}× 2K` : '',
          completed1kCalls > 0 ? `${completed1kCalls}× 1K` : '',
        ]
          .filter(Boolean)
          .join(' + ');
        setBanner(
          `Lot Méga-Dalles 2×2${cancelNote} : ${publishedTilesCount} dalles vérifiées et sauvegardées${callSummary ? ` (${callSummary})` : ''} · Coût $${totalCost.toFixed(4)}${failNote}.`,
        );
      }
    } finally {
      if (failedCalls === 0 && !hardAborted && !batchCancelRef.current) {
        clearBatchCheckpoint();
      }
      if (wakeLock) wakeLock.release().catch(() => {});
      setBatchProgress(null);
    }
  };

  // Piste 1: Fast browser 3D IGN pre-render (1–2 min, $0) -> persistent Cloud SQL queue -> autonomous server/Colab execution (PC can be turned off!)
  const handleQueueServerBgPrerender = async () => {
    if (selectedZoneTiles.length === 0 || batchProgress || stylizing || queueingBg) return;
    const { blocks, totalCalls, totalTiles } = zoneMegaPlan;
    if (totalCalls === 0 || blocks.length === 0) {
      setBanner('Toute la zone est déjà couverte — rien à mettre en file.');
      return;
    }

    batchCancelRef.current = false;
    setQueueingBg(true);
    setStylizeError(null);
    const targetStepMeta = overlapEnabled ? TILE_OVERLAP_STEP_M : TILE_PROJECTED_SPAN_M;
    const viewTag = zoneGenerateAll4Iso ? '4 vues iso' : view;
    const dimTag = zoneDims.cols > 0 ? `${zoneDims.cols}×${zoneDims.rows}` : `${selectedZoneTiles.length}d`;

    try {
      const job = await createBgJobApi({
        name: `Zone ${dimTag} · ${viewTag} (${totalTiles} dalles)`,
        mode: 'prerendered',
        sectorId: sector.id,
        daProfileId: daProfile.id,
        model: geminiModel,
        overlapStepM: targetStepMeta,
        usePanoramaxMaterials,
        customPromptDirective: customStylePrompt,
        overwriteExisting: batchOverwriteExisting,
        totalItems: totalCalls,
      });

      setBatchProgress({
        kind: 'publish3d',
        done: 0,
        total: blocks.length,
        currentLabel: `Pré-rendu 3D IGN pour la file serveur (0/${blocks.length} blocs)…`,
      });

      let orderCursor = 0;
      let uploadedItems = 0;

      for (let bi = 0; bi < blocks.length; bi++) {
        if (batchCancelRef.current) break;
        const blk = blocks[bi];
        setBatchProgress({
          kind: 'publish3d',
          done: bi,
          total: blocks.length,
          currentLabel: `Dépôt 3D IGN bloc ${bi + 1}/${blocks.length} (${blk.blockKey})…`,
        });

        const items = await preRenderMegaBlockForQueue({
          blk,
          startOrderIndex: orderCursor,
          daProfile,
          skipEmptyOpenWater,
          cancelCheck: () => batchCancelRef.current,
        });
        orderCursor += blk.viewPlans.length;

        if (items.length > 0) {
          await uploadBgJobItemsApi(job.id, items);
          uploadedItems += items.length;
        }
      }

      if (uploadedItems > 0) {
        await controlBgJobApi(job.id, 'start');
        setBgQueueRefreshNonce((n) => n + 1);
        setBanner(
          `Dépôt 3D terminé (${uploadedItems} bloc${uploadedItems > 1 ? 's' : ''} en file serveur) ! Le serveur (et Colab Pro s’il tourne) traite désormais le lot tout seul — vous pouvez fermer l’ordinateur.`,
        );
      } else {
        setBanner('Aucun bloc déposé dans la file.');
      }
    } catch (err) {
      setStylizeError(
        err instanceof Error ? err.message : 'Erreur lors du dépôt en file serveur.',
      );
    } finally {
      setQueueingBg(false);
      setBatchProgress(null);
    }
  };

  // Piste 2: Instant 0-minute-PC zone submission -> Colab Pro Playwright renders 3D WebGL + ticks server automatically
  const handleQueueColabDirectZone = async () => {
    if (selectedZoneTiles.length === 0 || batchProgress || stylizing || queueingBg) return;
    const { blocks, totalCalls, totalTiles } = zoneMegaPlan;
    if (totalCalls === 0 || blocks.length === 0) {
      setBanner('Toute la zone est déjà couverte — rien à envoyer à Colab Pro.');
      return;
    }

    setQueueingBg(true);
    setStylizeError(null);
    const targetStepMeta = overlapEnabled ? TILE_OVERLAP_STEP_M : TILE_PROJECTED_SPAN_M;
    const viewTag = zoneGenerateAll4Iso ? '4 vues iso' : view;
    const dimTag = zoneDims.cols > 0 ? `${zoneDims.cols}×${zoneDims.rows}` : `${selectedZoneTiles.length}d`;

    try {
      await createBgJobApi({
        name: `Colab · Zone ${dimTag} · ${viewTag} (${totalTiles} dalles)`,
        mode: 'zone-colab',
        sectorId: sector.id,
        daProfileId: daProfile.id,
        model: geminiModel,
        overlapStepM: targetStepMeta,
        usePanoramaxMaterials,
        customPromptDirective: customStylePrompt,
        overwriteExisting: batchOverwriteExisting,
        planJson: JSON.stringify(blocks),
        totalItems: totalCalls,
      });
      setBgQueueRefreshNonce((n) => n + 1);
      setBanner(
        `Zone envoyée en file Colab Pro (${totalCalls} bloc${totalCalls > 1 ? 's' : ''} · ${totalTiles} dalles) ! Vous pouvez fermer l’ordinateur immédiatement : votre notebook Colab Pro va rendre la 3D IGN puis lancer l’IA tout seul.`,
      );
    } catch (err) {
      setStylizeError(
        err instanceof Error ? err.message : 'Erreur lors de l’envoi vers Colab Pro.',
      );
    } finally {
      setQueueingBg(false);
    }
  };

  // Trigger auto-resume once restored zone state has settled
  useEffect(() => {
    if (autoTriggerResumeNonce === 0) return;
    if (selectedZoneTiles.length === 0 || batchProgress || stylizing) return;
    void handleBatchStylizeZoneGemini();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoTriggerResumeNonce]);

  const connectDriveWithFallback = async (): Promise<boolean> => {
    let ok = driveConnected;
    if (!ok) {
      ok = await connectGoogleDrive(false);
    }
    if (!ok) return false;
    try {
      await ensureDriveWorkspaceFolders();
      return true;
    } catch {
      const reOk = await connectGoogleDrive(true);
      if (!reOk) return false;
      await ensureDriveWorkspaceFolders();
      return true;
    }
  };

  const handleConfirmEnableDriveAutoSync = async () => {
    setDriveError(null);
    setDrivePendingConfirm(null);
    setDriveBusyLabel('Connexion à Google Drive…');
    try {
      const ok = await connectDriveWithFallback();
      if (!ok) {
        setDriveError('Autorisation Google Drive annulée ou incomplète.');
        return;
      }
      const folders = await ensureDriveWorkspaceFolders();
      setDriveFolderUrl(folders.folderUrl);
      setBanner(
        `Google Drive activé : dossier « ${DRIVE_ROOT_FOLDER_NAME}/tiles » prêt. Chaque nouvelle dalle générée y sera enregistrée automatiquement.`,
      );
    } catch (err) {
      setDriveError(err instanceof Error ? err.message : 'Impossible d’activer Google Drive.');
    } finally {
      setDriveBusyLabel(null);
    }
  };

  const handleConfirmSyncAllToDrive = async (alsoCloseModal = false) => {
    if (!catalog || catalog.tileCount === 0) return;
    setDriveError(null);
    setDrivePendingConfirm(null);
    setDriveBusyLabel('Connexion à Google Drive…');
    try {
      const ok = await connectDriveWithFallback();
      if (!ok) {
        setDriveError('Autorisation Google Drive annulée ou incomplète.');
        return;
      }
      const res = await syncAllCatalogToGoogleDrive(catalog, (done, total) => {
        setDriveBusyLabel(`Envoi vers Google Drive : ${done}/${total} dalles…`);
      });
      setDriveFolderUrl(res.folderUrl);
      setBanner(
        `Google Drive synchronisé & actif : ${res.uploaded} nouvelle(s) dalle(s) envoyée(s), ${res.skipped} déjà présente(s) + catalog.json mis à jour dans « ${DRIVE_ROOT_FOLDER_NAME} ».`,
      );
      if (alsoCloseModal) setDriveModalOpen(false);
    } catch (err) {
      setDriveError(err instanceof Error ? err.message : 'Erreur lors de la sauvegarde Google Drive.');
    } finally {
      setDriveBusyLabel(null);
    }
  };

  const handleConfirmRestoreFromDrive = async () => {
    setDriveError(null);
    setDrivePendingConfirm(null);
    setDriveBusyLabel('Lecture du dossier Google Drive…');
    try {
      let ok = driveConnected;
      if (!ok) {
        ok = await connectGoogleDrive();
      }
      if (!ok) {
        setDriveError('Autorisation Google Drive annulée ou incomplète.');
        return;
      }
      const restored = await fetchSavedTilesFromGoogleDrive((done, total) => {
        setDriveBusyLabel(`Téléchargement depuis Drive : ${done}/${total} dalles…`);
      });
      if (restored.tiles.length === 0) {
        setDriveError(
          `Aucune dalle trouvée dans le dossier Google Drive « ${DRIVE_ROOT_FOLDER_NAME}/tiles ».`,
        );
        return;
      }
      // Publish in clean chunks of 12 tiles so requests stay fast and well under body size limits
      let latestCat: TileCatalogResponse | null = null;
      const chunkSize = 12;
      for (let i = 0; i < restored.tiles.length; i += chunkSize) {
        const chunk = restored.tiles.slice(i, i + chunkSize);
        setDriveBusyLabel(
          `Import dans l’Atelier : ${Math.min(i + chunk.length, restored.tiles.length)}/${restored.tiles.length} dalles…`,
        );
        latestCat = await publishTilesToCatalog(restored.activeDaProfileId, chunk);
      }
      if (latestCat) setCatalog(latestCat);
      setBanner(
        `Restauration Google Drive terminée : ${restored.tiles.length} dalle(s) importée(s) depuis « ${DRIVE_ROOT_FOLDER_NAME} ».`,
      );
      setDriveModalOpen(false);
    } catch (err) {
      setDriveError(err instanceof Error ? err.message : 'Erreur lors de la restauration Google Drive.');
    } finally {
      setDriveBusyLabel(null);
    }
  };

  const activeSingleStageSrc =
    stageMode === 'ortho'
      ? orthoTruthUrl
      : stageMode === 'masks'
        ? masksUrl
        : stageMode === 'stylized'
          ? previewStyledUrl ?? rebuiltUrl
          : rebuiltUrl;

  if (authLoading) {
    return (
      <div className="min-h-screen bg-[#F4F6F8] dark:bg-[#0E141B] text-[#141C24] dark:text-[#ECF2F8] flex items-center justify-center p-6">
        <div className="text-sm text-[#526273] dark:text-[#93A5B8]">
          Chargement de l’Atelier…
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-[#F4F6F8] dark:bg-[#0E141B] text-[#141C24] dark:text-[#ECF2F8] flex flex-col">
        <header className="bg-white dark:bg-[#161F29] border-b border-[#D8E0E8] dark:border-[#283544] px-6 py-3.5 flex items-center justify-between gap-4">
          <span className="font-display text-base font-bold tracking-tight">
            Atelier Dalles 3D & DA
          </span>
          <div className="flex items-center gap-4 text-xs">
            <button
              type="button"
              onClick={onBackToPublicViewer}
              className="flex items-center gap-1 text-[#1D5B79] dark:text-[#4DA3C9] hover:underline cursor-pointer"
            >
              <span>Visionneuse publique</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="flex items-center gap-1 text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24] dark:hover:text-white cursor-pointer"
            >
              {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              <span>{darkMode ? 'Clair' : 'Sombre'}</span>
            </button>
          </div>
        </header>

        <main className="flex-1 flex items-center justify-center p-6">
          <div className="w-full max-w-md bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-8 shadow-sm">
            <h1 className="font-display text-xl font-bold tracking-tight">
              Accès Atelier protégé
            </h1>
            <p className="mt-2 text-sm text-[#526273] dark:text-[#93A5B8] leading-relaxed">
              Connectez-vous avec votre compte Google pour générer, publier, exporter ou restaurer
              les dalles cartographiques. La visionneuse publique reste librement consultable sans
              connexion.
            </p>

            {authError && (
              <div className="mt-4 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">
                {authError}
              </div>
            )}

            <div className="mt-6 flex flex-col gap-3">
              <button
                type="button"
                onClick={signInWithGoogle}
                className="w-full py-2.5 px-4 rounded-lg bg-white hover:bg-[#F8FAFC] dark:bg-[#1E2A36] dark:hover:bg-[#263544] border border-[#D8E0E8] dark:border-[#34465A] text-[#141C24] dark:text-white text-sm font-medium flex items-center justify-center gap-3 shadow-xs transition-colors cursor-pointer"
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 48 48" aria-hidden="true">
                  <path
                    fill="#EA4335"
                    d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                  />
                  <path
                    fill="#4285F4"
                    d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                  />
                  <path
                    fill="#34A853"
                    d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                  />
                </svg>
                <span>Se connecter avec Google</span>
              </button>
              <button
                type="button"
                onClick={onBackToPublicViewer}
                className="w-full py-2.5 px-4 rounded-lg border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F4F6F8] dark:hover:bg-[#1E2A36] text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer"
              >
                <span>Ouvrir la visionneuse publique</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F4F6F8] dark:bg-[#0E141B] text-[#141C24] dark:text-[#ECF2F8] flex flex-col">
      {/* STRICT 3-ZONE TOP BAR */}
      <header className="sticky top-0 z-30 bg-white dark:bg-[#161F29] border-b border-[#D8E0E8] dark:border-[#283544] px-6 py-3.5 flex items-center justify-between gap-8">
        <span className="font-display text-base font-bold tracking-tight whitespace-nowrap shrink-0">
          Atelier Dalles 3D & DA
        </span>

        <nav className="flex items-center gap-6 text-sm font-medium overflow-x-auto">
          {[
            { id: 'tile' as StudioTab, label: 'Reconstruction 3D & Style (256 m)' },
            { id: 'da' as StudioTab, label: 'DA & Remplacement Projet' },
            {
              id: 'grid2x2' as StudioTab,
              label:
                publishedForView.length > 1
                  ? `Assemblage (${publishedForView.length} dalles)`
                  : selectedZoneTiles.length > 1
                    ? `Assemblage (${selectedZoneTiles.length} dalles)`
                    : 'Assemblage 2×2 (512 m)',
            },
            { id: 'budget' as StudioTab, label: 'Budget km² & Catalogue' },
          ].map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`py-1 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'border-[#1D5B79] dark:border-[#4DA3C9] text-[#141C24] dark:text-white'
                    : 'border-transparent text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24] dark:hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
          {onOpenLidarLab && (
            <button
              type="button"
              onClick={() => onOpenLidarLab(selectedE, selectedN)}
              className="flex items-center gap-1.5 text-[#2E7D5B] dark:text-[#5CE0A4] font-semibold hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Layers className="w-3.5 h-3.5" />
              <span>Labo 3D Temps Réel (0 €)</span>
            </button>
          )}
          <button
            type="button"
            onClick={onBackToPublicViewer}
            className="flex items-center gap-1 text-[#1D5B79] dark:text-[#4DA3C9] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
          >
            <span>Visionneuse publique</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </button>
        </nav>

        <div className="shrink-0">
          <button
            type="button"
            disabled={stylizing || loadingTile || !rebuiltCanvas}
            onClick={handleRunGeminiStylize}
            className="px-4 py-2 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-1.5"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>
              {stylizing
                ? `Style Master… ${stylizeElapsedSec} s`
                : `Appliquer Style Master (~${geminiSize === '2K' ? '0,050' : '0,034'} $)`}
            </span>
          </button>
        </div>
      </header>

      {/* Quiet metric telemetry bar */}
      <div className="bg-[#EAEFF4] dark:bg-[#121A22] border-b border-[#D8E0E8] dark:border-[#243140] px-6 py-2 flex flex-wrap items-center justify-between gap-4 text-xs text-[#526273] dark:text-[#93A5B8]">
        <div className="flex flex-wrap items-center gap-2 font-mono-tabular">
          <span className="font-sans font-semibold text-[#141C24] dark:text-[#ECF2F8]">
            {selectedLabel}
          </span>
          <span aria-hidden="true">·</span>
          <span>EPSG:2154 (E {Math.round(selectedE)} · N {Math.round(selectedN)})</span>
          <span aria-hidden="true">·</span>
          <span>
            {TILE_PROJECTED_SPAN_M} m = {TILE_NATIVE_PX} px ({METERS_PER_PIXEL} m/px · 35,26°)
          </span>
          <span aria-hidden="true">·</span>
          <span>{catalog?.tileCount ?? 0} dalles publiées</span>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={archiveInputRef}
            type="file"
            accept=".tar,application/x-tar"
            onChange={handleImportArchiveFile}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => {
              setDrivePendingConfirm(null);
              setDriveModalOpen(true);
            }}
            title="Enregistrer ou restaurer vos dalles automatiquement dans votre Google Drive"
            className={`flex items-center gap-1 cursor-pointer ${
              driveError || (driveAutoSyncWanted && !driveConnected)
                ? 'text-amber-700 dark:text-amber-400 font-semibold'
                : driveAutoSync
                  ? 'text-[#2E7D5B] dark:text-[#66C79B] font-semibold'
                  : 'hover:text-[#141C24] dark:hover:text-white'
            }`}
          >
            <Cloud className="w-3.5 h-3.5" />
            <span>
              {driveBusyLabel
                ? 'Google Drive…'
                : driveAutoSyncWanted && !driveConnected
                  ? 'Google Drive (reconnecter)'
                  : driveError
                    ? 'Google Drive (vérifier)'
                    : driveAutoSync
                      ? `Google Drive (${driveSyncedCount} ✓)`
                      : 'Google Drive'}
            </span>
          </button>
          {isLocalFolderSupported() && (
            <button
              type="button"
              disabled={syncingMacFolder}
              onClick={handleConnectMacFolder}
              title="Enregistrer automatiquement chaque dalle générée en temps réel dans un dossier local de votre Mac"
              className={`flex items-center gap-1 cursor-pointer disabled:opacity-45 ${
                linkedMacFolder
                  ? 'text-[#2E7D5B] dark:text-[#66C79B] font-semibold'
                  : 'hover:text-[#141C24] dark:hover:text-white'
              }`}
            >
              <FolderSync className="w-3.5 h-3.5" />
              <span>
                {syncingMacFolder
                  ? 'Synchro Mac…'
                  : linkedMacFolder
                    ? `Mac : ${linkedMacFolder}`
                    : 'Dossier Mac'}
              </span>
            </button>
          )}
          <button
            type="button"
            disabled={exportingArchive || importingArchive || (catalog?.tileCount ?? 0) === 0}
            onClick={handleExportArchive}
            title="Télécharger une archive .tar autonome (catalog.json + dalles + mosaïques) prête pour GitHub ou tout hébergeur statique"
            className="flex items-center gap-1 hover:text-[#141C24] dark:hover:text-white disabled:opacity-45 cursor-pointer"
          >
            <Archive className="w-3.5 h-3.5" />
            <span>{exportingArchive ? 'Export .tar…' : 'Exporter .tar'}</span>
          </button>
          <button
            type="button"
            disabled={importingArchive || exportingArchive}
            onClick={() => archiveInputRef.current?.click()}
            title="Restaurer une sauvegarde .tar précédente"
            className="flex items-center gap-1 hover:text-[#141C24] dark:hover:text-white disabled:opacity-45 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>{importingArchive ? 'Import .tar…' : 'Restaurer .tar'}</span>
          </button>
          <button
            type="button"
            onClick={handleExportManifest}
            className="flex items-center gap-1 hover:text-[#141C24] dark:hover:text-white cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Manifeste JSON</span>
          </button>
          <button
            type="button"
            onClick={onToggleDarkMode}
            className="flex items-center gap-1 hover:text-[#141C24] dark:hover:text-white cursor-pointer"
          >
            {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            <span>{darkMode ? 'Clair' : 'Sombre'}</span>
          </button>
          <button
            type="button"
            onClick={signOutUser}
            title={user.email ?? 'Déconnexion'}
            className="flex items-center gap-1 hover:text-[#141C24] dark:hover:text-white cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Déconnexion</span>
          </button>
        </div>
      </div>

      {/* Auto-Resume Interrupted Zone Batch Banner */}
      {pendingResumeCheckpoint && (
        <div className="px-6 pt-4 max-w-[1440px] w-full mx-auto">
          <div className="bg-[#EEF6FB] dark:bg-[#11222E] border border-[#9CC5DC] dark:border-[#244E68] rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <RefreshCw className="w-4 h-4 text-[#1D5B79] dark:text-[#7CC4E4] animate-spin shrink-0" />
              <span className="font-medium text-[#141C24] dark:text-[#ECF2F8]">
                Tâche interrompue détectée ({pendingResumeCheckpoint.selectedZoneTiles.length} dalles
                {pendingResumeCheckpoint.zoneUseMegaTile2x2 ? ' · Méga-Dalle 2×2' : ''}
                {pendingResumeCheckpoint.zoneGenerateAll4Iso
                  ? ' · 4 vues iso'
                  : ` · ${pendingResumeCheckpoint.view}`}
                ) — reprise automatique dans <strong>{resumeCountdownSec} s</strong> (les dalles déjà
                enregistrées seront sautées).
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setPendingResumeCheckpoint(null);
                  setAutoTriggerResumeNonce((n) => n + 1);
                }}
                className="px-3 py-1.5 rounded-md bg-[#1D5B79] hover:bg-[#174A63] text-white font-semibold cursor-pointer"
              >
                Reprendre maintenant
              </button>
              <button
                type="button"
                onClick={() => {
                  clearBatchCheckpoint();
                  setPendingResumeCheckpoint(null);
                  setResumeCountdownSec(0);
                }}
                className="px-3 py-1.5 rounded-md border border-[#9CC5DC] dark:border-[#244E68] text-[#141C24] dark:text-[#ECF2F8] hover:bg-white/70 dark:hover:bg-[#1A2F3D] cursor-pointer"
              >
                Annuler
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Google Drive Reconnect & Catch-Up Reminder Banner (after reload or 1h OAuth expiry) */}
      {driveAutoSyncWanted && !driveConnected && !driveBusyLabel && (
        <div className="px-6 pt-3 max-w-[1440px] w-full mx-auto">
          <div className="bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-700/60 rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 min-w-0 text-amber-900 dark:text-amber-200">
              <Cloud className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" />
              <span className="font-medium">
                Google Drive en pause ({driveTokenExpired ? 'session 1 h expirée' : 'suite au rechargement'}) :
                vos <strong>{catalog?.tileCount ?? 0} dalles</strong> restent en sécurité dans la base de données,
                reconnectez Drive pour envoyer les dalles manquantes et reprendre la copie auto.
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setDriveError(null);
                  setDrivePendingConfirm('sync_and_auto');
                  setDriveModalOpen(true);
                }}
                className="px-3 py-1.5 rounded-md bg-[#1D5B79] hover:bg-[#174A63] text-white font-semibold cursor-pointer"
              >
                Reconnecter Drive & synchroniser
              </button>
              <button
                type="button"
                onClick={() => toggleDriveAutoSync(false)}
                className="px-2.5 py-1.5 rounded-md text-amber-800 dark:text-amber-300 hover:underline cursor-pointer"
              >
                Masquer
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Feedback Banner */}
      {(banner || stylizeStatus || stylizeError) && (
        <div className="px-6 pt-4 max-w-[1440px] w-full mx-auto">
          <div
            className={`bg-white dark:bg-[#161F29] border rounded-lg px-4 py-2.5 flex items-center justify-between gap-4 text-xs ${
              stylizeError
                ? 'border-red-300 dark:border-red-800 text-red-700 dark:text-red-300'
                : 'border-[#D8E0E8] dark:border-[#283544]'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {stylizing ? (
                <RefreshCw className="w-4 h-4 text-[#1D5B79] animate-spin shrink-0" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-[#2E7D5B] shrink-0" />
              )}
              <span className="truncate font-medium">
                {stylizeError || stylizeStatus || banner}
              </span>
            </div>
            {!stylizing && !stylizeError && (
              <button
                type="button"
                onClick={onBackToPublicViewer}
                className="text-[#1D5B79] dark:text-[#4DA3C9] font-semibold hover:underline whitespace-nowrap shrink-0 cursor-pointer"
              >
                Ouvrir dans la Visionneuse →
              </button>
            )}
          </div>
        </div>
      )}

      {/* MAIN STUDIO BODY */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-6 py-6">
        {/* TAB 1: FULL HAND-OFF 3D RECONSTRUCTION + STYLE MASTER WORKBENCH */}
        {activeTab === 'tile' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* LEFT RAIL (4 cols): Real IGN Map Selector + Style Master */}
            <aside className="lg:col-span-4 space-y-5">
              <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-4 space-y-4">
                <div className="space-y-1.5">
                  <label className="text-[11px] font-semibold uppercase tracking-wide text-[#526273] dark:text-[#93A5B8]">
                    Emprise territoriale (IGN EPSG:2154)
                  </label>
                  <select
                    value={sectorId}
                    onChange={(e) => handleSelectSector(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-medium bg-[#F8FAFC] dark:bg-[#121A22] border border-[#D8E0E8] dark:border-[#283544] rounded-lg outline-none"
                  >
                    {SECTOR_PRESETS.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                  <p className="text-[11px] text-[#526273] dark:text-[#93A5B8]">
                    {sector.subtitle}
                  </p>
                </div>

                <LambertGridSelector
                  sector={sector}
                  view={view}
                  overlapEnabled={overlapEnabled}
                  selectedE={selectedE}
                  selectedN={selectedN}
                  selectedZoneTiles={selectedZoneTiles}
                  publishedTiles={publishedList}
                  onSelectTile={handleSelectTile}
                  onSelectZoneTiles={handleSelectZoneTiles}
                />

                <label className="flex items-start gap-2 pt-2 border-t border-[#EEF2F6] dark:border-[#243140] text-[11px] text-[#526273] dark:text-[#93A5B8] cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={overlapEnabled}
                    onChange={(e) => {
                      setOverlapEnabled(e.target.checked);
                      setSelectedZoneTiles([]);
                      setZoneDims({ cols: 0, rows: 0 });
                    }}
                  />
                  <span>
                    <strong className="text-[#141C24] dark:text-[#ECF2F8] font-medium">
                      Recouvrement Niveau 2 (48 m · ~19 %)
                    </strong>{' '}
                    — espace les dalles à 208 m pour fusion multi-bandes sans raccord visible.
                  </span>
                </label>

                <label className="flex items-start gap-2 pt-2 border-t border-[#EEF2F6] dark:border-[#243140] text-[11px] text-[#526273] dark:text-[#93A5B8] cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={usePanoramaxMaterials}
                    onChange={(e) => setUsePanoramaxMaterials(e.target.checked)}
                  />
                  <span>
                    <strong className="text-[#141C24] dark:text-[#ECF2F8] font-medium">
                      Levier Panoramax (matériaux réels locaux)
                    </strong>{' '}
                    — guide enduits, bardages bois, pierre blonde, volets, clôtures et toitures (géométrie 3D IGN verrouillée).
                  </span>
                </label>

                <div className="pt-2 border-t border-[#EEF2F6] dark:border-[#243140]">
                  <button
                    type="button"
                    disabled={runningMegaTile || Boolean(batchProgress) || stylizing || publishing}
                    onClick={handleMegaTile2x2Test}
                    title="Capture un bloc 2×2 (4 dalles = 512 × 512 m à 0,25 m/px) en 1 seul appel 2K (~0,05 $, soit −63 % et zéro couture interne) autour du point sélectionné"
                    className="w-full px-3 py-2 text-xs font-semibold text-white bg-[#2E7D5B] hover:bg-[#246649] disabled:opacity-50 rounded-lg cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>
                      {runningMegaTile
                        ? 'Capture Méga-Dalle 2×2 · 2K (512 m)…'
                        : `Méga-Dalle 2×2 · 2K autour du point (4 dalles · ~0,05 $)`}
                    </span>
                  </button>
                </div>
              </div>

              {/* Selected Multi-Tile Zone Batch Card */}
              {selectedZoneTiles.length > 1 && (
                <div className="bg-white dark:bg-[#161F29] border border-[#1D5B79]/50 dark:border-[#4DA3C9]/50 rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-[#141C24] dark:text-white">
                      Zone sélectionnée · {selectedZoneTiles.length} dalles
                    </span>
                    <span className="font-mono-tabular text-[11px] text-[#526273] dark:text-[#93A5B8]">
                      {zoneDims.cols > 0
                        ? `${zoneDims.cols}×${zoneDims.rows} · ${(
                            ((zoneDims.cols * activeStepM + (TILE_PROJECTED_SPAN_M - activeStepM)) *
                              (zoneDims.rows * activeStepM + (TILE_PROJECTED_SPAN_M - activeStepM))) /
                            1_000_000
                          ).toFixed(2)} km²`
                        : `${(selectedZoneTiles.length * ((activeStepM * activeStepM) / 1_000_000)).toFixed(2)} km²`}
                    </span>
                  </div>

                  {/* Clickable list of tiles in the zone */}
                  <div className="max-h-32 overflow-y-auto grid grid-cols-2 gap-1.5 pr-0.5">
                    {selectedZoneTiles.map((t, idx) => {
                      const isFocused = t.centerE === selectedE && t.centerN === selectedN;
                      const pub = catalog?.tiles[`${t.tileId}_${view}_base`];
                      const isGem = Boolean(pub && pub.engine !== 'ign-3d-rebuilt');
                      return (
                        <button
                          key={t.tileId}
                          type="button"
                          onClick={() => handleSelectTile(t.centerE, t.centerN, t.label)}
                          className={`text-left px-2 py-1.5 rounded border text-[10px] font-mono-tabular transition-colors cursor-pointer flex items-center justify-between gap-1 ${
                            isFocused
                              ? 'border-[#FF5A36] bg-[#FFF4F1] dark:bg-[#2A1C1A] text-[#141C24] dark:text-white'
                              : 'border-[#E6ECF1] dark:border-[#243140] bg-[#F8FAFC] dark:bg-[#121A22] hover:bg-[#F0F6F9] dark:hover:bg-[#1A2633]'
                          }`}
                        >
                          <span className="truncate">
                            {zoneDims.cols > 0 && typeof t.row === 'number' && typeof t.col === 'number'
                              ? `L${t.row + 1}·C${t.col + 1}`
                              : `#${idx + 1}`}{' '}
                            {t.centerE}
                          </span>
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${
                              isGem
                                ? 'bg-[#2E7D5B]'
                                : pub
                                  ? 'bg-[#1D5B79]'
                                  : 'bg-[#CBD5E1] dark:bg-[#475569]'
                            }`}
                            title={
                              isGem
                                ? 'Stylisée Style Master'
                                : pub
                                  ? 'Publiée 3D'
                                  : 'Non publiée'
                            }
                          />
                        </button>
                      );
                    })}
                  </div>

                  {batchProgress ? (
                    <div className="space-y-2 pt-1">
                      <div className="flex items-center justify-between text-[11px] font-mono-tabular">
                        <span className="flex items-center gap-1.5 text-[#1D5B79] dark:text-[#4DA3C9] font-medium">
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          <span>
                            {batchProgress.kind === 'gemini' ? 'Style Master' : '3D LoD2'}{' '}
                            {batchProgress.done + 1}/{batchProgress.total} ({batchProgress.currentLabel})
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            batchCancelRef.current = true;
                          }}
                          className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                        >
                          <Square className="w-3 h-3 fill-current" />
                          <span>Stop</span>
                        </button>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-[#E6ECF1] dark:bg-[#243140] overflow-hidden">
                        <div
                          className="h-full bg-[#1D5B79] transition-all"
                          style={{
                            width: `${Math.max(6, Math.round(((batchProgress.done + 0.5) / batchProgress.total) * 100))}%`,
                          }}
                        />
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-1.5 pt-1">
                      <label className="flex items-start gap-1.5 text-[11px] text-[#141C24] dark:text-[#ECF2F8] cursor-pointer px-0.5">
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={zoneGenerateAll4Iso}
                          onChange={(e) => setZoneGenerateAll4Iso(e.target.checked)}
                        />
                        <span>
                          Générer les 4 vues iso (SE, NO, NE, SO) par dalle avant fusion
                        </span>
                      </label>
                      <label className="flex items-start gap-1.5 text-[11px] text-[#141C24] dark:text-[#ECF2F8] cursor-pointer px-0.5">
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={zoneUseMegaTile2x2}
                          onChange={(e) => setZoneUseMegaTile2x2(e.target.checked)}
                        />
                        <span>
                          <strong className="font-semibold text-[#2E7D5B] dark:text-[#5CE0A4]">
                            Mode Méga-Dalle 2×2 · 2K (recommandé)
                          </strong>{' '}
                          (découpe exacte sans débordement · bascule 1K auto sur bords · garde-fou IGN)
                        </span>
                      </label>
                      <label className="flex items-start gap-1.5 text-[11px] text-[#526273] dark:text-[#93A5B8] cursor-pointer px-0.5">
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={skipEmptyOpenWater}
                          onChange={(e) => setSkipEmptyOpenWater(e.target.checked)}
                        />
                        <span>
                          Pleine eau vide sans îlot ni bâtiment rendue localement à 0 $
                        </span>
                      </label>
                      {(() => {
                        const toRun = batchOverwriteExisting
                          ? zoneGeminiStats.totalSlots
                          : zoneGeminiStats.pending;
                        const megaCalls = zoneMegaPlan.totalCalls;
                        const isDisabled = stylizing || (zoneUseMegaTile2x2 ? megaCalls === 0 : toRun === 0);
                        const megaCallLabel = [
                          zoneMegaPlan.calls2k > 0 ? `${zoneMegaPlan.calls2k}× 2K` : '',
                          zoneMegaPlan.calls1k > 0 ? `${zoneMegaPlan.calls1k}× 1K` : '',
                        ]
                          .filter(Boolean)
                          .join(' + ');
                        return (
                          <>
                            <button
                              type="button"
                              disabled={isDisabled}
                              onClick={handleBatchStylizeZoneGemini}
                              className={`w-full px-3 py-2 text-xs font-semibold text-white disabled:opacity-50 rounded-lg cursor-pointer flex items-center justify-center gap-1.5 ${
                                zoneUseMegaTile2x2
                                  ? 'bg-[#2E7D5B] hover:bg-[#246649]'
                                  : 'bg-[#1D5B79] hover:bg-[#174A63]'
                              }`}
                            >
                              <Sparkles className="w-3.5 h-3.5" />
                              <span>
                                {zoneUseMegaTile2x2
                                  ? megaCalls === 0
                                    ? `Zone complète (${zoneGeminiStats.alreadyDone}/${zoneGeminiStats.totalSlots} sauvegardées)`
                                    : `Méga-Dalles (${megaCallLabel} · ${zoneMegaPlan.totalTiles} dalles · ~${zoneMegaPlan.estCostUsd.toFixed(2)} $${zoneMegaPlan.savingsPct > 0 ? ` · −${zoneMegaPlan.savingsPct} %` : ''})`
                                  : toRun === 0
                                    ? `Zone complète (${zoneGeminiStats.alreadyDone}/${zoneGeminiStats.totalSlots} sauvegardées)`
                                    : zoneGeminiStats.alreadyDone > 0 && !batchOverwriteExisting
                                      ? `Reprendre (${toRun} restantes / ${zoneGeminiStats.totalSlots} · ~${(
                                          toRun * (geminiSize === '2K' ? 0.0504 : 0.0336)
                                        ).toFixed(2)} $)`
                                      : zoneGenerateAll4Iso
                                        ? `Styliser 4 vues (${toRun} dalles · ~${(
                                            toRun * (geminiSize === '2K' ? 0.0504 : 0.0336)
                                          ).toFixed(2)} $)`
                                        : `Styliser la zone (${toRun} dalles · ~${(
                                            toRun * (geminiSize === '2K' ? 0.0504 : 0.0336)
                                          ).toFixed(2)} $)`}
                              </span>
                            </button>
                            {zoneMegaPlan.totalCalls > 0 && (
                              <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                                <button
                                  type="button"
                                  disabled={stylizing || queueingBg}
                                  onClick={handleQueueServerBgPrerender}
                                  title="Piste 1 : pré-rend la 3D IGN en 1–2 min sur ce PC puis le serveur termine seul, PC éteint"
                                  className="px-2 py-1.5 text-[10px] font-semibold bg-[#1D5B79] hover:bg-[#174A63] text-white disabled:opacity-50 rounded-lg cursor-pointer flex items-center justify-center gap-1"
                                >
                                  <Server className="w-3 h-3 shrink-0" />
                                  <span className="truncate">File serveur (1–2m)</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={stylizing || queueingBg}
                                  onClick={handleQueueColabDirectZone}
                                  title="Piste 2 : envoie la zone en 1 seconde pour que Google Colab Pro fasse la 3D + l’IA tout seul (0 min PC)"
                                  className="px-2 py-1.5 text-[10px] font-semibold bg-[#6D28D9] hover:bg-[#5B21B6] text-white disabled:opacity-50 rounded-lg cursor-pointer flex items-center justify-center gap-1"
                                >
                                  <Cloud className="w-3 h-3 shrink-0" />
                                  <span className="truncate">File Colab (0 min)</span>
                                </button>
                              </div>
                            )}
                            {zoneGeminiStats.alreadyDone > 0 && (
                              <label className="flex items-center gap-1.5 text-[11px] text-[#526273] dark:text-[#93A5B8] cursor-pointer px-0.5">
                                <input
                                  type="checkbox"
                                  checked={batchOverwriteExisting}
                                  onChange={(e) => setBatchOverwriteExisting(e.target.checked)}
                                />
                                <span>
                                  Régénérer aussi les {zoneGeminiStats.alreadyDone} dalles déjà sauvegardées
                                </span>
                              </label>
                            )}
                          </>
                        );
                      })()}
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={handleBatchPublishZone3D}
                          className="px-2.5 py-1.5 text-[11px] font-medium border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] rounded-lg cursor-pointer flex items-center justify-center gap-1"
                        >
                          <UploadCloud className="w-3 h-3" />
                          <span>Publier 3D ({selectedZoneTiles.length})</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setActiveTab('grid2x2')}
                          className="px-2.5 py-1.5 text-[11px] font-medium border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] rounded-lg cursor-pointer flex items-center justify-center gap-1"
                        >
                          <Grid2x2 className="w-3 h-3" />
                          <span>Voir mosaïque</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Persistent Server + Colab Pro Autonomous Queue */}
              <BackgroundQueuePanel
                refreshTrigger={bgQueueRefreshNonce}
                onTilesPublishedRefresh={() => {
                  fetchTileCatalog()
                    .then((freshCat) => setCatalog(freshCat))
                    .catch(() => {});
                }}
              />

              {/* Target Style Master Reference */}
              <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold">Style Master cible (niveau de détail)</span>
                  <span className="font-mono-tabular text-[11px] text-[#526273]">bordeaux_test</span>
                </div>
                <div className="aspect-[16/10] rounded-lg overflow-hidden border border-[#E6ECF1] dark:border-[#243140]">
                  <img
                    src={STYLE_MASTER_URL}
                    alt="Style Master Bordeaux"
                    className="w-full h-full object-cover"
                  />
                </div>
                <p className="text-[11px] text-[#526273] dark:text-[#93A5B8]">
                  Étape 1 : montage 3D LoD2 100 % vectoriel (Cadastre + BD TOPO + BD Forêt v2 + OSM — voies, eau, chemins, parcelles et pins maritimes sans photo-interprétation). Étape 2 : « Appliquer Style Master » applique le rendu Bordeaux sur cette géométrie verrouillée.
                </p>
              </div>
            </aside>

            {/* RIGHT MAIN STAGE (8 cols): 5-Stage Pipeline Viewport */}
            <section className="lg:col-span-8 space-y-5">
              <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-5 space-y-4">
                {/* Pipeline Stage Switcher */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-lg">
                    {[
                      { id: 'ortho' as StageViewMode, label: '1. Vérité Ortho' },
                      { id: 'rebuilt' as StageViewMode, label: '2. Scène 3D LoD2' },
                      { id: 'masks' as StageViewMode, label: '3. Masques' },
                      { id: 'curtain' as StageViewMode, label: '4. Rideau 3D ↔ Style' },
                      {
                        id: 'stylized' as StageViewMode,
                        label: hasGeminiForCurrent ? '5. Rendu Gemini' : '5. Prévisu Ligne Claire',
                      },
                    ].map((st) => (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => setStageMode(st.id)}
                        className={`px-2.5 py-1 text-xs font-medium rounded-md cursor-pointer transition-colors ${
                          stageMode === st.id
                            ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                            : 'text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24] dark:hover:text-white'
                        }`}
                      >
                        {st.label}
                      </button>
                    ))}
                  </div>

                  {/* 5 Fixed Camera Orientations */}
                  <div className="flex items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-lg">
                    {ALL_VIEWS.map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setView(v)}
                        className={`px-2.5 py-1 text-xs font-mono-tabular font-medium rounded-md cursor-pointer transition-colors ${
                          view === v
                            ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                            : 'text-[#526273] dark:text-[#93A5B8]'
                        }`}
                      >
                        {v === 'PLAN' ? 'Plan' : v}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Zoom + Model + Publish Controls */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-[#EEF2F6] dark:border-[#243140] text-xs">
                  <div className="flex items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-lg">
                    {(
                      [
                        { id: 'fit', label: 'Ajusté' },
                        { id: '100', label: '100% natif (1024 px)' },
                        { id: '200', label: '200% pixel' },
                      ] as const
                    ).map((z) => (
                      <button
                        key={z.id}
                        type="button"
                        onClick={() => setZoomMode(z.id)}
                        className={`px-2 py-1 text-[11px] font-mono-tabular font-medium rounded-md cursor-pointer ${
                          zoomMode === z.id
                            ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                            : 'text-[#526273] dark:text-[#93A5B8]'
                        }`}
                      >
                        {z.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={geminiModel}
                      onChange={(e) =>
                        setGeminiModel(
                          e.target.value as 'gemini-nano-banana-2.1' | 'gemini-3.1-flash-lite-image',
                        )
                      }
                      className="px-2 py-1 text-xs bg-[#F8FAFC] dark:bg-[#121A22] border border-[#D8E0E8] dark:border-[#283544] rounded-md"
                    >
                      <option value="gemini-nano-banana-2.1">Nano Banana 2.1 (Style Master)</option>
                      <option value="gemini-3.1-flash-lite-image">Gemini 3.1 Flash Image</option>
                    </select>
                    <select
                      value={geminiSize}
                      onChange={(e) => setGeminiSize(e.target.value as '1K' | '2K')}
                      className="px-2 py-1 text-xs bg-[#F8FAFC] dark:bg-[#121A22] border border-[#D8E0E8] dark:border-[#283544] rounded-md font-mono-tabular"
                    >
                      <option value="1K">1K (1024 px · 0,034 $)</option>
                      <option value="2K">2K (2048 px · 0,050 $)</option>
                    </select>
                    <button
                      type="button"
                      disabled={publishing || !previewStyledUrl}
                      onClick={handlePublishCurrentTile}
                      className="px-3 py-1.5 text-xs font-medium border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F0F4F8] dark:hover:bg-[#1E2A36] rounded-md flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <UploadCloud className="w-3.5 h-3.5" />
                      <span>Publier</span>
                    </button>
                  </div>
                </div>

                {/* Main 1:1 Metric Inspection Frame */}
                <div
                  className={`relative rounded-lg border border-[#D8E0E8] dark:border-[#283544] bg-[#1A2633] ${
                    zoomMode === 'fit' ? 'overflow-hidden' : 'overflow-auto max-h-[720px]'
                  }`}
                >
                  {loadingTile && (
                    <div className="aspect-square w-full max-w-[720px] mx-auto flex flex-col items-center justify-center gap-3 text-white/85 text-xs px-6 text-center">
                      <RefreshCw className="w-6 h-6 animate-spin text-[#4DA3C9]" />
                      <span>
                        Reconstruction 3D LoD2 en cours (BD TOPO bâti/routes/parkings, Cadastre, BD Forêt v2, MNT/MNS, Panoramax)…
                      </span>
                      <span className="font-mono-tabular text-[11px] text-white/60">
                        E {Math.round(selectedE)} · N {Math.round(selectedN)} · Emprise 256 m (capture 512 m)
                      </span>
                    </div>
                  )}

                  {tileError && !loadingTile && (
                    <div className="p-8 text-center text-xs text-red-300 space-y-2">
                      <div>{tileError}</div>
                      <button
                        type="button"
                        onClick={() => handleSelectTile(selectedE, selectedN, selectedLabel)}
                        className="px-3 py-1.5 bg-white/10 rounded-md hover:bg-white/20 cursor-pointer"
                      >
                        Réessayer
                      </button>
                    </div>
                  )}

                  {!loadingTile && !tileError && rebuiltUrl && (
                    <div
                      ref={curtainRef}
                      onPointerMove={(e) => {
                        if (draggingCurtainRef.current) updateCurtainFromPointer(e.clientX);
                      }}
                      onPointerUp={() => {
                        draggingCurtainRef.current = false;
                      }}
                      onPointerLeave={() => {
                        draggingCurtainRef.current = false;
                      }}
                      style={
                        zoomMode === 'fit'
                          ? undefined
                          : {
                              width: zoomMode === '100' ? '1024px' : '2048px',
                              height: zoomMode === '100' ? '1024px' : '2048px',
                            }
                      }
                      className={`relative select-none ${
                        zoomMode === 'fit' ? 'aspect-square w-full max-w-[740px] mx-auto' : ''
                      }`}
                    >
                      <img
                        src={stageMode === 'curtain' ? rebuiltUrl : activeSingleStageSrc ?? rebuiltUrl}
                        alt={`Dalle 256m — ${selectedLabel} (${view})`}
                        draggable={false}
                        className={`w-full h-full object-cover block ${
                          zoomMode === '200' || (stageMode === 'stylized' && daProfile.pixelSize > 1)
                            ? 'pixelated'
                            : ''
                        }`}
                      />

                      {stageMode === 'curtain' && previewStyledUrl && (
                        <>
                          <div
                            className="absolute inset-0 overflow-hidden"
                            style={{
                              clipPath: `inset(0 0 0 ${Math.round(curtainRatio * 1000) / 10}%)`,
                            }}
                          >
                            <img
                              src={previewStyledUrl}
                              alt="Rendu stylisé aligné 1:1"
                              draggable={false}
                              className={`w-full h-full object-cover block ${
                                zoomMode === '200' || daProfile.pixelSize > 1 ? 'pixelated' : ''
                              }`}
                            />
                          </div>

                          <div
                            className="absolute top-0 bottom-0 z-10 cursor-ew-resize"
                            style={{ left: `${curtainRatio * 100}%`, transform: 'translateX(-50%)' }}
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              draggingCurtainRef.current = true;
                              updateCurtainFromPointer(e.clientX);
                            }}
                          >
                            <div className="w-0.5 h-full bg-white shadow-[0_0_8px_rgba(0,0,0,0.65)] mx-auto" />
                            <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 left-1/2 w-8 h-8 rounded-full bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] shadow-md flex items-center justify-center text-[#1D5B79]">
                              <SplitSquareHorizontal className="w-4 h-4" />
                            </div>
                          </div>

                          <div className="absolute top-3 left-3 px-2.5 py-1 rounded bg-[#141C24]/85 text-white text-[11px] font-medium pointer-events-none">
                            Scène 3D LoD2 reconstruite (façades + toits + arbres)
                          </div>
                          <div className="absolute top-3 right-3 px-2.5 py-1 rounded bg-[#1D5B79]/95 text-white text-[11px] font-medium pointer-events-none">
                            {hasGeminiForCurrent
                              ? `Rendu Gemini · Style Master Bordeaux`
                              : `Prévisu Ligne Claire · cliquez « Appliquer Style Master »`}
                          </div>
                        </>
                      )}

                      {/* Metric Scale Bar Overlay */}
                      <div className="absolute bottom-3 left-3 px-3 py-1.5 rounded bg-[#141C24]/85 text-white pointer-events-none flex flex-col gap-1">
                        <div className="flex items-center gap-1.5 text-[10px] font-mono-tabular">
                          <Ruler className="w-3 h-3 text-[#7AD0F5]" />
                          <span>Échelle exacte 1:1 · 256 m = 1 024 px (0,25 m/px)</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <div
                            style={{
                              width:
                                zoomMode === 'fit' ? '120px' : zoomMode === '100' ? '200px' : '400px',
                            }}
                            className="h-1.5 flex border border-white/80 overflow-hidden"
                          >
                            <div className="w-1/2 bg-white" />
                            <div className="w-1/2 bg-[#141C24]" />
                          </div>
                          <span className="text-[10px] font-mono-tabular">0 — 25 — 50 m</span>
                        </div>
                      </div>

                      <div className="absolute bottom-3 right-3 px-2.5 py-1 rounded bg-[#141C24]/85 text-white text-[10px] font-mono-tabular pointer-events-none">
                        {view === 'PLAN' ? 'Plan 90°' : `Iso 35,26° · ${view}`} · {currentTileId}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Real Reconstructed 3D Audit + Panoramax Street-Level Facades Strip */}
              {bundle && (
                <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="font-display text-xs font-semibold uppercase tracking-wide text-[#526273] dark:text-[#93A5B8]">
                      Inventaire des objets reconstruits en 3D sur cette dalle (512 m capture → 256 m utile)
                    </h2>
                    <span className="text-[11px] font-mono-tabular text-[#526273]">
                      {bundle.stats.fromCache ? 'Cache local' : 'Flux IGN live'} · MNT{' '}
                      {bundle.stats.mntMinM}–{bundle.stats.mntMaxM} m · Sursol +{bundle.stats.maxSurfaceHeightM} m
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2.5 text-xs">
                    <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#121A22] border border-[#EEF2F6] dark:border-[#243140]">
                      <div className="text-[10px] text-[#526273]">Bâti Cadastre / 3D</div>
                      <div className="font-mono-tabular text-sm font-semibold mt-0.5">
                        {bundle.stats.cadastreBuildingCount ?? 0} / {bundle.stats.buildingCount}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#121A22] border border-[#EEF2F6] dark:border-[#243140]">
                      <div className="text-[10px] text-[#526273]">Objets OSM / Piscines</div>
                      <div className="font-mono-tabular text-sm font-semibold mt-0.5">
                        {bundle.stats.osmFeatureCount ?? 0} / {bundle.stats.poolCount ?? 0}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#121A22] border border-[#EEF2F6] dark:border-[#243140]">
                      <div className="text-[10px] text-[#526273]">Pins maritimes</div>
                      <div className="font-mono-tabular text-sm font-semibold mt-0.5">
                        {(rebuiltMetrics?.speciesCounts.pin_maritime ?? 0) +
                          (rebuiltMetrics?.speciesCounts.conifere_indetermine ?? 0)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#121A22] border border-[#EEF2F6] dark:border-[#243140]">
                      <div className="text-[10px] text-[#526273]">Feuillus (MNH)</div>
                      <div className="font-mono-tabular text-sm font-semibold mt-0.5">
                        {rebuiltMetrics?.speciesCounts.feuillus ?? 0}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#121A22] border border-[#EEF2F6] dark:border-[#243140]">
                      <div className="text-[10px] text-[#526273]">Parcelles cadastre</div>
                      <div className="font-mono-tabular text-sm font-semibold mt-0.5">
                        {bundle.stats.parcelCount}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#121A22] border border-[#EEF2F6] dark:border-[#243140]">
                      <div className="text-[10px] text-[#526273]">Routes / Parkings</div>
                      <div className="font-mono-tabular text-sm font-semibold mt-0.5">
                        {bundle.stats.roadCount} / {bundle.stats.parkingCount}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#121A22] border border-[#EEF2F6] dark:border-[#243140]">
                      <div className="text-[10px] text-[#526273]">Panoramax rue</div>
                      <div className="font-mono-tabular text-sm font-semibold mt-0.5">
                        {bundle.stats.panoramaxCount}
                      </div>
                    </div>
                  </div>

                  {bundle.stats.roadNames.length > 0 && (
                    <div className="text-[11px] text-[#526273] dark:text-[#93A5B8]">
                      <span className="font-medium text-[#141C24] dark:text-[#ECF2F8]">
                        Voies BD TOPO :{' '}
                      </span>
                      {bundle.stats.roadNames.join(' · ')}
                    </div>
                  )}

                  {/* Live Panoramax street-level facade photos for real architectural verification */}
                  {bundle.panoramaxPhotos.length > 0 && (
                    <div className="pt-2 border-t border-[#EEF2F6] dark:border-[#243140] space-y-2">
                      <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#526273] dark:text-[#93A5B8]">
                        <Camera className="w-3.5 h-3.5 text-[#1D5B79]" />
                        <span>
                          Relevés façades Panoramax disponibles sur cette dalle ({bundle.panoramaxPhotos.length})
                        </span>
                      </div>
                      <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                        {bundle.panoramaxPhotos.slice(0, 6).map((p) => (
                          <div
                            key={p.id}
                            className="aspect-[4/3] rounded overflow-hidden border border-[#D8E0E8] dark:border-[#283544] bg-[#141C24]"
                          >
                            <img
                              src={p.thumbUrl}
                              alt="Façade Panoramax"
                              loading="lazy"
                              className="w-full h-full object-cover"
                            />
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}

        {/* TAB 2: HOMOGENEOUS ART DIRECTION & PROJECT TILE REPLACEMENT */}
        {activeTab === 'da' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-5 space-y-5">
              <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Palette className="w-4 h-4 text-[#1D5B79] dark:text-[#4DA3C9]" />
                  <h2 className="font-display text-sm font-semibold">
                    Direction artistique homogène (appliquée sur la 3D reconstruite)
                  </h2>
                </div>

                <div className="space-y-2">
                  {DA_PROFILES.map((preset) => {
                    const active = daProfile.id === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          setDaProfile({ ...preset });
                          setCustomStylePrompt(preset.stylePromptDirective);
                        }}
                        className={`w-full text-left p-3 rounded-lg border transition-colors cursor-pointer ${
                          active
                            ? 'border-[#1D5B79] bg-[#F0F6F9] dark:bg-[#192836] dark:border-[#4DA3C9]'
                            : 'border-[#E6ECF1] dark:border-[#243140] hover:bg-[#F8FAFC] dark:hover:bg-[#1A2430]'
                        }`}
                      >
                        <div className="text-xs font-semibold">{preset.name}</div>
                        <div className="text-[11px] text-[#526273] dark:text-[#93A5B8] mt-0.5">
                          {preset.subtitle}
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="space-y-2 pt-2 border-t border-[#EEF2F6] dark:border-[#243140]">
                  <label className="text-xs font-medium block">
                    Consigne de style verrouillée par lot (Gemini Image)
                  </label>
                  <textarea
                    rows={4}
                    value={customStylePrompt}
                    onChange={(e) => setCustomStylePrompt(e.target.value)}
                    className="w-full p-2.5 text-xs bg-[#F8FAFC] dark:bg-[#121A22] border border-[#D8E0E8] dark:border-[#283544] rounded-lg outline-none"
                  />
                </div>
              </div>

              <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-5 space-y-3.5">
                <h3 className="font-display text-sm font-semibold">
                  Harmonisation colorimétrique & grain global
                </h3>
                {[
                  {
                    label: 'Grain pixel (1 = micro-pixel natif)',
                    value: daProfile.pixelSize,
                    display: `${daProfile.pixelSize} px`,
                    min: 1,
                    max: 3,
                    step: 1,
                    onChange: (v: number) => setDaProfile((p) => ({ ...p, pixelSize: v })),
                  },
                  {
                    label: 'Saturation',
                    value: daProfile.saturation,
                    display: `${Math.round(daProfile.saturation * 100)}%`,
                    min: 0.7,
                    max: 1.35,
                    step: 0.03,
                    onChange: (v: number) => setDaProfile((p) => ({ ...p, saturation: v })),
                  },
                  {
                    label: 'Contraste & ombres',
                    value: daProfile.sunContrast,
                    display: `${Math.round(daProfile.sunContrast * 100)}%`,
                    min: 0.85,
                    max: 1.3,
                    step: 0.03,
                    onChange: (v: number) => setDaProfile((p) => ({ ...p, sunContrast: v })),
                  },
                  {
                    label: 'Chaleur lumineuse',
                    value: daProfile.warmth,
                    display: `${daProfile.warmth >= 0 ? '+' : ''}${Math.round(daProfile.warmth * 100)}`,
                    min: -0.1,
                    max: 0.16,
                    step: 0.02,
                    onChange: (v: number) => setDaProfile((p) => ({ ...p, warmth: v })),
                  },
                ].map((ctrl) => (
                  <div key={ctrl.label} className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-[#526273] dark:text-[#93A5B8]">{ctrl.label}</span>
                      <span className="font-mono-tabular font-medium">{ctrl.display}</span>
                    </div>
                    <input
                      type="range"
                      min={ctrl.min}
                      max={ctrl.max}
                      step={ctrl.step}
                      value={ctrl.value}
                      onChange={(e) => ctrl.onChange(Number(e.target.value))}
                      className="map-slider w-full"
                    />
                  </div>
                ))}
              </div>
            </div>

            <div className="lg:col-span-7 space-y-6">
              <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-display text-sm font-semibold">
                    Comparaison 1:1 — Style Master Bordeaux vs Dalle 3D ({selectedLabel})
                  </h2>
                  <button
                    type="button"
                    disabled={stylizing || !rebuiltCanvas}
                    onClick={handleRunGeminiStylize}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] disabled:opacity-50 rounded-lg cursor-pointer flex items-center gap-1.5"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{stylizing ? 'Génération…' : 'Styliser via Gemini'}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <div className="text-xs text-[#526273] dark:text-[#93A5B8]">
                      Style Master cible · bordeaux_test
                    </div>
                    <div className="aspect-square rounded-lg overflow-hidden border border-[#E6ECF1] dark:border-[#243140]">
                      <img
                        src={STYLE_MASTER_URL}
                        alt="Style Master Bordeaux"
                        className="w-full h-full object-cover"
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <div className="text-xs font-medium">
                      {selectedLabel} · 256 m ({view}) · {hasGeminiForCurrent ? 'Gemini IA' : 'Prévisu Ligne Claire'}
                    </div>
                    <div className="aspect-square rounded-lg overflow-hidden border border-[#1D5B79]/50 bg-[#1A2633]">
                      {previewStyledUrl && (
                        <img
                          src={previewStyledUrl}
                          alt="Dalle active"
                          className={`w-full h-full object-cover ${daProfile.pixelSize > 1 ? 'pixelated' : ''}`}
                        />
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Project Variant by Isometric Tile Replacement */}
              <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-[#1D5B79] dark:text-[#4DA3C9]" />
                  <h2 className="font-display text-sm font-semibold">
                    Visualisation de projet par remplacement de dalle (alignée au pixel)
                  </h2>
                </div>
                <textarea
                  rows={3}
                  value={projectPrompt}
                  onChange={(e) => setProjectPrompt(e.target.value)}
                  className="w-full p-2.5 text-xs bg-[#F8FAFC] dark:bg-[#121A22] border border-[#D8E0E8] dark:border-[#283544] rounded-lg outline-none"
                />
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[11px] font-mono-tabular text-[#526273]">
                    {persistedProjectTile
                      ? `Variante Projet active · SHA ${persistedProjectTile.sha256.slice(0, 8)}`
                      : 'Aucune variante Projet encore générée sur cette dalle'}
                  </span>
                  <button
                    type="button"
                    disabled={generatingProject || !previewStyledUrl}
                    onClick={handleGenerateProjectVariant}
                    className="px-4 py-2 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] disabled:opacity-50 rounded-lg cursor-pointer flex items-center gap-1.5"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>
                      {generatingProject
                        ? 'Génération variante Projet…'
                        : 'Générer variante Projet (~0,034 $)'}
                    </span>
                  </button>
                </div>

                {persistedProjectTile && (persistedBaseTile?.imageUrl || previewStyledUrl) && (
                  <div className="space-y-2 pt-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium">Rideau Existant ↔ Projet</span>
                      <input
                        type="range"
                        min={0.05}
                        max={0.95}
                        step={0.01}
                        value={projectCurtainRatio}
                        onChange={(e) => setProjectCurtainRatio(Number(e.target.value))}
                        className="map-slider w-40"
                      />
                    </div>
                    <div className="relative aspect-square max-w-[480px] mx-auto rounded-lg overflow-hidden border border-[#D8E0E8] dark:border-[#283544]">
                      <img
                        src={persistedBaseTile?.imageUrl ?? previewStyledUrl!}
                        alt="État existant"
                        className="w-full h-full object-cover"
                      />
                      <div
                        className="absolute inset-0 overflow-hidden"
                        style={{
                          clipPath: `inset(0 0 0 ${Math.round(projectCurtainRatio * 1000) / 10}%)`,
                        }}
                      >
                        <img
                          src={persistedProjectTile.imageUrl}
                          alt="Variante Projet"
                          className="w-full h-full object-cover"
                        />
                      </div>
                      <div
                        className="absolute top-0 bottom-0 w-0.5 bg-white shadow"
                        style={{ left: `${projectCurtainRatio * 100}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: TRUE GEOREFERENCED ASSEMBLED MOSAIC (PUBLISHED CATALOG OR SELECTED SEAMLESS ZONE) */}
        {activeTab === 'grid2x2' && (
          <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="flex items-center gap-2">
                  <Grid2x2 className="w-4 h-4 text-[#1D5B79] dark:text-[#4DA3C9]" />
                  <h2 className="font-display text-base font-semibold">
                    {mosaicSource === 'published' && publishedForView.length > 0
                      ? `Assemblage géoréférencé des dalles publiées (${publishedForView.length} dalles · vue ${view})`
                      : selectedZoneTiles.length > 1
                        ? `Assemblage contigu de la zone sélectionnée (${selectedZoneTiles.length} dalles · ${zoneDims.cols > 0 ? `${zoneDims.cols}×${zoneDims.rows}` : 'sélection libre'})`
                        : `Assemblage contigu 2×2 autour de ${selectedLabel} (4 dalles = 512 m)`}
                  </h2>
                </div>
                <p className="text-xs text-[#526273] dark:text-[#93A5B8] mt-0.5">
                  Positionnement orthographique exact à 0,25 m/px : vérifiez l’uniformité d’échelle et les raccords avec le rideau 3D ↔ Style sur l’ensemble assemblé.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {/* Source toggle: Published tiles vs Selected Zone / 2x2 */}
                <div className="flex items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-md">
                  <button
                    type="button"
                    onClick={() => setMosaicSource('published')}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded cursor-pointer ${
                      mosaicSource === 'published'
                        ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                        : 'text-[#526273]'
                    }`}
                  >
                    Dalles publiées ({publishedForView.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setMosaicSource('zone')}
                    className={`px-2.5 py-1 text-[11px] font-medium rounded cursor-pointer ${
                      mosaicSource === 'zone'
                        ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                        : 'text-[#526273]'
                    }`}
                  >
                    {selectedZoneTiles.length > 1
                      ? `Zone (${selectedZoneTiles.length})`
                      : 'Grille 2×2'}
                  </button>
                </div>

                {/* Clean lattice selector: Full Unified Coverage (default) vs Level 2 (208 m) vs legacy (256 m) */}
                {mosaicSource === 'published' &&
                  publishedOverlap208Count > 0 &&
                  publishedLegacy256Count > 0 && (
                    <div className="flex items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-md">
                      {[
                        {
                          id: 'unified' as const,
                          label: `Couverture complète (${unifiedPublishedForView.length})`,
                        },
                        {
                          id: 'overlap208' as const,
                          label: `Niv. 2 · 208 m (${publishedOverlap208Count})`,
                        },
                        {
                          id: 'legacy256' as const,
                          label: `256 m (${publishedLegacy256Count})`,
                        },
                      ].map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setPublishedLatticeFilter(opt.id)}
                          className={`px-2 py-1 text-[11px] font-medium rounded cursor-pointer ${
                            publishedLatticeFilter === opt.id
                              ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                              : 'text-[#526273]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  )}

                {mosaicSource === 'published' && totalBuriedDuplicates > 0 && (
                  <button
                    type="button"
                    disabled={pruningDuplicates || Boolean(batchProgress) || stylizing}
                    onClick={handlePruneDuplicateTiles}
                    title="Archive uniquement les anciennes dalles 256 m 100 % recouvertes et invisibles sous le maillage Niveau 2 (208 m)"
                    className="px-2.5 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700/60 hover:bg-amber-100 dark:hover:bg-amber-900/50 disabled:opacity-50 rounded-md cursor-pointer flex items-center gap-1"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>
                      {pruningDuplicates
                        ? 'Nettoyage…'
                        : `Nettoyer ${totalBuriedDuplicates} doublons`}
                    </span>
                  </button>
                )}

                <label className="flex items-center gap-1.5 text-xs text-[#526273] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={grid2x2ShowSeams}
                    onChange={(e) => setGrid2x2ShowSeams(e.target.checked)}
                  />
                  <span>Repères de raccords</span>
                </label>
                <div className="flex items-center gap-1 p-0.5 bg-[#F0F4F8] dark:bg-[#1E2A36] rounded-md">
                  {ALL_VIEWS.map((v) => {
                    const info = isoCoverageSummary.perView.find((p) => p.view === v);
                    return (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setView(v)}
                        className={`px-2 py-0.5 text-[11px] font-mono-tabular font-medium rounded cursor-pointer ${
                          view === v
                            ? 'bg-white dark:bg-[#161F29] text-[#141C24] dark:text-white shadow-xs'
                            : 'text-[#526273]'
                        }`}
                      >
                        {v}
                        {info ? ` (${info.publishedCount})` : ''}
                      </button>
                    );
                  })}
                </div>
                {mosaicSource === 'zone' && selectedZoneTiles.length > 1 && (
                  <button
                    type="button"
                    disabled={Boolean(batchProgress) || grid2x2Loading}
                    onClick={handleBatchStylizeZoneGemini}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-[#2E7D5B] hover:bg-[#246649] disabled:opacity-50 rounded-lg cursor-pointer flex items-center gap-1.5"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>
                      {batchProgress
                        ? `Lot ${batchProgress.done + 1}/${batchProgress.total}…`
                        : `Styliser toute la zone (${selectedZoneTiles.length})`}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={runningMegaTile || Boolean(batchProgress) || stylizing || publishing}
                  onClick={handleMegaTile2x2Test}
                  title="Génère 4 dalles (512 m × 512 m = 2048 px = 0,25 m/px) en un seul appel 2K (~0,05 $, soit -63 % et zéro couture interne), puis les découpe et publie automatiquement"
                  className="px-3 py-1.5 text-xs font-semibold text-white bg-[#2E7D5B] hover:bg-[#246649] disabled:opacity-50 rounded-lg cursor-pointer flex items-center gap-1.5"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>
                    {runningMegaTile
                      ? 'Méga-Dalle 2K (512 m)…'
                      : 'Méga-Dalle 2×2 · 2K (~0,05 $)'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={publishing || grid2x2Cells.length === 0}
                  onClick={handlePublishGrid2x2}
                  className="px-3 py-1.5 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] disabled:opacity-50 rounded-lg cursor-pointer flex items-center gap-1.5"
                >
                  <UploadCloud className="w-3.5 h-3.5" />
                  <span>Publier ({grid2x2Cells.length} dalles)</span>
                </button>
              </div>
            </div>

            {/* 4 Isometric Views (SE / SO / NO / NE) Production, Auto-Resume & Publication Bar */}
            {isoCoverageSummary.refCount > 0 && (() => {
              const activeIsoInfo = isoCoverageSummary.perView.find((p) => p.view === view);
              const pendingCount = activeIsoInfo?.pendingTiles.length ?? 0;
              const batchRunCount =
                cloneBatchLimit > 0 ? Math.min(cloneBatchLimit, pendingCount) : pendingCount;
              return (
                <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg bg-[#F0F7FB] dark:bg-[#12202B] border border-[#CFE3EE] dark:border-[#243B4D] text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-[#141C24] dark:text-[#ECF2F8]">
                      4 vues isométriques (emprise {isoCoverageSummary.refView}) :
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isoCoverageSummary.perView.map((pv) => {
                        const complete = pv.targetTotal > 0 && pv.pendingTiles.length === 0;
                        const active = view === pv.view;
                        const pct =
                          pv.targetTotal > 0
                            ? Math.round((pv.coveredCount / pv.targetTotal) * 100)
                            : 0;
                        return (
                          <button
                            key={pv.view}
                            type="button"
                            title={`Vue ${pv.view} : ${pv.coveredCount}/${pv.targetTotal} emprise couverte (${pct}%) · ${pv.publishedCount} dalles publiées`}
                            onClick={() => {
                              setView(pv.view);
                              setMosaicSource('published');
                            }}
                            className={`px-2 py-0.5 rounded font-mono-tabular text-[11px] border cursor-pointer transition-colors ${
                              active
                                ? 'bg-[#1D5B79] text-white border-[#1D5B79]'
                                : complete
                                  ? 'bg-[#E9F7EF] dark:bg-[#163026] text-[#1F6B4B] dark:text-[#7CE0B2] border-[#B6E2CC] dark:border-[#25543F]'
                                  : 'bg-white dark:bg-[#161F29] text-[#526273] dark:text-[#93A5B8] border-[#D8E0E8] dark:border-[#283544] hover:border-[#1D5B79]'
                            }`}
                          >
                            {pv.view} · {pv.coveredCount}/{pv.targetTotal}
                            {complete ? ' ✓' : ''}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {batchProgress?.kind === 'view_clone' || batchProgress?.kind === 'full_pipeline' ? (
                    <div className="flex items-center gap-2.5 text-[11px] font-mono-tabular">
                      <span className="flex items-center gap-1.5 text-[#1D5B79] dark:text-[#7AD0F5] font-medium">
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                        <span>
                          {batchProgress.phase
                            ? `${batchProgress.phase} · ${Math.min(batchProgress.done + 1, batchProgress.total)}/${batchProgress.total} (${batchProgress.currentLabel})`
                            : `Génération ${batchProgress.done + 1}/${batchProgress.total} (${batchProgress.currentLabel}) · publié en direct`}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          batchCancelRef.current = true;
                        }}
                        className="text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                      >
                        Stop (reprise auto)
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      {(() => {
                        const totalPendingAll4 = isoCoverageSummary.perView.reduce(
                          (sum, pv) => sum + pv.pendingTiles.length,
                          0,
                        );
                        const estAll4Usd = pipelineMegaPlan.estCostUsd;
                        const callParts = [
                          pipelineMegaPlan.calls2k > 0 ? `${pipelineMegaPlan.calls2k}× 2K` : '',
                          pipelineMegaPlan.calls1k > 0 ? `${pipelineMegaPlan.calls1k}× 1K` : '',
                        ]
                          .filter(Boolean)
                          .join(' + ');
                        return (
                          <button
                            type="button"
                            disabled={Boolean(batchProgress) || stylizing}
                            onClick={handleRunFull4ViewPipeline}
                            title="Enchaîne automatiquement : nettoyage doublons → génération des 4 vues iso en Méga-Dalles 2K/1K hybrides découpées sur l’emprise avec garde-fou IGN → contrôle de cohérence & comblement des trous → fusion 3 bandes & homogénéisation en cache disque (reprise automatique)"
                            className="px-3 py-1.5 text-[11px] font-semibold text-white bg-[#0F4C5C] hover:bg-[#0B3B48] disabled:opacity-50 rounded-md cursor-pointer flex items-center gap-1.5 shadow-xs"
                          >
                            <Sparkles className="w-3.5 h-3.5" />
                            <span>
                              {totalPendingAll4 > 0
                                ? `Tout lancer : 4 vues + vérif/trous + fusion (${callParts || `${totalPendingAll4} dalles`} · ~$${estAll4Usd.toFixed(2)})`
                                : 'Vérifier trous + cohérence + fusionner 4 vues'}
                            </span>
                          </button>
                        );
                      })()}

                      {pendingCount > 0 ? (
                        <>
                          <select
                            value={cloneBatchLimit}
                            onChange={(e) => setCloneBatchLimit(Number(e.target.value))}
                            className="px-2 py-1 text-[11px] rounded border border-[#BFD6E4] dark:border-[#2C4A5E] bg-white dark:bg-[#161F29] text-[#141C24] dark:text-[#ECF2F8]"
                          >
                            <option value={0}>Toute la vue ({pendingCount} dalles)</option>
                            <option value={10}>Lot test de 10 dalles</option>
                            <option value={25}>Lot test de 25 dalles</option>
                            <option value={50}>Lot de 50 dalles</option>
                            <option value={100}>Lot de 100 dalles</option>
                            <option value={200}>Lot de 200 dalles</option>
                          </select>
                          <button
                            type="button"
                            disabled={Boolean(batchProgress) || stylizing}
                            onClick={() => handleGenerateIsoViewFromReference(view, cloneBatchLimit)}
                            className="px-3 py-1.5 text-[11px] font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] disabled:opacity-50 rounded-md cursor-pointer flex items-center gap-1.5"
                          >
                            <Sparkles className="w-3.5 h-3.5" />
                            <span>
                              {(activeIsoInfo?.publishedCount ?? 0) > 0
                                ? `Reprendre vue ${view}`
                                : `Vue ${view}`}{' '}
                              ({batchRunCount} · ~$
                              {(
                                batchRunCount * (geminiSize === '2K' ? 0.0504 : 0.0336)
                              ).toFixed(2)}
                              )
                            </span>
                          </button>
                          {(view === 'NE' || view === 'SO') && (() => {
                            const oppView: MapOrientation = view === 'NE' ? 'SO' : 'NE';
                            const oppPending =
                              isoCoverageSummary.perView.find((p) => p.view === oppView)?.pendingTiles
                                .length ?? 0;
                            if (oppPending === 0) return null;
                            const pairCoords =
                              cloneBatchLimit > 0
                                ? Math.min(cloneBatchLimit, Math.max(pendingCount, oppPending))
                                : Math.max(pendingCount, oppPending);
                            const estImages =
                              cloneBatchLimit > 0
                                ? Math.min(cloneBatchLimit, pendingCount) +
                                  Math.min(cloneBatchLimit, oppPending)
                                : pendingCount + oppPending;
                            return (
                              <button
                                type="button"
                                disabled={Boolean(batchProgress) || stylizing}
                                onClick={() =>
                                  handleGenerateIsoViewFromReference(view, cloneBatchLimit, true)
                                }
                                title="1 seul chargement IGN par dalle pour générer les 2 vues opposées (NE et SO) avant fusion"
                                className="px-3 py-1.5 text-[11px] font-semibold text-white bg-[#2E7D5B] hover:bg-[#246649] disabled:opacity-50 rounded-md cursor-pointer flex items-center gap-1.5"
                              >
                                <Layers className="w-3.5 h-3.5" />
                                <span>
                                  Paire NE + SO ({pairCoords} pos. · ~$
                                  {(
                                    estImages * (geminiSize === '2K' ? 0.0504 : 0.0336)
                                  ).toFixed(2)}
                                  )
                                </span>
                              </button>
                            );
                          })()}
                        </>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Panoramax Local Material Enrichment + Automatic Level 2 Homogenization Bar */}
            {grid2x2Cells.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#121A22] border border-[#E6ECF1] dark:border-[#243140] text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1.5 font-medium text-[#141C24] dark:text-[#ECF2F8]">
                    <Camera className="w-3.5 h-3.5 text-[#1D5B79] dark:text-[#4DA3C9]" />
                    <span>Levier Panoramax + Homogénéisation</span>
                  </div>
                  <label className="flex items-center gap-1.5 text-[11px] text-[#526273] dark:text-[#93A5B8] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={panoramaxOnlyWithPhotos}
                      onChange={(e) => setPanoramaxOnlyWithPhotos(e.target.checked)}
                    />
                    <span>
                      Uniquement dalles avec photos de rue Panoramax (
                      {Object.values(panoramaxAvail).filter((n) => n > 0).length}/
                      {grid2x2Cells.length})
                    </span>
                  </label>
                </div>

                {batchProgress?.kind === 'panoramax' ? (
                  <div className="flex items-center gap-2.5 text-[11px] font-mono-tabular">
                    <span className="flex items-center gap-1.5 text-[#1D5B79] dark:text-[#4DA3C9] font-medium">
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      <span>
                        Panoramax {batchProgress.done + 1}/{batchProgress.total} (
                        {batchProgress.currentLabel})
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        batchCancelRef.current = true;
                      }}
                      className="text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                    >
                      Stop
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={
                      Boolean(batchProgress) ||
                      stylizing ||
                      assembledPanoramaxQueue.length === 0
                    }
                    onClick={handleBatchPanoramaxEnrichAssembled}
                    className="px-3 py-1.5 text-[11px] font-semibold text-white bg-[#2E7D5B] hover:bg-[#246649] disabled:opacity-50 rounded-md cursor-pointer flex items-center gap-1.5"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>
                      {assembledPanoramaxQueue.length === 0
                        ? 'Toutes les dalles ciblées sont déjà enrichies Panoramax'
                        : `Appliquer Panoramax + Homogénéiser (${assembledPanoramaxQueue.length} dalles · ~${(
                            assembledPanoramaxQueue.length *
                            (geminiSize === '2K' ? 0.0504 : 0.0336)
                          ).toFixed(2)} $)`}
                    </span>
                  </button>
                )}
              </div>
            )}

            {/* Automatic & Manual Mosaic Repair Bar: Hole Filling + 2s Anomaly Audit + Direct Click-to-Repair */}
            {grid2x2Cells.length > 0 && (
              <div className="space-y-2 px-3.5 py-2.5 rounded-lg bg-[#FFF9F5] dark:bg-[#1E1A18] border border-[#F0D9C8] dark:border-[#3D2F27] text-xs">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="font-semibold text-[#141C24] dark:text-[#ECF2F8]">
                      Correction ciblée (trous, échelle & dalles bizarres)
                    </span>
                    <span className="text-[11px] text-[#526273] dark:text-[#93A5B8]">
                      {detectedMissingHolesAll4.length > 0
                        ? `${detectedMissingHolesAll4.length} trou(s) sur les 4 vues (${detectedMissingHoles.length} sur ${view})`
                        : '0 trou sur les 4 vues'}
                      {repairSelectedIds.size > 0
                        ? ` · ${repairSelectedIds.size} dalle(s) marquée(s) sur 4 vues (${repairSelectedTileIdsForActiveView.size} sur ${view})`
                        : flaggedAnomalies.length > 0
                          ? ` · ${flaggedAnomalies.length} anomalie(s) sur 4 vues`
                          : ''}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {batchProgress?.kind === 'holes' || batchProgress?.kind === 'repair' ? (
                      <div className="flex items-center gap-2.5 text-[11px] font-mono-tabular">
                        <span className="flex items-center gap-1.5 text-[#1D5B79] dark:text-[#4DA3C9] font-medium">
                          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          <span>
                            {batchProgress.kind === 'holes' ? 'Comblement 4 vues' : 'Réparation'}{' '}
                            {batchProgress.done + 1}/{batchProgress.total} (
                            {batchProgress.currentLabel}) · fusion en pause jusqu’à la fin
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            batchCancelRef.current = true;
                          }}
                          className="text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                        >
                          Stop
                        </button>
                      </div>
                    ) : (
                      <>
                        {detectedMissingHolesAll4.length > 0 && (
                          <button
                            type="button"
                            disabled={Boolean(batchProgress) || Boolean(auditProgress) || stylizing}
                            onClick={handleFillDetectedHoles}
                            className="px-3 py-1.5 text-[11px] font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] disabled:opacity-50 rounded-md cursor-pointer"
                          >
                            Combler les {detectedMissingHolesAll4.length} trous (4 vues · ~$
                            {(
                              detectedMissingHolesAll4.length * (geminiSize === '2K' ? 0.0504 : 0.0336)
                            ).toFixed(2)}
                            )
                          </button>
                        )}

                        {(() => {
                          const bassinKeys = Object.values(catalog?.tiles ?? {})
                            .filter(
                              (c) =>
                                c.variantId === 'base' &&
                                (c.view === 'SE' || c.view === 'SO' || c.view === 'NO' || c.view === 'NE') &&
                                c.centerE >= 368200 &&
                                c.centerN <= 6416650 &&
                                (c.centerE <= 372650 ||
                                  (c.centerN <= 6415150 && c.centerE <= 373050)),
                            )
                            .map((c) => makeViewTileKey(c.view, c.tileId));
                          if (bassinKeys.length === 0) return null;
                          return (
                            <button
                              type="button"
                              disabled={Boolean(batchProgress) || Boolean(auditProgress) || stylizing}
                              onClick={() => {
                                setRepairPreset('bassin_estran');
                                setRepairSelectedIds(new Set(bassinKeys));
                                setBanner(
                                  `${bassinKeys.length} dalles du Bassin d’Arcachon & Prés Salés sélectionnées sur les 4 vues. Cliquez sur « Régénérer » ou ajustez en cliquant sur la carte.`,
                                );
                              }}
                              className="px-3 py-1.5 text-[11px] font-medium text-[#1D5B79] dark:text-[#7DD3FC] bg-white dark:bg-[#161F29] border border-[#BFD6E4] dark:border-[#2C4A5E] hover:border-[#1D5B79] disabled:opacity-50 rounded-md cursor-pointer"
                            >
                              Cibler Bassin / Prés Salés ({bassinKeys.length})
                            </button>
                          );
                        })()}

                        <button
                          type="button"
                          disabled={Boolean(batchProgress) || Boolean(auditProgress) || stylizing}
                          onClick={handleAuditMosaicAnomalies}
                          className="px-3 py-1.5 text-[11px] font-medium text-[#141C24] dark:text-[#ECF2F8] bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#2C3A49] hover:border-[#1D5B79] disabled:opacity-50 rounded-md cursor-pointer"
                        >
                          {auditProgress
                            ? `Audit 4 vues ${auditProgress.done}/${auditProgress.total}…`
                            : 'Détecter les erreurs (4 vues · gratuit)'}
                        </button>

                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            handleTargetTileById();
                          }}
                          className="flex items-center gap-1"
                        >
                          <input
                            type="text"
                            value={directTargetTileInput}
                            onChange={(e) => setDirectTargetTileInput(e.target.value)}
                            placeholder="ID dalle (ex: E373614_N6415957)"
                            className="w-44 px-2 py-1 text-[11px] font-mono-tabular rounded border border-[#D8E0E8] dark:border-[#2C3A49] bg-white dark:bg-[#161F29] text-[#141C24] dark:text-[#ECF2F8] outline-none focus:border-[#C84B31]"
                          />
                          <button
                            type="submit"
                            disabled={!directTargetTileInput.trim()}
                            className="px-2.5 py-1 text-[11px] font-semibold rounded border border-[#C84B31] text-[#C84B31] hover:bg-[#C84B31] hover:text-white disabled:opacity-40 cursor-pointer transition-colors"
                          >
                            Cibler ID
                          </button>
                        </form>
                      </>
                    )}
                  </div>
                </div>

                {/* Targeted selection / direct repair strip */}
                {repairSelectedIds.size > 0 && !batchProgress && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#F0D9C8] dark:border-[#3D2F27]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] font-medium text-[#9A3412] dark:text-[#FDBA74]">
                        Consigne :
                      </span>
                      <select
                        value={repairPreset}
                        onChange={(e) =>
                          setRepairPreset(
                            e.target.value as
                              | 'strict'
                              | 'bassin_estran'
                              | 'scale_trees'
                              | 'water_port'
                              | 'buildings_ground',
                          )
                        }
                        className="px-2 py-1 text-[11px] rounded border border-[#D8E0E8] dark:border-[#2C3A49] bg-white dark:bg-[#161F29] text-[#141C24] dark:text-[#ECF2F8]"
                      >
                        <option value="strict">Auto (IGN + LiDAR HD strict)</option>
                        <option value="bassin_estran">Bassin d’Arcachon (marée haute, plages &amp; bateaux)</option>
                        <option value="scale_trees">Échelle arbres & houppiers (LiDAR HD)</option>
                        <option value="water_port">Eau / Océan / Port (sans parking ni îlot)</option>
                        <option value="buildings_ground">Bâtiments / Sol (supprimer carré beige)</option>
                      </select>

                      <span className="text-[11px] font-medium text-[#9A3412] dark:text-[#FDBA74] ml-1">
                        Vues :
                      </span>
                      <select
                        value={repairScope}
                        onChange={(e) => setRepairScope(e.target.value as 'active' | 'all_iso')}
                        className="px-2 py-1 text-[11px] rounded border border-[#D8E0E8] dark:border-[#2C3A49] bg-white dark:bg-[#161F29] text-[#141C24] dark:text-[#ECF2F8]"
                        title="Corriger uniquement la vue active ou automatiquement toutes les vues isométriques publiées (SE, SO, NO, NE) pour cette zone"
                      >
                        <option value="all_iso">
                          Toutes vues iso publiées ({publishedIsoViews.join(' · ') || view})
                        </option>
                        <option value="active">Vue active uniquement ({view})</option>
                      </select>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setRepairSelectedIds(new Set())}
                        className="px-2.5 py-1 text-[11px] text-[#526273] dark:text-[#93A5B8] hover:underline cursor-pointer"
                      >
                        Tout désélectionner
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(auditProgress) || stylizing}
                        onClick={() => handleRepairSelectedTiles()}
                        className="px-3 py-1.5 text-[11px] font-semibold text-white bg-[#C84B31] hover:bg-[#A93C25] disabled:opacity-50 rounded-md cursor-pointer"
                      >
                        Régénérer {activeRepairJobsCount} dalle(s)
                        {repairScope === 'all_iso' && publishedIsoViews.length > 1
                          ? ` (${publishedIsoViews.length} vues)`
                          : ` (${view})`}{' '}
                        (~$
                        {(
                          activeRepairJobsCount * (geminiSize === '2K' ? 0.0504 : 0.0336)
                        ).toFixed(2)}
                        )
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {grid2x2Error && (
              <div className="text-xs text-red-600 dark:text-red-400">{grid2x2Error}</div>
            )}

            {grid2x2Loading ? (
              <div className="py-24 flex flex-col items-center justify-center gap-3 text-xs text-[#526273]">
                <RefreshCw className="w-5 h-5 animate-spin text-[#1D5B79]" />
                <span>
                  Assemblage géoréférencé et reconstruction 3D LoD2 ({view})…
                </span>
              </div>
            ) : mosaicSource === 'published' && effectiveMosaicCells.length === 0 ? (
              (() => {
                const pv = isoCoverageSummary.perView.find((p) => p.view === view);
                const pending = pv?.pendingTiles.length ?? 0;
                const runCount = cloneBatchLimit > 0 ? Math.min(cloneBatchLimit, pending) : pending;
                return (
                  <div className="py-20 px-6 rounded-xl border border-dashed border-[#BFD6E4] dark:border-[#2C4A5E] bg-[#F8FBFD] dark:bg-[#101B24] flex flex-col items-center justify-center text-center gap-3">
                    <div className="text-sm font-semibold text-[#141C24] dark:text-[#ECF2F8]">
                      Aucune dalle encore générée pour la vue {view}
                    </div>
                    <p className="max-w-lg text-xs text-[#526273] dark:text-[#93A5B8]">
                      La vue <strong>{isoCoverageSummary.refView}</strong> sert d’emprise de référence ({isoCoverageSummary.refCount} dalles). Lancer la génération de la vue <strong>{view}</strong> reconstruit exactement le même territoire (même MNT IGN, bâtiments Cadastre, arbres LiDAR HD, routes et échelle 0,25 m/px) vu sous l’angle <strong>{view}</strong>, puis le publie automatiquement dans la Visionneuse.
                    </p>
                    {pending > 0 && !batchProgress && (
                      <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
                        <button
                          type="button"
                          onClick={() => handleGenerateIsoViewFromReference(view, 10)}
                          className="px-3.5 py-2 text-xs font-semibold text-[#1D5B79] dark:text-[#7AD0F5] bg-white dark:bg-[#161F29] border border-[#1D5B79] rounded-lg hover:bg-[#F0F7FB] dark:hover:bg-[#192836] cursor-pointer"
                        >
                          Tester sur 10 dalles (~${(10 * (geminiSize === '2K' ? 0.0504 : 0.0336)).toFixed(2)})
                        </button>
                        <button
                          type="button"
                          onClick={() => handleGenerateIsoViewFromReference(view, cloneBatchLimit)}
                          className="px-4 py-2 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] rounded-lg cursor-pointer flex items-center gap-1.5"
                        >
                          <Sparkles className="w-3.5 h-3.5" />
                          <span>
                            Générer &amp; publier la vue {view} ({runCount} dalles · ~$
                            {(runCount * (geminiSize === '2K' ? 0.0504 : 0.0336)).toFixed(2)})
                          </span>
                        </button>
                        {(view === 'NE' || view === 'SO') && (
                          <button
                            type="button"
                            onClick={() =>
                              handleGenerateIsoViewFromReference(view, cloneBatchLimit, true)
                            }
                            className="px-4 py-2 text-xs font-semibold text-white bg-[#2E7D5B] hover:bg-[#246649] rounded-lg cursor-pointer flex items-center gap-1.5"
                          >
                            <Layers className="w-3.5 h-3.5" />
                            <span>
                              Générer paire NE + SO par dalle ({runCount} pos.)
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })()
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                <div className="lg:col-span-9">
                  <AssembledMosaicViewer
                    tiles={effectiveMosaicCells.map(
                      (c): AssembledTileEntry => ({
                        key: `${c.slot}_${c.tileId}`,
                        slot: c.slot,
                        tileId: c.tileId,
                        centerE: c.centerE,
                        centerN: c.centerN,
                        styledUrl: c.styledUrl,
                        rebuiltUrl: c.rebuiltUrl,
                        isGemini: c.isGemini,
                        buildingCount: c.buildingCount,
                        treeCount: c.treeCount,
                      }),
                    )}
                    view={view}
                    showSeams={grid2x2ShowSeams}
                    selectedTileId={currentTileId}
                    heightClassName="h-[640px]"
                    pauseBlending={Boolean(batchProgress)}
                    pickMode={pickRepairMode}
                    onTogglePickMode={() => setPickRepairMode((p) => !p)}
                    repairSelectedIds={repairSelectedTileIdsForActiveView}
                    flaggedTileReasons={flaggedTileReasons}
                    onToggleRepairTile={(tile) => toggleRepairTile(tile)}
                    missingHoles={detectedMissingHoles}
                    focusTileRequest={focusTileRequest}
                    onSelectTile={(tile) => {
                      handleSelectTile(tile.centerE, tile.centerN, tile.label || tile.tileId);
                    }}
                  />
                </div>

                <div className="lg:col-span-3 space-y-2.5 max-h-[680px] overflow-y-auto pr-1">
                  {[...effectiveMosaicCells]
                    .sort((a, b) => Number(b.tileId === currentTileId) - Number(a.tileId === currentTileId))
                    .map((c) => {
                      const isFocused = c.tileId === currentTileId;
                    return (
                      <div
                        key={`${c.slot}_${c.tileId}`}
                        className={`p-3 rounded-lg border space-y-2 transition-colors ${
                          isFocused
                            ? 'border-[#FF5A36] bg-[#FFF8F6] dark:bg-[#261B1A]'
                            : 'border-[#E6ECF1] dark:border-[#243140] bg-[#F8FAFC] dark:bg-[#121A22]'
                        }`}
                      >
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-semibold">Dalle {c.slot}</span>
                          <span className="font-mono-tabular text-[10px] text-[#526273]">
                            {c.buildingCount} bât. · {c.treeCount} arbres
                          </span>
                        </div>
                        <div className="text-[10px] font-mono-tabular text-[#526273] dark:text-[#93A5B8]">
                          E {c.centerE} · N {c.centerN} · {c.isGemini ? 'Gemini' : '3D LoD2'}
                        </div>
                        <div className="flex items-center gap-1.5 pt-0.5">
                          <button
                            type="button"
                            disabled={gridStylizingSlot !== null || Boolean(batchProgress)}
                            onClick={() => handleStylizeGridCell(c)}
                            className="flex-1 px-2 py-1.5 text-[11px] font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] disabled:opacity-50 rounded-md cursor-pointer flex items-center justify-center gap-1"
                          >
                            <Sparkles className="w-3 h-3" />
                            <span>
                              {gridStylizingSlot === c.slot
                                ? 'Stylisation…'
                                : c.isGemini
                                  ? 'Re-styliser'
                                  : 'Styliser'}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              handleSelectTile(c.centerE, c.centerN, `${selectedLabel} · ${c.slot}`);
                              setActiveTab('tile');
                            }}
                            className="px-2 py-1.5 text-[11px] font-medium border border-[#D8E0E8] dark:border-[#283544] rounded-md hover:bg-white dark:hover:bg-[#161F29] cursor-pointer"
                          >
                            1:1
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 4: BUDGET KM2 & PUBLISHED CATALOG */}
        {activeTab === 'budget' && (
          <div className="space-y-8">
            <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-6 space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2">
                    <Coins className="w-4 h-4 text-[#1D5B79] dark:text-[#4DA3C9]" />
                    <h2 className="font-display text-base font-semibold">
                      Simulateur de coût réel au km² (dalles 256 m × 256 m · 4 faces + Plan)
                    </h2>
                  </div>
                  <p className="text-xs text-[#526273] dark:text-[#93A5B8] mt-0.5">
                    1 km² = 16 dalles nettes (23 avec 20 % de recouvrement) × 4 orientations isométriques (ou 5 avec la Vue en plan).
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { label: '1 km²', v: 1 },
                    { label: '10 km²', v: 10 },
                    { label: 'Emprise 3 (21 km²)', v: 21 },
                    { label: 'Emprise 2 (33 km²)', v: 33 },
                    { label: 'Emprise 1 (78,7 km²)', v: 78.7 },
                  ].map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      onClick={() => setSimKm2(p.v)}
                      className={`px-2.5 py-1 text-xs rounded-md border cursor-pointer ${
                        Math.abs(simKm2 - p.v) < 0.2
                          ? 'bg-[#1D5B79] text-white border-[#1D5B79]'
                          : 'border-[#D8E0E8] dark:border-[#283544] text-[#526273]'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-6 pt-2">
                <div className="space-y-1.5">
                  <div className="flex justify-between text-xs">
                    <span className="text-[#526273]">Surface</span>
                    <span className="font-mono-tabular font-semibold">{simKm2} km²</span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={150}
                    step={0.5}
                    value={simKm2}
                    onChange={(e) => setSimKm2(Number(e.target.value))}
                    className="map-slider w-full"
                  />
                </div>
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={simIncludePlan}
                    onChange={(e) => setSimIncludePlan(e.target.checked)}
                  />
                  <span>Inclure 5ᵉ vue en plan (5 rendus/dalle)</span>
                </label>
                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={simIncludeOverlap}
                    onChange={(e) => setSimIncludeOverlap(e.target.checked)}
                  />
                  <span>Inclure 20 % recouvrement (23 dalles/km²)</span>
                </label>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-5 gap-4 pt-3 border-t border-[#EEF2F6] dark:border-[#243140]">
                <div>
                  <div className="text-[11px] text-[#526273]">Total rendus IA</div>
                  <div className="font-mono-tabular text-lg font-semibold mt-0.5">
                    {costSim.totalRenders.toLocaleString('fr-FR')}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[#526273]">Gemini 1K Temps réel</div>
                  <div className="font-mono-tabular text-lg font-semibold mt-0.5">
                    ${costSim.gemini1kRtUsd.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[#526273]">Gemini 1K Batch (-50 %)</div>
                  <div className="font-mono-tabular text-lg font-semibold text-[#2E7D5B] mt-0.5">
                    ${costSim.gemini1kBatchUsd.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[#526273]">Gemini 2K Batch (-50 %)</div>
                  <div className="font-mono-tabular text-lg font-semibold mt-0.5">
                    ${costSim.gemini2kBatchUsd.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[#526273]">Dépense réelle</div>
                  <div className="font-mono-tabular text-lg font-semibold mt-0.5">
                    ${(catalog?.totalApiCostUsd ?? 0).toFixed(4)}
                  </div>
                </div>
              </div>
            </div>

            <div className="bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl overflow-hidden">
              <div className="px-6 py-4 border-b border-[#E6ECF1] dark:border-[#243140] flex items-center justify-between">
                <h2 className="font-display text-sm font-semibold">
                  Catalogue des dalles 256 m produites ({publishedList.length})
                </h2>
                {publishedList.length > 0 && (
                  <button
                    type="button"
                    onClick={async () => {
                      const empty = await resetPublishedCatalog();
                      setCatalog(empty);
                      setBanner('Catalogue réinitialisé.');
                    }}
                    className="flex items-center gap-1 text-xs text-red-600 dark:text-red-400 hover:underline cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Vider le catalogue</span>
                  </button>
                )}
              </div>

              {publishedList.length === 0 ? (
                <div className="px-6 py-10 text-center text-xs text-[#526273]">
                  Aucune dalle publiée. Ouvrez l’onglet 1 et cliquez sur « Appliquer Style Master » ou « Publier ».
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-[#F8FAFC] dark:bg-[#121A22] text-[#526273] border-b border-[#E6ECF1] dark:border-[#243140]">
                      <tr>
                        <th className="px-5 py-2.5 font-medium">Aperçu</th>
                        <th className="px-4 py-2.5 font-medium">Dalle (EPSG:2154)</th>
                        <th className="px-4 py-2.5 font-medium">Vue / Variante</th>
                        <th className="px-4 py-2.5 font-medium">Moteur</th>
                        <th className="px-4 py-2.5 font-medium">SHA-256</th>
                        <th className="px-4 py-2.5 font-medium text-right">Coût</th>
                        <th className="px-5 py-2.5 font-medium text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#EEF2F6] dark:divide-[#1F2B38]">
                      {publishedList.map((t) => (
                        <tr key={t.key}>
                          <td className="px-5 py-2">
                            <img
                              src={t.imageUrl}
                              alt={t.tileId}
                              className="w-12 h-12 rounded object-cover border border-[#D8E0E8]"
                            />
                          </td>
                          <td className="px-4 py-2">
                            <div className="font-medium">{t.label || t.tileId}</div>
                            <div className="text-[11px] font-mono-tabular text-[#526273]">
                              E {t.centerE} · N {t.centerN} · 256 m
                            </div>
                          </td>
                          <td className="px-4 py-2 font-mono-tabular">
                            {t.view} · {t.variantId}
                          </td>
                          <td className="px-4 py-2 font-mono-tabular">{t.engine}</td>
                          <td className="px-4 py-2 font-mono-tabular text-[#526273]">
                            {t.sha256.slice(0, 12)}…
                          </td>
                          <td className="px-4 py-2 font-mono-tabular text-right">
                            ${t.costUsd.toFixed(4)}
                          </td>
                          <td className="px-5 py-2 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                setView(t.view);
                                handleSelectTile(t.centerE, t.centerN, t.label);
                                setActiveTab('tile');
                              }}
                              className="text-[#1D5B79] dark:text-[#4DA3C9] hover:underline font-medium cursor-pointer"
                            >
                              Inspecter
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      {driveModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white dark:bg-[#161F29] border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-xl p-6 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-center gap-2">
                <Cloud className="w-5 h-5 text-[#1D5B79] dark:text-[#4DA3C9]" />
                <h2 className="font-display text-base font-bold">
                  Sauvegarde Google Drive
                </h2>
              </div>
              <button
                type="button"
                disabled={Boolean(driveBusyLabel)}
                onClick={() => {
                  setDrivePendingConfirm(null);
                  setDriveModalOpen(false);
                }}
                className="text-[#526273] hover:text-[#141C24] dark:hover:text-white cursor-pointer disabled:opacity-40"
                aria-label="Fermer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-[#526273] dark:text-[#93A5B8] leading-relaxed">
              Vos dalles et le fichier portable <code className="font-mono">catalog.json</code> sont
              enregistrés dans le dossier dédié{' '}
              <strong className="text-[#141C24] dark:text-white">
                {DRIVE_ROOT_FOLDER_NAME}
              </strong>{' '}
              de votre Google Drive (uniquement les fichiers créés par cette application).
            </p>

            {driveError && (
              <div className="rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">
                {driveError}
              </div>
            )}

            {driveBusyLabel && (
              <div className="rounded-lg border border-[#CFE3EE] dark:border-[#243B4D] bg-[#F0F7FB] dark:bg-[#12202B] px-3.5 py-2.5 text-xs text-[#1D5B79] dark:text-[#7CC4E4] font-medium">
                {driveBusyLabel}
              </div>
            )}

            {driveFolderUrl && (
              <div className="text-xs">
                <a
                  href={driveFolderUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[#1D5B79] dark:text-[#4DA3C9] hover:underline font-medium"
                >
                  <span>Ouvrir le dossier dans Google Drive</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            )}

            {drivePendingConfirm ? (
              <div className="rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/30 p-4 space-y-3">
                <p className="text-xs text-[#141C24] dark:text-[#ECF2F8] leading-relaxed">
                  {drivePendingConfirm === 'enable_auto' &&
                    `Confirmez-vous l’activation de l’enregistrement automatique ? Chaque nouvelle dalle générée sera créée dans le dossier Google Drive « ${DRIVE_ROOT_FOLDER_NAME}/tiles ».`}
                  {drivePendingConfirm === 'sync_all' &&
                    `Confirmez-vous l’envoi des ${catalog?.tileCount ?? 0} dalle(s) et la mise à jour du fichier « catalog.json » dans votre dossier Google Drive « ${DRIVE_ROOT_FOLDER_NAME} » ?`}
                  {drivePendingConfirm === 'sync_and_auto' &&
                    `Confirmez-vous la reconnexion à Google Drive, l’envoi des dalles manquantes (sur ${catalog?.tileCount ?? 0} au total) dans « ${DRIVE_ROOT_FOLDER_NAME}/tiles » et la réactivation de l’enregistrement automatique ?`}
                  {drivePendingConfirm === 'restore' &&
                    `Confirmez-vous la lecture et l’import des dalles enregistrées dans votre dossier Google Drive « ${DRIVE_ROOT_FOLDER_NAME}/tiles » vers l’Atelier ?`}
                </p>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={Boolean(driveBusyLabel)}
                    onClick={() => setDrivePendingConfirm(null)}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-[#D8E0E8] dark:border-[#283544] hover:bg-white dark:hover:bg-[#1E2A36] cursor-pointer"
                  >
                    Annuler
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(driveBusyLabel)}
                    onClick={() => {
                      if (drivePendingConfirm === 'enable_auto') {
                        void handleConfirmEnableDriveAutoSync();
                      } else if (drivePendingConfirm === 'sync_all') {
                        void handleConfirmSyncAllToDrive(false);
                      } else if (drivePendingConfirm === 'sync_and_auto') {
                        void handleConfirmSyncAllToDrive(true);
                      } else if (drivePendingConfirm === 'restore') {
                        void handleConfirmRestoreFromDrive();
                      }
                    }}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] rounded-lg cursor-pointer"
                  >
                    Confirmer
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5 pt-1">
                {driveAutoSync ? (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-[#BCE0CE] dark:border-[#245741] bg-[#EDF8F2] dark:bg-[#10261D] px-3.5 py-2.5 text-xs">
                    <span className="font-medium text-[#1D5E43] dark:text-[#7AD4AB]">
                      Enregistrement automatique actif sur Google Drive
                    </span>
                    <button
                      type="button"
                      disabled={Boolean(driveBusyLabel)}
                      onClick={() => toggleDriveAutoSync(false)}
                      className="text-[#526273] dark:text-[#93A5B8] hover:underline cursor-pointer"
                    >
                      Désactiver
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(driveBusyLabel)}
                    onClick={() => setDrivePendingConfirm('enable_auto')}
                    className="w-full py-2.5 px-4 rounded-lg bg-[#2E7D5B] hover:bg-[#246649] text-white text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                  >
                    <Cloud className="w-4 h-4" />
                    <span>Activer l’enregistrement automatique sur Google Drive</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={Boolean(driveBusyLabel) || (catalog?.tileCount ?? 0) === 0}
                  onClick={() => setDrivePendingConfirm('sync_all')}
                  className="w-full py-2.5 px-4 rounded-lg bg-[#1D5B79] hover:bg-[#174A63] text-white text-xs font-semibold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <UploadCloud className="w-4 h-4" />
                  <span>
                    Envoyer tout le catalogue sur Google Drive ({catalog?.tileCount ?? 0} dalles)
                  </span>
                </button>

                <button
                  type="button"
                  disabled={Boolean(driveBusyLabel)}
                  onClick={() => setDrivePendingConfirm('restore')}
                  className="w-full py-2.5 px-4 rounded-lg border border-[#D8E0E8] dark:border-[#283544] hover:bg-[#F4F6F8] dark:hover:bg-[#1E2A36] text-xs font-medium flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-4 h-4" />
                  <span>Restaurer les dalles depuis Google Drive</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
