import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import {
  Aperture,
  Calendar,
  Camera,
  Clock,
  Cloud,
  Compass,
  Download,
  Flame,
  Globe,
  Info,
  Layers,
  MapPin,
  Minus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Route,
  Search,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Upload,
  Waves,
  X,
} from 'lucide-react';
import {
  LAB_SCENARIO_INDEX,
  PAINTERLY_DA_INDEX,
  createMultipassPainterlyMaterial,
  type LabScenarioMode,
  type MultipassShaderUniforms,
  type PainterlyDaMode,
} from './multipassShaders';
import {
  createCloudCompositeMaterial,
  createTiltShiftMaterial,
  type CloudCompositeUniforms,
  type TiltShiftUniforms,
} from './postProcessShader';
import {
  decodeIgnDsmPack,
  decodeShomBathyPack,
  type DecodedBathyPack,
  type DecodedDsmPack,
  type VectorLayerPackClient,
} from './ignMultipassSynthesizer';
import type { MultipassBitmapSource, MultipassOrientationBitmaps } from './multipassZipLoader';
import { closeMultipassBitmaps, TileSynthWorkerPool } from './tileSynthWorkerPool';
import { idbGetSynthTile, idbGetTile, idbPutSynthTile, idbPutTile } from './tileIndexedDbCache';
import { getEffis2026BurnMaskTexture, type Effis2026Dataset } from './effis2026BurnMask';
import { createBlockDiagramController, type BlockDiagramController } from './blockDiagramSkirt';
import {
  drawRegionalTransportOverlay,
  loadGirondeRoadsPack,
  type GirondeRoadsPack,
} from './regionalTransportOverlay';
import {
  CANONICAL_SCENARIOS,
  computeScenarioHash,
  loadCoastalPilotDataset,
  runCoastalSimulation,
  type CoastalHorizon,
  type CoastalPilotDataset,
  type CoastalScenarioParams,
  type CoastalSimulationResult,
} from './coastalFloodEngine';
import {
  buildCoastalAffineProjection,
  drawCoastalOverlay,
  type ReliabilityMapMode,
} from './coastalOverlayRenderer';
import { CoastalRiskPanel } from './CoastalRiskPanel';
import {
  FreeOrbit3DScene,
  type CameraProjectionMode,
  type FreeOrbitTileInput,
  type Navigation3DMode,
} from './FreeOrbit3DScene';
import { Google3DMapView } from './Google3DMapView';
import { renderIsometricOrthoLidarGuide } from './renderIsometricOrthoLidarGuide';
import {
  CANONICAL_HD_SPAN_M,
  chooseOptimalMiniworldTier,
  EMPTY_VECTOR_PACK,
  enumerateLodTilesInBounds,
  EXPLORER_PLACES,
  fetchMiniworldManifest,
  fetchPrebakedHeightAoBlob,
  fetchPrebakedSynthTile,
  fetchTidesJson,
  fetchTileBathyBuffer,
  fetchTileDsmBuffer,
  fetchTileRegionalAtlas,
  fetchTileVectorsJson,
  getCachedMiniworldManifestSync,
  getInitialMiniworldManifest,
  GIRONDE_BOUNDS,
  loadMiniworldAlbedoBitmap,
  loadTileOrthoImage,
  makeMiniworldTileKey,
  makePyramidTile,
  MINIWORLD_TIER_PX,
  MINIWORLD_TIER_RANK,
  OVERVIEW_SPAN_M,
  REGIONAL_SPAN_M,
  searchGirondePlace,
  ULTRA_HD_SPAN_M,
  type ExplorerPlace,
  type GeocodeResultClient,
  type MiniworldTextureTier,
  type MiniworldTierAvailability,
  type PyramidLodLevel,
  type PyramidTileSpec,
} from './tileDataSource';
import type { MapOrientation } from '../shared/types';
import { AboutModal } from './AboutModal';

export interface LidarPainterlyLabProps {
  initialCenterE?: number;
  initialCenterN?: number;
  onBackToStudio?: () => void;
}

const GLOBAL_MIN_MNT = 0;
const GLOBAL_MAX_ELEV_SPAN = 68;
const MIN_ZOOM = 0.0045;
const MAX_ZOOM = 10.0;
const LOD1_ENTER_ZOOM = 0.042;
const LOD1_EXIT_ZOOM = 0.034;
const LOD2_ENTER_ZOOM = 0.22;
const LOD2_EXIT_ZOOM = 0.18;
const LOD2_FULL_SYNTH_ZOOM = 0.44;
const MINIWORLD_FULL_ENTER_ZOOM = 0.50;
const LOD3_ENTER_ZOOM = 0.56;
const LOD3_EXIT_ZOOM = 0.46;
const FREE3D_MIN_ZOOM = 0.34;
const CLOSEUP_HD_ZOOM = 0.90;

function buildSymmetricLod2Grid(centerE: number, centerN: number, radius: number): PyramidTileSpec[] {
  const maxCols = Math.round(GIRONDE_BOUNDS.spanE / CANONICAL_HD_SPAN_M);
  const maxRows = Math.round(GIRONDE_BOUNDS.spanN / CANONICAL_HD_SPAN_M);
  const ix0 = Math.max(
    0,
    Math.min(maxCols - 1, Math.floor((centerE - GIRONDE_BOUNDS.eMin) / CANONICAL_HD_SPAN_M)),
  );
  const iy0 = Math.max(
    0,
    Math.min(maxRows - 1, Math.floor((centerN - GIRONDE_BOUNDS.nMin) / CANONICAL_HD_SPAN_M)),
  );
  const out: Array<{ spec: PyramidTileSpec; d2: number }> = [];
  for (let dy = -radius; dy <= radius; dy++) {
    const iy = iy0 + dy;
    if (iy < 0 || iy >= maxRows) continue;
    for (let dx = -radius; dx <= radius; dx++) {
      const ix = ix0 + dx;
      if (ix < 0 || ix >= maxCols) continue;
      out.push({ spec: makePyramidTile(2, ix, iy), d2: dx * dx + dy * dy });
    }
  }
  out.sort((a, b) => a.d2 - b.d2);
  return out.map((o) => o.spec);
}

const ORIENTATIONS: MapOrientation[] = ['SE', 'NE', 'SO', 'NO', 'PLAN'];

const ORIENT_AZ_RAD: Record<MapOrientation, number> = {
  SE: (45 * Math.PI) / 180,
  NE: (135 * Math.PI) / 180,
  SO: (-45 * Math.PI) / 180,
  NO: (-135 * Math.PI) / 180,
  PLAN: 0,
};

function computeTileUvOffset(
  centerE: number,
  centerN: number,
  orient: MapOrientation,
): { u: number; v: number; depthFwd: number } {
  const wx = centerE - GIRONDE_BOUNDS.originE;
  const wz = -(centerN - GIRONDE_BOUNDS.originN);
  const isPlan = orient === 'PLAN';
  const az = ORIENT_AZ_RAD[orient] ?? 0;
  const rx = isPlan ? 1 : Math.cos(az);
  const rz = isPlan ? 0 : -Math.sin(az);
  const fx = isPlan ? 0 : -Math.sin(az);
  const fz = isPlan ? -1 : -Math.cos(az);
  const sinIso = isPlan ? 1.0 : Math.sin((35.264 * Math.PI) / 180);
  const scalePerM = isPlan ? 0.94 / CANONICAL_HD_SPAN_M : 0.95 / (CANONICAL_HD_SPAN_M * 1.4142);
  const depthFwd = wx * fx + wz * fz;
  return {
    u: (wx * rx + wz * rz) * scalePerM,
    v: depthFwd * sinIso * scalePerM,
    depthFwd,
  };
}

function panUvToWorldOffset(panU: number, panV: number, orient: MapOrientation): { wx: number; wz: number } {
  const isPlan = orient === 'PLAN';
  const az = ORIENT_AZ_RAD[orient] ?? 0;
  const rx = isPlan ? 1 : Math.cos(az);
  const rz = isPlan ? 0 : -Math.sin(az);
  const fx = isPlan ? 0 : -Math.sin(az);
  const fz = isPlan ? -1 : -Math.cos(az);
  const sinIso = isPlan ? 1.0 : Math.sin((35.264 * Math.PI) / 180);
  const scalePerM = isPlan ? 0.94 / CANONICAL_HD_SPAN_M : 0.95 / (CANONICAL_HD_SPAN_M * 1.4142);
  const rDist = panU / scalePerM;
  const fDist = panV / (sinIso * scalePerM);
  return {
    wx: rDist * rx + fDist * fx,
    wz: rDist * rz + fDist * fz,
  };
}

function worldOffsetToPanUv(wx: number, wz: number, orient: MapOrientation): { x: number; y: number } {
  const isPlan = orient === 'PLAN';
  const az = ORIENT_AZ_RAD[orient] ?? 0;
  const rx = isPlan ? 1 : Math.cos(az);
  const rz = isPlan ? 0 : -Math.sin(az);
  const fx = isPlan ? 0 : -Math.sin(az);
  const fz = isPlan ? -1 : -Math.cos(az);
  const sinIso = isPlan ? 1.0 : Math.sin((35.264 * Math.PI) / 180);
  const scalePerM = isPlan ? 0.94 / CANONICAL_HD_SPAN_M : 0.95 / (CANONICAL_HD_SPAN_M * 1.4142);
  return {
    x: (wx * rx + wz * rz) * scalePerM,
    y: (wx * fx + wz * fz) * sinIso * scalePerM,
  };
}

function clampPanToGironde(panX: number, panY: number, orient: MapOrientation): { x: number; y: number } {
  const { wx, wz } = panUvToWorldOffset(panX, panY, orient);
  const margin = 2500;
  const e = Math.max(GIRONDE_BOUNDS.eMin - margin, Math.min(GIRONDE_BOUNDS.eMax + margin, GIRONDE_BOUNDS.originE + wx));
  const n = Math.max(GIRONDE_BOUNDS.nMin - margin, Math.min(GIRONDE_BOUNDS.nMax + margin, GIRONDE_BOUNDS.originN - wz));
  return worldOffsetToPanUv(e - GIRONDE_BOUNDS.originE, -(n - GIRONDE_BOUNDS.originN), orient);
}

/**
 * Computes exact zoom so the entire 82×98 km Gironde zone fits cleanly edge-to-edge to:
 * - Full screen WIDTH on desktop & tablet (viewportW >= 768 or landscape) — for SE/NE/SO/NO AND PLAN!
 * - Full screen HEIGHT on mobile portrait (viewportW < 768 && aspect < 1) — for SE/NE/SO/NO AND PLAN!
 */
function computeFullZoneFitZoom(viewportW: number, viewportH: number, orient: MapOrientation): number {
  const vw = Math.max(1, viewportW);
  const vh = Math.max(1, viewportH);
  const aspect = vw / vh;
  const halfE = GIRONDE_BOUNDS.spanE * 0.5;
  const halfN = GIRONDE_BOUNDS.spanN * 0.5;
  let maxAbsU = 0;
  let maxAbsV = 0;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const uv = worldOffsetToPanUv(sx * halfE, sz * halfN, orient);
      if (Math.abs(uv.x) > maxAbsU) maxAbsU = Math.abs(uv.x);
      if (Math.abs(uv.y) > maxAbsV) maxAbsV = Math.abs(uv.y);
    }
  }
  const halfX = aspect >= 1 ? 0.5 * aspect : 0.5;
  const halfY = aspect >= 1 ? 0.5 : 0.5 / Math.max(0.2, aspect);
  const isMobilePortrait = vw < 768 && aspect < 1;
  // Account for the block-diagram geological slab thickness in ISO mode so the full diorama fits cleanly
  const slabPadV = orient === 'PLAN' ? 0 : 3.2;
  const rawZoom = isMobilePortrait
    ? halfY / Math.max(0.01, maxAbsV + slabPadV)
    : halfX / Math.max(0.01, maxAbsU);
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, rawZoom));
}

function getFullZoneCenterPan(orient: MapOrientation): { x: number; y: number } {
  // Shift full-territory ISO framing slightly down so the ocean/Garonne cutaway block & drop shadow sit cleanly above the bottom dock
  return orient === 'PLAN' ? { x: 0, y: 0 } : { x: 0, y: -2.4 };
}

/**
 * Adapts any ExplorerPlace zoom to the active orientation (SE/NE/SO/NO/PLAN) and viewport form factor:
 * - Full territory ('gironde-80km'): exact full width on desktop/tablet, exact full height on mobile.
 * - Focal places: preserves identical geographic width (desktop/tablet) or height (mobile) across all orientations including PLAN.
 */
function computeAdaptivePlaceZoom(
  place: ExplorerPlace,
  viewportW: number,
  viewportH: number,
  orient: MapOrientation,
): number {
  if (place.id === 'gironde-80km') {
    return computeFullZoneFitZoom(viewportW, viewportH, orient);
  }
  const vw = Math.max(1, viewportW);
  const vh = Math.max(1, viewportH);
  const aspect = vw / vh;
  const halfX = aspect >= 1 ? 0.5 * aspect : 0.5;
  const halfY = aspect >= 1 ? 0.5 : 0.5 / Math.max(0.2, aspect);
  const isPlan = orient === 'PLAN';
  const isoScalePerM = 0.95 / (CANONICAL_HD_SPAN_M * 1.4142);
  const curScalePerM = isPlan ? 0.94 / CANONICAL_HD_SPAN_M : isoScalePerM;
  const sinIso = isPlan ? 1.0 : Math.sin((35.264 * Math.PI) / 180);
  // Reference desktop (1440×900 -> halfX = 0.8) geographic half-span in meters for this place
  const refHalfSpanM = (0.8 / Math.max(MIN_ZOOM, place.zoom)) / isoScalePerM;
  const isMobilePortrait = vw < 768 && aspect < 1;
  const rawZoom = isMobilePortrait
    ? halfY / Math.max(0.01, refHalfSpanM * curScalePerM * sinIso)
    : halfX / Math.max(0.01, refHalfSpanM * curScalePerM);
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, rawZoom));
}

interface LoadedPyramidTile {
  spec: PyramidTileSpec;
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  orthoImg: HTMLImageElement | null;
  bathy: DecodedBathyPack | null;
}

interface WebGlTileEntry {
  tileId: string;
  lod: PyramidLodLevel;
  ix: number;
  iy: number;
  tileScale: number;
  centerE: number;
  centerN: number;
  px: number;
  offsetU: number;
  offsetV: number;
  depthFwd: number;
  isMiniworld: boolean;
  /** True for transparent RGBA pyramid overlays (MW0_ on LOD 0, MW1_ on LOD 1) composited cleanly over solid Synth tiles */
  isMiniworldOverlay?: boolean;
  hasGbuffer: boolean;
  miniworldTier: 'none' | MiniworldTextureTier;
  /** Per-tile manifest revision currently uploaded on GPU (triggers instant texture swap when CDN tile updates) */
  miniworldRev?: string;
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  uniforms: MultipassShaderUniforms;
  textures: THREE.Texture[];
}

interface TileUploadItem {
  spec: PyramidTileSpec;
  px: number;
  /** Null for Miniworld-only mounts (uses shared 1x1 dummy normal + optional heightAoBitmap for exact 3D clip & water mask!) */
  bitmaps: MultipassOrientationBitmaps | null;
  heightAoBitmap?: ImageBitmap | null;
  offsetU: number;
  offsetV: number;
  depthFwd: number;
  miniworldBitmap?: ImageBitmap | HTMLImageElement | null;
  miniworldTier?: MiniworldTextureTier;
  miniworldRev?: string;
  isMiniworldOverlay?: boolean;
}

let dummyAlbedoCanvasSingleton: HTMLCanvasElement | null = null;
function getDummyAlbedoPlaceholder(): HTMLCanvasElement {
  if (!dummyAlbedoCanvasSingleton) {
    dummyAlbedoCanvasSingleton = document.createElement('canvas');
    dummyAlbedoCanvasSingleton.width = 1;
    dummyAlbedoCanvasSingleton.height = 1;
  }
  return dummyAlbedoCanvasSingleton;
}

let sharedDummyNormalTex: THREE.DataTexture | null = null;
function getSharedDummyNormalTexture(): THREE.DataTexture {
  if (!sharedDummyNormalTex) {
    sharedDummyNormalTex = new THREE.DataTexture(new Uint8Array([128, 255, 128, 255]), 1, 1, THREE.RGBAFormat);
    sharedDummyNormalTex.minFilter = THREE.NearestFilter;
    sharedDummyNormalTex.magFilter = THREE.NearestFilter;
    sharedDummyNormalTex.generateMipmaps = false;
    sharedDummyNormalTex.needsUpdate = true;
  }
  return sharedDummyNormalTex;
}

let sharedDummyHaoTex: THREE.DataTexture | null = null;
function getSharedDummyHaoTexture(): THREE.DataTexture {
  if (!sharedDummyHaoTex) {
    sharedDummyHaoTex = new THREE.DataTexture(new Uint8Array([0, 255, 0, 255]), 1, 1, THREE.RGBAFormat);
    sharedDummyHaoTex.minFilter = THREE.NearestFilter;
    sharedDummyHaoTex.magFilter = THREE.NearestFilter;
    sharedDummyHaoTex.generateMipmaps = false;
    sharedDummyHaoTex.needsUpdate = true;
  }
  return sharedDummyHaoTex;
}

/** Exact EPSG:2154 (Lambert-93 / RGF93) -> WGS84 geographic latitude/longitude */
function lambert93ToWgs84(easting: number, northing: number): { latDeg: number; lonDeg: number } {
  const XS = 700000.0;
  const YS = 12655612.049876;
  const N = 0.725607765053267;
  const C = 11754255.426096;
  const E = 0.0818191910428158;
  const LON0 = (3 * Math.PI) / 180;

  const dx = easting - XS;
  const dy = northing - YS;
  const R = Math.hypot(dx, dy);
  const gamma = Math.atan2(dx, -dy);
  const lonRad = LON0 + gamma / N;
  const latIso = -Math.log(Math.max(1, R) / C) / N;

  let latRad = 2 * Math.atan(Math.exp(latIso)) - Math.PI * 0.5;
  for (let i = 0; i < 6; i++) {
    const esin = E * Math.sin(latRad);
    latRad =
      2 * Math.atan(Math.exp(latIso) * Math.pow((1 + esin) / (1 - esin), E * 0.5)) - Math.PI * 0.5;
  }
  return {
    latDeg: (latRad * 180) / Math.PI,
    lonDeg: (lonRad * 180) / Math.PI,
  };
}

function getFranceUtcOffset(year: number, month: number, day: number, localHour: number): number {
  const lastSunday = (mIdx: number) => 31 - new Date(Date.UTC(year, mIdx, 31)).getUTCDay();
  const marchSun = lastSunday(2);
  const octSun = lastSunday(9);
  if (month > 3 && month < 10) return 2;
  if (month < 3 || month > 10) return 1;
  if (month === 3) return day > marchSun || (day === marchSun && localHour >= 2) ? 2 : 1;
  return day < octSun || (day === octSun && localHour < 3) ? 2 : 1;
}

function getDayOfYear(year: number, month: number, day: number): number {
  const start = Date.UTC(year, 0, 1);
  const curr = Date.UTC(year, month - 1, day);
  return Math.max(1, Math.min(366, Math.floor((curr - start) / 86400000) + 1));
}

function formatCompassDir(azDeg: number): string {
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSO', 'SO', 'OSO', 'O', 'ONO', 'NO', 'NNO'];
  return dirs[Math.round(((azDeg % 360) + 360) % 360 / 22.5) % 16];
}

function getFrenchNow(): { dateStr: string; hour: number } {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Paris',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    const y = get('year');
    const m = get('month');
    const d = get('day');
    const hh = Number(get('hour')) || 0;
    const mm = Number(get('minute')) || 0;
    if (y && m && d) {
      return { dateStr: `${y}-${m}-${d}`, hour: hh + mm / 60 };
    }
  } catch {
    // Fallback to local clock
  }
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return { dateStr: `${y}-${m}-${d}`, hour: now.getHours() + now.getMinutes() / 60 };
}

type ShomHarborCodeClient = 'ARCACHON_EYRAC' | 'CAP_FERRET';

interface ShomTideEventClient {
  date: string;
  type: 'PM' | 'BM';
  timeStr: string;
  hour: number;
  epochMs: number;
  heightM: number;
  coeff: number | null;
}

interface ShomHarborTideTableClient {
  port: ShomHarborCodeClient;
  portLabel: string;
  zhToIgn69M: number;
  fetchedAt: string;
  source: 'shom-officiel';
  events: ShomTideEventClient[];
}

interface ShomArcachonTidesClient {
  fetchedAt: string;
  source: 'shom-officiel';
  harbors: Record<ShomHarborCodeClient, ShomHarborTideTableClient>;
}

interface ArcachonTideState {
  heightM: number;
  tideLevel: number;
  coeff: number;
  trend: 'Montante' | 'Descendante' | 'Étale';
  isOfficialShom: boolean;
  portLabel: string;
  nextEventLabel: string | null;
}

function computeArcachonTide(
  dateStr: string,
  localHour: number,
  shomData?: ShomArcachonTidesClient | null,
  centerE = 371200,
  centerN = 6408192,
): ArcachonTideState {
  const parts = dateStr.split('-').map(Number);
  const year = Number.isFinite(parts[0]) && parts[0] >= 1900 ? parts[0] : 2026;
  const month = Number.isFinite(parts[1]) && parts[1] >= 1 && parts[1] <= 12 ? parts[1] : 6;
  const day = Number.isFinite(parts[2]) && parts[2] >= 1 && parts[2] <= 31 ? parts[2] : 21;
  const utcOffset = getFranceUtcOffset(year, month, day, localHour);
  const utcMs = Date.UTC(year, month - 1, day, 0, 0, 0) + (localHour - utcOffset) * 3600 * 1000;

  const harborCode: ShomHarborCodeClient =
    centerE < 368200 && centerN < 6416000 ? 'CAP_FERRET' : 'ARCACHON_EYRAC';
  const harbor = shomData?.harbors?.[harborCode] ?? shomData?.harbors?.ARCACHON_EYRAC ?? null;

  if (harbor && harbor.events.length >= 2) {
    const evs = harbor.events;
    if (utcMs >= evs[0].epochMs && utcMs <= evs[evs.length - 1].epochMs) {
      let lo = 0;
      let hi = evs.length - 1;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (evs[mid].epochMs <= utcMs) lo = mid;
        else hi = mid;
      }
      const prev = evs[lo];
      const next = evs[hi];
      const dtMs = Math.max(1, next.epochMs - prev.epochMs);
      const frac = Math.max(0, Math.min(1, (utcMs - prev.epochMs) / dtMs));
      const hNow = 0.5 * (prev.heightM + next.heightM) + 0.5 * (prev.heightM - next.heightM) * Math.cos(Math.PI * frac);
      const dtHours = dtMs / 3600000;
      const dhPerHour = -0.5 * (prev.heightM - next.heightM) * (Math.PI / Math.max(0.5, dtHours)) * Math.sin(Math.PI * frac);
      const trend: ArcachonTideState['trend'] =
        Math.abs(dhPerHour) < 0.08 ? 'Étale' : dhPerHour > 0 ? 'Montante' : 'Descendante';

      let coeff = prev.coeff ?? next.coeff ?? null;
      if (coeff === null) {
        for (let k = Math.max(0, lo - 2); k <= Math.min(evs.length - 1, hi + 2); k++) {
          if (evs[k].coeff !== null) {
            coeff = evs[k].coeff;
            break;
          }
        }
      }
      const tideLevel = Math.max(0, Math.min(1, (hNow - 0.55) / 3.85));
      const nextEventLabel = `${next.type} ${next.timeStr} (${next.heightM.toFixed(2)} m)`;
      return {
        heightM: Math.max(0.1, Math.min(4.9, hNow)),
        tideLevel,
        coeff: coeff ?? 70,
        trend,
        isOfficialShom: true,
        portLabel: harbor.portLabel,
        nextEventLabel,
      };
    }
  }

  const j2000Ms = Date.UTC(2000, 0, 1, 12, 0, 0);
  const tHours = (utcMs - j2000Ms) / 3600000;
  const DEG2RAD = Math.PI / 180;
  const evalHeight = (th: number): number => {
    const phM2 = (28.9841042 * th + 216.0 - 126.0) * DEG2RAD;
    const phS2 = (30.0 * th - 162.0) * DEG2RAD;
    const phN2 = (28.4397295 * th + 132.0 - 108.0) * DEG2RAD;
    const phK1 = (15.0410686 * th + 10.0 - 65.0) * DEG2RAD;
    const phO1 = (13.9430356 * th + 206.0 - 320.0) * DEG2RAD;
    return (
      2.36 +
      1.42 * Math.cos(phM2) +
      0.48 * Math.cos(phS2) +
      0.28 * Math.cos(phN2) +
      0.08 * Math.cos(phK1) +
      0.06 * Math.cos(phO1)
    );
  };

  const hNow = evalHeight(tHours);
  const dh = evalHeight(tHours + 0.16) - evalHeight(tHours - 0.16);
  const trend: ArcachonTideState['trend'] =
    Math.abs(dh) < 0.04 ? 'Étale' : dh > 0 ? 'Montante' : 'Descendante';

  const synodicPhase = ((30.0 - 28.9841042) * tHours - 36.0) * DEG2RAD;
  const perigeePhase = ((28.9841042 - 28.4397295) * tHours + 66.0) * DEG2RAD;
  const ampEnv = Math.hypot(
    1.42 + 0.48 * Math.cos(synodicPhase) + 0.28 * Math.cos(perigeePhase),
    0.48 * Math.sin(synodicPhase) + 0.28 * Math.sin(perigeePhase),
  );
  const coeff = Math.max(24, Math.min(118, Math.round(24 + ((ampEnv - 0.80) / 1.38) * 92)));
  const tideLevel = Math.max(0, Math.min(1, (hNow - 0.55) / 3.85));

  return {
    heightM: Math.max(0.2, Math.min(4.8, hNow)),
    tideLevel,
    coeff,
    trend,
    isOfficialShom: false,
    portLabel: harborCode === 'CAP_FERRET' ? 'Cap Ferret' : 'Arcachon (Eyrac)',
    nextEventLabel: null,
  };
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Exact sunrise/sunset hours computed at solar noon (12:00) so the daylight window never drifts as hour changes */
function computeDaylightWindow(
  dateStr: string,
  latDeg: number,
  lonDeg: number,
): { sunriseHour: number; sunsetHour: number } {
  const parts = dateStr.split('-').map(Number);
  const year = Number.isFinite(parts[0]) && parts[0] >= 1900 ? parts[0] : 2026;
  const month = Number.isFinite(parts[1]) && parts[1] >= 1 && parts[1] <= 12 ? parts[1] : 6;
  const day = Number.isFinite(parts[2]) && parts[2] >= 1 && parts[2] <= 31 ? parts[2] : 21;
  const DEG2RAD = Math.PI / 180;
  const RAD2DEG = 180 / Math.PI;
  const utcOffset = getFranceUtcOffset(year, month, day, 12);
  const doy = getDayOfYear(year, month, day);
  const gamma = ((2 * Math.PI) / 365) * (doy - 1);
  const eotMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const declRad =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);
  const latRad = latDeg * DEG2RAD;
  const cosHa0 = Math.cos(90.833 * DEG2RAD) / (Math.cos(latRad) * Math.cos(declRad)) - Math.tan(latRad) * Math.tan(declRad);
  const ha0Deg = Math.acos(Math.max(-1, Math.min(1, cosHa0))) * RAD2DEG;
  const solarNoonMin = 720 - 4 * lonDeg - eotMin + 60 * utcOffset;
  return {
    sunriseHour: Math.max(0.5, (solarNoonMin - ha0Deg * 4) / 60),
    sunsetHour: Math.min(23.5, (solarNoonMin + ha0Deg * 4) / 60),
  };
}

function computeSunUniforms(
  dateStr: string,
  hour: number,
  latDeg: number,
  lonDeg: number,
  orientation: MapOrientation,
  uvSpanMeters: number,
  maxSceneZ: number,
) {
  const parts = dateStr.split('-').map(Number);
  const year = Number.isFinite(parts[0]) && parts[0] >= 1900 ? parts[0] : 2026;
  const month = Number.isFinite(parts[1]) && parts[1] >= 1 && parts[1] <= 12 ? parts[1] : 6;
  const day = Number.isFinite(parts[2]) && parts[2] >= 1 && parts[2] <= 31 ? parts[2] : 21;

  const DEG2RAD = Math.PI / 180;
  const RAD2DEG = 180 / Math.PI;
  const utcOffset = getFranceUtcOffset(year, month, day, hour);
  const doy = getDayOfYear(year, month, day);

  const gamma = ((2 * Math.PI) / 365) * (doy - 1 + (hour - utcOffset - 12) / 24);
  const eotMin =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));

  const declRad =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);

  const latRad = latDeg * DEG2RAD;
  const tstMin = hour * 60 + eotMin + 4 * lonDeg - 60 * utcOffset;
  const haRad = (tstMin / 4 - 180) * DEG2RAD;

  const sinL = Math.sin(latRad);
  const cosL = Math.cos(latRad);
  const sinD = Math.sin(declRad);
  const cosD = Math.cos(declRad);
  const sinH = Math.sin(haRad);
  const cosH = Math.cos(haRad);

  const sunEastGeom = -cosD * sinH;
  const sinElGeom = Math.max(-1, Math.min(1, sinL * sinD + cosL * cosD * cosH));
  const sunSouthGeom = sinL * cosD * cosH - cosL * sinD;

  const elGeomDeg = Math.asin(sinElGeom) * RAD2DEG;
  const refracDeg =
    elGeomDeg > -1.0
      ? 1.02 / Math.tan((elGeomDeg + 10.3 / (elGeomDeg + 5.11)) * DEG2RAD) / 60
      : 0;
  const elevationDeg = elGeomDeg + refracDeg;
  const azimuthDeg = ((Math.atan2(sunEastGeom, -sunSouthGeom) * RAD2DEG) + 360) % 360;

  const { sunriseHour, sunsetHour } = computeDaylightWindow(dateStr, latDeg, lonDeg);

  // Smooth C1 soft-floor for shadow elevation so grazing sunrise/sunset shadows glide continuously without snapping
  const effElevDeg = 4.2 + Math.log1p(Math.exp((elevationDeg - 4.2) * 0.55)) / 0.55;
  const effElevRad = effElevDeg * DEG2RAD;
  const azRad = azimuthDeg * DEG2RAD;
  const sunDir = new THREE.Vector3(
    Math.sin(azRad) * Math.cos(effElevRad),
    Math.sin(effElevRad),
    -Math.cos(azRad) * Math.cos(effElevRad),
  ).normalize();

  const isPlan = orientation === 'PLAN';
  const camAz = ORIENT_AZ_RAD[orientation] ?? 0;
  const sinA = Math.sin(camAz);
  const cosA = Math.cos(camAz);
  const sinIso = isPlan ? 1.0 : Math.sin((35.264 * Math.PI) / 180);
  const cosIso = isPlan ? 0.0 : Math.cos((35.264 * Math.PI) / 180);

  const rX = isPlan ? 1 : cosA;
  const rY = 0;
  const rZ = isPlan ? 0 : -sinA;

  const uX = isPlan ? 0 : -sinA * sinIso;
  const uY = isPlan ? 0 : cosIso;
  const uZ = isPlan ? -1 : -cosA * sinIso;

  const projU = sunDir.x * rX + sunDir.y * rY + sunDir.z * rZ;
  const projV = sunDir.x * uX + sunDir.y * uY + sunDir.z * uZ;
  const projLen = Math.hypot(projU, projV);

  const sunDir2D = new THREE.Vector2(projU, projV);
  if (projLen < 1e-3) sunDir2D.set(0.0, 1.0);
  else sunDir2D.divideScalar(projLen);

  const heightRaySlope =
    (sunDir.y / Math.max(0.14, projLen)) * (Math.max(64, uvSpanMeters) / Math.max(18, maxSceneZ));

  // Continuous twilight-to-daylight blend (ZERO hard binary night/day flash at sunrise or sunset!)
  const dayFactor = smoothstep(-3.0, 3.2, elevationDeg);
  const rawSunUp = Math.sin(effElevRad);
  const golden = Math.pow(1 - Math.min(1, rawSunUp / 0.54), 1.45);

  const daySunColor = new THREE.Color('#fff5de').lerp(new THREE.Color('#ffbe6e'), golden);
  const daySkyColor = new THREE.Color('#c8ddf2').lerp(new THREE.Color('#b6c3d8'), golden);
  const dayShadowTint = new THREE.Color('#5a627c').lerp(new THREE.Color('#47556e'), golden);
  const dayMistColor = new THREE.Color('#e8e2d6').lerp(new THREE.Color('#ebd5bc'), golden);
  const daySunPower = 0.88 + 0.30 * Math.min(1, rawSunUp * 1.65);
  const dayAmbientPower = 0.35 + 0.14 * Math.min(1, rawSunUp * 1.35);

  return {
    sunDir,
    sunDir2D,
    heightRaySlope,
    elevationDeg,
    azimuthDeg,
    sunriseHour,
    sunsetHour,
    utcOffset,
    sunColor: new THREE.Color('#6f8fc2').lerp(daySunColor, dayFactor),
    skyColor: new THREE.Color('#47628f').lerp(daySkyColor, dayFactor),
    shadowTint: new THREE.Color('#2c3e5e').lerp(dayShadowTint, dayFactor),
    mistColor: new THREE.Color('#2c3e56').lerp(dayMistColor, dayFactor),
    sunPower: 0.24 + (daySunPower - 0.24) * dayFactor,
    ambientPower: 0.42 + (dayAmbientPower - 0.42) * dayFactor,
  };
}

function computeNightLightingFactors(elevationDeg: number, targetHour: number): {
  nightFactor: number;
  lateNightDim: number;
} {
  // Smooth twilight activation: street lamps fade in gracefully as sun drops from +4° to -5.5°
  const nightFactor = 1 - smoothstep(-5.5, 4.0, elevationDeg);
  const h = ((targetHour % 24) + 24) % 24;
  let lateNightDim = 1.0;
  if (h >= 23.5) {
    lateNightDim = 1.0 - smoothstep(23.5, 24.0, h) * 0.28;
  } else if (h < 1.0) {
    lateNightDim = 0.72 - smoothstep(0.0, 1.0, h) * 0.28;
  } else if (h < 5.5) {
    lateNightDim = 0.44;
  } else if (h < 7.0) {
    lateNightDim = 0.44 + smoothstep(5.5, 7.0, h) * 0.34;
  }
  return { nightFactor, lateNightDim };
}

function formatHourLabel(hour: number): string {
  const wrapped = ((hour % 24) + 24) % 24;
  const h = Math.floor(wrapped);
  const m = Math.floor((wrapped - h) * 60);
  return `${String(h).padStart(2, '0')}h${String(m).padStart(2, '0')}`;
}

function isPowerOfTwoDim(v: number): boolean {
  return v > 0 && (v & (v - 1)) === 0;
}

function isUsableBitmap(bmp: unknown): boolean {
  if (!bmp) return false;
  if (typeof ImageBitmap !== 'undefined' && bmp instanceof ImageBitmap) {
    return bmp.width > 0 && bmp.height > 0;
  }
  return true;
}

function makePassTexture(
  source: MultipassBitmapSource,
  allowMipmaps = false,
  anisotropy = 1,
  isWebGL2 = true,
): THREE.Texture {
  const tex = new THREE.Texture(source as HTMLImageElement | HTMLCanvasElement);
  const isImageBitmap = typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap;
  const w = 'width' in source ? source.width : 0;
  const h = 'height' in source ? source.height : 0;
  const canMip = allowMipmaps && (isWebGL2 || (isPowerOfTwoDim(w) && isPowerOfTwoDim(h)));
  tex.flipY = !isImageBitmap;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = canMip;
  tex.minFilter = canMip ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = canMip ? Math.max(1, anisotropy) : 1;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

const SYNTH_IDB_VERSION = 's6';

// Dev-only studio calibration tool (IA + Panoramax): active in AI Studio / local dev, stripped from public GitHub Pages builds.
const ENABLE_DEV_STUDIO_TOOLS =
  import.meta.env.VITE_PUBLIC_VIEWER !== 'true' &&
  !(import.meta.env.PROD && Boolean(import.meta.env.VITE_TILE_CDN_BASE));

function addDaysToDateStr(dateStr: string, deltaDays: number): string {
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return dateStr;
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function makeSynthIdbKey(tileId: string, orient: MapOrientation, px: number): string {
  return `${SYNTH_IDB_VERSION}|${tileId}|${orient}|${px}`;
}

function getCanvasPxForLod(lod: PyramidLodLevel, _zoom = 0.5): number {
  // 768px on LOD 0 (5×6 tiles = 3840px wide across Gironde -> sharper than 1:1 on desktop/Retina while 4× faster to synthesize!)
  if (lod === 0) return 768;
  // Crisp native 1024 px across LOD 1 & LOD 2 — matches pre-baked Bunny CDN & IndexedDB 1:1 with zero re-synthesis
  return 1024;
}

const VALID_URL_ORIENTATIONS: readonly MapOrientation[] = ['SE', 'NE', 'SO', 'NO', 'PLAN'];

interface UrlSavedView {
  centerE: number;
  centerN: number;
  zoom: number;
  orientation: MapOrientation;
  is3D: boolean;
}

function readInitialViewFromUrl(): UrlSavedView | null {
  if (typeof window === 'undefined') return null;
  try {
    const sp = new URLSearchParams(window.location.search);
    const eRaw = sp.get('e');
    const nRaw = sp.get('n');
    const zRaw = sp.get('z');
    if (eRaw === null || nRaw === null || zRaw === null) return null;
    const e = Number(eRaw);
    const n = Number(nRaw);
    const z = Number(zRaw);
    if (!Number.isFinite(e) || !Number.isFinite(n) || !Number.isFinite(z)) return null;
    const clampedE = Math.max(GIRONDE_BOUNDS.eMin, Math.min(GIRONDE_BOUNDS.eMax, e));
    const clampedN = Math.max(GIRONDE_BOUNDS.nMin, Math.min(GIRONDE_BOUNDS.nMax, n));
    const clampedZ = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
    const oRaw = sp.get('o');
    const orient: MapOrientation =
      oRaw && (VALID_URL_ORIENTATIONS as readonly string[]).includes(oRaw)
        ? (oRaw as MapOrientation)
        : 'SE';
    const is3D = sp.get('m') === '3d' && clampedZ >= FREE3D_MIN_ZOOM;
    return {
      centerE: Math.round(clampedE),
      centerN: Math.round(clampedN),
      zoom: clampedZ,
      orientation: orient,
      is3D,
    };
  } catch {
    return null;
  }
}

export function LidarPainterlyLab({ initialCenterE, initialCenterN }: LidarPainterlyLabProps) {
  const initialUrlView = useMemo(() => readInitialViewFromUrl(), []);

  const initialPlace: ExplorerPlace = useMemo(() => {
    if (initialUrlView) {
      return {
        id: 'url-view',
        label: 'Vue restaurée',
        centerE: initialUrlView.centerE,
        centerN: initialUrlView.centerN,
        zoom: initialUrlView.zoom,
      };
    }
    if (
      Number.isFinite(initialCenterE) &&
      Number.isFinite(initialCenterN) &&
      initialCenterE! >= GIRONDE_BOUNDS.eMin &&
      initialCenterE! <= GIRONDE_BOUNDS.eMax &&
      initialCenterN! >= GIRONDE_BOUNDS.nMin &&
      initialCenterN! <= GIRONDE_BOUNDS.nMax
    ) {
      return {
        id: 'custom-start',
        label: 'Secteur sélectionné',
        centerE: Math.round(initialCenterE!),
        centerN: Math.round(initialCenterN!),
        zoom: 0.48,
      };
    }
    return EXPLORER_PLACES[0];
  }, [initialUrlView, initialCenterE, initialCenterN]);

  const [selectedPlaceId, setSelectedPlaceId] = useState<string>(
    initialPlace.id === 'url-view' ? EXPLORER_PLACES[0].id : initialPlace.id,
  );
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchResults, setSearchResults] = useState<GeocodeResultClient[]>([]);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searching, setSearching] = useState<boolean>(false);

  const [orientation, setOrientation] = useState<MapOrientation>(initialUrlView?.orientation ?? 'SE');
  const daMode: PainterlyDaMode = 'ligne-claire';
  const [scenario, setScenario] = useState<LabScenarioMode>('actuel');
  const [solarDate, setSolarDate] = useState<string>(() => getFrenchNow().dateStr);
  const [hour, setHour] = useState<number>(() => {
    if (typeof window !== 'undefined') {
      const hRaw = new URLSearchParams(window.location.search).get('h');
      if (hRaw !== null) {
        const hv = Number(hRaw);
        if (Number.isFinite(hv) && hv >= 0 && hv <= 24) return hv;
      }
    }
    return 15.5;
  });
  const [liveNowMode, setLiveNowMode] = useState<boolean>(false);
  const [playingSun, setPlayingSun] = useState<boolean>(false);
  const [mistDensity, setMistDensity] = useState<number>(0.08);
  const [shadowStrength, setShadowStrength] = useState<number>(0.86);
  const [painterlyStrength, setPainterlyStrength] = useState<number>(1.0);
  const [outlineStrength, setOutlineStrength] = useState<number>(0.65);
  const [tiltShiftAmount, setTiltShiftAmount] = useState<number>(0);
  const [tiltFocusY, setTiltFocusY] = useState<number>(0.50);
  const [tiltFocusBand, setTiltFocusBand] = useState<number>(0.38);
  const [cloudAmount, setCloudAmount] = useState<number>(0);
  const [cloudAltitude, setCloudAltitude] = useState<number>(0.52);
  const [cloudSeed, setCloudSeed] = useState<number>(1.37);
  const [cloudSpeed, setCloudSpeed] = useState<number>(1.0);
  const [cloudWindDeg, setCloudWindDeg] = useState<number>(65);
  const [showTransportOverlay, setShowTransportOverlay] = useState<boolean>(true);
  const [coastalOpen, setCoastalOpen] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      return new URLSearchParams(window.location.search).get('coastal') === '1';
    }
    return false;
  });
  const [coastalDataset, setCoastalDataset] = useState<CoastalPilotDataset | null>(null);
  const [coastalParamsA, setCoastalParamsA] = useState<CoastalScenarioParams>(() => CANONICAL_SCENARIOS[1]);
  const [coastalParamsB, setCoastalParamsB] = useState<CoastalScenarioParams>(() => CANONICAL_SCENARIOS[2]);
  const [coastalSimA, setCoastalSimA] = useState<CoastalSimulationResult | null>(null);
  const [coastalSimB, setCoastalSimB] = useState<CoastalSimulationResult | null>(null);
  const [coastalComputing, setCoastalComputing] = useState<boolean>(false);
  const [coastalCompareMode, setCoastalCompareMode] = useState<boolean>(true);
  const [coastalSplitRatio, setCoastalSplitRatio] = useState<number>(0.64);
  const [coastalFrameIdx, setCoastalFrameIdx] = useState<number>(22); // PM - 0h30 (peak breach difference!)
  const [coastalPlayingStorm, setCoastalPlayingStorm] = useState<boolean>(false);
  const [coastalShowFlood, setCoastalShowFlood] = useState<boolean>(true);
  const [coastalShowFlowArrows, setCoastalShowFlowArrows] = useState<boolean>(true);
  const [coastalShowShorelines, setCoastalShowShorelines] = useState<boolean>(true);
  const [coastalShowUncertainty, setCoastalShowUncertainty] = useState<boolean>(true);
  const [coastalShowAssets, setCoastalShowAssets] = useState<boolean>(true);
  const [coastalReliabilityMode, setCoastalReliabilityMode] = useState<ReliabilityMapMode>('none');
  const [coastalSelectedBldgId, setCoastalSelectedBldgId] = useState<string | null>(null);
  const [coastalSelectedRoadId, setCoastalSelectedRoadId] = useState<string | null>(null);
  const [coastalDrawingCross, setCoastalDrawingCross] = useState<boolean>(false);
  const [coastalCrossPts, setCoastalCrossPts] = useState<Array<[number, number]>>([
    [362300, 6403400],
    [363850, 6403350],
  ]);
  const [showAdjustments, setShowAdjustments] = useState<boolean>(false);
  const [isFree3D, setIsFree3D] = useState<boolean>(false);
  const [isGoogle3D, setIsGoogle3D] = useState<boolean>(false);
  const [canEnterFree3D, setCanEnterFree3D] = useState<boolean>(false);
  const [projection3D, setProjection3D] = useState<CameraProjectionMode>('persp');
  const [nav3DMode, setNav3DMode] = useState<Navigation3DMode>('orbit');
  const [shomTides, setShomTides] = useState<ShomArcachonTidesClient | null>(null);
  const [effis2026Meta, setEffis2026Meta] = useState<Pick<Effis2026Dataset, 'fireCount' | 'totalAreaHa'> | null>(null);
  const [focusCoords, setFocusCoords] = useState<{ e: number; n: number }>({
    e: initialPlace.centerE,
    n: initialPlace.centerN,
  });

  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [loading3D, setLoading3D] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [aboutOpen, setAboutOpen] = useState<boolean>(false);

  // Dev-only Miniworld + Project IA refinement modal state (never rendered on public GitHub Pages)
  const [stylizeOpen, setStylizeOpen] = useState<boolean>(false);
  const [stylizeBusy, setStylizeBusy] = useState<boolean>(false);
  const [stylizeError, setStylizeError] = useState<string | null>(null);
  const [stylizeBeforeUrl, setStylizeBeforeUrl] = useState<string | null>(null);
  const [stylizeSplit, setStylizeSplit] = useState<number>(52);
  const [stylizeStylePreset, setStylizeStylePreset] = useState<'miniworld' | 'ligne-claire'>('miniworld');
  const [stylizeUseIgnOrtho, setStylizeUseIgnOrtho] = useState<boolean>(true);
  const [stylizeUsePanoramax, setStylizeUsePanoramax] = useState<boolean>(true);
  const [stylizeNeutralLighting, setStylizeNeutralLighting] = useState<boolean>(true);
  const [stylizeProjectImages, setStylizeProjectImages] = useState<string[]>([]);
  const [stylizeProjectBrief, setStylizeProjectBrief] = useState<string>('');
  const [stylizeResult, setStylizeResult] = useState<{
    beforeUrl: string;
    afterUrl: string;
    ignOrthoThumb: string | null;
    spanM: number;
    panoramaxCount: number;
    panoramaxThumbs: string[];
    durationMs: number;
    label: string;
    stylePreset: 'miniworld' | 'ligne-claire';
    hasProject: boolean;
    capturedPan: { x: number; y: number };
    capturedZoom: number;
    capturedOrient: MapOrientation;
    capturedIs3D: boolean;
  } | null>(null);
  const [pilotOverlayMeta, setPilotOverlayMeta] = useState<{
    label: string;
    orientation: MapOrientation;
    visible: boolean;
    hasProject: boolean;
  } | null>(null);

  const mountRef = useRef<HTMLDivElement | null>(null);
  const mount3dRef = useRef<HTMLDivElement | null>(null);
  const scene3dRef = useRef<FreeOrbit3DScene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.OrthographicCamera | null>(null);
  const quadGeoRef = useRef<THREE.PlaneGeometry | null>(null);
  const tileEntriesRef = useRef<WebGlTileEntry[]>([]);
  const pilotOverlayRef = useRef<{
    mesh: THREE.Mesh;
    material: THREE.ShaderMaterial;
    texture: THREE.Texture;
    offsetU: number;
    offsetV: number;
    scale: number;
    orientation: MapOrientation;
    visible: boolean;
  } | null>(null);
  const sceneRtRef = useRef<THREE.WebGLRenderTarget | null>(null);
  const cloudRtRef = useRef<THREE.WebGLRenderTarget | null>(null);
  const drawSizeRef = useRef<THREE.Vector2>(new THREE.Vector2());
  const cloudSceneRef = useRef<THREE.Scene | null>(null);
  const cloudUniformsRef = useRef<CloudCompositeUniforms | null>(null);
  const tiltSceneRef = useRef<THREE.Scene | null>(null);
  const tiltUniformsRef = useRef<TiltShiftUniforms | null>(null);
  const burnMaskTexRef = useRef<THREE.CanvasTexture | null>(null);
  const nightFactorRef = useRef<number>(0);
  const blockDiagramRef = useRef<BlockDiagramController | null>(null);
  const blockProfileTileCountRef = useRef<number>(-1);

  // Persistent RAM caches across LOD 0 (16 km), LOD 1 (4 km), LOD 2 (512 m)
  const rawTileCacheRef = useRef<Map<string, LoadedPyramidTile>>(new Map());
  const inFlightTilesRef = useRef<Map<string, Promise<LoadedPyramidTile | null>>>(new Map());
  const inFlightControllersRef = useRef<Map<string, AbortController>>(new Map());
  const synthTileCacheRef = useRef<Map<string, MultipassOrientationBitmaps>>(new Map());
  const inFlightSynthRef = useRef<
    Map<string, { promise: Promise<MultipassOrientationBitmaps>; signal?: AbortSignal }>
  >(new Map());
  const synthPoolRef = useRef<TileSynthWorkerPool | null>(null);
  const failedTilesRef = useRef<Map<string, number>>(new Map());

  const syncUniformsRef = useRef<() => void>(() => {});
  const applyHourToGpuRef = useRef<
    (targetHour: number, oceanSec?: number, targetDate?: string) => { elevationDeg: number; tideHeightM: number; tideTrend: string }
  >(() => ({ elevationDeg: 30, tideHeightM: 2.5, tideTrend: '·' }));
  const hourRef = useRef<number>(hour);
  const solarDateRef = useRef<string>(solarDate);
  const playingSunRef = useRef<boolean>(playingSun);
  playingSunRef.current = playingSun;
  if (!playingSun) {
    hourRef.current = hour;
    solarDateRef.current = solarDate;
  }
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const hourInputRef = useRef<HTMLInputElement | null>(null);
  const hourLabelRef = useRef<HTMLSpanElement | null>(null);
  const tideLabelRef = useRef<HTMLSpanElement | null>(null);
  const orientationRef = useRef<MapOrientation>(orientation);
  orientationRef.current = orientation;
  const prevOrientationRef = useRef<MapOrientation>(orientation);
  const isFree3DRef = useRef<boolean>(isFree3D);
  isFree3DRef.current = isFree3D;
  const canEnterFree3DRef = useRef<boolean>(canEnterFree3D);
  canEnterFree3DRef.current = canEnterFree3D;
  const cachedManifestOnBoot = useMemo(() => getCachedMiniworldManifestSync(), []);
  const miniworldManifestRef = useRef<Map<string, Set<string>>>(
    cachedManifestOnBoot?.byOrient ?? new Map(),
  );
  const miniworldSimplifiedManifestRef = useRef<Map<string, Set<string>>>(
    cachedManifestOnBoot?.simplifiedByOrient ?? new Map(),
  );
  const miniworldMediumManifestRef = useRef<Map<string, Set<string>>>(
    cachedManifestOnBoot?.mediumByOrient ?? new Map(),
  );
  const miniworldLargeManifestRef = useRef<Map<string, Set<string>>>(
    cachedManifestOnBoot?.largeByOrient ?? new Map(),
  );
  const miniworldRevisionsRef = useRef<Map<string, Map<string, string>>>(
    cachedManifestOnBoot?.revisionsByOrient ?? new Map(),
  );
  const miniworldRevisionRef = useRef<string>(cachedManifestOnBoot?.revision ?? '0');
  const miniworldTierCachesRef = useRef<Record<MiniworldTextureTier, Map<string, ImageBitmap | HTMLImageElement>>>({
    sm: new Map(),
    md: new Map(),
    lg: new Map(),
    hd: new Map(),
  });
  const miniworldHaoCacheRef = useRef<Map<string, ImageBitmap>>(new Map());
  const miniworldHaoInFlightRef = useRef<Map<string, Promise<ImageBitmap | null>>>(new Map());
  const miniworldInFlightRef = useRef<Map<string, Promise<ImageBitmap | HTMLImageElement | null>>>(new Map());
  const miniworldHdSlotsRef = useRef<{ active: number; waiters: Array<() => void> }>({
    active: 0,
    waiters: [],
  });
  const pendingMountsRef = useRef<Map<string, TileUploadItem>>(new Map());
  const pendingSwapsRef = useRef<
    Array<{
      entry: WebGlTileEntry;
      bmp: ImageBitmap | HTMLImageElement;
      tier: MiniworldTextureTier;
      orient: MapOrientation;
      rev?: string;
    }>
  >([]);
  const gpuFlushRafRef = useRef<number | null>(null);
  const renderRafRef = useRef<number | null>(null);

  const oceanTimeRef = useRef<number>(0);
  const cloudOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const cloudAmountRef = useRef<number>(cloudAmount);
  cloudAmountRef.current = cloudAmount;
  const cloudSpeedRef = useRef<number>(cloudSpeed);
  cloudSpeedRef.current = cloudSpeed;
  const cloudWindDegRef = useRef<number>(cloudWindDeg);
  cloudWindDegRef.current = cloudWindDeg;
  const showTransportOverlayRef = useRef<boolean>(showTransportOverlay);
  showTransportOverlayRef.current = showTransportOverlay;
  const roadsCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const roadsPackRef = useRef<GirondeRoadsPack | null>(null);
  const coastalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const coastalWorkerRef = useRef<Worker | null>(null);
  const coastalWorkerSeededRef = useRef<boolean>(false);
  const coastalReqSeqRef = useRef<number>(0);
  const coastalSimCacheRef = useRef<Map<string, CoastalSimulationResult>>(new Map());
  const coastalStateRef = useRef({
    open: coastalOpen,
    dataset: coastalDataset,
    simA: coastalSimA,
    simB: coastalSimB,
    compareMode: coastalCompareMode,
    splitRatio: coastalSplitRatio,
    frameIdx: coastalFrameIdx,
    showFlood: coastalShowFlood,
    showFlowArrows: coastalShowFlowArrows,
    showShorelines: coastalShowShorelines,
    showUncertainty: coastalShowUncertainty,
    showAssets: coastalShowAssets,
    reliabilityMode: coastalReliabilityMode,
    selectedBldgId: coastalSelectedBldgId,
    selectedRoadId: coastalSelectedRoadId,
    drawingCross: coastalDrawingCross,
    crossPts: coastalCrossPts,
  });
  coastalStateRef.current = {
    open: coastalOpen,
    dataset: coastalDataset,
    simA: coastalSimA,
    simB: coastalSimB,
    compareMode: coastalCompareMode,
    splitRatio: coastalSplitRatio,
    frameIdx: coastalFrameIdx,
    showFlood: coastalShowFlood,
    showFlowArrows: coastalShowFlowArrows,
    showShorelines: coastalShowShorelines,
    showUncertainty: coastalShowUncertainty,
    showAssets: coastalShowAssets,
    reliabilityMode: coastalReliabilityMode,
    selectedBldgId: coastalSelectedBldgId,
    selectedRoadId: coastalSelectedRoadId,
    drawingCross: coastalDrawingCross,
    crossPts: coastalCrossPts,
  };
  const onCoastalCanvasClickRef = useRef<(sx: number, sy: number, vw: number, vh: number) => void>(() => {});

  const advanceCloudDrift = useCallback((dtSec: number, playBoost = 1.0) => {
    const spd = cloudSpeedRef.current;
    if (cloudAmountRef.current < 0.005 || spd < 0.001) return;
    const orient = orientationRef.current;
    const isPlan = orient === 'PLAN';
    const windRad = (cloudWindDegRef.current * Math.PI) / 180;
    // Geographic heading (0°=N, 90°=E, 180°=S, 270°=O) -> world (wx=East, wz=South)
    const wx = Math.sin(windRad);
    const wz = -Math.cos(windRad);
    const camAz = ORIENT_AZ_RAD[orient] ?? 0;
    const rx = isPlan ? 1 : Math.cos(camAz);
    const rz = isPlan ? 0 : -Math.sin(camAz);
    const fx = isPlan ? 0 : -Math.sin(camAz);
    const fz = isPlan ? -1 : -Math.cos(camAz);
    const dmX = wx * rx + wz * rz;
    const dmY = wx * fx + wz * fz;
    const step = dtSec * spd * 0.075 * playBoost;
    cloudOffsetRef.current.x += dmX * step;
    cloudOffsetRef.current.y += dmY * step;
  }, []);
  const streamTimerRef = useRef<number | null>(null);
  const streamSeqRef = useRef<number>(0);
  const streamAbortRef = useRef<AbortController | null>(null);
  const hdPromoteTimerRef = useRef<number | null>(null);
  const hdPromoteBusyRef = useRef<boolean>(false);
  const hdPromoteAbortRef = useRef<AbortController | null>(null);
  const isoPrewarmTimerRef = useRef<number | null>(null);
  const isoPrewarmSeqRef = useRef<number>(0);
  const isoPrewarmAbortRef = useRef<AbortController | null>(null);
  const placesPreloadTimerRef = useRef<number | null>(null);
  const placesPreloadSeqRef = useRef<number>(0);
  const urlSyncTimerRef = useRef<number | null>(null);
  const syncViewToUrlRef = useRef<(overrideE?: number, overrideN?: number) => void>(() => {});
  const scheduleStreamRef = useRef<() => void>(() => {});
  const scheduleHdPromotionRef = useRef<() => void>(() => {});
  const scheduleIsoPrewarmRef = useRef<() => void>(() => {});
  const schedulePlacesPreloadRef = useRef<() => void>(() => {});

  const initialOrient = initialUrlView?.orientation ?? 'SE';
  const initialPan =
    initialPlace.id === 'gironde-80km'
      ? getFullZoneCenterPan(initialOrient)
      : clampPanToGironde(
          worldOffsetToPanUv(
            initialPlace.centerE - GIRONDE_BOUNDS.originE,
            -(initialPlace.centerN - GIRONDE_BOUNDS.originN),
            initialOrient,
          ).x,
          worldOffsetToPanUv(
            initialPlace.centerE - GIRONDE_BOUNDS.originE,
            -(initialPlace.centerN - GIRONDE_BOUNDS.originN),
            initialOrient,
          ).y,
          initialOrient,
        );
  const initialFitZoom =
    initialPlace.id === 'url-view'
      ? initialPlace.zoom
      : computeAdaptivePlaceZoom(
          initialPlace,
          typeof window !== 'undefined' ? window.innerWidth : 1440,
          typeof window !== 'undefined' ? window.innerHeight : 900,
          initialOrient,
        );
  const panRef = useRef<{ x: number; y: number }>(initialPan);
  const zoomRef = useRef<number>(initialFitZoom);
  const fullZoneFitActiveRef = useRef<boolean>(initialPlace.id === 'gironde-80km');

  // Persist exact framing (e, n, z, o, m) in URL via debounced replaceState so page refresh restores current view!
  syncViewToUrlRef.current = (overrideE?: number, overrideN?: number) => {
    if (typeof window === 'undefined') return;
    if (urlSyncTimerRef.current !== null) {
      window.clearTimeout(urlSyncTimerRef.current);
    }
    urlSyncTimerRef.current = window.setTimeout(() => {
      urlSyncTimerRef.current = null;
      try {
        const orient = orientationRef.current;
        const wOff = panUvToWorldOffset(panRef.current.x, panRef.current.y, orient);
        const e = overrideE ?? (GIRONDE_BOUNDS.originE + wOff.wx);
        const n = overrideN ?? (GIRONDE_BOUNDS.originN - wOff.wz);
        const url = new URL(window.location.href);
        url.searchParams.set('e', String(Math.round(e)));
        url.searchParams.set('n', String(Math.round(n)));
        url.searchParams.set('z', zoomRef.current.toFixed(4));
        url.searchParams.set('o', orient);
        if (isFree3DRef.current) {
          url.searchParams.set('m', '3d');
        } else {
          url.searchParams.delete('m');
        }
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      } catch {
        // Ignore SecurityError in sandboxed frames if any
      }
    }, 240);
  };
  const dragStateRef = useRef<{ down: boolean; lastX: number; lastY: number }>({
    down: false,
    lastX: 0,
    lastY: 0,
  });

  const renderFrame = useCallback(() => {
    const renderer = rendererRef.current;
    const scene = sceneRef.current;
    const camera = cameraRef.current;
    if (!renderer || !scene || !camera) return;

    // CPU-side frustum culling + coarse-LOD occlusion culling so off-screen & fully covered parent tiles issue zero GPU draw calls
    const entries = tileEntriesRef.current;
    if (entries.length > 0) {
      const container = mountRef.current;
      const w = container?.clientWidth || window.innerWidth;
      const h = container?.clientHeight || window.innerHeight;
      const aspect = w / Math.max(1, h);
      const z = Math.max(0.004, zoomRef.current);
      const halfVisX = (aspect >= 1 ? aspect * 0.5 : 0.5) / z;
      const halfVisY = (aspect >= 1 ? 0.5 : 0.5 / Math.max(0.2, aspect)) / z;
      const px = panRef.current.x;
      const py = panRef.current.y;

      const visLod3: WebGlTileEntry[] = [];
      const visLod2: WebGlTileEntry[] = [];
      const visLod1: WebGlTileEntry[] = [];
      for (const e of entries) {
        const halfTile = e.tileScale * 0.52;
        const onScreen =
          Math.abs(e.offsetU - px) <= halfVisX + halfTile &&
          Math.abs(e.offsetV - py) <= halfVisY + halfTile;
        e.mesh.visible = onScreen;
        if (onScreen && !e.isMiniworldOverlay) {
          if (e.lod === 3) visLod3.push(e);
          else if (e.lod === 2) visLod2.push(e);
          else if (e.lod === 1) visLod1.push(e);
        }
      }

      // Check whether finer LOD tiles cover a full 5x5 screen sample grid (exact diamond check in ISO, square in PLAN)
      const isPlanNow = orientationRef.current === 'PLAN';
      const coversViewport = (tiles: WebGlTileEntry[]): boolean => {
        if (tiles.length === 0) return false;
        const rPlan = 0.455;
        const rIsoU = 0.455;
        const rIsoV = 0.455 * 0.57735;
        for (let sy = -2; sy <= 2; sy++) {
          const qy = py + (sy * 0.5) * halfVisY * 0.98;
          for (let sx = -2; sx <= 2; sx++) {
            const qx = px + (sx * 0.5) * halfVisX * 0.98;
            let hit = false;
            for (let i = 0; i < tiles.length; i++) {
              const t = tiles[i];
              const du = Math.abs(qx - t.offsetU) / t.tileScale;
              const dv = Math.abs(qy - t.offsetV) / t.tileScale;
              if (isPlanNow ? du <= rPlan && dv <= rPlan : du / rIsoU + dv / rIsoV <= 0.985) {
                hit = true;
                break;
              }
            }
            if (!hit) return false;
          }
        }
        return true;
      };

      const lod3CoversAll = z >= LOD3_ENTER_ZOOM && coversViewport(visLod3);
      const lod2CoversAll = !lod3CoversAll && z >= LOD2_ENTER_ZOOM && coversViewport(visLod2);
      const lod1CoversAll = !lod3CoversAll && !lod2CoversAll && z >= LOD1_ENTER_ZOOM && coversViewport(visLod1);
      if (lod3CoversAll) {
        for (const e of entries) {
          if (e.lod < 3) e.mesh.visible = false;
        }
      } else if (lod2CoversAll) {
        for (const e of entries) {
          if (e.lod < 2) e.mesh.visible = false;
        }
      } else if (lod1CoversAll) {
        for (const e of entries) {
          if (e.lod === 0) e.mesh.visible = false;
        }
      }
    }

    const allow3D = zoomRef.current >= FREE3D_MIN_ZOOM;
    if (allow3D !== canEnterFree3DRef.current) {
      canEnterFree3DRef.current = allow3D;
      setCanEnterFree3D(allow3D);
    }

    if (blockDiagramRef.current) {
      const container = mountRef.current;
      const w = container?.clientWidth || window.innerWidth;
      const h = container?.clientHeight || window.innerHeight;
      const aspect = w / Math.max(1, h);
      blockDiagramRef.current.updateGeometryForOrientation(
        orientationRef.current,
        zoomRef.current,
        panRef.current.x,
        panRef.current.y,
        aspect,
        h,
      );
      blockDiagramRef.current.uniforms.uTime.value = oceanTimeRef.current;
    }

    if (pilotOverlayRef.current) {
      const ov = pilotOverlayRef.current;
      const container = mountRef.current;
      const w = container?.clientWidth || window.innerWidth;
      const h = container?.clientHeight || window.innerHeight;
      const aspect = w / Math.max(1, h);
      ov.mesh.visible = ov.visible && orientationRef.current === ov.orientation;
      ov.material.uniforms.uViewportAspect.value = aspect;
      ov.material.uniforms.uPan.value.set(panRef.current.x, panRef.current.y);
      ov.material.uniforms.uZoom.value = zoomRef.current;
    }

    if (roadsCanvasRef.current && !isFree3DRef.current) {
      const container = mountRef.current;
      const w = container?.clientWidth || window.innerWidth;
      const h = container?.clientHeight || window.innerHeight;
      drawRegionalTransportOverlay({
        canvas: roadsCanvasRef.current,
        pack: roadsPackRef.current,
        enabled: showTransportOverlayRef.current,
        orientation: orientationRef.current,
        zoom: zoomRef.current,
        panX: panRef.current.x,
        panY: panRef.current.y,
        viewportW: w,
        viewportH: h,
        nightFactor: nightFactorRef.current,
      });
    }

    if (coastalCanvasRef.current && !isFree3DRef.current) {
      const cs = coastalStateRef.current;
      const container = mountRef.current;
      const w = container?.clientWidth || window.innerWidth;
      const h = container?.clientHeight || window.innerHeight;
      drawCoastalOverlay({
        canvas: coastalCanvasRef.current,
        dataset: cs.open ? cs.dataset : null,
        simA: cs.simA,
        simB: cs.simB,
        compareMode: cs.compareMode,
        splitRatio: cs.splitRatio,
        frameIdx: cs.frameIdx,
        showFlood: cs.showFlood,
        showFlowArrows: cs.showFlowArrows,
        showShorelines: cs.showShorelines,
        showShorelineUncertainty: cs.showUncertainty,
        showExposedAssets: cs.showAssets,
        reliabilityMode: cs.reliabilityMode,
        selectedBuildingId: cs.selectedBldgId,
        selectedRoadId: cs.selectedRoadId,
        crossSectionPts: cs.crossPts,
        orientation: orientationRef.current,
        zoom: zoomRef.current,
        panX: panRef.current.x,
        panY: panRef.current.y,
        viewportW: w,
        viewportH: h,
      });
    }

    const cloudU = cloudUniformsRef.current;
    const tiltU = tiltUniformsRef.current;
    const cloudScene = cloudSceneRef.current;
    const tiltScene = tiltSceneRef.current;
    const needClouds = Boolean(cloudU && cloudScene && cloudU.uCloudAmount.value > 0.005);
    const needTilt = Boolean(tiltU && tiltScene && tiltU.uTiltShift.value > 0.005);

    if (!needClouds && !needTilt) {
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
      return;
    }

    const drawSize = drawSizeRef.current;
    renderer.getDrawingBufferSize(drawSize);
    const rtW = Math.max(1, Math.round(drawSize.x));
    const rtH = Math.max(1, Math.round(drawSize.y));

    const ensureRt = (
      ref: React.MutableRefObject<THREE.WebGLRenderTarget | null>,
      w = rtW,
      h = rtH,
    ) => {
      if (!ref.current) {
        ref.current = new THREE.WebGLRenderTarget(w, h, {
          minFilter: THREE.LinearFilter,
          magFilter: THREE.LinearFilter,
          depthBuffer: false,
          stencilBuffer: false,
        });
      } else if (ref.current.width !== w || ref.current.height !== h) {
        ref.current.setSize(w, h);
      }
      return ref.current;
    };

    const sceneRt = ensureRt(sceneRtRef, rtW, rtH);
    renderer.setRenderTarget(sceneRt);
    renderer.render(scene, camera);

    if (needClouds && cloudU && cloudScene) {
      cloudU.tScene.value = sceneRt.texture;
      cloudU.uPan.value.set(panRef.current.x, panRef.current.y);
      cloudU.uZoom.value = zoomRef.current;
      cloudU.uViewportAspect.value = rtW / Math.max(1, rtH);
      cloudU.uTime.value = oceanTimeRef.current;
      cloudU.uCloudOffset.value.set(cloudOffsetRef.current.x, cloudOffsetRef.current.y);

      if (needTilt && tiltU && tiltScene) {
        const cloudRt = ensureRt(cloudRtRef, Math.max(1, Math.round(rtW * 0.65)), Math.max(1, Math.round(rtH * 0.65)));
        renderer.setRenderTarget(cloudRt);
        renderer.render(cloudScene, camera);

        tiltU.tInput.value = cloudRt.texture;
        tiltU.uResolution.value.set(rtW, rtH);
        renderer.setRenderTarget(null);
        renderer.render(tiltScene, camera);
      } else {
        renderer.setRenderTarget(null);
        renderer.render(cloudScene, camera);
      }
    } else if (needTilt && tiltU && tiltScene) {
      tiltU.tInput.value = sceneRt.texture;
      tiltU.uResolution.value.set(rtW, rtH);
      renderer.setRenderTarget(null);
      renderer.render(tiltScene, camera);
    }
  }, []);

  const clearTileEntries = useCallback(() => {
    const scene = sceneRef.current;
    pendingMountsRef.current.clear();
    pendingSwapsRef.current.length = 0;
    if (gpuFlushRafRef.current !== null) {
      window.cancelAnimationFrame(gpuFlushRafRef.current);
      gpuFlushRafRef.current = null;
    }
    const prev = tileEntriesRef.current;
    for (const entry of prev) {
      if (scene) scene.remove(entry.mesh);
      entry.material.dispose();
      entry.textures.forEach((t) => t.dispose());
    }
    tileEntriesRef.current = [];
  }, []);

  const sortAndAssignRenderOrders = useCallback(() => {
    // Draw strictly by LOD + overlay layer:
    // LOD 0 Synth (0) < MW0_ Overlay (1) < LOD 1 Synth (2) < MW1_ Overlay (3) < LOD 2 (4) < LOD 3 (6),
    // and back-to-front painter's order (largest depthFwd first) within each bucket!
    const bucketOf = (e: WebGlTileEntry) => e.lod * 2 + (e.isMiniworldOverlay ? 1 : 0);
    tileEntriesRef.current.sort((a, b) => {
      const ba = bucketOf(a);
      const bb = bucketOf(b);
      if (ba !== bb) return ba - bb;
      return b.depthFwd - a.depthFwd;
    });
    const bucketCounters: Record<number, number> = {};
    for (const e of tileEntriesRef.current) {
      const b = bucketOf(e);
      const c = bucketCounters[b] ?? 0;
      bucketCounters[b] = c + 1;
      e.mesh.renderOrder = b * 300 + c;
    }
  }, []);

  const getMiniworldTierAvail = useCallback(
    (orient: MapOrientation, tileKey: string): MiniworldTierAvailability => ({
      hasSm: Boolean(miniworldSimplifiedManifestRef.current.get(orient)?.has(tileKey)),
      hasMd: Boolean(miniworldMediumManifestRef.current.get(orient)?.has(tileKey)),
      hasLg: Boolean(miniworldLargeManifestRef.current.get(orient)?.has(tileKey)),
    }),
    [],
  );

  const getMiniworldTileRevision = useCallback((orient: MapOrientation, tileKey: string): string | undefined => {
    return miniworldRevisionsRef.current.get(orient)?.get(tileKey);
  }, []);

  const getOptimalTierForTile = useCallback(
    (tileScale: number, orient: MapOrientation, tileKey: string): MiniworldTextureTier => {
      const container = mountRef.current;
      const vh = container?.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 900);
      const vw = container?.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 1440);
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const avail = getMiniworldTierAvail(orient, tileKey);
      return chooseOptimalMiniworldTier({
        tileScale,
        zoom: zoomRef.current,
        viewportHeight: vh,
        dpr,
        hasSmFile: avail.hasSm,
        hasMdFile: avail.hasMd,
        hasLgFile: avail.hasLg,
        isCompactMobile: Math.min(vw, vh) < 768,
      });
    },
    [getMiniworldTierAvail],
  );

  const scheduleRenderFrame = useCallback(() => {
    if (renderRafRef.current !== null) return;
    renderRafRef.current = window.requestAnimationFrame(() => {
      renderRafRef.current = null;
      renderFrame();
    });
  }, [renderFrame]);

  const buildTileEntry = useCallback(
    (item: TileUploadItem, aspect: number): WebGlTileEntry | null => {
      const quadGeo = quadGeoRef.current;
      if (!quadGeo) return null;
      const caps = rendererRef.current?.capabilities;
      const isWebGL2 = caps?.isWebGL2 ?? true;
      const maxAniso = Math.min(8, caps?.getMaxAnisotropy?.() ?? 4);
      const hasDirectMiniworld = Boolean(
        item.miniworldBitmap && isUsableBitmap(item.miniworldBitmap) && item.miniworldTier,
      );
      const hasFullGbuffer = item.bitmaps !== null;
      const usableHaoBitmap = isUsableBitmap(item.heightAoBitmap) ? item.heightAoBitmap : null;
      const hasHaoMask = hasFullGbuffer || Boolean(usableHaoBitmap);
      const albSource = hasDirectMiniworld
        ? item.miniworldBitmap!
        : item.bitmaps?.albedo ?? getDummyAlbedoPlaceholder();
      // Only generate GPU mipmaps on high-res lg/hd (2K/4K) textures; sm/md (512/1024) render razor-sharp with LinearFilter & 0 driver stall!
      const needMips = hasDirectMiniworld && (item.miniworldTier === 'lg' || item.miniworldTier === 'hd');
      const tAlb = makePassTexture(albSource, needMips, needMips ? maxAniso : 1, isWebGL2);
      const tNrm = hasFullGbuffer
        ? makePassTexture(item.bitmaps!.normal, false, 1, isWebGL2)
        : getSharedDummyNormalTexture();
      const haoSource = hasFullGbuffer ? item.bitmaps!.heightAo : usableHaoBitmap;
      const tHao = haoSource
        ? makePassTexture(haoSource, false, 1, isWebGL2)
        : getSharedDummyHaoTexture();
      const haoSz = haoSource && 'width' in haoSource && haoSource.width > 0 ? haoSource.width : 1024;
      const sz =
        'width' in albSource && albSource.width > 0
          ? albSource.width
          : hasDirectMiniworld && item.miniworldTier
            ? MINIWORLD_TIER_PX[item.miniworldTier]
            : item.px || 1024;
      const { material, uniforms } = createMultipassPainterlyMaterial(tAlb, tNrm, tHao, hasHaoMask ? haoSz : sz);
      if (hasDirectMiniworld) {
        uniforms.uIsMiniworld.value = 1.0;
        const h = 'height' in albSource && albSource.height > 0 ? albSource.height : sz;
        uniforms.uAlbedoTexelSize.value.set(1 / Math.max(1, sz), 1 / Math.max(1, h));
      }
      uniforms.uHasGbuffer.value = hasHaoMask ? 1.0 : 0.0;
      uniforms.uIsOverlay.value = item.isMiniworldOverlay ? 1.0 : 0.0;
      uniforms.uViewportAspect.value = aspect;
      uniforms.uPan.value.set(panRef.current.x, panRef.current.y);
      uniforms.uZoom.value = zoomRef.current;
      uniforms.uTileOffset.value.set(item.offsetU, item.offsetV);
      uniforms.uTileScale.value = item.spec.tileScale;
      uniforms.uTransparentBg.value = 1.0;
      uniforms.uTime.value = oceanTimeRef.current;
      uniforms.uOrientAz.value = ORIENT_AZ_RAD[orientationRef.current] ?? 0;
      if (burnMaskTexRef.current) {
        uniforms.uBurnMask.value = burnMaskTexRef.current;
        uniforms.uHasBurnMask.value = 1.0;
      }
      uniforms.uNightFactor.value = nightFactorRef.current;

      const mesh = new THREE.Mesh(quadGeo, material);
      mesh.frustumCulled = false;
      const ownedTextures: THREE.Texture[] = hasFullGbuffer
        ? [tAlb, tNrm, tHao]
        : usableHaoBitmap
          ? [tAlb, tHao]
          : [tAlb];
      return {
        tileId: item.spec.id,
        lod: item.spec.lod,
        ix: item.spec.ix,
        iy: item.spec.iy,
        tileScale: item.spec.tileScale,
        centerE: item.spec.centerE,
        centerN: item.spec.centerN,
        px: sz,
        offsetU: item.offsetU,
        offsetV: item.offsetV,
        depthFwd: item.depthFwd,
        isMiniworld: hasDirectMiniworld,
        isMiniworldOverlay: Boolean(item.isMiniworldOverlay),
        hasGbuffer: hasHaoMask,
        miniworldTier: hasDirectMiniworld ? item.miniworldTier! : 'none',
        miniworldRev: hasDirectMiniworld ? item.miniworldRev : undefined,
        mesh,
        material,
        uniforms,
        // Never include shared singleton dummy textures in per-entry disposal list!
        textures: ownedTextures,
      };
    },
    [],
  );

  const flushGpuQueueRef = useRef<() => void>(() => {});
  const scheduleGpuFlush = useCallback(() => {
    if (gpuFlushRafRef.current !== null) return;
    gpuFlushRafRef.current = window.requestAnimationFrame(() => {
      gpuFlushRafRef.current = null;
      flushGpuQueueRef.current();
    });
  }, []);

  /**
   * Upgrades a LOD 2/3 tile's uAlbedoMap strictly to the optimal screen-pixel Miniworld tier
   * (sm 512 / md 1024 / lg 2048 / hd 4096) with bounded concurrency, AbortSignal cancellation,
   * and budgeted per-frame GPU texture swaps (zero main-thread/GPU freezes!).
   */
  const hydrateMiniworldAlbedoForEntry = useCallback(
    (
      entry: WebGlTileEntry,
      orient: MapOrientation,
      forcedTier?: MiniworldTextureTier,
      signal?: AbortSignal,
    ) => {
      if (entry.lod === 0 && !entry.isMiniworldOverlay) return;
      if (entry.lod === 1 && !entry.isMiniworldOverlay) return;
      const avail = miniworldManifestRef.current.get(orient);
      const tileKey = makeMiniworldTileKey(entry.ix, entry.iy, entry.lod);
      if (!avail || !avail.has(tileKey)) return;

      const targetTier: MiniworldTextureTier =
        forcedTier ?? getOptimalTierForTile(entry.tileScale, orient, tileKey);
      const tileRev = getMiniworldTileRevision(orient, tileKey);
      const revTag = tileRev ?? 'v1';
      const needsRevRefresh = Boolean(tileRev && entry.miniworldRev !== tileRev);

      // Already at or above the needed physical pixel tier AND matching current CDN revision -> 0 bytes, 0 work!
      if (!needsRevRefresh && MINIWORLD_TIER_RANK[entry.miniworldTier] >= MINIWORLD_TIER_RANK[targetTier]) return;

      const enqueueSwap = (
        bmp: ImageBitmap | HTMLImageElement | null,
        appliedTier: MiniworldTextureTier,
        appliedRev?: string,
      ) => {
        if (!bmp) return;
        if (orientationRef.current !== orient) return;
        if (!tileEntriesRef.current.includes(entry)) return;
        const revUpgrade = Boolean(appliedRev && entry.miniworldRev !== appliedRev);
        if (!revUpgrade && MINIWORLD_TIER_RANK[entry.miniworldTier] >= MINIWORLD_TIER_RANK[appliedTier]) return;
        pendingSwapsRef.current.push({ entry, bmp, tier: appliedTier, orient, rev: appliedRev });
        scheduleGpuFlush();
      };

      // Fast-path: check RAM caches from highest tier down to targetTier (0 ms!)
      const tiersDesc: MiniworldTextureTier[] = ['hd', 'lg', 'md', 'sm'];
      for (const t of tiersDesc) {
        if (MINIWORLD_TIER_RANK[t] < MINIWORLD_TIER_RANK[targetTier]) break;
        const cMap = miniworldTierCachesRef.current[t];
        const cKey = `${orient}|${t}|${tileKey}|${revTag}`;
        const hit = cMap.get(cKey);
        if (hit && isUsableBitmap(hit)) {
          cMap.delete(cKey);
          cMap.set(cKey, hit);
          enqueueSwap(hit, t, tileRev);
          return;
        }
      }

      // If entry has no Miniworld bitmap yet, immediately show any cached lower tier while target downloads
      if (entry.miniworldTier === 'none') {
        for (const t of ['lg', 'md', 'sm'] as const) {
          if (MINIWORLD_TIER_RANK[t] >= MINIWORLD_TIER_RANK[targetTier]) continue;
          const hit = miniworldTierCachesRef.current[t].get(`${orient}|${t}|${tileKey}|${revTag}`);
          if (hit && isUsableBitmap(hit)) {
            enqueueSwap(hit, t, tileRev);
            break;
          }
        }
      }

      const runWithHdThrottle = async <T,>(fn: () => Promise<T>, sig?: AbortSignal): Promise<T> => {
        const MAX_HD_CONCURRENT = 2;
        const slots = miniworldHdSlotsRef.current;
        if (slots.active >= MAX_HD_CONCURRENT) {
          await new Promise<void>((resolve) => slots.waiters.push(resolve));
        }
        if (sig?.aborted) {
          const next = slots.waiters.shift();
          if (next) next();
          throw new DOMException('Aborted', 'AbortError');
        }
        slots.active++;
        try {
          return await fn();
        } finally {
          slots.active--;
          const next = slots.waiters.shift();
          if (next) next();
        }
      };

      const fetchAndCacheTier = (
        tier: MiniworldTextureTier,
      ): Promise<ImageBitmap | HTMLImageElement | null> => {
        const cMap = miniworldTierCachesRef.current[tier];
        const cKey = `${orient}|${tier}|${tileKey}|${revTag}`;
        const maxEntries = tier === 'hd' ? 16 : tier === 'lg' ? 48 : tier === 'md' ? 72 : 180;
        const existing = cMap.get(cKey);
        if (existing) {
          if (isUsableBitmap(existing)) return Promise.resolve(existing);
          cMap.delete(cKey);
        }
        let pending = miniworldInFlightRef.current.get(cKey);
        if (!pending) {
          const tierAvail = getMiniworldTierAvail(orient, tileKey);
          const exec = () =>
            loadMiniworldAlbedoBitmap(tileKey, orient, tier, tierAvail, signal, tileRev);
          const needsThrottle = tier !== 'sm';
          pending = (needsThrottle ? runWithHdThrottle(exec, signal) : exec())
            .then((bmp) => {
              if (bmp && isUsableBitmap(bmp)) {
                if (cMap.size >= maxEntries) {
                  // Protect ALL bitmaps referenced by mounted tiles OR still queued for GPU mount/swap!
                  // Closing a queued ImageBitmap before WebGL upload turns that tile solid pitch-black (#000)!
                  const activeImgs = new Set<unknown>();
                  for (const te of tileEntriesRef.current) {
                    for (const tex of te.textures) {
                      if (tex.image) activeImgs.add(tex.image);
                    }
                  }
                  for (const pm of pendingMountsRef.current.values()) {
                    if (pm.miniworldBitmap) activeImgs.add(pm.miniworldBitmap);
                    if (pm.heightAoBitmap) activeImgs.add(pm.heightAoBitmap);
                    if (pm.bitmaps) {
                      activeImgs.add(pm.bitmaps.albedo);
                      activeImgs.add(pm.bitmaps.normal);
                      activeImgs.add(pm.bitmaps.heightAo);
                    }
                  }
                  for (const ps of pendingSwapsRef.current) {
                    activeImgs.add(ps.bmp);
                  }
                  for (const [k, oldBmp] of cMap) {
                    if (cMap.size < maxEntries) break;
                    if (activeImgs.has(oldBmp)) continue;
                    cMap.delete(k);
                    if (typeof ImageBitmap !== 'undefined' && oldBmp instanceof ImageBitmap) {
                      oldBmp.close();
                    }
                  }
                }
                cMap.set(cKey, bmp);
              }
              return bmp;
            })
            .catch(() => null)
            .finally(() => {
              miniworldInFlightRef.current.delete(cKey);
            });
          miniworldInFlightRef.current.set(cKey, pending);
        }
        return pending;
      };

      const tierAvail = getMiniworldTierAvail(orient, tileKey);
      if (targetTier !== 'sm' && entry.miniworldTier === 'none' && tierAvail.hasSm) {
        void fetchAndCacheTier('sm').then((smBmp) => enqueueSwap(smBmp, 'sm', tileRev));
      }

      void fetchAndCacheTier(targetTier).then((bmp) => enqueueSwap(bmp, targetTier, tileRev));
    },
    [getMiniworldTierAvail, getMiniworldTileRevision, getOptimalTierForTile, scheduleGpuFlush],
  );

  // Per-frame budgeted GPU mount & albedo swap flusher (max 3 uploads OR 4.5 ms/frame -> 0 main-thread freezes!)
  flushGpuQueueRef.current = () => {
    const scene = sceneRef.current;
    if (!scene) {
      pendingMountsRef.current.clear();
      pendingSwapsRef.current.length = 0;
      return;
    }

    const container = mountRef.current;
    const width = container?.clientWidth || window.innerWidth;
    const height = container?.clientHeight || window.innerHeight;
    const aspect = width / Math.max(1, height);
    const caps = rendererRef.current?.capabilities;
    const isWebGL2 = caps?.isWebGL2 ?? true;
    const maxAniso = Math.min(8, caps?.getMaxAnisotropy?.() ?? 4);

    const tStart = performance.now();
    const MAX_OPS_PER_FRAME = 4;
    const MAX_BUDGET_MS = 4.5;
    let ops = 0;
    let mountedAny = false;
    const newlyMounted: WebGlTileEntry[] = [];

    // 1. Mount queued tiles first (center-out insertion order)
    while (pendingMountsRef.current.size > 0 && ops < MAX_OPS_PER_FRAME) {
      const firstKey = pendingMountsRef.current.keys().next().value;
      if (!firstKey) break;
      const item = pendingMountsRef.current.get(firstKey)!;
      pendingMountsRef.current.delete(firstKey);

      const entry = buildTileEntry(item, aspect);
      if (!entry) continue;

      const existingIdx = tileEntriesRef.current.findIndex((e) => e.tileId === item.spec.id);
      if (existingIdx >= 0) {
        const old = tileEntriesRef.current[existingIdx];
        scene.remove(old.mesh);
        old.material.dispose();
        old.textures.forEach((t) => t.dispose());
        tileEntriesRef.current[existingIdx] = entry;
      } else {
        tileEntriesRef.current.push(entry);
      }
      scene.add(entry.mesh);
      newlyMounted.push(entry);
      mountedAny = true;
      ops++;
      if (performance.now() - tStart >= MAX_BUDGET_MS) break;
    }

    // 2. Apply queued Miniworld albedo tier/revision upgrades within remaining frame budget
    while (pendingSwapsRef.current.length > 0 && ops < MAX_OPS_PER_FRAME) {
      const swap = pendingSwapsRef.current.shift()!;
      const { entry, bmp, tier, orient, rev } = swap;
      if (orientationRef.current !== orient) continue;
      if (!tileEntriesRef.current.includes(entry)) continue;
      if (!isUsableBitmap(bmp)) continue;
      const revUpgrade = Boolean(rev && entry.miniworldRev !== rev);
      if (!revUpgrade && MINIWORLD_TIER_RANK[entry.miniworldTier] >= MINIWORLD_TIER_RANK[tier]) continue;

      const needMips = tier === 'lg' || tier === 'hd';
      const tMini = makePassTexture(bmp, needMips, needMips ? maxAniso : 1, isWebGL2);
      const prevAlb = entry.textures[0];
      entry.textures[0] = tMini;
      entry.uniforms.uAlbedoMap.value = tMini;
      entry.uniforms.uIsMiniworld.value = 1.0;
      const w = 'width' in bmp && bmp.width > 0 ? bmp.width : MINIWORLD_TIER_PX[tier];
      const h = 'height' in bmp && bmp.height > 0 ? bmp.height : w;
      entry.uniforms.uAlbedoTexelSize.value.set(1 / Math.max(1, w), 1 / Math.max(1, h));
      entry.isMiniworld = true;
      entry.miniworldTier = tier;
      if (rev) entry.miniworldRev = rev;
      entry.px = Math.max(entry.px, w);
      if (prevAlb) prevAlb.dispose();
      mountedAny = true;
      ops++;
      if (performance.now() - tStart >= MAX_BUDGET_MS) break;
    }

    if (mountedAny) {
      if (newlyMounted.length > 0) {
        sortAndAssignRenderOrders();
        syncUniformsRef.current();
        const curOrient = orientationRef.current;
        const sig = streamAbortRef.current?.signal;
        for (const e of newlyMounted) {
          hydrateMiniworldAlbedoForEntry(e, curOrient, undefined, sig);
        }
      } else {
        renderFrame();
      }
    }

    if (pendingMountsRef.current.size > 0 || pendingSwapsRef.current.length > 0) {
      scheduleGpuFlush();
    }
  };

  const upsertTileEntry = useCallback(
    (item: TileUploadItem) => {
      pendingMountsRef.current.set(item.spec.id, item);
      scheduleGpuFlush();
    },
    [scheduleGpuFlush],
  );

  const removeTileEntryById = useCallback((tileId: string) => {
    const scene = sceneRef.current;
    const idx = tileEntriesRef.current.findIndex((e) => e.tileId === tileId);
    if (idx < 0) return;
    const [old] = tileEntriesRef.current.splice(idx, 1);
    if (scene) scene.remove(old.mesh);
    old.material.dispose();
    old.textures.forEach((t) => t.dispose());
  }, []);

  const applyHourToGpu = useCallback(
    (targetHour: number, oceanSec?: number, targetDate?: string) => {
      const entries = tileEntriesRef.current;
      const uvSpanMeters =
        orientation === 'PLAN'
          ? CANONICAL_HD_SPAN_M / 0.94
          : (CANONICAL_HD_SPAN_M * 1.4142) / 0.95;

      const activeDate = targetDate ?? solarDateRef.current ?? solarDate;
      const geo = lambert93ToWgs84(focusCoords.e, focusCoords.n);
      const sun = computeSunUniforms(
        activeDate,
        targetHour,
        geo.latDeg,
        geo.lonDeg,
        orientation,
        uvSpanMeters,
        GLOBAL_MAX_ELEV_SPAN,
      );
      const tide = computeArcachonTide(activeDate, targetHour, shomTides, focusCoords.e, focusCoords.n);
      const { nightFactor } = computeNightLightingFactors(sun.elevationDeg, targetHour);
      nightFactorRef.current = nightFactor;

      for (const entry of entries) {
        const u = entry.uniforms;
        u.uSunDir.value.copy(sun.sunDir);
        u.uSunDir2D.value.copy(sun.sunDir2D);
        u.uHeightRaySlope.value = sun.heightRaySlope * entry.tileScale;
        u.uSunColor.value.copy(sun.sunColor);
        u.uSkyColor.value.copy(sun.skyColor);
        u.uShadowTint.value.copy(sun.shadowTint);
        u.uMistColor.value.copy(sun.mistColor);
        u.uSunPower.value = sun.sunPower;
        u.uAmbientPower.value = sun.ambientPower;
        u.uTideLevel.value = tide.tideLevel;
        u.uTideHeightM.value = tide.heightM;
        u.uIsPlan.value = orientation === 'PLAN' ? 1.0 : 0.0;
        u.uOrientAz.value = ORIENT_AZ_RAD[orientation] ?? 0;
        if (burnMaskTexRef.current) {
          u.uBurnMask.value = burnMaskTexRef.current;
          u.uHasBurnMask.value = 1.0;
        }
        u.uNightFactor.value = nightFactor;
        u.uDaMode.value = PAINTERLY_DA_INDEX[daMode];
        u.uScenarioMode.value = LAB_SCENARIO_INDEX[scenario];
        u.uMistDensity.value = mistDensity;
        u.uShadowStrength.value = shadowStrength;
        u.uPainterlyStrength.value = painterlyStrength;
        u.uOutlineStrength.value = outlineStrength;
        u.uPackVersion.value = 0.0;
        if (oceanSec !== undefined) {
          u.uTime.value = oceanSec;
        }
      }

      if (blockDiagramRef.current) {
        const bu = blockDiagramRef.current.uniforms;
        bu.uSunDir.value.copy(sun.sunDir);
        bu.uSunColor.value.copy(sun.sunColor);
        bu.uSkyColor.value.copy(sun.skyColor);
        bu.uShadowTint.value.copy(sun.shadowTint);
        bu.uSunPower.value = sun.sunPower;
        bu.uAmbientPower.value = sun.ambientPower;
        bu.uTideHeightM.value = tide.heightM;
        bu.uOutlineStrength.value = outlineStrength;
        if (oceanSec !== undefined) {
          bu.uTime.value = oceanSec;
        }
      }

      if (cloudUniformsRef.current) {
        const cu = cloudUniformsRef.current;
        cu.uCloudAmount.value = cloudAmount;
        cu.uCloudSeed.value = cloudSeed;
        cu.uCloudAltitude.value = cloudAltitude;
        const tilesAcross = Math.max(GIRONDE_BOUNDS.spanE, GIRONDE_BOUNDS.spanN) / CANONICAL_HD_SPAN_M;
        if (orientation === 'PLAN') {
          cu.uMapHalfUv.value.set(0.47 * tilesAcross, 0.47 * tilesAcross);
        } else {
          cu.uMapHalfUv.value.set(
            0.475 * tilesAcross,
            0.475 * Math.sin((35.264 * Math.PI) / 180) * tilesAcross,
          );
        }
        cu.uSunDir.value.copy(sun.sunDir);
        cu.uSunDir2D.value.copy(sun.sunDir2D);
        cu.uSunColor.value.copy(sun.sunColor);
        cu.uSkyColor.value.copy(sun.skyColor);
        cu.uShadowTint.value.copy(sun.shadowTint);
        cu.uIsPlan.value = orientation === 'PLAN' ? 1.0 : 0.0;
      }

      if (tiltUniformsRef.current) {
        const tu = tiltUniformsRef.current;
        tu.uTiltShift.value = tiltShiftAmount;
        tu.uFocusY.value = tiltFocusY;
        tu.uFocusBand.value = tiltFocusBand;
      }

      if (entries.length > 0 && !isFree3DRef.current) {
        renderFrame();
      }

      if (scene3dRef.current) {
        scene3dRef.current.updateLighting({
          sunDir: sun.sunDir,
          sunColor: sun.sunColor,
          skyColor: sun.skyColor,
          shadowTint: sun.shadowTint,
          mistColor: sun.mistColor,
          sunPower: sun.sunPower,
          ambientPower: sun.ambientPower,
          shadowStrength,
          mistDensity,
          daMode,
          scenario,
        });
      }

      return {
        elevationDeg: sun.elevationDeg,
        tideHeightM: tide.heightM,
        tideTrend: tide.trend === 'Montante' ? '↗' : tide.trend === 'Descendante' ? '↘' : '·',
      };
    },
    [
      solarDate,
      orientation,
      daMode,
      scenario,
      mistDensity,
      shadowStrength,
      painterlyStrength,
      outlineStrength,
      tiltShiftAmount,
      tiltFocusY,
      tiltFocusBand,
      cloudAmount,
      cloudAltitude,
      cloudSeed,
      focusCoords.e,
      focusCoords.n,
      shomTides,
      renderFrame,
    ],
  );

  applyHourToGpuRef.current = applyHourToGpu;

  const syncAllShaderUniforms = useCallback(() => {
    applyHourToGpu(hourRef.current);
  }, [applyHourToGpu]);

  syncUniformsRef.current = syncAllShaderUniforms;

  // Fetch official live 7-day SHOM tide tables (deferred slightly so Wave 1 tile loading gets 100% priority!)
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      fetchTidesJson<ShomArcachonTidesClient>()
        .then((data) => {
          if (!cancelled && data && data.harbors) {
            setShomTides(data);
          }
        })
        .catch(() => {
          // Fallback smoothly to harmonic tide model if offline
        });
    }, 1200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);

  // Lazy-load official Copernicus EFFIS 2026 Gironde burn perimeters ONLY when 'post-incendie' scenario is selected (0 ms startup cost!)
  useEffect(() => {
    if (scenario !== 'post-incendie') return;
    if (burnMaskTexRef.current) return;
    let cancelled = false;
    void getEffis2026BurnMaskTexture().then((res) => {
      if (cancelled || !res) return;
      burnMaskTexRef.current = res.texture;
      setEffis2026Meta({ fireCount: res.dataset.fireCount, totalAreaHa: res.dataset.totalAreaHa });
      for (const entry of tileEntriesRef.current) {
        entry.uniforms.uBurnMask.value = res.texture;
        entry.uniforms.uHasBurnMask.value = 1.0;
      }
      if (tileEntriesRef.current.length > 0 && !isFree3DRef.current) {
        renderFrame();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [scenario, renderFrame]);

  // Refresh Miniworld manifest once on mount (SWR: cached localStorage manifest already populated synchronously at 0 ms!)
  useEffect(() => {
    let cancelled = false;
    void getInitialMiniworldManifest().then((loaded) => {
      if (cancelled) return;
      if (loaded.byOrient.size === 0) return;
      const hadKeys = miniworldManifestRef.current.size > 0;
      const prevRev = miniworldRevisionRef.current;
      const revChanged = loaded.revision !== prevRev;
      miniworldManifestRef.current = loaded.byOrient;
      miniworldSimplifiedManifestRef.current = loaded.simplifiedByOrient;
      miniworldMediumManifestRef.current = loaded.mediumByOrient;
      miniworldLargeManifestRef.current = loaded.largeByOrient;
      miniworldRevisionsRef.current = loaded.revisionsByOrient;
      miniworldRevisionRef.current = loaded.revision;
      if (revChanged) {
        // Clear in-memory tier caches so freshly rebuilt LOD 0/1/2 tiles immediately replace stale cached versions on reload!
        for (const tier of ['sm', 'md', 'lg', 'hd'] as const) {
          miniworldTierCachesRef.current[tier].clear();
        }
      }
      const curOrient = orientationRef.current;
      const sig = streamAbortRef.current?.signal;
      for (const entry of tileEntriesRef.current) {
        if (entry.mesh.visible) {
          hydrateMiniworldAlbedoForEntry(entry, curOrient, undefined, sig);
        } else if (entry.isMiniworldOverlay && entry.miniworldTier !== 'none') {
          hydrateMiniworldAlbedoForEntry(entry, curOrient, entry.miniworldTier, sig);
        }
      }
      if (!hadKeys || revChanged) {
        scheduleStreamRef.current();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [hydrateMiniworldAlbedoForEntry]);

  useEffect(() => {
    let cancelled = false;
    void loadGirondeRoadsPack().then((pack) => {
      if (cancelled || !pack) return;
      roadsPackRef.current = pack;
      renderFrame();
    });
    return () => {
      cancelled = true;
    };
  }, [renderFrame]);

  useEffect(() => {
    renderFrame();
  }, [showTransportOverlay, renderFrame]);

  // Run 2D shallow-water simulation asynchronously inside dedicated Web Worker (0 frame drops at 60 FPS!)
  const executeCoastalSimAsync = useCallback(
    (ds: CoastalPilotDataset, params: CoastalScenarioParams): Promise<CoastalSimulationResult> => {
      const hash = computeScenarioHash(params);
      const hit = coastalSimCacheRef.current.get(hash);
      if (hit) return Promise.resolve(hit);

      if (typeof Worker === 'undefined') {
        const res = runCoastalSimulation(ds, params);
        coastalSimCacheRef.current.set(hash, res);
        return Promise.resolve(res);
      }

      if (!coastalWorkerRef.current) {
        coastalWorkerRef.current = new Worker(new URL('./coastalFlood.worker.ts', import.meta.url), {
          type: 'module',
        });
        coastalWorkerSeededRef.current = false;
      }
      const worker = coastalWorkerRef.current;
      const reqId = ++coastalReqSeqRef.current;
      const sendDataset = !coastalWorkerSeededRef.current;
      coastalWorkerSeededRef.current = true;

      return new Promise<CoastalSimulationResult>((resolve, reject) => {
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.reqId !== reqId) return;
          worker.removeEventListener('message', onMsg);
          if (ev.data.error) {
            reject(new Error(ev.data.error));
            return;
          }
          const { serialized, buildingsEntries, roadsEntries } = ev.data.result;
          const res: CoastalSimulationResult = {
            ...serialized,
            buildings: new Map(buildingsEntries),
            roads: new Map(roadsEntries),
          };
          coastalSimCacheRef.current.set(hash, res);
          resolve(res);
        };
        worker.addEventListener('message', onMsg);
        worker.postMessage({ reqId, dataset: sendDataset ? ds : undefined, params });
      });
    },
    [],
  );

  // Lazy-load Cap Ferret coastal pilot dataset & launch default A/B delivery-test pair when module opens
  useEffect(() => {
    if (!coastalOpen) return;
    let cancelled = false;
    void (async () => {
      let ds = coastalDataset;
      if (!ds) {
        setCoastalComputing(true);
        ds = await loadCoastalPilotDataset();
        if (cancelled || !ds) {
          setCoastalComputing(false);
          return;
        }
        setCoastalDataset(ds);
        const delivRd = ds.roads.find((r) => /boulevard de la plage/i.test(r.name)) ?? ds.roads[0];
        if (delivRd && !coastalSelectedRoadId) setCoastalSelectedRoadId(delivRd.id);
        if (typeof window !== 'undefined') {
          const qs = new URLSearchParams(window.location.search);
          if (qs.get('coastal') === '1' && !qs.get('e') && !qs.get('n')) {
            flyToCoordinates(363500, 6403800, 0.28);
          }
        }
      }
      if (!coastalSimA || computeScenarioHash(coastalSimA.params) !== computeScenarioHash(coastalParamsA)) {
        setCoastalComputing(true);
        try {
          const rA = await executeCoastalSimAsync(ds, coastalParamsA);
          if (!cancelled) setCoastalSimA(rA);
        } finally {
          if (!cancelled) setCoastalComputing(false);
        }
      }
      if (
        coastalCompareMode &&
        (!coastalSimB || computeScenarioHash(coastalSimB.params) !== computeScenarioHash(coastalParamsB))
      ) {
        setCoastalComputing(true);
        try {
          const rB = await executeCoastalSimAsync(ds, coastalParamsB);
          if (!cancelled) setCoastalSimB(rB);
        } finally {
          if (!cancelled) setCoastalComputing(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    coastalOpen,
    coastalDataset,
    coastalParamsA,
    coastalParamsB,
    coastalCompareMode,
    coastalSimA,
    coastalSimB,
    coastalSelectedRoadId,
    executeCoastalSimAsync,
  ]);

  // Animate storm timeline (PM-6h -> PM+6h) when Play is active
  useEffect(() => {
    if (!coastalOpen || !coastalPlayingStorm) return;
    const id = window.setInterval(() => {
      setCoastalFrameIdx((prev) => (prev >= 48 ? 0 : prev + 1));
    }, 320);
    return () => window.clearInterval(id);
  }, [coastalOpen, coastalPlayingStorm]);

  // Redraw synchronized coastal overlay whenever simulation state or frame changes
  useEffect(() => {
    renderFrame();
  }, [
    coastalOpen,
    coastalDataset,
    coastalSimA,
    coastalSimB,
    coastalCompareMode,
    coastalSplitRatio,
    coastalFrameIdx,
    coastalShowFlood,
    coastalShowFlowArrows,
    coastalShowShorelines,
    coastalShowUncertainty,
    coastalShowAssets,
    coastalReliabilityMode,
    coastalSelectedBldgId,
    coastalSelectedRoadId,
    coastalCrossPts,
    renderFrame,
  ]);

  // Terminate coastal worker on unmount
  useEffect(() => {
    return () => {
      coastalWorkerRef.current?.terminate();
      coastalWorkerRef.current = null;
    };
  }, []);

  // Interactive click hit-test on BD TOPO buildings, named roads, or 2-click cross-section!
  onCoastalCanvasClickRef.current = (sx: number, sy: number, vw: number, vh: number) => {
    const cs = coastalStateRef.current;
    if (!cs.open || !cs.dataset) return;
    const proj = buildCoastalAffineProjection(
      orientationRef.current,
      zoomRef.current,
      panRef.current.x,
      panRef.current.y,
      vw,
      vh,
    );
    const [wE, wN] = proj.toWorld(sx, sy);

    if (cs.drawingCross) {
      if (cs.crossPts.length === 0 || cs.crossPts.length >= 2) {
        setCoastalCrossPts([[Math.round(wE), Math.round(wN)]]);
      } else {
        setCoastalCrossPts([cs.crossPts[0], [Math.round(wE), Math.round(wN)]]);
        setCoastalDrawingCross(false);
      }
      return;
    }

    // 1. Check closest BD TOPO building within 26 m
    let bestBldgId: string | null = null;
    let bestBldgDist = 26;
    for (const b of cs.dataset.buildings) {
      const d = Math.hypot(b.e - wE, b.n - wN);
      if (d < bestBldgDist) {
        bestBldgDist = d;
        bestBldgId = b.id;
      }
    }
    if (bestBldgId) {
      setCoastalSelectedBldgId(bestBldgId);
      return;
    }

    // 2. Otherwise check closest named road vertex within 38 m
    let bestRoadId: string | null = null;
    let bestRoadDist = 38;
    for (const r of cs.dataset.roads) {
      for (const seg of r.segments) {
        for (let i = 0; i < seg.length; i += 3) {
          const d = Math.hypot(seg[i] - wE, seg[i + 1] - wN);
          if (d < bestRoadDist) {
            bestRoadDist = d;
            bestRoadId = r.id;
          }
        }
      }
    }
    if (bestRoadId) {
      setCoastalSelectedRoadId(bestRoadId);
    }
  };

  useEffect(() => {
    applyHourToGpu(playingSunRef.current ? hourRef.current : hour);
  }, [applyHourToGpu, hour]);

  const solarGeo = useMemo(
    () => lambert93ToWgs84(focusCoords.e, focusCoords.n),
    [focusCoords.e, focusCoords.n],
  );

  const solarReadout = useMemo(
    () => computeSunUniforms(solarDate, hour, solarGeo.latDeg, solarGeo.lonDeg, orientation, 256, 34),
    [solarDate, hour, solarGeo.latDeg, solarGeo.lonDeg, orientation],
  );

  const tideReadout = useMemo(
    () => computeArcachonTide(solarDate, hour, shomTides, focusCoords.e, focusCoords.n),
    [solarDate, hour, shomTides, focusCoords.e, focusCoords.n],
  );

  // Sync slider & readout DOM when NOT actively animating so React re-renders never fight the 60 FPS Play loop
  useEffect(() => {
    if (playingSun) return;
    if (hourInputRef.current) {
      hourInputRef.current.value = hour.toFixed(2);
    }
    if (hourLabelRef.current) {
      hourLabelRef.current.textContent = `${formatHourLabel(hour)} · ${Math.max(0, Math.round(solarReadout.elevationDeg))}°`;
    }
    if (tideLabelRef.current) {
      const arrow = tideReadout.trend === 'Montante' ? '↗' : tideReadout.trend === 'Descendante' ? '↘' : '·';
      tideLabelRef.current.textContent = `${tideReadout.heightM.toFixed(2)}m ${arrow}`;
    }
  }, [hour, playingSun, solarReadout.elevationDeg, tideReadout.heightM, tideReadout.trend]);

  // Real-time French clock ("Direct")
  useEffect(() => {
    if (!liveNowMode) return;
    const applyNow = () => {
      const fr = getFrenchNow();
      setSolarDate(fr.dateStr);
      setHour(fr.hour);
    };
    applyNow();
    const timer = window.setInterval(applyNow, 30_000);
    return () => window.clearInterval(timer);
  }, [liveNowMode]);

  // Silky 60 FPS continuous 24h multi-day sun & SHOM tide animation loop (advances seamlessly across midnight to the next day!)
  useEffect(() => {
    if (!playingSun) return;
    let raf = 0;
    let last = performance.now();
    let smoothDt = 1 / 60;

    let curH = Number.isFinite(hourRef.current) ? ((hourRef.current % 24) + 24) % 24 : 12.0;
    let curDate = solarDateRef.current || getFrenchNow().dateStr;
    hourRef.current = curH;
    solarDateRef.current = curDate;

    // 24 full hours in ~20 seconds (continuous day -> sunset -> night -> dawn -> next calendar day, zero jumps!)
    const HOURS_PER_SEC = 1.2;

    const tick = (now: number) => {
      const rawDt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      smoothDt = smoothDt * 0.72 + rawDt * 0.28;

      curH += smoothDt * HOURS_PER_SEC;
      if (curH >= 24.0) {
        const extraDays = Math.floor(curH / 24.0);
        curH -= extraDays * 24.0;
        curDate = addDaysToDateStr(curDate, extraDays);
        solarDateRef.current = curDate;
        if (dateInputRef.current) {
          dateInputRef.current.value = curDate;
        }
        setSolarDate(curDate);
      }
      hourRef.current = curH;
      oceanTimeRef.current += smoothDt * 1.65;
      advanceCloudDrift(smoothDt, 2.4);

      const readout = applyHourToGpuRef.current(curH, oceanTimeRef.current, curDate);

      // Direct DOM updates at 60 FPS so React never re-renders or stutters during playback
      if (hourInputRef.current) {
        hourInputRef.current.value = curH.toFixed(2);
      }
      if (hourLabelRef.current) {
        hourLabelRef.current.textContent = `${formatHourLabel(curH)} · ${Math.max(0, Math.round(readout.elevationDeg))}°`;
      }
      if (tideLabelRef.current) {
        tideLabelRef.current.textContent = `${readout.tideHeightM.toFixed(2)}m ${readout.tideTrend}`;
      }

      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      setHour(Number(hourRef.current.toFixed(2)));
      setSolarDate(solarDateRef.current);
    };
  }, [playingSun]);

  // Helper: fetch a pyramid tile (LOD 0 = 16 km, LOD 1 = 4 km, LOD 2 = 512 m HD) with deduplication, AbortController & IndexedDB + LRU cache
  const fetchPyramidTile = useCallback(
    async (
      spec: PyramidTileSpec,
      opts?: { forceRetry?: boolean; skipBathy?: boolean; orthoPx?: number },
    ): Promise<LoadedPyramidTile | null> => {
      const cached = rawTileCacheRef.current.get(spec.id);
      if (cached) {
        rawTileCacheRef.current.delete(spec.id);
        rawTileCacheRef.current.set(spec.id, cached);
        return cached;
      }
      const failedAt = failedTilesRef.current.get(spec.id);
      if (!opts?.forceRetry && failedAt !== undefined && Date.now() - failedAt < 1_200) return null;

      const existingPromise = inFlightTilesRef.current.get(spec.id);
      const existingCtrl = inFlightControllersRef.current.get(spec.id);
      // NEVER reuse an in-flight promise whose AbortController was already aborted by a prior pan/zoom!
      if (existingPromise && (!existingCtrl || !existingCtrl.signal.aborted)) {
        return existingPromise;
      }

      const controller = new AbortController();
      inFlightControllersRef.current.set(spec.id, controller);

      const job = (async (): Promise<LoadedPyramidTile | null> => {
        try {
          const sig = controller.signal;
          const dsmSize = spec.lod >= 2 ? 512 : spec.lod === 1 ? 384 : 256;
          // High-res IGN BD ORTHO on ALL zoom levels (or 1024px fast mode for 3D Libre progressive streaming)
          const orthoPx = opts?.orthoPx ?? (spec.lod === 0 ? 1536 : 2048);
          const bathySize = spec.lod === 0 ? 256 : 384;

          const [dsmBuf, vectors, orthoImg, bathyBuf] = await Promise.all([
            fetchTileDsmBuffer(spec.centerE, spec.centerN, spec.spanM, dsmSize, sig),
            spec.lod >= 2
              ? fetchTileVectorsJson(spec.centerE, spec.centerN, spec.spanM, sig).catch((err) => {
                  if (sig.aborted) throw err;
                  return EMPTY_VECTOR_PACK;
                })
              : fetchTileRegionalAtlas(spec.centerE, spec.centerN, spec.spanM, sig)
                  .then((atlas) => ({
                    ...EMPTY_VECTOR_PACK,
                    waterPolygons: atlas.waterPolygons,
                    landCoverPolygons: atlas.landCoverPolygons,
                    regionalRoads: atlas.regionalRoads,
                  }))
                  .catch((err) => {
                    if (sig.aborted) throw err;
                    return EMPTY_VECTOR_PACK;
                  }),
            loadTileOrthoImage(spec.centerE, spec.centerN, spec.spanM, orthoPx, sig),
            opts?.skipBathy
              ? Promise.resolve(null)
              : fetchTileBathyBuffer(spec.centerE, spec.centerN, spec.spanM, bathySize, sig),
          ]);

        if (sig.aborted) return null;

        const dsm = decodeIgnDsmPack(dsmBuf);
        dsm.centerE = spec.centerE;
        dsm.centerN = spec.centerN;
        let bathy: DecodedBathyPack | null = null;
        if (bathyBuf && bathyBuf.byteLength > 16) {
          try {
            bathy = decodeShomBathyPack(bathyBuf);
          } catch {
            bathy = null;
          }
        }
        // Guarantee 100% water-level continuity across LOD boundaries: if a child tile transiently missed SHOM bathy,
        // bilinearly crop exact real SHOM bathymetry from its already-loaded parent LOD 1 (4 km) or LOD 0 (16 km) tile!
        if ((!bathy || !bathy.hasBathy) && spec.lod > 0) {
          const half = spec.spanM * 0.5;
          for (const parentLod of spec.lod >= 2 ? ([1, 0] as const) : ([0] as const)) {
            let parentTile: LoadedPyramidTile | null = null;
            for (const cand of rawTileCacheRef.current.values()) {
              if (cand.spec.lod !== parentLod || !cand.bathy || !cand.bathy.hasBathy) continue;
              const pHalf = cand.spec.spanM * 0.5;
              if (
                spec.centerE >= cand.spec.centerE - pHalf &&
                spec.centerE <= cand.spec.centerE + pHalf &&
                spec.centerN >= cand.spec.centerN - pHalf &&
                spec.centerN <= cand.spec.centerN + pHalf
              ) {
                parentTile = cand;
                break;
              }
            }
            if (parentTile && parentTile.bathy) {
              const pb = parentTile.bathy;
              const pSpan = parentTile.spec.spanM;
              const pHalf = pSpan * 0.5;
              const outSz = 256;
              const outZ = new Float32Array(outSz * outSz);
              for (let y = 0; y < outSz; y++) {
                const worldN = spec.centerN + half - ((y + 0.5) / outSz) * spec.spanM;
                const vNorm = Math.max(0, Math.min(1, (parentTile.spec.centerN + pHalf - worldN) / pSpan));
                const fy = vNorm * (pb.size - 1);
                const y0 = Math.floor(fy);
                const y1 = Math.min(pb.size - 1, y0 + 1);
                const ty = fy - y0;
                const row = y * outSz;
                for (let x = 0; x < outSz; x++) {
                  const worldE = spec.centerE - half + ((x + 0.5) / outSz) * spec.spanM;
                  const uNorm = Math.max(0, Math.min(1, (worldE - (parentTile.spec.centerE - pHalf)) / pSpan));
                  const fx = uNorm * (pb.size - 1);
                  const x0 = Math.floor(fx);
                  const x1 = Math.min(pb.size - 1, x0 + 1);
                  const tx = fx - x0;
                  const z00 = pb.zZh[y0 * pb.size + x0];
                  const z10 = pb.zZh[y0 * pb.size + x1];
                  const z01 = pb.zZh[y1 * pb.size + x0];
                  const z11 = pb.zZh[y1 * pb.size + x1];
                  outZ[row + x] = (z00 * (1 - tx) + z10 * tx) * (1 - ty) + (z01 * (1 - tx) + z11 * tx) * ty;
                }
              }
              bathy = { size: outSz, minZ: pb.minZ, maxZ: pb.maxZ, hasBathy: true, zZh: outZ };
              break;
            }
          }
        }
        const loaded: LoadedPyramidTile = { spec, dsm, vectors, orthoImg, bathy };
        if (rawTileCacheRef.current.size >= 520) {
          // Prefer evicting oldest LOD 2 before LOD 1, never evicting LOD 0 overview tiles
          let evicted = false;
          for (const [k, v] of rawTileCacheRef.current) {
            if (v.spec.lod >= 2) {
              rawTileCacheRef.current.delete(k);
              evicted = true;
              break;
            }
          }
          if (!evicted) {
            for (const [k, v] of rawTileCacheRef.current) {
              if (v.spec.lod > 0) {
                rawTileCacheRef.current.delete(k);
                break;
              }
            }
          }
        }
        rawTileCacheRef.current.set(spec.id, loaded);
        return loaded;
      } catch (err) {
        // Do not penalize aborted off-screen fetches in failedTilesRef so returning to them works immediately
        if (!(err instanceof DOMException && err.name === 'AbortError') && !controller.signal.aborted) {
          failedTilesRef.current.set(spec.id, Date.now());
        }
        return null;
        } finally {
          if (inFlightControllersRef.current.get(spec.id) === controller) {
            inFlightTilesRef.current.delete(spec.id);
            inFlightControllersRef.current.delete(spec.id);
          }
        }
      })();

      inFlightTilesRef.current.set(spec.id, job);
      return job;
    },
    [],
  );

  const storeSynthBitmapsInRam = useCallback((synthKey: string, bitmaps: MultipassOrientationBitmaps) => {
    // Generous RAM LRU across all 5 orientations (SE/NE/SO/NO/PLAN) so angle switching & panning stay instant
    const MAX_SYNTH_CACHE = 600;
    if (synthTileCacheRef.current.size >= MAX_SYNTH_CACHE) {
      const activeBitmaps = new Set<MultipassBitmapSource>();
      for (const entry of tileEntriesRef.current) {
        for (const tex of entry.textures) {
          if (tex.image) activeBitmaps.add(tex.image as MultipassBitmapSource);
        }
      }
      for (const [k, oldBm] of synthTileCacheRef.current) {
        if (synthTileCacheRef.current.size < MAX_SYNTH_CACHE) break;
        if (
          activeBitmaps.has(oldBm.albedo) ||
          activeBitmaps.has(oldBm.normal) ||
          activeBitmaps.has(oldBm.heightAo)
        ) {
          continue;
        }
        synthTileCacheRef.current.delete(k);
        closeMultipassBitmaps(oldBm);
      }
    }
    synthTileCacheRef.current.set(synthKey, bitmaps);
  }, []);

  /**
   * Instant cache & CDN fast-path (RAM LRU -> local SSD IndexedDB -> pre-baked Bunny CDN WebP/PNG)
   * that bypasses BOTH raw IGN/DSM downloads AND CPU Canvas2D rasterization!
   */
  const tryLoadCachedSynthBitmaps = useCallback(
    async (
      spec: PyramidTileSpec,
      orient: MapOrientation,
      px: number,
      signal?: AbortSignal,
      skipAlbedo = false,
    ): Promise<MultipassOrientationBitmaps | null> => {
      const fullSynthKey = `${spec.id}|${orient}|${px}`;
      const ramHit = synthTileCacheRef.current.get(fullSynthKey);
      if (ramHit) {
        synthTileCacheRef.current.delete(fullSynthKey);
        synthTileCacheRef.current.set(fullSynthKey, ramHit);
        return ramHit;
      }
      if (skipAlbedo) {
        const mwSynthKey = `${fullSynthKey}|mw`;
        const mwRamHit = synthTileCacheRef.current.get(mwSynthKey);
        if (mwRamHit) {
          synthTileCacheRef.current.delete(mwSynthKey);
          synthTileCacheRef.current.set(mwSynthKey, mwRamHit);
          return mwRamHit;
        }
      }
      if (typeof createImageBitmap !== 'function') return null;

      const idbKey = makeSynthIdbKey(spec.id, orient, px);
      const nhIdbKey = `synth_nh_${idbKey}`;
      let albedoBlob: Blob | null = null;
      let normalBlob: Blob | null = null;
      let heightAoBlob: Blob | null = null;
      let fromCdn = false;

      if (skipAlbedo) {
        const nhHit = await idbGetTile<{ normal: Blob; heightAo: Blob }>(nhIdbKey);
        if (nhHit && nhHit.normal instanceof Blob && nhHit.heightAo instanceof Blob) {
          normalBlob = nhHit.normal;
          heightAoBlob = nhHit.heightAo;
        }
      }
      if (!normalBlob || !heightAoBlob) {
        const fullHit = await idbGetSynthTile(idbKey);
        if (fullHit) {
          albedoBlob = fullHit.albedo;
          normalBlob = fullHit.normal;
          heightAoBlob = fullHit.heightAo;
        }
      }

      if (!normalBlob || !heightAoBlob || (!skipAlbedo && !albedoBlob)) {
        if (signal?.aborted) return null;
        try {
          const cdnBlobs = await fetchPrebakedSynthTile(spec, orient, px, signal, skipAlbedo);
          if (!cdnBlobs) return null;
          albedoBlob = cdnBlobs.albedo;
          normalBlob = cdnBlobs.normal;
          heightAoBlob = cdnBlobs.heightAo;
          fromCdn = true;
        } catch {
          return null;
        }
      }
      if (!normalBlob || !heightAoBlob || (!skipAlbedo && !albedoBlob)) return null;

      try {
        const [albedo, normal, heightAo] = await Promise.all([
          skipAlbedo || !albedoBlob
            ? Promise.resolve(getDummyAlbedoPlaceholder())
            : createImageBitmap(albedoBlob, { imageOrientation: 'flipY', premultiplyAlpha: 'none' }),
          createImageBitmap(normalBlob, { imageOrientation: 'flipY', premultiplyAlpha: 'none' }),
          createImageBitmap(heightAoBlob, { imageOrientation: 'flipY', premultiplyAlpha: 'none' }),
        ]);
        const bitmaps: MultipassOrientationBitmaps = { albedo, normal, heightAo };
        storeSynthBitmapsInRam(skipAlbedo && !albedoBlob ? `${fullSynthKey}|mw` : fullSynthKey, bitmaps);
        if (fromCdn) {
          if (albedoBlob) {
            void idbPutSynthTile(idbKey, { albedo: albedoBlob, normal: normalBlob, heightAo: heightAoBlob });
          } else {
            void idbPutTile(nhIdbKey, { normal: normalBlob, heightAo: heightAoBlob });
          }
        }
        return bitmaps;
      } catch {
        return null;
      }
    },
    [storeSynthBitmapsInRam],
  );

  const getOrSynthPyramidTile = useCallback(
    async (
      lt: LoadedPyramidTile,
      orient: MapOrientation,
      pxOverride?: number,
      signal?: AbortSignal,
      priority = 50,
    ): Promise<MultipassOrientationBitmaps> => {
      const px = pxOverride ?? getCanvasPxForLod(lt.spec.lod, zoomRef.current);
      const seamlessPadM = 1.8 * lt.spec.tileScale;
      const synthKey = `${lt.spec.id}|${orient}|${px}`;
      const cached = synthTileCacheRef.current.get(synthKey);
      if (cached) {
        synthTileCacheRef.current.delete(synthKey);
        synthTileCacheRef.current.set(synthKey, cached);
        return cached;
      }
      const existing = inFlightSynthRef.current.get(synthKey);
      // Never hand back a synthesis job whose AbortSignal was already aborted by a superseded pan/zoom!
      if (existing && !existing.signal?.aborted) return existing.promise;

      if (!synthPoolRef.current) {
        synthPoolRef.current = new TileSynthWorkerPool();
      }
      const pool = synthPoolRef.current;

      const job = (async (): Promise<MultipassOrientationBitmaps> => {
        // Check RAM / SSD IndexedDB / Pre-baked Bunny CDN cache BEFORE launching CPU synthesis!
        const idbHit = await tryLoadCachedSynthBitmaps(lt.spec, orient, px, signal);
        if (idbHit) return idbHit;
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

        const bitmaps = await pool.synthesize({
          tileId: lt.spec.id,
          synthCacheKey: px <= 2048 ? makeSynthIdbKey(lt.spec.id, orient, px) : undefined,
          dsm: lt.dsm,
          vectors: lt.vectors,
          orthoImg: lt.orthoImg,
          bathy: lt.bathy,
          orientation: orient,
          reliefScale: 1.35,
          canvasSize: px,
          globalMinMnt: GLOBAL_MIN_MNT,
          globalMaxElevSpan: GLOBAL_MAX_ELEV_SPAN,
          seamlessPadM,
          priority,
          signal,
        });
        storeSynthBitmapsInRam(synthKey, bitmaps);
        return bitmaps;
      })().finally(() => {
        if (inFlightSynthRef.current.get(synthKey)?.promise === job) {
          inFlightSynthRef.current.delete(synthKey);
        }
      });

      inFlightSynthRef.current.set(synthKey, { promise: job, signal });
      return job;
    },
    [storeSynthBitmapsInRam, tryLoadCachedSynthBitmaps],
  );

  // Compute exact visible Lambert-93 bounding box & center from current viewport pan/zoom/orientation
  const computeVisibleBounds = useCallback(() => {
    const container = mountRef.current;
    const w = container?.clientWidth || window.innerWidth;
    const h = container?.clientHeight || window.innerHeight;
    const aspect = w / Math.max(1, h);
    const halfX = aspect >= 1 ? 0.5 * aspect : 0.5;
    const halfY = aspect >= 1 ? 0.5 : 0.5 / Math.max(0.2, aspect);
    const z = Math.max(MIN_ZOOM, zoomRef.current);
    const orient = orientationRef.current;
    const px = panRef.current.x;
    const py = panRef.current.y;

    const corners = [
      panUvToWorldOffset(px - halfX / z, py - halfY / z, orient),
      panUvToWorldOffset(px + halfX / z, py - halfY / z, orient),
      panUvToWorldOffset(px - halfX / z, py + halfY / z, orient),
      panUvToWorldOffset(px + halfX / z, py + halfY / z, orient),
    ];
    let eMin = Infinity;
    let eMax = -Infinity;
    let nMin = Infinity;
    let nMax = -Infinity;
    for (const c of corners) {
      const e = GIRONDE_BOUNDS.originE + c.wx;
      const n = GIRONDE_BOUNDS.originN - c.wz;
      if (e < eMin) eMin = e;
      if (e > eMax) eMax = e;
      if (n < nMin) nMin = n;
      if (n > nMax) nMax = n;
    }
    const center = panUvToWorldOffset(px, py, orient);
    const focusE = Math.max(GIRONDE_BOUNDS.eMin, Math.min(GIRONDE_BOUNDS.eMax, GIRONDE_BOUNDS.originE + center.wx));
    const focusN = Math.max(GIRONDE_BOUNDS.nMin, Math.min(GIRONDE_BOUNDS.nMax, GIRONDE_BOUNDS.originN - center.wz));
    return { eMin, eMax, nMin, nMax, focusE, focusN };
  }, []);

  // Multi-scale viewport streaming scheduler (LOD 0: 16 km overview -> LOD 1: 4 km regional -> LOD 2: 512 m HD)
  const runViewportStreaming = useCallback(async () => {
    if (isFree3DRef.current) return;
    const seq = ++streamSeqRef.current;
    // Cancel any queued worker jobs from previous pan/zoom or background prewarm immediately!
    streamAbortRef.current?.abort();
    isoPrewarmAbortRef.current?.abort();
    const streamAbort = new AbortController();
    streamAbortRef.current = streamAbort;
    const orient = orientationRef.current;
    const z = zoomRef.current;

    // On cold boot (no cached localStorage manifest yet), wait briefly (<= 280 ms) for manifest
    // at ALL zoom levels (including LOD 0 max zoom-out!) so Miniworld tiles & overlays appear immediately!
    if (miniworldManifestRef.current.size === 0) {
      const loaded = await Promise.race([
        getInitialMiniworldManifest().catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 280)),
      ]);
      if (seq !== streamSeqRef.current || orientationRef.current !== orient) return;
      if (loaded && loaded.byOrient.size > 0) {
        miniworldManifestRef.current = loaded.byOrient;
        miniworldSimplifiedManifestRef.current = loaded.simplifiedByOrient;
        miniworldMediumManifestRef.current = loaded.mediumByOrient;
        miniworldLargeManifestRef.current = loaded.largeByOrient;
        miniworldRevisionsRef.current = loaded.revisionsByOrient;
        miniworldRevisionRef.current = loaded.revision;
      }
    }

    const vis = computeVisibleBounds();

    setFocusCoords((prev) =>
      Math.hypot(prev.e - vis.focusE, prev.n - vis.focusN) > 400
        ? { e: Math.round(vis.focusE), n: Math.round(vis.focusN) }
        : prev,
    );

    const container = mountRef.current;
    const vw = container?.clientWidth || window.innerWidth;
    const vh = container?.clientHeight || window.innerHeight;
    const aspect = vw / Math.max(1, vh);
    const halfVisX = (aspect >= 1 ? 0.5 * aspect : 0.5) / Math.max(MIN_ZOOM, z);
    const halfVisY = (aspect >= 1 ? 0.5 : 0.5 / Math.max(0.2, aspect)) / Math.max(MIN_ZOOM, z);
    const panX = panRef.current.x;
    const panY = panRef.current.y;
    const isPlanOrient = orient === 'PLAN';

    // Exact screen-space frustum check matching true isometric diamond half-extents (0.475 x 0.274 + tiny margin)
    // Prevents loading 2x off-screen tiles while keeping 100% airtight coverage across all corners!
    const screenMetrics = (t: PyramidTileSpec) => {
      const off = computeTileUvOffset(t.centerE, t.centerN, orient);
      const du = Math.abs(off.u - panX);
      const dv = Math.abs(off.v - panY);
      const halfU = t.tileScale * 0.49;
      const halfV = t.tileScale * (isPlanOrient ? 0.49 : 0.295);
      const onScreen = du <= halfVisX + halfU && dv <= halfVisY + halfV;
      const inPrefetchRing = !onScreen && du <= halfVisX + halfU * 1.9 && dv <= halfVisY + halfV * 1.9;
      const screenDist = Math.hypot(du / Math.max(0.05, halfVisX), dv / Math.max(0.05, halfVisY));
      return { onScreen, inPrefetchRing, screenDist };
    };

    const byScreenDist = (a: PyramidTileSpec, b: PyramidTileSpec) =>
      screenMetrics(a).screenDist - screenMetrics(b).screenDist;

    // 1. Desired LOD 0 (all overview tiles covering the territory, visible ones prioritized first)
    const desiredLod0 = enumerateLodTilesInBounds(
      0,
      GIRONDE_BOUNDS.eMin,
      GIRONDE_BOUNDS.eMax - 1,
      GIRONDE_BOUNDS.nMin,
      GIRONDE_BOUNDS.nMax - 1,
    ).sort(byScreenDist);
    const visLod0 = desiredLod0.filter((t) => screenMetrics(t).onScreen);
    const bgLod0 = desiredLod0.filter((t) => !screenMetrics(t).onScreen);

    // 2. Desired LOD 1 (4096 m regional tiles — EVERY single tile intersecting the screen is included, ZERO truncation!)
    const wantLod1 = z >= LOD1_ENTER_ZOOM;
    const allCandLod1 = wantLod1
      ? enumerateLodTilesInBounds(
          1,
          vis.eMin - REGIONAL_SPAN_M * 0.8,
          vis.eMax + REGIONAL_SPAN_M * 0.8,
          vis.nMin - REGIONAL_SPAN_M * 0.8,
          vis.nMax + REGIONAL_SPAN_M * 0.8,
        ).sort(byScreenDist)
      : [];
    const visLod1 = allCandLod1.filter((t) => screenMetrics(t).onScreen);
    const ringLod1 = allCandLod1.filter((t) => screenMetrics(t).inPrefetchRing).slice(0, 6);
    const desiredLod1 = [...visLod1, ...ringLod1];

    // 3 & 4. Production LOD 3 (256 m · 9 cm/px) enabled by default down to wide neighborhood zoom (z >= 0.56),
    // with seamless mipmap-composed LOD 2 (512 m) & LOD 1 (2048 m) Miniworld pyramid below (opt-out LOD 3 via ?lod3=0)
    const wantLod2 = z >= LOD2_ENTER_ZOOM;
    const availMiniworld = miniworldManifestRef.current.get(orient);
    const hasMiniworldKey = (t: PyramidTileSpec) =>
      Boolean(availMiniworld?.has(makeMiniworldTileKey(t.ix, t.iy, t.lod)));
    const makeOverlaySpec = (t: PyramidTileSpec): PyramidTileSpec => ({
      ...t,
      id: `MW${t.lod}_${t.id}`,
    });
    const visMwLod0 = visLod0.filter((t) => Boolean(availMiniworld?.has(makeMiniworldTileKey(t.ix, t.iy, 0)))).map(makeOverlaySpec);
    const bgMwLod0 = bgLod0.filter((t) => Boolean(availMiniworld?.has(makeMiniworldTileKey(t.ix, t.iy, 0)))).map(makeOverlaySpec);
    const visMwLod1 = visLod1.filter((t) => Boolean(availMiniworld?.has(makeMiniworldTileKey(t.ix, t.iy, 1)))).map(makeOverlaySpec);
    const enableLod3Overlay =
      typeof window === 'undefined' || new URLSearchParams(window.location.search).get('lod3') !== '0';
    const wantLod3 = enableLod3Overlay && z >= LOD3_ENTER_ZOOM && Boolean(availMiniworld && availMiniworld.size > 0);
    const isLod2CoveredByLod3 = (ix2: number, iy2: number): boolean => {
      if (!wantLod3 || !availMiniworld) return false;
      return (
        availMiniworld.has(makeMiniworldTileKey(ix2 * 2, iy2 * 2, 3)) &&
        availMiniworld.has(makeMiniworldTileKey(ix2 * 2 + 1, iy2 * 2, 3)) &&
        availMiniworld.has(makeMiniworldTileKey(ix2 * 2, iy2 * 2 + 1, 3)) &&
        availMiniworld.has(makeMiniworldTileKey(ix2 * 2 + 1, iy2 * 2 + 1, 3))
      );
    };

    const allCandLod3 = wantLod3
      ? enumerateLodTilesInBounds(
          3,
          vis.eMin - ULTRA_HD_SPAN_M * 0.9,
          vis.eMax + ULTRA_HD_SPAN_M * 0.9,
          vis.nMin - ULTRA_HD_SPAN_M * 0.9,
          vis.nMax + ULTRA_HD_SPAN_M * 0.9,
        )
          .filter((t) => Boolean(availMiniworld?.has(makeMiniworldTileKey(t.ix, t.iy, 3))))
          .sort(byScreenDist)
      : [];
    const visLod3 = allCandLod3.filter((t) => screenMetrics(t).onScreen);
    const ringLod3 = allCandLod3.filter((t) => screenMetrics(t).inPrefetchRing).slice(0, 4);
    const desiredLod3 = [...visLod3, ...ringLod3];

    const allCandLod2 = wantLod2
      ? enumerateLodTilesInBounds(
          2,
          vis.eMin - CANONICAL_HD_SPAN_M * 0.9,
          vis.eMax + CANONICAL_HD_SPAN_M * 0.9,
          vis.nMin - CANONICAL_HD_SPAN_M * 0.9,
          vis.nMax + CANONICAL_HD_SPAN_M * 0.9,
        ).sort((a, b) => {
          // At city-wide zoom, prioritize Miniworld-baked Bordeaux tiles first so the city snaps in immediately!
          if (z < LOD2_FULL_SYNTH_ZOOM) {
            const am = hasMiniworldKey(a) ? 0 : 1;
            const bm = hasMiniworldKey(b) ? 0 : 1;
            if (am !== bm) return am - bm;
          }
          return byScreenDist(a, b);
        })
      : [];
    const visLod2 = allCandLod2.filter((t) => screenMetrics(t).onScreen);
    const ringLod2 =
      z >= LOD2_FULL_SYNTH_ZOOM
        ? allCandLod2.filter((t) => screenMetrics(t).inPrefetchRing).slice(0, 6)
        : [];
    const desiredLod2 = [...visLod2, ...ringLod2];
    // Skip downloading brand-new LOD 2 tiles when all 4 of their LOD 3 children are already available at this zoom!
    const visLod2ToLoad = wantLod3 ? visLod2.filter((t) => !isLod2CoveredByLod3(t.ix, t.iy)) : visLod2;
    const ringLod2ToLoad = wantLod3 ? ringLod2.filter((t) => !isLod2CoveredByLod3(t.ix, t.iy)) : ringLod2;

    // Abort stale in-flight HTTP downloads that have scrolled completely outside the current desired LOD sets!
    const allDesiredIds = new Set<string>([
      ...desiredLod0.map((t) => t.id),
      ...visMwLod0.map((t) => t.id),
      ...bgMwLod0.map((t) => t.id),
      ...desiredLod1.map((t) => t.id),
      ...visMwLod1.map((t) => t.id),
      ...desiredLod2.map((t) => t.id),
      ...desiredLod3.map((t) => t.id),
    ]);
    for (const [inFlightId, ctrl] of inFlightControllersRef.current) {
      if (!allDesiredIds.has(inFlightId)) {
        ctrl.abort();
      }
    }

    // Helper: check if a child tile's footprint is already covered on GPU by a coarser parent LOD tile (zero-hole zoom transitions!)
    const isCoveredByParentLod = (
      centerE: number,
      centerN: number,
      parentLods: readonly PyramidLodLevel[],
      requireMiniworldOverlay = false,
    ) =>
      tileEntriesRef.current.some((p) => {
        if (!parentLods.includes(p.lod)) return false;
        if (requireMiniworldOverlay && !p.isMiniworldOverlay) return false;
        const pSpan = p.lod === 0 ? OVERVIEW_SPAN_M : p.lod === 1 ? REGIONAL_SPAN_M : CANONICAL_HD_SPAN_M;
        const pHalf = pSpan * 0.52;
        return Math.abs(centerE - p.centerE) <= pHalf && Math.abs(centerN - p.centerN) <= pHalf;
      });

    // Evict off-screen / out-of-range LOD 1, LOD 2 & LOD 3 GPU entries (NEVER leave a blank hole while zooming out!)
    const keepLod1Ids = new Set([...desiredLod1.map((t) => t.id), ...visMwLod1.map((t) => t.id)]);
    const keepLod2Ids = new Set(desiredLod2.map((t) => t.id));
    const keepLod3Ids = new Set(desiredLod3.map((t) => t.id));
    const visHalfSpan = Math.max(vis.eMax - vis.eMin, vis.nMax - vis.nMin) * 0.5;
    const evictStaleChildren = () => {
      let evicted = false;
      const curZoom = zoomRef.current;
      for (const e of [...tileEntriesRef.current]) {
        if (e.lod === 1) {
          const dist = Math.hypot(e.centerE - vis.focusE, e.centerN - vis.focusN);
          const farOffScreen = !keepLod1Ids.has(e.tileId) && dist > visHalfSpan * 1.9 + REGIONAL_SPAN_M;
          const parentLod0NeedsMw = e.isMiniworldOverlay && Boolean(availMiniworld?.has(makeMiniworldTileKey(Math.floor(e.ix / 4), Math.floor(e.iy / 4), 0)));
          const safeZoomOut =
            curZoom < LOD1_EXIT_ZOOM &&
            isCoveredByParentLod(e.centerE, e.centerN, [0], parentLod0NeedsMw);
          if (farOffScreen || safeZoomOut) {
            removeTileEntryById(e.tileId);
            evicted = true;
          }
        } else if (e.lod === 2) {
          const dist = Math.hypot(e.centerE - vis.focusE, e.centerN - vis.focusN);
          const farOffScreen = !keepLod2Ids.has(e.tileId) && dist > visHalfSpan * 1.8 + CANONICAL_HD_SPAN_M * 2;
          const safeZoomOut = curZoom < LOD2_EXIT_ZOOM && isCoveredByParentLod(e.centerE, e.centerN, [1, 0]);
          if (farOffScreen || safeZoomOut) {
            removeTileEntryById(e.tileId);
            evicted = true;
          }
        } else if (e.lod === 3) {
          const dist = Math.hypot(e.centerE - vis.focusE, e.centerN - vis.focusN);
          const farOffScreen = !keepLod3Ids.has(e.tileId) && dist > visHalfSpan * 1.6 + ULTRA_HD_SPAN_M * 2;
          const safeZoomOut = curZoom < LOD3_EXIT_ZOOM && isCoveredByParentLod(e.centerE, e.centerN, [2, 1, 0]);
          if (farOffScreen || safeZoomOut) {
            removeTileEntryById(e.tileId);
            evicted = true;
          }
        }
      }
      if (evicted) {
        sortAndAssignRenderOrders();
        renderFrame();
      }
    };
    evictStaleChildren();

    const loadedGpuIds = new Set(tileEntriesRef.current.map((e) => e.tileId));
    const notLoaded = (arr: PyramidTileSpec[]) => arr.filter((t) => !loadedGpuIds.has(t.id));

    // Persist current viewport coordinates/zoom/orientation to URL so refresh never resets framing
    syncViewToUrlRef.current(vis.focusE, vis.focusN);

    // Strict two-wave viewport-only queue (ZERO off-screen 4K ring bloat, ZERO 30x LOD0 downloads when zoomed in!):
    // - WAVE 1 = strictly visible active-LOD tiles (center-out)
    // - WAVE 2 = minimal coarse fallback underneath viewport (only visLod1 at high zoom, bgLod0 ONLY in overview!)
    type QueueItem = { spec: PyramidTileSpec; priority: number; isVisible: boolean };
    const wave1Items: QueueItem[] = [];
    const wave2Items: QueueItem[] = [];
    const pushTo = (dest: QueueItem[], specs: PyramidTileSpec[], basePriority: number, isVisible: boolean) => {
      for (let i = 0; i < specs.length; i++) {
        dest.push({ spec: specs[i], priority: basePriority + i, isVisible });
      }
    };
    if (wantLod3 && visLod3.length > 0) {
      pushTo(wave1Items, notLoaded(visLod3), 0, true);
      pushTo(wave1Items, notLoaded(visLod2ToLoad), 20, true);
      pushTo(wave2Items, notLoaded(visLod1), 70, true);
      pushTo(wave2Items, notLoaded(visMwLod1), 85, true);
    } else if (wantLod2) {
      pushTo(wave1Items, notLoaded(visLod2), 0, true);
      pushTo(wave2Items, notLoaded(visLod1), 24, true);
      pushTo(wave2Items, notLoaded(visMwLod1), 36, true);
    } else if (wantLod1) {
      pushTo(wave1Items, notLoaded(visMwLod1), 0, true);
      pushTo(wave1Items, notLoaded(visLod1), 10, true);
      pushTo(wave2Items, notLoaded(visLod0), 25, true);
      pushTo(wave2Items, notLoaded(visMwLod0), 40, true);
    } else {
      pushTo(wave1Items, notLoaded(visLod0), 0, true);
      pushTo(wave1Items, notLoaded(visMwLod0), 12, true);
      pushTo(wave2Items, notLoaded(bgLod0), 160, false);
      pushTo(wave2Items, notLoaded(bgMwLod0), 175, false);
    }

    // Immediately upgrade already-loaded VISIBLE Miniworld tiles & MW0/MW1 overlays strictly to their screen-pixel optimal tier!
    const visMwLod0IdSet = new Set(visMwLod0.map((t) => t.id));
    const visMwLod1IdSet = new Set(visMwLod1.map((t) => t.id));
    const visLod2IdSet = new Set(visLod2.map((t) => t.id));
    const visLod3IdSet = new Set(visLod3.map((t) => t.id));
    for (const entry of tileEntriesRef.current) {
      if (entry.lod === 3 && wantLod3 && visLod3IdSet.has(entry.tileId)) {
        hydrateMiniworldAlbedoForEntry(entry, orient, undefined, streamAbort.signal);
      } else if (entry.lod === 2 && wantLod2 && visLod2IdSet.has(entry.tileId)) {
        if (isLod2CoveredByLod3(entry.ix, entry.iy)) continue;
        hydrateMiniworldAlbedoForEntry(entry, orient, undefined, streamAbort.signal);
      } else if (entry.lod === 1 && entry.isMiniworldOverlay && wantLod1 && !wantLod2 && visMwLod1IdSet.has(entry.tileId)) {
        hydrateMiniworldAlbedoForEntry(entry, orient, undefined, streamAbort.signal);
      } else if (entry.lod === 0 && entry.isMiniworldOverlay && !wantLod1 && visMwLod0IdSet.has(entry.tileId)) {
        hydrateMiniworldAlbedoForEntry(entry, orient, undefined, streamAbort.signal);
      }
    }

    if (wave1Items.length === 0 && wave2Items.length === 0) {
      setInitialLoading(false);
      return;
    }

    const visActiveIds = new Set(
      (wantLod3 && visLod3.length > 0 ? [...visLod3, ...visLod2ToLoad] : wantLod2 ? visLod2 : wantLod1 ? visLod1 : visLod0).map(
        (t) => t.id,
      ),
    );
    let anyVisibleFailed = false;

    // LANE 1 — ZERO-GBUFFER DIRECT MINIWORLD + FAST SYNTH CACHE LANE (strict Wave 1 -> Wave 2):
    // Miniworld tiles mount DIRECTLY from their screen-optimal WebP tier (sm 512 / md 1024 / lg 2048 / hd 4096)
    // with ZERO hao.png / nrm.webp downloads and ZERO fallback 502s!
    const slowQueue: QueueItem[] = [];
    const runFastWave = async (items: QueueItem[], concurrency: number) => {
      if (items.length === 0 || seq !== streamSeqRef.current) return;
      let idxCursor = 0;
      const worker = async () => {
        while (seq === streamSeqRef.current) {
          const idx = idxCursor++;
          if (idx >= items.length) break;
          const item = items[idx];
          const { spec } = item;
          const px0 = getCanvasPxForLod(spec.lod, zoomRef.current);

          const isOverlaySpec = spec.id.startsWith('MW0_') || spec.id.startsWith('MW1_');
          const isMiniworldTile =
            isOverlaySpec || ((spec.lod === 3 || spec.lod === 2) && hasMiniworldKey(spec));

          if (isMiniworldTile) {
            const tileKey = makeMiniworldTileKey(spec.ix, spec.iy, spec.lod);
            const targetTier = getOptimalTierForTile(spec.tileScale, orient, tileKey);
            const tierAvail = getMiniworldTierAvail(orient, tileKey);
            const tileRev = getMiniworldTileRevision(orient, tileKey);
            const revTag = tileRev ?? 'v1';

            // 1. Check RAM caches (highest available >= targetTier, or instant lower tier) + lightweight hao-only mask
            let directBmp: ImageBitmap | HTMLImageElement | null = null;
            let directTier: MiniworldTextureTier | undefined;
            for (const t of ['hd', 'lg', 'md', 'sm'] as const) {
              const hit = miniworldTierCachesRef.current[t].get(`${orient}|${t}|${tileKey}|${revTag}`);
              if (hit && isUsableBitmap(hit)) {
                directBmp = hit;
                directTier = t;
                break;
              } else if (hit) {
                miniworldTierCachesRef.current[t].delete(`${orient}|${t}|${tileKey}|${revTag}`);
              }
            }

            const haoCacheKey = `${spec.id}|${orient}|${px0}`;
            const loadHaoOnly = async (): Promise<ImageBitmap | null> => {
              const ramHao = miniworldHaoCacheRef.current.get(haoCacheKey);
              if (ramHao && isUsableBitmap(ramHao)) return ramHao;
              if (ramHao) miniworldHaoCacheRef.current.delete(haoCacheKey);
              let inflight = miniworldHaoInFlightRef.current.get(haoCacheKey);
              if (!inflight) {
                inflight = fetchPrebakedHeightAoBlob(spec, orient, px0, streamAbort.signal)
                  .then(async (blob) => {
                    if (!blob || typeof createImageBitmap !== 'function') return null;
                    const bmp = await createImageBitmap(blob, {
                      imageOrientation: 'flipY',
                      premultiplyAlpha: 'none',
                    });
                    if (miniworldHaoCacheRef.current.size >= 160) {
                      const activeImgs = new Set<unknown>();
                      for (const te of tileEntriesRef.current) {
                        for (const tex of te.textures) {
                          if (tex.image) activeImgs.add(tex.image);
                        }
                      }
                      for (const pm of pendingMountsRef.current.values()) {
                        if (pm.heightAoBitmap) activeImgs.add(pm.heightAoBitmap);
                        if (pm.bitmaps) activeImgs.add(pm.bitmaps.heightAo);
                      }
                      for (const [k, oldBmp] of miniworldHaoCacheRef.current) {
                        if (miniworldHaoCacheRef.current.size < 140) break;
                        if (activeImgs.has(oldBmp)) continue;
                        miniworldHaoCacheRef.current.delete(k);
                        oldBmp.close();
                      }
                    }
                    miniworldHaoCacheRef.current.set(haoCacheKey, bmp);
                    return bmp;
                  })
                  .catch(() => null)
                  .finally(() => {
                    miniworldHaoInFlightRef.current.delete(haoCacheKey);
                  });
                miniworldHaoInFlightRef.current.set(haoCacheKey, inflight);
              }
              return inflight;
            };

            // 2. Fetch Miniworld albedo + lightweight hao.png mask IN PARALLEL (zero nrm.webp, zero alb.webp, zero 502 fallback!)
            let albedoPromise: Promise<ImageBitmap | HTMLImageElement | null>;
            if (directBmp) {
              albedoPromise = Promise.resolve(directBmp);
            } else {
              const quickTier: MiniworldTextureTier =
                targetTier === 'sm'
                  ? 'sm'
                  : targetTier === 'md' && tierAvail.hasMd
                    ? 'md'
                    : tierAvail.hasSm
                      ? 'sm'
                      : targetTier;
              directTier = quickTier;
              const cMap = miniworldTierCachesRef.current[quickTier];
              const cKey = `${orient}|${quickTier}|${tileKey}|${revTag}`;
              let pending = miniworldInFlightRef.current.get(cKey);
              if (!pending) {
                pending = loadMiniworldAlbedoBitmap(
                  tileKey,
                  orient,
                  quickTier,
                  tierAvail,
                  streamAbort.signal,
                  tileRev,
                )
                  .then((bmp) => {
                    if (bmp) cMap.set(cKey, bmp);
                    return bmp;
                  })
                  .catch(() => null)
                  .finally(() => {
                    miniworldInFlightRef.current.delete(cKey);
                  });
                miniworldInFlightRef.current.set(cKey, pending);
              }
              albedoPromise = pending;
            }

            const [resolvedBmp, haoBmp] = await Promise.all([
              albedoPromise,
              isOverlaySpec ? Promise.resolve(null) : loadHaoOnly(),
            ]);
            directBmp = resolvedBmp;

            if (directBmp && directTier) {
              if (seq !== streamSeqRef.current || orientationRef.current !== orient) return;
              const off = computeTileUvOffset(spec.centerE, spec.centerN, orient);
              upsertTileEntry({
                spec,
                px: MINIWORLD_TIER_PX[directTier],
                bitmaps: null,
                heightAoBitmap: haoBmp,
                offsetU: off.u,
                offsetV: off.v,
                depthFwd: off.depthFwd,
                miniworldBitmap: directBmp,
                miniworldTier: directTier,
                miniworldRev: tileRev,
                isMiniworldOverlay: isOverlaySpec,
              });
              setInitialLoading(false);
              continue;
            }
            if (isOverlaySpec) continue;
          }

          // Non-Miniworld tile (or Miniworld WebP fetch failure fallback): standard pre-baked synth cache/CDN lane
          const cachedBitmaps = await tryLoadCachedSynthBitmaps(spec, orient, px0, streamAbort.signal, false);
          if (cachedBitmaps) {
            if (seq !== streamSeqRef.current || orientationRef.current !== orient) return;
            const off = computeTileUvOffset(spec.centerE, spec.centerN, orient);
            upsertTileEntry({
              spec,
              px: px0,
              bitmaps: cachedBitmaps,
              offsetU: off.u,
              offsetV: off.v,
              depthFwd: off.depthFwd,
            });
            setInitialLoading(false);
            // Only hydrate perimeter LOD 0 raw tiles for block-diagram cutaway when actually in overview zoom!
            const isOverviewZoom = !wantLod1 && !wantLod2;
            const isPerimeterLod0 =
              isOverviewZoom && spec.lod === 0 && (spec.ix === 0 || spec.ix === 4 || spec.iy === 0 || spec.iy === 5);
            if (isPerimeterLod0 && !rawTileCacheRef.current.has(spec.id)) {
              void fetchPyramidTile(spec).then(() => {
                if (blockDiagramRef.current && rawTileCacheRef.current.size !== blockProfileTileCountRef.current) {
                  blockProfileTileCountRef.current = rawTileCacheRef.current.size;
                  blockDiagramRef.current.updateProfilesFromTiles(rawTileCacheRef.current.values());
                  scheduleRenderFrame();
                }
              });
            }
            continue;
          }

          // Only queue on-screen non-LOD3 misses (LOD 3 is strictly Miniworld-only; never fallback to slow /api/ign 256m synth!)
          const allowSlowSynth =
            spec.lod !== 3 &&
            ((item.isVisible && (spec.lod !== 2 || z >= LOD2_FULL_SYNTH_ZOOM)) ||
              (!wantLod1 && !wantLod2));
          if (allowSlowSynth) {
            slowQueue.push(item);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
    };

    // Wave 1 FIRST (bounded concurrency 6 to prevent createImageBitmap decoder starvation!)
    await runFastWave(wave1Items, 6);
    // Wave 2 SECOND (low-priority coarse parent fallback only)
    if (seq === streamSeqRef.current && wave2Items.length > 0) {
      await runFastWave(wave2Items, 3);
    }

    // LANE 2 — SLOW LANE (Live IGN fetch + Web Worker CPU synthesis, strictly visible center-out, Concurrency 3):
    if (seq === streamSeqRef.current && slowQueue.length > 0) {
      slowQueue.sort((a, b) => a.priority - b.priority);
      let slowIdx = 0;
      const SLOW_CONCURRENCY = 3;

      const slowWorker = async () => {
        while (seq === streamSeqRef.current) {
          const idx = slowIdx++;
          if (idx >= slowQueue.length) break;
          const { spec, priority } = slowQueue[idx];

          const lt = await fetchPyramidTile(spec);
          if (!lt) {
            if (visActiveIds.has(spec.id) && seq === streamSeqRef.current) {
              anyVisibleFailed = true;
            }
            continue;
          }
          if (orientationRef.current !== orient) continue;

          const curZ = zoomRef.current;
          const stillRelevant =
            spec.lod === 0 ||
            (spec.lod === 1 && curZ >= LOD1_EXIT_ZOOM) ||
            (spec.lod === 2 && curZ >= LOD2_EXIT_ZOOM) ||
            (spec.lod === 3 && curZ >= LOD3_EXIT_ZOOM);
          if (!stillRelevant) {
            if (seq !== streamSeqRef.current) return;
            continue;
          }

          const px = getCanvasPxForLod(spec.lod, curZ);
          let bitmaps: MultipassOrientationBitmaps;
          try {
            bitmaps = await getOrSynthPyramidTile(lt, orient, px, streamAbort.signal, priority);
          } catch (err) {
            const isAbort = err instanceof DOMException && err.name === 'AbortError';
            if (!isAbort && !streamAbort.signal.aborted && visActiveIds.has(spec.id) && seq === streamSeqRef.current) {
              anyVisibleFailed = true;
            }
            continue;
          }
          if (orientationRef.current !== orient) return;
          const off = computeTileUvOffset(spec.centerE, spec.centerN, orient);
          upsertTileEntry({
            spec,
            px,
            bitmaps,
            offsetU: off.u,
            offsetV: off.v,
            depthFwd: off.depthFwd,
          });
          setInitialLoading(false);
        }
      };

      await Promise.all(Array.from({ length: Math.min(SLOW_CONCURRENCY, slowQueue.length) }, () => slowWorker()));
    }

    if (seq === streamSeqRef.current) {
      // Now that any freshly loaded parent tiles are on GPU, clean up obsolete zoomed-out child tiles cleanly
      evictStaleChildren();
    }
    if (blockDiagramRef.current && rawTileCacheRef.current.size !== blockProfileTileCountRef.current) {
      blockProfileTileCountRef.current = rawTileCacheRef.current.size;
      blockDiagramRef.current.updateProfilesFromTiles(rawTileCacheRef.current.values());
      renderFrame();
    }
    if (seq === streamSeqRef.current) {
      setInitialLoading(false);
      if (anyVisibleFailed) {
        // Automatically retry any transient failure on visible active-LOD tiles so no patch stays blurry
        window.setTimeout(() => {
          if (seq === streamSeqRef.current && !isFree3DRef.current) {
            void runViewportStreaming();
          }
        }, 1500);
      } else if (zoomRef.current >= CLOSEUP_HD_ZOOM) {
        scheduleHdPromotionRef.current();
      }
    }
  }, [
    computeVisibleBounds,
    fetchPyramidTile,
    getMiniworldTierAvail,
    getMiniworldTileRevision,
    getOptimalTierForTile,
    getOrSynthPyramidTile,
    hydrateMiniworldAlbedoForEntry,
    removeTileEntryById,
    renderFrame,
    scheduleRenderFrame,
    sortAndAssignRenderOrders,
    tryLoadCachedSynthBitmaps,
    upsertTileEntry,
  ]);

  scheduleStreamRef.current = () => {
    isoPrewarmSeqRef.current++;
    placesPreloadSeqRef.current++;
    // Immediately cancel queued background/stale worker synthesis on any pan or zoom!
    streamAbortRef.current?.abort();
    hdPromoteAbortRef.current?.abort();
    isoPrewarmAbortRef.current?.abort();
    if (hdPromoteTimerRef.current !== null) {
      window.clearTimeout(hdPromoteTimerRef.current);
      hdPromoteTimerRef.current = null;
    }
    if (isoPrewarmTimerRef.current !== null) {
      window.clearTimeout(isoPrewarmTimerRef.current);
      isoPrewarmTimerRef.current = null;
    }
    if (placesPreloadTimerRef.current !== null) {
      window.clearTimeout(placesPreloadTimerRef.current);
      placesPreloadTimerRef.current = null;
    }
    if (streamTimerRef.current !== null) {
      window.clearTimeout(streamTimerRef.current);
    }
    streamTimerRef.current = window.setTimeout(() => {
      streamTimerRef.current = null;
      void runViewportStreaming();
    }, 110);
  };

  // Targeted close-up 2048 px sharpness booster: ONLY runs when zoomed close (<= 9 visible LOD 2 tiles) after idle!
  // Keeps navigation at 100% instant 1024 px Bunny CDN speed while restoring razor-sharp 25 cm/px detail on close inspection.
  scheduleHdPromotionRef.current = () => {
    if (isFree3DRef.current || playingSunRef.current) return;
    if (hdPromoteTimerRef.current !== null) {
      window.clearTimeout(hdPromoteTimerRef.current);
      hdPromoteTimerRef.current = null;
    }
    if (zoomRef.current < CLOSEUP_HD_ZOOM) return;
    hdPromoteTimerRef.current = window.setTimeout(async () => {
      hdPromoteTimerRef.current = null;
      const zCheck = zoomRef.current;
      if (hdPromoteBusyRef.current || isFree3DRef.current || playingSunRef.current || zCheck < CLOSEUP_HD_ZOOM) return;
      const orientSnapshot = orientationRef.current;
      const container = mountRef.current;
      const vw = container?.clientWidth || window.innerWidth;
      const vh = container?.clientHeight || window.innerHeight;
      const aspect = vw / Math.max(1, vh);
      const halfVisX = (aspect >= 1 ? 0.5 * aspect : 0.5) / Math.max(MIN_ZOOM, zCheck);
      const halfVisY = (aspect >= 1 ? 0.5 : 0.5 / Math.max(0.2, aspect)) / Math.max(MIN_ZOOM, zCheck);
      const panX = panRef.current.x;
      const panY = panRef.current.y;
      const isPlanNow = orientSnapshot === 'PLAN';

      const onScreenLod2 = tileEntriesRef.current
        .filter((e) => {
          if (e.lod !== 2) return false;
          const halfU = e.tileScale * 0.54;
          const halfV = e.tileScale * (isPlanNow ? 0.54 : 0.34);
          return Math.abs(e.offsetU - panX) <= halfVisX + halfU && Math.abs(e.offsetV - panY) <= halfVisY + halfV;
        })
        .map((e) => ({
          entry: e,
          screenDist: Math.hypot(
            (e.offsetU - panX) / Math.max(0.05, halfVisX),
            (e.offsetV - panY) / Math.max(0.05, halfVisY),
          ),
        }))
        .sort((a, b) => a.screenDist - b.screenDist);

      if (onScreenLod2.length === 0 || onScreenLod2.length > 9) return;
      const availMini = miniworldManifestRef.current.get(orientSnapshot);
      const candidates = onScreenLod2.filter(({ entry }) => {
        // Never overwrite a 4K Miniworld tile (or a tile waiting for Miniworld 4K) with re-synthesized IGN ortho!
        if (entry.isMiniworld || entry.miniworldTier !== 'none') return false;
        if (availMini?.has(makeMiniworldTileKey(entry.ix, entry.iy))) return false;
        return entry.px < 2048;
      });
      if (candidates.length === 0) return;

      hdPromoteBusyRef.current = true;
      hdPromoteAbortRef.current?.abort();
      const promoteAbort = new AbortController();
      hdPromoteAbortRef.current = promoteAbort;
      try {
        for (let i = 0; i < candidates.length; i += 2) {
          if (
            promoteAbort.signal.aborted ||
            orientationRef.current !== orientSnapshot ||
            zoomRef.current < CLOSEUP_HD_ZOOM - 0.08
          ) {
            break;
          }
          const batch = candidates.slice(i, i + 2);
          await Promise.all(
            batch.map(async ({ entry }, bIdx) => {
              const spec: PyramidTileSpec = {
                id: entry.tileId,
                lod: 2,
                ix: Math.round((entry.centerE - GIRONDE_BOUNDS.eMin - CANONICAL_HD_SPAN_M * 0.5) / CANONICAL_HD_SPAN_M),
                iy: Math.round((entry.centerN - GIRONDE_BOUNDS.nMin - CANONICAL_HD_SPAN_M * 0.5) / CANONICAL_HD_SPAN_M),
                centerE: entry.centerE,
                centerN: entry.centerN,
                spanM: CANONICAL_HD_SPAN_M,
                tileScale: entry.tileScale,
              };
              const lt = rawTileCacheRef.current.get(entry.tileId) ?? (await fetchPyramidTile(spec));
              if (!lt || promoteAbort.signal.aborted || orientationRef.current !== orientSnapshot) return;
              try {
                const bitmaps = await getOrSynthPyramidTile(lt, orientSnapshot, 2048, promoteAbort.signal, 240 + i + bIdx);
                if (promoteAbort.signal.aborted || orientationRef.current !== orientSnapshot) return;
                const off = computeTileUvOffset(lt.spec.centerE, lt.spec.centerN, orientSnapshot);
                upsertTileEntry({
                  spec: lt.spec,
                  px: 2048,
                  bitmaps,
                  offsetU: off.u,
                  offsetV: off.v,
                  depthFwd: off.depthFwd,
                });
              } catch {
                // Aborted on pan/zoom
              }
            }),
          );
        }
      } finally {
        hdPromoteBusyRef.current = false;
      }
    }, 550);
  };
  scheduleIsoPrewarmRef.current = () => {};
  schedulePlacesPreloadRef.current = () => {};

  // Mount WebGL2 multi-scale compositor once
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    const renderer = new THREE.WebGLRenderer({
      antialias: false,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.setClearColor('#e6e0d4', 1);
    container.innerHTML = '';
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    cameraRef.current = camera;

    const quadGeo = new THREE.PlaneGeometry(2, 2);
    quadGeoRef.current = quadGeo;

    const blockDiag = createBlockDiagramController();
    scene.add(blockDiag.shadowMesh);
    scene.add(blockDiag.wallMesh);
    blockDiagramRef.current = blockDiag;

    const cloudPass = createCloudCompositeMaterial();
    const cloudScene = new THREE.Scene();
    const cloudMesh = new THREE.Mesh(quadGeo, cloudPass.material);
    cloudMesh.frustumCulled = false;
    cloudScene.add(cloudMesh);
    cloudSceneRef.current = cloudScene;
    cloudUniformsRef.current = cloudPass.uniforms;

    const tiltPass = createTiltShiftMaterial();
    const tiltScene = new THREE.Scene();
    const tiltMesh = new THREE.Mesh(quadGeo, tiltPass.material);
    tiltMesh.frustumCulled = false;
    tiltScene.add(tiltMesh);
    tiltSceneRef.current = tiltScene;
    tiltUniformsRef.current = tiltPass.uniforms;

    const onResize = () => {
      const w = container.clientWidth || window.innerWidth;
      const h = container.clientHeight || window.innerHeight;
      renderer.setSize(w, h);
      const aspect = w / Math.max(1, h);
      if (fullZoneFitActiveRef.current) {
        const fitZ = computeFullZoneFitZoom(w, h, orientationRef.current);
        const fitPan = getFullZoneCenterPan(orientationRef.current);
        zoomRef.current = fitZ;
        panRef.current = fitPan;
      }
      for (const entry of tileEntriesRef.current) {
        entry.uniforms.uViewportAspect.value = aspect;
        if (fullZoneFitActiveRef.current) {
          entry.uniforms.uZoom.value = zoomRef.current;
          entry.uniforms.uPan.value.set(panRef.current.x, panRef.current.y);
        }
      }
      renderFrame();
      scheduleStreamRef.current();
    };
    window.addEventListener('resize', onResize);

    const dom = renderer.domElement;
    let interactionRaf: number | null = null;
    const scheduleInteractionRender = () => {
      if (interactionRaf !== null) return;
      interactionRaf = window.requestAnimationFrame(() => {
        interactionRaf = null;
        renderFrame();
      });
    };

    let downClientX = 0;
    let downClientY = 0;
    const onPointerDown = (e: PointerEvent) => {
      downClientX = e.clientX;
      downClientY = e.clientY;
      dragStateRef.current = { down: true, lastX: e.clientX, lastY: e.clientY };
      dom.setPointerCapture(e.pointerId);
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!dragStateRef.current.down) return;
      const dx = e.clientX - dragStateRef.current.lastX;
      const dy = e.clientY - dragStateRef.current.lastY;
      dragStateRef.current.lastX = e.clientX;
      dragStateRef.current.lastY = e.clientY;
      const h = Math.max(1, container.clientHeight);
      const scale = 1 / (h * zoomRef.current);
      const clamped = clampPanToGironde(
        panRef.current.x - dx * scale,
        panRef.current.y + dy * scale,
        orientationRef.current,
      );
      panRef.current = clamped;
      for (const entry of tileEntriesRef.current) {
        entry.uniforms.uPan.value.set(clamped.x, clamped.y);
      }
      scheduleInteractionRender();
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!dragStateRef.current.down) return;
      dragStateRef.current.down = false;
      try {
        dom.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (Math.hypot(e.clientX - downClientX, e.clientY - downClientY) < 6) {
        const rect = dom.getBoundingClientRect();
        onCoastalCanvasClickRef.current(
          e.clientX - rect.left,
          e.clientY - rect.top,
          rect.width,
          rect.height,
        );
      }
      scheduleStreamRef.current();
      scheduleHdPromotionRef.current();
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = dom.getBoundingClientRect();
      const aspect = rect.width / Math.max(1, rect.height);
      const sx = (e.clientX - rect.left) / Math.max(1, rect.width) - 0.5;
      const sy = 0.5 - (e.clientY - rect.top) / Math.max(1, rect.height);
      const cx = aspect >= 1 ? sx * aspect : sx;
      const cy = aspect >= 1 ? sy : sy / Math.max(0.2, aspect);

      const oldZoom = zoomRef.current;
      const factor = e.deltaY > 0 ? 0.87 : 1.15;
      const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, oldZoom * factor));
      fullZoneFitActiveRef.current = false;

      // Zoom smoothly toward cursor point!
      const nextPanX = panRef.current.x + cx * (1 / oldZoom - 1 / nextZoom);
      const nextPanY = panRef.current.y + cy * (1 / oldZoom - 1 / nextZoom);
      const clamped = clampPanToGironde(nextPanX, nextPanY, orientationRef.current);

      zoomRef.current = nextZoom;
      panRef.current = clamped;
      for (const entry of tileEntriesRef.current) {
        entry.uniforms.uZoom.value = nextZoom;
        entry.uniforms.uPan.value.set(clamped.x, clamped.y);
      }
      scheduleInteractionRender();
      scheduleStreamRef.current();
      scheduleHdPromotionRef.current();
    };

    dom.addEventListener('pointerdown', onPointerDown);
    dom.addEventListener('pointermove', onPointerMove);
    dom.addEventListener('pointerup', onPointerUp);
    dom.addEventListener('wheel', onWheel, { passive: false });

    // Calibrate default full-zone framing to exact mounted container dimensions (fit width on desktop/tablet, fit height on mobile)
    if (initialPlace.id === 'gironde-80km') {
      zoomRef.current = computeFullZoneFitZoom(width, height, orientationRef.current);
    }

    // Kick off initial multi-scale streaming immediately
    void runViewportStreaming();

    return () => {
      streamSeqRef.current++;
      isoPrewarmSeqRef.current++;
      placesPreloadSeqRef.current++;
      if (interactionRaf !== null) window.cancelAnimationFrame(interactionRaf);
      if (gpuFlushRafRef.current !== null) {
        window.cancelAnimationFrame(gpuFlushRafRef.current);
        gpuFlushRafRef.current = null;
      }
      if (renderRafRef.current !== null) {
        window.cancelAnimationFrame(renderRafRef.current);
        renderRafRef.current = null;
      }
      pendingMountsRef.current.clear();
      pendingSwapsRef.current.length = 0;
      if (streamTimerRef.current !== null) window.clearTimeout(streamTimerRef.current);
      if (hdPromoteTimerRef.current !== null) window.clearTimeout(hdPromoteTimerRef.current);
      if (isoPrewarmTimerRef.current !== null) window.clearTimeout(isoPrewarmTimerRef.current);
      if (placesPreloadTimerRef.current !== null) window.clearTimeout(placesPreloadTimerRef.current);
      window.removeEventListener('resize', onResize);
      dom.removeEventListener('pointerdown', onPointerDown);
      dom.removeEventListener('pointermove', onPointerMove);
      dom.removeEventListener('pointerup', onPointerUp);
      dom.removeEventListener('wheel', onWheel);
      for (const entry of tileEntriesRef.current) {
        scene.remove(entry.mesh);
        entry.material.dispose();
        entry.textures.forEach((t) => t.dispose());
      }
      tileEntriesRef.current = [];
      cloudPass.material.dispose();
      tiltPass.material.dispose();
      cloudSceneRef.current = null;
      cloudUniformsRef.current = null;
      tiltSceneRef.current = null;
      tiltUniformsRef.current = null;
      sceneRtRef.current?.dispose();
      sceneRtRef.current = null;
      cloudRtRef.current?.dispose();
      cloudRtRef.current = null;
      for (const ctrl of inFlightControllersRef.current.values()) {
        ctrl.abort();
      }
      inFlightControllersRef.current.clear();
      synthPoolRef.current?.dispose();
      synthPoolRef.current = null;
      for (const bm of synthTileCacheRef.current.values()) {
        closeMultipassBitmaps(bm);
      }
      synthTileCacheRef.current.clear();
      quadGeo.dispose();
      quadGeoRef.current = null;
      if (pilotOverlayRef.current) {
        scene.remove(pilotOverlayRef.current.mesh);
        pilotOverlayRef.current.material.dispose();
        pilotOverlayRef.current.texture.dispose();
        pilotOverlayRef.current = null;
      }
      blockDiagramRef.current?.dispose();
      blockDiagramRef.current = null;
      renderer.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderFrame]);

  // On-demand animation loop: runs ONLY when clouds are actively drifting (0% idle GPU usage otherwise!)
  useEffect(() => {
    if (isFree3D || cloudAmount <= 0.005 || cloudSpeed <= 0.005) return;
    let raf = 0;
    let lastNow = performance.now();
    let lastDraw = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (playingSunRef.current) {
        lastNow = now;
        lastDraw = now;
        return;
      }
      if (now - lastDraw < 33) return;
      const entries = tileEntriesRef.current;
      if (entries.length === 0) return;
      const dt = Math.min(0.1, (now - lastNow) / 1000);
      lastNow = now;
      lastDraw = now;
      oceanTimeRef.current += dt;
      advanceCloudDrift(dt, 1.0);
      const sec = oceanTimeRef.current;
      for (const entry of entries) {
        entry.uniforms.uTime.value = sec;
      }
      renderFrame();
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isFree3D, cloudAmount, cloudSpeed, renderFrame, advanceCloudDrift]);

  // Switch active orientation instantaneously around the exact geographic point under screen center!
  // Keeps the current crisp view on screen until visible tiles at the active LOD are ready (ZERO flash of flat low-res tiles!).
  useEffect(() => {
    const prevOrient = prevOrientationRef.current;
    prevOrientationRef.current = orientation;
    if (prevOrient === orientation) return;

    const containerEl = mountRef.current;
    const vwOrient = containerEl?.clientWidth || window.innerWidth;
    const vhOrient = containerEl?.clientHeight || window.innerHeight;
    const prevFitZoom = computeFullZoneFitZoom(vwOrient, vhOrient, prevOrient);
    const nextFitZoom = computeFullZoneFitZoom(vwOrient, vhOrient, orientation);

    const worldFocus = panUvToWorldOffset(panRef.current.x, panRef.current.y, prevOrient);
    if (fullZoneFitActiveRef.current || zoomRef.current <= prevFitZoom * 1.18) {
      // Keep full-territory framing cleanly fitted to full screen width (desktop/tablet) or full height (mobile) in ALL views including PLAN
      fullZoneFitActiveRef.current = true;
      panRef.current = getFullZoneCenterPan(orientation);
      zoomRef.current = nextFitZoom;
    } else {
      const nextPan = clampPanToGironde(
        ...(() => {
          const p = worldOffsetToPanUv(worldFocus.wx, worldFocus.wz, orientation);
          return [p.x, p.y] as const;
        })(),
        orientation,
      );
      panRef.current = nextPan;
      // Preserve exact geographic framing scale when switching between ISO (SE/NE/SO/NO) and PLAN
      const isPrevPlan = prevOrient === 'PLAN';
      const isNextPlan = orientation === 'PLAN';
      if (isPrevPlan !== isNextPlan) {
        const aspectO = vwOrient / Math.max(1, vhOrient);
        const isMobP = vwOrient < 768 && aspectO < 1;
        const isoS = 0.95 / (CANONICAL_HD_SPAN_M * 1.4142);
        const planS = 0.94 / CANONICAL_HD_SPAN_M;
        const sinIso = Math.sin((35.264 * Math.PI) / 180);
        const prevEff = isPrevPlan ? planS : isoS * (isMobP ? sinIso : 1.0);
        const nextEff = isNextPlan ? planS : isoS * (isMobP ? sinIso : 1.0);
        zoomRef.current = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoomRef.current * (prevEff / nextEff)));
      }
    }

    const zNow = zoomRef.current;
    const vis = computeVisibleBounds();
    const targetLod: PyramidLodLevel = zNow >= LOD2_ENTER_ZOOM ? 2 : zNow >= LOD1_ENTER_ZOOM ? 1 : 0;
    const targetSpanM = targetLod === 0 ? OVERVIEW_SPAN_M : targetLod === 1 ? REGIONAL_SPAN_M : CANONICAL_HD_SPAN_M;
    const sortCenterFirst = (a: PyramidTileSpec, b: PyramidTileSpec) =>
      Math.hypot(a.centerE - vis.focusE, a.centerN - vis.focusN) -
      Math.hypot(b.centerE - vis.focusE, b.centerN - vis.focusN);

    // Enumerate strictly visible tiles in the NEW orientation (center-first!), plus covering parent LOD 0/1 tiles so there is NEVER a blank hole!
    const primarySpecs = enumerateLodTilesInBounds(
      targetLod,
      Math.max(GIRONDE_BOUNDS.eMin, vis.eMin - targetSpanM * 0.55),
      Math.min(GIRONDE_BOUNDS.eMax - 1, vis.eMax + targetSpanM * 0.55),
      Math.max(GIRONDE_BOUNDS.nMin, vis.nMin - targetSpanM * 0.55),
      Math.min(GIRONDE_BOUNDS.nMax - 1, vis.nMax + targetSpanM * 0.55),
    ).sort(sortCenterFirst);

    const parentLod0Specs =
      targetLod > 0
        ? enumerateLodTilesInBounds(
            0,
            Math.max(GIRONDE_BOUNDS.eMin, vis.eMin - OVERVIEW_SPAN_M * 0.25),
            Math.min(GIRONDE_BOUNDS.eMax - 1, vis.eMax + OVERVIEW_SPAN_M * 0.25),
            Math.max(GIRONDE_BOUNDS.nMin, vis.nMin - OVERVIEW_SPAN_M * 0.25),
            Math.min(GIRONDE_BOUNDS.nMax - 1, vis.nMax + OVERVIEW_SPAN_M * 0.25),
          )
            .sort(sortCenterFirst)
            .slice(0, 4)
        : [];
    const parentLod1Specs =
      targetLod === 2
        ? enumerateLodTilesInBounds(
            1,
            Math.max(GIRONDE_BOUNDS.eMin, vis.eMin - REGIONAL_SPAN_M * 0.3),
            Math.min(GIRONDE_BOUNDS.eMax - 1, vis.eMax + REGIONAL_SPAN_M * 0.3),
            Math.max(GIRONDE_BOUNDS.nMin, vis.nMin - REGIONAL_SPAN_M * 0.3),
            Math.min(GIRONDE_BOUNDS.nMax - 1, vis.nMax + REGIONAL_SPAN_M * 0.3),
          )
            .sort(sortCenterFirst)
            .slice(0, 4)
        : [];

    const orientAbort = new AbortController();
    let cancelled = false;
    streamSeqRef.current++;
    isoPrewarmSeqRef.current++;
    // Cancel any queued streaming / promotion / prewarm jobs immediately so workers switch instantaneously!
    streamAbortRef.current?.abort();
    hdPromoteAbortRef.current?.abort();
    isoPrewarmAbortRef.current?.abort();

    syncViewToUrlRef.current();

    (async () => {
      const fastPx = getCanvasPxForLod(targetLod, zNow);
      let swappedScene = false;
      const ensureSwapped = () => {
        if (swappedScene || cancelled) return;
        swappedScene = true;
        clearTileEntries();
      };

      // Phase 1 — Fast Lane: Instant RAM + IndexedDB + Bunny CDN cache hit pass (~4-60 ms!)
      const checkList = [
        ...parentLod0Specs.map((spec) => ({ spec, px: getCanvasPxForLod(0, zNow), isParent: true })),
        ...parentLod1Specs.map((spec) => ({ spec, px: getCanvasPxForLod(1, zNow), isParent: true })),
        ...primarySpecs.map((spec) => ({ spec, px: fastPx, isParent: false })),
      ];
      const cacheChecks = await Promise.all(
        checkList.map(async (item) => ({
          ...item,
          bitmaps: await tryLoadCachedSynthBitmaps(item.spec, orientation, item.px, orientAbort.signal),
        })),
      );
      if (cancelled) return;

      const cachedHits = cacheChecks.filter(
        (c): c is { spec: PyramidTileSpec; px: number; isParent: boolean; bitmaps: MultipassOrientationBitmaps } =>
          c.bitmaps !== null,
      );
      const missingParentLod0 = cacheChecks
        .filter((c) => c.isParent && c.spec.lod === 0 && c.bitmaps === null)
        .map((c) => c.spec);
      const missingPrimarySpecs = cacheChecks.filter((c) => !c.isParent && c.bitmaps === null).map((c) => c.spec);

      if (cachedHits.length > 0) {
        ensureSwapped();
        const scene = sceneRef.current;
        const container = mountRef.current;
        const aspect = (container?.clientWidth || window.innerWidth) / Math.max(1, container?.clientHeight || window.innerHeight);
        if (scene) {
          for (const hit of cachedHits) {
            const off = computeTileUvOffset(hit.spec.centerE, hit.spec.centerN, orientation);
            const entry = buildTileEntry(
              {
                spec: hit.spec,
                px: hit.px,
                bitmaps: hit.bitmaps,
                offsetU: off.u,
                offsetV: off.v,
                depthFwd: off.depthFwd,
              },
              aspect,
            );
            if (!entry) continue;
            tileEntriesRef.current.push(entry);
            scene.add(entry.mesh);
          }
          sortAndAssignRenderOrders();
          syncUniformsRef.current();
        }
      }

      // Phase 2 — Bounded Slow Lane (Concurrency 3): synthesize covering parent LOD 0 first, then uncached visible primary tiles center-out!
      const synthQueue: Array<{ spec: PyramidTileSpec; px: number; priority: number }> = [
        ...missingParentLod0.map((spec, i) => ({ spec, px: getCanvasPxForLod(0, zNow), priority: i })),
        ...missingPrimarySpecs.map((spec, i) => ({ spec, px: fastPx, priority: 10 + i })),
      ];
      if (synthQueue.length > 0) {
        let nextSynthIdx = 0;
        const ORIENT_SYNTH_CONCURRENCY = 3;
        const runOrientWorker = async () => {
          while (!cancelled) {
            const idx = nextSynthIdx++;
            if (idx >= synthQueue.length) break;
            const item = synthQueue[idx];
            const lt = rawTileCacheRef.current.get(item.spec.id) ?? (await fetchPyramidTile(item.spec));
            if (!lt || cancelled) continue;
            try {
              const bitmaps = await getOrSynthPyramidTile(lt, orientation, item.px, orientAbort.signal, item.priority);
              if (cancelled) return;
              ensureSwapped();
              const off = computeTileUvOffset(item.spec.centerE, item.spec.centerN, orientation);
              upsertTileEntry({
                spec: item.spec,
                px: item.px,
                bitmaps,
                offsetU: off.u,
                offsetV: off.v,
                depthFwd: off.depthFwd,
              });
            } catch {
              // Aborted orientation switch
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(ORIENT_SYNTH_CONCURRENCY, synthQueue.length) }, () => runOrientWorker()),
        );
      } else if (!swappedScene) {
        ensureSwapped();
      }

      if (!cancelled) {
        void runViewportStreaming();
      }
    })();

    return () => {
      cancelled = true;
      orientAbort.abort();
    };
  }, [
    orientation,
    buildTileEntry,
    clearTileEntries,
    computeVisibleBounds,
    fetchPyramidTile,
    getOrSynthPyramidTile,
    sortAndAssignRenderOrders,
    tryLoadCachedSynthBitmaps,
    upsertTileEntry,
    runViewportStreaming,
  ]);

  // Mount & dispose the real-time 3D Free-Orbit Engine centered on the current viewport location
  useEffect(() => {
    syncViewToUrlRef.current();
    if (!isFree3D) {
      if (scene3dRef.current) {
        scene3dRef.current.dispose();
        scene3dRef.current = null;
      }
      setLoading3D(false);
      return;
    }

    const container = mount3dRef.current;
    if (!container) return;

    let cancelled = false;
    let retryTimer3d: number | null = null;
    setLoading3D(true);

    // Pause background 2.5D streaming so 100% of HTTP connections serve the 3D tiles immediately
    streamAbortRef.current?.abort();
    isoPrewarmAbortRef.current?.abort();
    hdPromoteAbortRef.current?.abort();

    const vis = computeVisibleBounds();
    const cx = vis.focusE;
    const cy = vis.focusN;
    // Exact symmetric 3×3 (1.5 × 1.5 km) square of 512 m HD tiles centered on the viewport — center tile FIRST!
    const initialSpecs = buildSymmetricLod2Grid(cx, cy, 1);
    const initialIds = new Set(initialSpecs.map((s) => s.id));
    for (const [inFlightId, ctrl] of inFlightControllersRef.current) {
      if (!initialIds.has(inFlightId)) {
        ctrl.abort();
      }
    }

    const fetch3dTileOpts = (forceRetry = false) => ({
      forceRetry,
      skipBathy: true,
      orthoPx: 1024,
    });

    (async () => {
      const centerSpec = initialSpecs[0];
      let centerTile: LoadedPyramidTile | null = null;
      for (let attempt = 0; attempt < 3 && !centerTile && !cancelled; attempt++) {
        centerTile = await fetchPyramidTile(centerSpec, fetch3dTileOpts(true));
        if (!centerTile && !cancelled && attempt < 2) {
          await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
        }
      }
      if (cancelled) return;
      setLoading3D(false);
      if (!centerTile) {
        setError('Impossible de charger les dalles 3D sur ce secteur.');
        setIsFree3D(false);
        return;
      }

      const originE = centerTile.spec.centerE;
      const originN = centerTile.spec.centerN;
      const geo = lambert93ToWgs84(originE, originN);
      const sun = computeSunUniforms(
        solarDate,
        hour,
        geo.latDeg,
        geo.lonDeg,
        orientationRef.current,
        CANONICAL_HD_SPAN_M,
        GLOBAL_MAX_ELEV_SPAN,
      );

      const centerInput: FreeOrbitTileInput = {
        id: centerTile.spec.id,
        offsetX: 0,
        offsetZ: 0,
        dsm: centerTile.dsm,
        vectors: centerTile.vectors,
        orthoImg: centerTile.orthoImg,
      };

      const inflight3d = new Set<string>();
      const retryCounts3d = new Map<string, number>();
      let activeWantedSpecs: PyramidTileSpec[] = initialSpecs;
      let engineRefLocal: FreeOrbit3DScene | null = null;

      const yieldFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      // Progressive, bounded-concurrency tile streamer with automatic retry for any missing tile (zero holes!)
      const streamTilesToEngine = (wanted: PyramidTileSpec[], forceRetry = false) => {
        activeWantedSpecs = wanted;
        const eng = engineRefLocal;
        if (!eng || cancelled || scene3dRef.current !== eng) return;

        const pending = wanted.filter((spec) => !eng.hasTile(spec.id) && !inflight3d.has(spec.id));
        if (pending.length === 0) return;

        let cursor = 0;
        const CONCURRENCY_3D = 4;

        const runWorker = async () => {
          while (!cancelled && scene3dRef.current === eng) {
            const i = cursor++;
            if (i >= pending.length) break;
            const spec = pending[i];
            if (eng.hasTile(spec.id) || inflight3d.has(spec.id)) continue;

            inflight3d.add(spec.id);
            let lt: LoadedPyramidTile | null = null;
            try {
              lt = await fetchPyramidTile(spec, fetch3dTileOpts(forceRetry));
            } finally {
              inflight3d.delete(spec.id);
            }
            if (cancelled || scene3dRef.current !== eng) return;

            if (lt) {
              retryCounts3d.delete(spec.id);
              // Only mount if still within the active wanted neighborhood (avoid mounting tiles already flown past)
              if (activeWantedSpecs.some((w) => w.id === spec.id) && !eng.hasTile(spec.id)) {
                await yieldFrame();
                if (cancelled || scene3dRef.current !== eng || eng.hasTile(spec.id)) continue;
                eng.addTile({
                  id: lt.spec.id,
                  offsetX: lt.spec.centerE - originE,
                  offsetZ: -(lt.spec.centerN - originN),
                  dsm: lt.dsm,
                  vectors: lt.vectors,
                  orthoImg: lt.orthoImg,
                });
              }
            } else {
              const prevRetries = retryCounts3d.get(spec.id) ?? 0;
              if (prevRetries < 4 && activeWantedSpecs.some((w) => w.id === spec.id)) {
                retryCounts3d.set(spec.id, prevRetries + 1);
                if (retryTimer3d === null) {
                  retryTimer3d = window.setTimeout(() => {
                    retryTimer3d = null;
                    if (!cancelled && scene3dRef.current === eng) {
                      streamTilesToEngine(activeWantedSpecs, true);
                    }
                  }, 1500);
                }
              }
            }
          }
        };

        void Promise.all(Array.from({ length: Math.min(CONCURRENCY_3D, pending.length) }, () => runWorker()));
      };

      const engine = new FreeOrbit3DScene({
        container,
        dsm: centerTile.dsm,
        vectors: centerTile.vectors,
        orthoImg: centerTile.orthoImg,
        tiles: [centerInput],
        mosaicSpanM: 3 * CANONICAL_HD_SPAN_M,
        globalMinMnt: GLOBAL_MIN_MNT,
        reliefScale: 1.35,
        initialOrientation: orientationRef.current,
        initialProjection: projection3D,
        initialNavMode: nav3DMode,
        lighting: {
          sunDir: sun.sunDir,
          sunColor: sun.sunColor,
          skyColor: sun.skyColor,
          shadowTint: sun.shadowTint,
          mistColor: sun.mistColor,
          sunPower: sun.sunPower,
          ambientPower: sun.ambientPower,
          shadowStrength,
          mistDensity,
          daMode,
          scenario,
        },
        onTargetMoved: (offsetX, offsetZ) => {
          if (cancelled || scene3dRef.current !== engine) return;
          const curE = originE + offsetX;
          const curN = originN - offsetZ;
          // Keep 2.5D map center synced so exiting 3D Libre lands exactly where the user flew!
          const panUv = worldOffsetToPanUv(
            curE - GIRONDE_BOUNDS.originE,
            -(curN - GIRONDE_BOUNDS.originN),
            orientationRef.current,
          );
          const syncedPan = clampPanToGironde(panUv.x, panUv.y, orientationRef.current);
          panRef.current = syncedPan;
          setFocusCoords({ e: Math.round(curE), n: Math.round(curN) });
          syncViewToUrlRef.current(curE, curN);

          // Dynamically stream the new exact 3×3 neighborhood around the explored sector and prune far tiles (> 5×5)
          const wanted = buildSymmetricLod2Grid(curE, curN, 1);
          const keepIds = new Set(buildSymmetricLod2Grid(curE, curN, 2).map((s) => s.id));
          engine.pruneTilesOutside(keepIds);
          streamTilesToEngine(wanted, false);
        },
      });
      engineRefLocal = engine;
      scene3dRef.current = engine;

      // Immediately stream the surrounding 8 tiles progressively around the mounted center tile!
      streamTilesToEngine(initialSpecs, false);
    })();

    return () => {
      cancelled = true;
      if (retryTimer3d !== null) {
        window.clearTimeout(retryTimer3d);
        retryTimer3d = null;
      }
      if (scene3dRef.current) {
        scene3dRef.current.dispose();
        scene3dRef.current = null;
      }
      window.setTimeout(() => {
        if (!isFree3DRef.current) scheduleStreamRef.current();
      }, 60);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isFree3D]);

  useEffect(() => {
    if (scene3dRef.current) {
      scene3dRef.current.setProjectionMode(projection3D);
    }
  }, [projection3D]);

  useEffect(() => {
    if (scene3dRef.current) {
      scene3dRef.current.setNavigationMode(nav3DMode);
    }
  }, [nav3DMode]);

  // Debounced public French BAN address/village search inside the 80 × 80 km Gironde territory
  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const t = window.setTimeout(async () => {
      const res = await searchGirondePlace(q);
      if (!cancelled) {
        setSearchResults(res);
        setSearching(false);
      }
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [searchQuery]);

  const flyToCoordinates = useCallback(
    (centerE: number, centerN: number, targetZoom: number) => {
      if (isFree3D) setIsFree3D(false);
      // Immediately preempt any background preloading so 100% of bandwidth & workers serve the clicked place!
      placesPreloadSeqRef.current++;
      isoPrewarmSeqRef.current++;
      if (placesPreloadTimerRef.current !== null) {
        window.clearTimeout(placesPreloadTimerRef.current);
        placesPreloadTimerRef.current = null;
      }
      if (isoPrewarmTimerRef.current !== null) {
        window.clearTimeout(isoPrewarmTimerRef.current);
        isoPrewarmTimerRef.current = null;
      }
      if (streamTimerRef.current !== null) {
        window.clearTimeout(streamTimerRef.current);
        streamTimerRef.current = null;
      }
      const orient = orientationRef.current;
      const p = clampPanToGironde(
        ...(() => {
          const uv = worldOffsetToPanUv(
            centerE - GIRONDE_BOUNDS.originE,
            -(centerN - GIRONDE_BOUNDS.originN),
            orient,
          );
          return [uv.x, uv.y] as const;
        })(),
        orient,
      );
      panRef.current = p;
      zoomRef.current = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, targetZoom));
      for (const entry of tileEntriesRef.current) {
        entry.uniforms.uPan.value.set(p.x, p.y);
        entry.uniforms.uZoom.value = zoomRef.current;
      }
      setFocusCoords({ e: Math.round(centerE), n: Math.round(centerN) });
      renderFrame();
      void runViewportStreaming();
    },
    [isFree3D, renderFrame, runViewportStreaming],
  );

  const handleSelectPlace = (placeId: string) => {
    setSelectedPlaceId(placeId);
    const place = EXPLORER_PLACES.find((p) => p.id === placeId);
    if (place) {
      fullZoneFitActiveRef.current = place.id === 'gironde-80km';
      const targetZoom = computeAdaptivePlaceZoom(
        place,
        mountRef.current?.clientWidth || window.innerWidth,
        mountRef.current?.clientHeight || window.innerHeight,
        orientationRef.current,
      );
      if (place.id === 'gironde-80km') {
        const fitPan = getFullZoneCenterPan(orientationRef.current);
        panRef.current = fitPan;
        zoomRef.current = targetZoom;
        for (const entry of tileEntriesRef.current) {
          entry.uniforms.uPan.value.set(fitPan.x, fitPan.y);
          entry.uniforms.uZoom.value = targetZoom;
        }
        setFocusCoords({ e: Math.round(place.centerE), n: Math.round(place.centerN) });
        renderFrame();
        void runViewportStreaming();
      } else {
        flyToCoordinates(place.centerE, place.centerN, targetZoom);
      }
    }
  };

  const handleZoomStep = (mult: number) => {
    if (isFree3D) return;
    fullZoneFitActiveRef.current = false;
    const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoomRef.current * mult));
    zoomRef.current = nextZoom;
    for (const entry of tileEntriesRef.current) {
      entry.uniforms.uZoom.value = nextZoom;
    }
    renderFrame();
    scheduleStreamRef.current();
    scheduleHdPromotionRef.current();
  };

  const handleResetView = () => {
    if (isFree3D && scene3dRef.current) {
      scene3dRef.current.resetView(orientation);
      return;
    }
    const overview = EXPLORER_PLACES[0];
    setSelectedPlaceId(overview.id);
    fullZoneFitActiveRef.current = true;
    const fitZoom = computeFullZoneFitZoom(
      mountRef.current?.clientWidth || window.innerWidth,
      mountRef.current?.clientHeight || window.innerHeight,
      orientationRef.current,
    );
    const fitPan = getFullZoneCenterPan(orientationRef.current);
    panRef.current = fitPan;
    zoomRef.current = fitZoom;
    for (const entry of tileEntriesRef.current) {
      entry.uniforms.uPan.value.set(fitPan.x, fitPan.y);
      entry.uniforms.uZoom.value = fitZoom;
    }
    setFocusCoords({ e: Math.round(overview.centerE), n: Math.round(overview.centerN) });
    renderFrame();
    void runViewportStreaming();
  };

  const captureSquareCanvasDataUrl = useCallback(async (targetPx = 1024): Promise<string | null> => {
    const out = document.createElement('canvas');
    out.width = targetPx;
    out.height = targetPx;
    const ctx = out.getContext('2d');
    if (!ctx) return null;

    if (isFree3D && scene3dRef.current) {
      const pngUrl = scene3dRef.current.exportPngDataUrl();
      const img = await new Promise<HTMLImageElement | null>((resolve) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => resolve(null);
        el.src = pngUrl;
      });
      if (!img) return null;
      const side = Math.min(img.width, img.height);
      const sx = Math.floor((img.width - side) * 0.5);
      const sy = Math.floor((img.height - side) * 0.5);
      ctx.drawImage(img, sx, sy, side, side, 0, 0, targetPx, targetPx);
      return out.toDataURL('image/jpeg', 0.93);
    }

    const renderer = rendererRef.current;
    if (!renderer) return null;
    renderFrame();
    const srcCanvas = renderer.domElement;
    const side = Math.min(srcCanvas.width, srcCanvas.height);
    if (side < 64) return null;
    const sx = Math.floor((srcCanvas.width - side) * 0.5);
    const sy = Math.floor((srcCanvas.height - side) * 0.5);
    ctx.drawImage(srcCanvas, sx, sy, side, side, 0, 0, targetPx, targetPx);
    return out.toDataURL('image/jpeg', 0.93);
  }, [isFree3D, renderFrame]);

  const clearPilotOverlay = useCallback(() => {
    const ov = pilotOverlayRef.current;
    if (ov) {
      sceneRef.current?.remove(ov.mesh);
      ov.material.dispose();
      ov.texture.dispose();
      pilotOverlayRef.current = null;
    }
    setPilotOverlayMeta(null);
    renderFrame();
  }, [renderFrame]);

  const togglePilotOverlayVisibility = useCallback(() => {
    const ov = pilotOverlayRef.current;
    if (!ov) return;
    ov.visible = !ov.visible;
    setPilotOverlayMeta((prev) => (prev ? { ...prev, visible: ov.visible } : null));
    renderFrame();
  }, [renderFrame]);

  const pinStylizeResultToMap = useCallback(async () => {
    if (!stylizeResult || stylizeResult.capturedIs3D) return;
    const scene = sceneRef.current;
    const quadGeo = quadGeoRef.current;
    const renderer = rendererRef.current;
    if (!scene || !quadGeo || !renderer) return;

    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => resolve(null);
      el.src = stylizeResult.afterUrl;
    });
    if (!img) return;

    // Remove previous pinned pilot overlay if any
    if (pilotOverlayRef.current) {
      scene.remove(pilotOverlayRef.current.mesh);
      pilotOverlayRef.current.material.dispose();
      pilotOverlayRef.current.texture.dispose();
      pilotOverlayRef.current = null;
    }

    const texture = new THREE.Texture(img);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    texture.needsUpdate = true;

    const tileScale = 1.0 / Math.max(0.004, stylizeResult.capturedZoom);
    const container = mountRef.current;
    const aspect =
      (container?.clientWidth || window.innerWidth) /
      Math.max(1, container?.clientHeight || window.innerHeight);

    const material = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: texture },
        uViewportAspect: { value: aspect },
        uPan: { value: new THREE.Vector2(panRef.current.x, panRef.current.y) },
        uZoom: { value: zoomRef.current },
        uTileOffset: { value: new THREE.Vector2(stylizeResult.capturedPan.x, stylizeResult.capturedPan.y) },
        uTileScale: { value: tileScale },
      },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      vertexShader: /* glsl */ `
        uniform float uViewportAspect;
        uniform vec2 uPan;
        uniform float uZoom;
        uniform vec2 uTileOffset;
        uniform float uTileScale;
        varying vec2 vUv;
        void main() {
          vUv = uv;
          vec2 worldUv = (uv - 0.5) * uTileScale + uTileOffset;
          vec2 centered = (worldUv - uPan) * max(0.004, uZoom);
          if (uViewportAspect >= 1.0) {
            centered.x /= uViewportAspect;
          } else {
            centered.y *= max(0.2, uViewportAspect);
          }
          gl_Position = vec4(centered * 2.0, 0.0, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        varying vec2 vUv;
        void main() {
          vec4 col = texture2D(uMap, vUv);
          float edgeX = smoothstep(0.0, 0.025, vUv.x) * smoothstep(1.0, 0.975, vUv.x);
          float edgeY = smoothstep(0.0, 0.025, vUv.y) * smoothstep(1.0, 0.975, vUv.y);
          gl_FragColor = vec4(col.rgb, col.a * edgeX * edgeY);
        }
      `,
    });

    const mesh = new THREE.Mesh(quadGeo, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 9500;
    scene.add(mesh);

    pilotOverlayRef.current = {
      mesh,
      material,
      texture,
      offsetU: stylizeResult.capturedPan.x,
      offsetV: stylizeResult.capturedPan.y,
      scale: tileScale,
      orientation: stylizeResult.capturedOrient,
      visible: true,
    };
    setPilotOverlayMeta({
      label: stylizeResult.label,
      orientation: stylizeResult.capturedOrient,
      visible: true,
      hasProject: stylizeResult.hasProject,
    });
    setStylizeOpen(false);
    renderFrame();
  }, [stylizeResult, renderFrame]);

  const handleOpenStylizeStudio = useCallback(async () => {
    setStylizeOpen(true);
    setStylizeError(null);
    // Temporarily hide pinned pilot overlay during capture so we always capture the clean base map
    const prevVis = pilotOverlayRef.current?.visible ?? false;
    if (pilotOverlayRef.current && prevVis) {
      pilotOverlayRef.current.visible = false;
      renderFrame();
    }
    const preview = await captureSquareCanvasDataUrl(1024);
    if (pilotOverlayRef.current && prevVis) {
      pilotOverlayRef.current.visible = true;
      renderFrame();
    }
    if (preview) setStylizeBeforeUrl(preview);
  }, [captureSquareCanvasDataUrl, renderFrame]);

  const handleUploadProjectVisuals = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const added: string[] = [];
    for (const file of Array.from(files).slice(0, 2)) {
      if (!file.type.startsWith('image/')) continue;
      const dataUrl = await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => {
          const rawUrl = typeof reader.result === 'string' ? reader.result : null;
          if (!rawUrl) {
            resolve(null);
            return;
          }
          const img = new Image();
          img.onload = () => {
            const maxDim = 1280;
            const ratio = Math.min(1, maxDim / Math.max(img.width, img.height));
            const c = document.createElement('canvas');
            c.width = Math.max(1, Math.round(img.width * ratio));
            c.height = Math.max(1, Math.round(img.height * ratio));
            const ctx = c.getContext('2d');
            if (!ctx) {
              resolve(rawUrl);
              return;
            }
            ctx.drawImage(img, 0, 0, c.width, c.height);
            resolve(c.toDataURL('image/jpeg', 0.90));
          };
          img.onerror = () => resolve(null);
          img.src = rawUrl;
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(file);
      });
      if (dataUrl) added.push(dataUrl);
    }
    if (added.length > 0) {
      setStylizeProjectImages((prev) => [...prev, ...added].slice(0, 2));
    }
  }, []);

  const handleRunStylizeTest = useCallback(async () => {
    if (stylizeBusy) return;
    setStylizeOpen(true);
    setStylizeError(null);
    setStylizeBusy(true);
    setStylizeSplit(50);
    try {
      const capturedPan = { x: panRef.current.x, y: panRef.current.y };
      const capturedZoom = zoomRef.current;
      const capturedOrient = orientationRef.current;
      const capturedIs3D = isFree3D;

      const prevVis = pilotOverlayRef.current?.visible ?? false;
      if (pilotOverlayRef.current && prevVis) {
        pilotOverlayRef.current.visible = false;
        renderFrame();
      }
      const beforeUrl = await captureSquareCanvasDataUrl(1024);
      if (pilotOverlayRef.current && prevVis) {
        pilotOverlayRef.current.visible = true;
        renderFrame();
      }
      if (!beforeUrl) {
        throw new Error('Impossible de capturer la vue courante de la carte.');
      }
      setStylizeBeforeUrl(beforeUrl);
      let guideUrl = beforeUrl;
      let isOrthoLidarGuide = false;
      let squareSpanM = Math.max(
        120,
        Math.min(
          2000,
          Math.round(
            (() => {
              const vis = computeVisibleBounds();
              return Math.min(vis.eMax - vis.eMin, vis.nMax - vis.nMin);
            })(),
          ),
        ),
      );

      if (stylizeUseIgnOrtho && !capturedIs3D) {
        try {
          const wOff = panUvToWorldOffset(capturedPan.x, capturedPan.y, capturedOrient);
          const exactCenterE = GIRONDE_BOUNDS.originE + wOff.wx;
          const exactCenterN = GIRONDE_BOUNDS.originN - wOff.wz;
          const orthoGuide = await renderIsometricOrthoLidarGuide({
            centerE: exactCenterE,
            centerN: exactCenterN,
            zoom: capturedZoom,
            orientation: capturedOrient,
            sunDir: solarReadout.sunDir,
            neutralLighting: stylizeNeutralLighting,
            outputPx: 1024,
          });
          guideUrl = orthoGuide.dataUrl;
          isOrthoLidarGuide = true;
          squareSpanM = orthoGuide.frustumWidthM;
          setStylizeBeforeUrl(guideUrl);
        } catch (guideErr) {
          console.warn('[Miniworld] Fallback to map canvas capture:', guideErr);
        }
      }

      const activePlace =
        EXPLORER_PLACES.find((p) => p.id === selectedPlaceId)?.label ||
        `Secteur ${Math.round(focusCoords.e)}E / ${Math.round(focusCoords.n)}N`;

      const resp = await fetch('/api/lab/stylize-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseImageDataUrl: guideUrl,
          centerE: focusCoords.e,
          centerN: focusCoords.n,
          spanM: squareSpanM,
          view: capturedIs3D ? '3D' : capturedOrient,
          label: activePlace,
          useIgnOrtho: stylizeUseIgnOrtho,
          isOrthoLidarGuide,
          neutralLighting: stylizeNeutralLighting,
          usePanoramax: stylizeUsePanoramax,
          stylePreset: stylizeStylePreset,
          projectImages: stylizeProjectImages,
          projectBrief: stylizeProjectBrief,
        }),
      });
      const data = (await resp.json()) as {
        dataUrl?: string;
        ignOrthoThumb?: string | null;
        spanM?: number;
        panoramaxCount?: number;
        panoramaxThumbs?: string[];
        durationMs?: number;
        stylePreset?: 'miniworld' | 'ligne-claire';
        hasProject?: boolean;
        error?: string;
      };
      if (!resp.ok || !data.dataUrl) {
        throw new Error(data.error || `Erreur serveur (${resp.status})`);
      }
      setStylizeResult({
        beforeUrl: guideUrl,
        afterUrl: data.dataUrl,
        ignOrthoThumb: data.ignOrthoThumb ?? null,
        spanM: data.spanM ?? squareSpanM,
        panoramaxCount: data.panoramaxCount ?? 0,
        panoramaxThumbs: data.panoramaxThumbs ?? [],
        durationMs: data.durationMs ?? 0,
        label: activePlace,
        stylePreset: data.stylePreset ?? stylizeStylePreset,
        hasProject: Boolean(data.hasProject),
        capturedPan,
        capturedZoom,
        capturedOrient,
        capturedIs3D,
      });
    } catch (err) {
      setStylizeError(err instanceof Error ? err.message : String(err));
    } finally {
      setStylizeBusy(false);
    }
  }, [
    stylizeBusy,
    captureSquareCanvasDataUrl,
    renderFrame,
    computeVisibleBounds,
    solarReadout.sunDir,
    selectedPlaceId,
    focusCoords.e,
    focusCoords.n,
    isFree3D,
    stylizeUseIgnOrtho,
    stylizeNeutralLighting,
    stylizeUsePanoramax,
    stylizeStylePreset,
    stylizeProjectImages,
    stylizeProjectBrief,
  ]);

  const handleExportPng = () => {
    if (isFree3D && scene3dRef.current) {
      const a = document.createElement('a');
      a.href = scene3dRef.current.exportPngDataUrl();
      a.download = `carte_3d_${selectedPlaceId}_${projection3D}_${daMode}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderFrame();
    let dataUrl = renderer.domElement.toDataURL('image/png');
    const roadsCanvas = roadsCanvasRef.current;
    if (roadsCanvas && showTransportOverlayRef.current && roadsCanvas.width > 0 && roadsCanvas.height > 0) {
      const merged = document.createElement('canvas');
      merged.width = renderer.domElement.width;
      merged.height = renderer.domElement.height;
      const mCtx = merged.getContext('2d');
      if (mCtx) {
        mCtx.drawImage(renderer.domElement, 0, 0);
        mCtx.drawImage(roadsCanvas, 0, 0, merged.width, merged.height);
        dataUrl = merged.toDataURL('image/png');
      }
    }
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `carte_${selectedPlaceId}_${orientation}_${daMode}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <div className="fixed inset-0 bg-[#e6e0d4] overflow-hidden select-none font-sans">
      <div
        ref={mountRef}
        className={`w-full h-full cursor-grab active:cursor-grabbing ${isFree3D ? 'hidden' : 'block'}`}
      />
      <canvas
        ref={roadsCanvasRef}
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 w-full h-full z-10 ${isFree3D || isGoogle3D ? 'hidden' : 'block'}`}
      />
      <canvas
        ref={coastalCanvasRef}
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 w-full h-full z-10 ${!coastalOpen || isFree3D || isGoogle3D ? 'hidden' : 'block'}`}
      />
      {coastalOpen && coastalCompareMode && !isFree3D && !isGoogle3D && (
        <div className="pointer-events-none fixed top-16 left-3 md:left-[422px] right-4 z-20 flex justify-center">
          <div className="flex items-center gap-2 max-w-full bg-[#0F172A]/88 backdrop-blur-sm text-white text-[11px] font-semibold px-3 py-1 rounded-full shadow-lg border border-white/20">
            <span className="text-[#38BDF8] truncate max-w-[260px]">◀ A : {coastalParamsA.name}</span>
            <span className="text-white/40 shrink-0">|</span>
            <span className="text-[#FBBF24] truncate max-w-[260px]">B : {coastalParamsB.name} ▶</span>
          </div>
        </div>
      )}
      {coastalOpen && coastalDataset && !isFree3D && !isGoogle3D && (
        <CoastalRiskPanel
          dataset={coastalDataset}
          simA={coastalSimA}
          simB={coastalSimB}
          paramsA={coastalParamsA}
          paramsB={coastalParamsB}
          computing={coastalComputing}
          compareMode={coastalCompareMode}
          setCompareMode={setCoastalCompareMode}
          splitRatio={coastalSplitRatio}
          setSplitRatio={setCoastalSplitRatio}
          frameIdx={coastalFrameIdx}
          setFrameIdx={setCoastalFrameIdx}
          playingStorm={coastalPlayingStorm}
          setPlayingStorm={setCoastalPlayingStorm}
          showFlood={coastalShowFlood}
          setShowFlood={setCoastalShowFlood}
          showFlowArrows={coastalShowFlowArrows}
          setShowFlowArrows={setCoastalShowFlowArrows}
          showShorelines={coastalShowShorelines}
          setShowShorelines={setCoastalShowShorelines}
          showShorelineUncertainty={coastalShowUncertainty}
          setShowShorelineUncertainty={setCoastalShowUncertainty}
          showExposedAssets={coastalShowAssets}
          setShowExposedAssets={setCoastalShowAssets}
          reliabilityMode={coastalReliabilityMode}
          setReliabilityMode={setCoastalReliabilityMode}
          selectedBuildingId={coastalSelectedBldgId}
          setSelectedBuildingId={setCoastalSelectedBldgId}
          selectedRoadId={coastalSelectedRoadId}
          setSelectedRoadId={setCoastalSelectedRoadId}
          drawingCrossSection={coastalDrawingCross}
          setDrawingCrossSection={setCoastalDrawingCross}
          crossSectionPts={coastalCrossPts}
          setCrossSectionPts={setCoastalCrossPts}
          onApplyPresetPair={(a, b, cmp, focusRoadId) => {
            setCoastalParamsA({ ...a });
            setCoastalParamsB({ ...b });
            setCoastalCompareMode(cmp);
            if (focusRoadId) setCoastalSelectedRoadId(focusRoadId);
          }}
          onComputeScenario={(slot, nextParams) => {
            if (slot === 'A') setCoastalParamsA({ ...nextParams });
            else setCoastalParamsB({ ...nextParams });
          }}
          onChangeHorizon={(h: CoastalHorizon) => {
            const slrMap: Record<CoastalHorizon, number> = { ref: 0, '2050': 25, '2100': 75 };
            const duneMap: Record<CoastalHorizon, CoastalScenarioParams['duneProfile']> = {
              ref: 'actuel',
              '2050': 'recul_2050',
              '2100': 'recul_2100',
            };
            setCoastalParamsA((prev) => ({
              ...prev,
              horizon: h,
              slrCm: slrMap[h],
              duneProfile: duneMap[h],
              name: `Horizon ${h === 'ref' ? 'Référence' : h} (+${slrMap[h]} cm)`,
            }));
          }}
          onFocusPilot={() => {
            flyToCoordinates(coastalDataset.calcDomain.centerE, coastalDataset.calcDomain.centerN, 0.28);
          }}
          onFlyToPoint={(e, n, z = 0.55) => {
            flyToCoordinates(e, n, z);
          }}
          onClose={() => {
            setCoastalPlayingStorm(false);
            setCoastalOpen(false);
          }}
        />
      )}
      {isFree3D && !isGoogle3D && (
        <div
          ref={mount3dRef}
          className="w-full h-full cursor-grab active:cursor-grabbing"
          title="Clic gauche : orbiter 360° · Clic droit : déplacer · Molette : zoomer"
        />
      )}

      {isGoogle3D && (
        <Google3DMapView
          centerE={focusCoords.e}
          centerN={focusCoords.n}
          initialOrientation={orientation}
          initialRangeM={Math.max(380, Math.min(2400, Math.round(680 / Math.max(0.25, zoomRef.current))))}
          onExit={(lastCenter) => {
            setIsGoogle3D(false);
            if (lastCenter) {
              flyToCoordinates(lastCenter.e, lastCenter.n, Math.max(zoomRef.current, 0.72));
            }
          }}
        />
      )}

      {(initialLoading || loading3D) && (
        <div className="absolute inset-0 bg-[#111824]/15 backdrop-blur-[2px] flex items-center justify-center pointer-events-none z-20">
          <div className="bg-white/95 dark:bg-[#161F29]/95 text-[#141C24] dark:text-[#ECF2F8] px-5 py-3 rounded-xl shadow-lg border border-[#D8E0E8] dark:border-[#283544] flex items-center gap-3 text-sm font-medium">
            <div className="w-4 h-4 border-2 border-[#1D5B79] border-t-transparent rounded-full animate-spin" />
            <span>
              {loading3D ? 'Préparation de la maquette 3D…' : 'Chargement de la carte…'}
            </span>
          </div>
        </div>
      )}

      {error && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 z-30 bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] px-4 py-2 rounded-xl text-xs font-medium shadow-md flex items-center gap-2">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="p-0.5 hover:bg-[#FEE2E2] rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* CLEAN PUBLIC EXPLORATION TOP BAR */}
      <header className="absolute top-3.5 left-4 right-4 z-20 flex items-center justify-between gap-2 pointer-events-none">
        <div className="pointer-events-auto relative flex items-center gap-2 bg-white/94 dark:bg-[#141C24]/94 backdrop-blur-md border border-[#D8E0E8]/90 dark:border-[#283544] rounded-xl px-2.5 py-1.5 shadow-sm max-w-[75vw]">
          <MapPin className="w-3.5 h-3.5 text-[#1D5B79] shrink-0" />
          <select
            aria-label="Destination"
            value={selectedPlaceId}
            onChange={(e) => handleSelectPlace(e.target.value)}
            className="text-xs font-semibold bg-transparent text-[#141C24] dark:text-[#ECF2F8] pr-1 py-1 focus:outline-none cursor-pointer max-w-[230px] sm:max-w-[280px] truncate"
          >
            {EXPLORER_PLACES.map((p) => (
              <option key={p.id} value={p.id} className="text-[#141C24] bg-white">
                {p.label}
              </option>
            ))}
          </select>

          <div className="h-4 w-px bg-[#D8E0E8] dark:bg-[#283544] shrink-0" />

          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onFocus={() => setSearchOpen(true)}
              onBlur={() => window.setTimeout(() => setSearchOpen(false), 180)}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSearchOpen(true);
              }}
              onKeyDown={async (e) => {
                if (e.key === 'Escape') {
                  setSearchOpen(false);
                  return;
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  let list = searchResults;
                  if (list.length === 0 && searchQuery.trim().length >= 2) {
                    setSearching(true);
                    list = await searchGirondePlace(searchQuery);
                    setSearchResults(list);
                    setSearching(false);
                  }
                  if (list.length > 0) {
                    const hit = list[0];
                    setSearchQuery(hit.label);
                    setSearchOpen(false);
                    const targetZoom = hit.kind === 'housenumber' || hit.kind === 'street' ? 0.68 : 0.48;
                    flyToCoordinates(hit.centerE, hit.centerN, targetZoom);
                  } else {
                    setSearchOpen(true);
                  }
                }
              }}
              placeholder="Adresse, rue, commune…"
              className="w-36 sm:w-52 md:w-64 pl-7 pr-6 py-1 text-xs bg-[#F1F5F9]/80 dark:bg-[#1E2A36] text-[#141C24] dark:text-[#ECF2F8] placeholder:text-[#64748B] rounded-lg focus:outline-none focus:ring-1 focus:ring-[#1D5B79]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSearchResults([]);
                }}
                className="absolute right-1.5 text-[#64748B] hover:text-[#141C24] cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}

            {searchOpen && searchQuery.trim().length >= 2 && (
              <div className="absolute top-full left-0 min-w-[260px] right-0 mt-1.5 bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-lg overflow-hidden z-30">
                {searching && searchResults.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-[#64748B]">Recherche d'adresse…</div>
                ) : searchResults.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-[#64748B]">
                    Aucune adresse trouvée dans la zone Gironde
                  </div>
                ) : (
                  searchResults.map((res, i) => (
                    <button
                      key={`${res.centerE}_${res.centerN}_${i}`}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setSearchQuery(res.label);
                        setSearchOpen(false);
                        const targetZoom = res.kind === 'housenumber' || res.kind === 'street' ? 0.68 : 0.48;
                        flyToCoordinates(res.centerE, res.centerN, targetZoom);
                      }}
                      className="w-full text-left px-3 py-2 text-xs text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] truncate cursor-pointer border-b last:border-b-0 border-[#F1F5F9] dark:border-[#1E2A36]"
                    >
                      {res.label}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        </div>

        {/* ZOOM, RESET & PNG EXPORT */}
        <div className="pointer-events-auto flex items-center gap-1 bg-white/94 dark:bg-[#141C24]/94 backdrop-blur-md border border-[#D8E0E8]/90 dark:border-[#283544] rounded-xl px-2 py-1.5 shadow-sm shrink-0">
          {!isFree3D && (
            <>
              <button
                type="button"
                onClick={() => handleZoomStep(0.72)}
                title="Dézoomer"
                className="p-1.5 text-[#526273] hover:text-[#141C24] hover:bg-[#EDF2F7] rounded-lg cursor-pointer"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => handleZoomStep(1.4)}
                title="Zoomer"
                className="p-1.5 text-[#526273] hover:text-[#141C24] hover:bg-[#EDF2F7] rounded-lg cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
              <div className="h-4 w-px bg-[#D8E0E8] dark:bg-[#283544] mx-0.5" />
            </>
          )}

          <button
            type="button"
            onClick={handleResetView}
            title="Vue globale de toute la zone"
            className="p-1.5 text-[#526273] hover:text-[#141C24] hover:bg-[#EDF2F7] rounded-lg cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>

          {ENABLE_DEV_STUDIO_TOOLS && (
            <button
              type="button"
              onClick={() => void handleOpenStylizeStudio()}
              disabled={stylizeBusy}
              title="Studio pilote Miniworld 2K & intégration de visuels de projets"
              className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-white bg-[#B45309] hover:bg-[#92400E] disabled:opacity-60 rounded-lg whitespace-nowrap cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>{stylizeBusy ? 'Génération 2K…' : 'Miniworld / Projet'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleExportPng}
            title="Exporter l'image affichée en PNG"
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] rounded-lg whitespace-nowrap cursor-pointer"
          >
            <Camera className="w-3.5 h-3.5" />
            <span>PNG</span>
          </button>

          <button
            type="button"
            onClick={() => setAboutOpen(true)}
            title="À propos, sources de données, crédits Villes Vivantes et licence CC BY-SA 4.0"
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36] rounded-lg whitespace-nowrap cursor-pointer"
          >
            <Info className="w-3.5 h-3.5 text-[#1D5B79] dark:text-[#7EC4E0]" />
            <span className="hidden sm:inline">À propos</span>
          </button>
        </div>
      </header>

      {/* BOTTOM FLOATING DOCK */}
      <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 max-w-[96vw] flex flex-col items-center gap-2">
        {showAdjustments && (
          <div className="w-[min(580px,92vw)] bg-white/95 dark:bg-[#141C24]/95 backdrop-blur-md border border-[#D8E0E8] dark:border-[#283544] rounded-xl p-3.5 shadow-lg space-y-3 text-xs text-[#141C24] dark:text-[#ECF2F8]">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E2E8F0] dark:border-[#243140]">
              <span className="font-semibold flex items-center gap-1.5">
                <Sun className="w-3.5 h-3.5 text-[#D97706]" />
                <span>
                  Éphéméride ({solarGeo.latDeg.toFixed(2)}°N, {Math.abs(solarGeo.lonDeg).toFixed(2)}°{solarGeo.lonDeg < 0 ? 'O' : 'E'})
                </span>
              </span>
              <span className="font-mono text-[11px] tabular-nums text-[#526273] dark:text-[#93A5B8]">
                Haut. {solarReadout.elevationDeg.toFixed(1)}° · Az. {Math.round(solarReadout.azimuthDeg)}° ({formatCompassDir(solarReadout.azimuthDeg)}) · UTC+{solarReadout.utcOffset}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E2E8F0] dark:border-[#243140]">
              <span className="font-semibold flex items-center gap-1.5">
                <Waves className="w-3.5 h-3.5 text-[#0E7490]" />
                <span>
                  Marée {tideReadout.portLabel} {tideReadout.isOfficialShom ? '(SHOM officiel)' : '(harmonique)'}
                </span>
              </span>
              <span className="font-mono text-[11px] tabular-nums text-[#526273] dark:text-[#93A5B8]">
                {tideReadout.heightM.toFixed(2)} m ZH · Coeff {tideReadout.coeff} · {tideReadout.trend}
                {tideReadout.nextEventLabel ? ` · Proch. ${tideReadout.nextEventLabel}` : ''}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E2E8F0] dark:border-[#243140]">
              <span className="text-[11px] text-[#526273] dark:text-[#93A5B8]">
                Lever {formatHourLabel(solarReadout.sunriseHour)} · Coucher {formatHourLabel(solarReadout.sunsetHour)}
              </span>
              <div className="flex items-center gap-1 bg-[#EDF2F7] dark:bg-[#1E2A36] p-0.5 rounded-lg">
                {(
                  [
                    { label: '21 déc (Hiver)', date: '2026-12-21', h: 15.25 },
                    { label: '20 mars', date: '2026-03-20', h: 16.5 },
                    { label: '21 juin (Été)', date: '2026-06-21', h: 19.5 },
                    { label: '22 sept', date: '2026-09-22', h: 17.5 },
                  ] as const
                ).map((s) => (
                  <button
                    key={s.date}
                    type="button"
                    onClick={() => {
                      setLiveNowMode(false);
                      setPlayingSun(false);
                      setSolarDate(s.date);
                      setHour(s.h);
                    }}
                    className={`px-2 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                      solarDate === s.date
                        ? 'bg-white dark:bg-[#141C24] text-[#141C24] dark:text-white shadow-xs'
                        : 'text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24]'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5 pb-2 border-b border-[#E2E8F0] dark:border-[#243140]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold flex items-center gap-1.5">
                  <Flame className="w-3.5 h-3.5 text-[#C2592B]" />
                  <span>Scénario territorial</span>
                </span>
                <div className="flex items-center gap-1 bg-[#EDF2F7] dark:bg-[#1E2A36] p-0.5 rounded-lg">
                  {(
                    [
                      { id: 'actuel', label: 'État actuel' },
                      { id: 'post-incendie', label: 'Post-incendie 2026' },
                    ] as Array<{ id: LabScenarioMode; label: string }>
                  ).map((sc) => (
                    <button
                      key={sc.id}
                      type="button"
                      onClick={() => setScenario(sc.id)}
                      className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors cursor-pointer ${
                        scenario === sc.id
                          ? 'bg-white dark:bg-[#141C24] text-[#141C24] dark:text-white shadow-xs'
                          : 'text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24]'
                      }`}
                    >
                      {sc.label}
                    </button>
                  ))}
                </div>
              </div>
              {scenario === 'post-incendie' && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#7C3A1E] dark:text-[#F0B290] bg-[#FDF2EC] dark:bg-[#2A1B14] rounded-lg px-2.5 py-1.5">
                  <span>
                    Périmètres officiels Copernicus EFFIS 2026
                    {effis2026Meta
                      ? ` · ${effis2026Meta.fireCount} foyers (${effis2026Meta.totalAreaHa.toLocaleString('fr-FR')} ha)`
                      : ' · Le Porge / Médoc'}
                  </span>
                  <button
                    type="button"
                    onClick={() => flyToCoordinates(382880, 6423830, 0.028)}
                    className="px-2 py-0.5 rounded bg-[#C2592B] text-white font-medium hover:bg-[#A64820] cursor-pointer whitespace-nowrap"
                  >
                    Voir la zone brûlée
                  </button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <label className="space-y-1">
                <div className="flex justify-between text-[11px] text-[#526273]">
                  <span>Ombres portées</span>
                  <span className="font-mono tabular-nums">{Math.round(shadowStrength * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={shadowStrength}
                  onChange={(e) => setShadowStrength(Number(e.target.value))}
                  className="w-full accent-[#1D5B79]"
                />
              </label>

              <label className="space-y-1">
                <div className="flex justify-between text-[11px] text-[#526273]">
                  <span>Brume Bassin</span>
                  <span className="font-mono tabular-nums">{Math.round(mistDensity * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={0.85}
                  step={0.02}
                  value={mistDensity}
                  onChange={(e) => setMistDensity(Number(e.target.value))}
                  className="w-full accent-[#1D5B79]"
                />
              </label>

              <label className="space-y-1">
                <div className="flex justify-between text-[11px] text-[#526273]">
                  <span>Touche peinte</span>
                  <span className="font-mono tabular-nums">{painterlyStrength.toFixed(1)}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={2.0}
                  step={0.1}
                  value={painterlyStrength}
                  onChange={(e) => setPainterlyStrength(Number(e.target.value))}
                  className="w-full accent-[#1D5B79]"
                />
              </label>

              <label className="space-y-1">
                <div className="flex justify-between text-[11px] text-[#526273]">
                  <span>Arêtes / Encre</span>
                  <span className="font-mono tabular-nums">{Math.round(outlineStrength * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1.4}
                  step={0.05}
                  value={outlineStrength}
                  onChange={(e) => setOutlineStrength(Number(e.target.value))}
                  className="w-full accent-[#1D5B79]"
                />
              </label>
            </div>

            <div className="pt-2 border-t border-[#E2E8F0] dark:border-[#243140] space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold flex items-center gap-1.5">
                  <Aperture className="w-3.5 h-3.5 text-[#1D5B79]" />
                  <span>Optique Tilt-Shift &amp; Nuages volumétriques</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (cloudAmount < 0.05) setCloudAmount(0.56);
                    setCloudSeed((s) => Number(((s * 1.618 + 0.73) % 97).toFixed(3)));
                  }}
                  title="Générer une nouvelle formation de nuages"
                  className="flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md bg-[#EDF2F7] dark:bg-[#1E2A36] text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#E2E8F0] cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Nouveau ciel</span>
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
                <label className="space-y-1">
                  <div className="flex justify-between text-[11px] text-[#526273]">
                    <span>Tilt-Shift</span>
                    <span className="font-mono tabular-nums">{Math.round(tiltShiftAmount * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.02}
                    value={tiltShiftAmount}
                    onChange={(e) => setTiltShiftAmount(Number(e.target.value))}
                    className="w-full accent-[#1D5B79]"
                  />
                </label>

                <label className="space-y-1">
                  <div className="flex justify-between text-[11px] text-[#526273]">
                    <span>Hauteur focus</span>
                    <span className="font-mono tabular-nums">{Math.round(tiltFocusY * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0.15}
                    max={0.85}
                    step={0.01}
                    value={tiltFocusY}
                    onChange={(e) => setTiltFocusY(Number(e.target.value))}
                    className="w-full accent-[#1D5B79]"
                  />
                </label>

                <label className="space-y-1">
                  <div className="flex justify-between text-[11px] text-[#526273]">
                    <span>Bande nette</span>
                    <span className="font-mono tabular-nums">{Math.round(tiltFocusBand * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0.05}
                    max={0.45}
                    step={0.01}
                    value={tiltFocusBand}
                    onChange={(e) => setTiltFocusBand(Number(e.target.value))}
                    className="w-full accent-[#1D5B79]"
                  />
                </label>

                <label className="space-y-1">
                  <div className="flex justify-between text-[11px] text-[#526273]">
                    <span>Nuages</span>
                    <span className="font-mono tabular-nums">{Math.round(cloudAmount * 100)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.02}
                    value={cloudAmount}
                    onChange={(e) => setCloudAmount(Number(e.target.value))}
                    className="w-full accent-[#1D5B79]"
                  />
                </label>

                <label className="space-y-1">
                  <div className="flex justify-between text-[11px] text-[#526273]">
                    <span>Altitude</span>
                    <span className="font-mono tabular-nums">{Math.round(120 + cloudAltitude * 280)}m</span>
                  </div>
                  <input
                    type="range"
                    min={0.1}
                    max={1.0}
                    step={0.02}
                    value={cloudAltitude}
                    onChange={(e) => setCloudAltitude(Number(e.target.value))}
                    className="w-full accent-[#1D5B79]"
                  />
                </label>

                <label className="space-y-1">
                  <div className="flex justify-between text-[11px] text-[#526273]">
                    <span>Vitesse</span>
                    <span className="font-mono tabular-nums">{cloudSpeed.toFixed(1)}×</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={3}
                    step={0.05}
                    value={cloudSpeed}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      setCloudSpeed(v);
                      if (v > 0.05 && cloudAmount < 0.05) setCloudAmount(0.56);
                    }}
                    className="w-full accent-[#1D5B79]"
                  />
                </label>

                <label className="space-y-1">
                  <div className="flex justify-between text-[11px] text-[#526273]">
                    <span>Sens du vent</span>
                    <span className="font-mono tabular-nums">
                      → {formatCompassDir(cloudWindDeg)} ({Math.round(cloudWindDeg)}°)
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={355}
                    step={5}
                    value={cloudWindDeg}
                    onChange={(e) => {
                      setCloudWindDeg(Number(e.target.value));
                      if (cloudAmount < 0.05) setCloudAmount(0.56);
                    }}
                    className="w-full accent-[#1D5B79]"
                  />
                </label>
              </div>
            </div>
          </div>
        )}

        {/* Compact Single-Row Primary Dock */}
        <div
          className={`bg-white/95 dark:bg-[#141C24]/95 ${isFree3D ? '' : 'backdrop-blur-md'} border border-[#D8E0E8]/90 dark:border-[#283544] rounded-2xl px-2.5 py-1.5 shadow-lg flex items-center gap-2 overflow-x-auto max-w-[96vw]`}
        >
          <div className="flex items-center gap-1 shrink-0">
            <Compass className="w-3.5 h-3.5 text-[#526273] hidden md:block" />
            <div className="flex items-center gap-0.5 bg-[#EDF2F7] dark:bg-[#1E2A36] p-0.5 rounded-lg">
              {ORIENTATIONS.map((o) => (
                <button
                  key={o}
                  type="button"
                  onClick={() => {
                    setOrientation(o);
                    if (isFree3D) {
                      setIsFree3D(false);
                    }
                  }}
                  className={`px-2 py-1 text-xs font-semibold rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                    orientation === o && !isFree3D
                      ? 'bg-[#1D5B79] text-white shadow-xs'
                      : 'text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24]'
                  }`}
                >
                  {o}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => {
                if (isFree3D) setIsFree3D(false);
                setIsGoogle3D(true);
              }}
              title="Comparer avec la vue 3D photoréaliste Google Maps sur ce secteur (façades, toitures et monuments réels)"
              className="flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-lg whitespace-nowrap transition-colors cursor-pointer bg-[#EEF6FB] dark:bg-[#162736] text-[#1D5B79] dark:text-[#7EC4E0] border border-[#C6DFEE] dark:border-[#24455E] hover:bg-[#DCEEF9] dark:hover:bg-[#1E3548]"
            >
              <Globe className="w-3.5 h-3.5" />
              <span>Google 3D</span>
            </button>
          </div>

          <div className="h-4 w-px bg-[#D8E0E8] dark:bg-[#283544] shrink-0" />

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setPlayingSun(false);
                setLiveNowMode((v) => !v);
              }}
              title="Synchroniser la carte sur l'heure et la marée actuelles"
              className={`flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-lg whitespace-nowrap transition-colors cursor-pointer ${
                liveNowMode
                  ? 'bg-[#0E7490] text-white shadow-xs'
                  : 'bg-[#EDF2F7] dark:bg-[#1E2A36] text-[#1D5B79] dark:text-[#7EC4E0] hover:bg-[#E2E8F0]'
              }`}
            >
              <Clock className="w-3 h-3 shrink-0" />
              <span>Direct</span>
            </button>
            <label className="flex items-center gap-1 bg-[#EDF2F7] dark:bg-[#1E2A36] rounded-lg px-2 py-1 text-[11px] text-[#141C24] dark:text-[#ECF2F8]">
              <Calendar className="w-3 h-3 text-[#526273] shrink-0" />
              <input
                ref={dateInputRef}
                aria-label="Date solaire"
                type="date"
                value={solarDate}
                onChange={(e) => {
                  if (e.target.value) {
                    setLiveNowMode(false);
                    solarDateRef.current = e.target.value;
                    setSolarDate(e.target.value);
                  }
                }}
                className="bg-transparent text-[11px] font-mono tabular-nums focus:outline-none cursor-pointer"
              />
            </label>
            <button
              type="button"
              onClick={() => {
                setLiveNowMode(false);
                setPlayingSun((p) => !p);
              }}
              title={playingSun ? 'Pause soleil' : 'Animer la course du soleil et la marée'}
              className="p-1.5 rounded-lg bg-[#EDF2F7] dark:bg-[#1E2A36] text-[#141C24] dark:text-white hover:bg-[#E2E8F0] cursor-pointer"
            >
              {playingSun ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
            <Sun className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
            <input
              ref={hourInputRef}
              aria-label="Heure du soleil"
              type="range"
              min={0.0}
              max={23.95}
              step={0.01}
              defaultValue={hour}
              onChange={(e) => {
                const nextH = Number(e.target.value);
                setLiveNowMode(false);
                setPlayingSun(false);
                hourRef.current = nextH;
                setHour(nextH);
              }}
              className="w-20 sm:w-24 accent-[#D97706] cursor-pointer"
            />
            <span
              ref={hourLabelRef}
              title={`Hauteur solaire ${solarReadout.elevationDeg.toFixed(1)}° · Azimut ${Math.round(solarReadout.azimuthDeg)}° (${formatCompassDir(solarReadout.azimuthDeg)})`}
              className="text-[11px] font-mono tabular-nums text-[#526273] dark:text-[#93A5B8] whitespace-nowrap min-w-[68px]"
            />
            <span
              title={`${tideReadout.isOfficialShom ? 'Marée officielle SHOM' : 'Marée astronomique'} · ${tideReadout.portLabel} : ${tideReadout.heightM.toFixed(2)} m ZH · ${tideReadout.trend} · Coeff ${tideReadout.coeff}${tideReadout.nextEventLabel ? ` · Prochaine ${tideReadout.nextEventLabel}` : ''}`}
              className="flex items-center gap-1 text-[11px] font-mono tabular-nums text-[#1D5B79] dark:text-[#7EC4E0] bg-[#EDF2F7] dark:bg-[#1E2A36] rounded-lg px-2 py-1 whitespace-nowrap"
            >
              <Waves className="w-3 h-3 shrink-0" />
              <span ref={tideLabelRef} className="min-w-[48px]" />
            </span>
          </div>

          <div className="h-4 w-px bg-[#D8E0E8] dark:bg-[#283544] shrink-0" />

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                const next = !coastalOpen;
                setCoastalOpen(next);
                if (next) {
                  setIsFree3D(false);
                  setIsGoogle3D(false);
                  flyToCoordinates(363500, 6403800, 0.28);
                } else {
                  setCoastalPlayingStorm(false);
                }
              }}
              title="Simulation recul du trait de côte (2050/2100) et submersion marine 2D (Cap Ferret)"
              className={`flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded-lg whitespace-nowrap transition-colors cursor-pointer ${
                coastalOpen
                  ? 'bg-[#0284C7] text-white shadow-xs'
                  : 'bg-[#EEF6FB] dark:bg-[#162736] text-[#0369A1] dark:text-[#7DD3FC] border border-[#BAE6FD] dark:border-[#24455E] hover:bg-[#E0F2FE]'
              }`}
            >
              <Waves className="w-3.5 h-3.5 shrink-0" />
              <span>Littoral</span>
            </button>

            <button
              type="button"
              onClick={() => setShowTransportOverlay((v) => !v)}
              title="Afficher / masquer le réseau discret des routes et voies ferrées au dézoom"
              className={`flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-lg whitespace-nowrap transition-colors cursor-pointer ${
                showTransportOverlay
                  ? 'bg-[#1D5B79] text-white shadow-xs'
                  : 'text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36]'
              }`}
            >
              <Route className="w-3.5 h-3.5 shrink-0" />
              <span>Voies</span>
            </button>

            <button
              type="button"
              onClick={() => setTiltShiftAmount((v) => (v > 0.02 ? 0 : 0.62))}
              title="Activer / désactiver l'effet optique Tilt-Shift"
              className={`flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-lg whitespace-nowrap transition-colors cursor-pointer ${
                tiltShiftAmount > 0.02
                  ? 'bg-[#1D5B79] text-white shadow-xs'
                  : 'text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36]'
              }`}
            >
              <Aperture className="w-3.5 h-3.5 shrink-0" />
              <span>Tilt-Shift</span>
            </button>

            <button
              type="button"
              onClick={() => setCloudAmount((v) => (v > 0.02 ? 0 : 0.56))}
              title="Activer / désactiver les nuages cumulus"
              className={`flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-lg whitespace-nowrap transition-colors cursor-pointer ${
                cloudAmount > 0.02
                  ? 'bg-[#1D5B79] text-white shadow-xs'
                  : 'text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36]'
              }`}
            >
              <Cloud className="w-3.5 h-3.5 shrink-0" />
              <span>Nuages</span>
            </button>

            <button
              type="button"
              onClick={() => setShowAdjustments((v) => !v)}
              className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 cursor-pointer ${
                showAdjustments || scenario !== 'actuel'
                  ? 'bg-[#1D5B79] text-white'
                  : 'text-[#141C24] dark:text-[#ECF2F8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36]'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Réglages</span>
            </button>
          </div>
        </div>
      </div>

      {/* LIVE PINNED MINIWORLD / PROJET AVANT-APRÈS SWITCH ON THE MAP */}
      {ENABLE_DEV_STUDIO_TOOLS && pilotOverlayMeta && !isFree3D && orientation === pilotOverlayMeta.orientation && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-30 flex items-center gap-1.5 bg-white/95 dark:bg-[#141C24]/95 backdrop-blur-md border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-lg px-2 py-1 text-xs">
          <Layers className="w-3.5 h-3.5 text-[#B45309] ml-1 shrink-0" />
          <button
            type="button"
            onClick={() => pilotOverlayMeta.visible && togglePilotOverlayVisibility()}
            className={`px-2.5 py-1 rounded-lg font-medium transition cursor-pointer ${
              !pilotOverlayMeta.visible
                ? 'bg-[#1D5B79] text-white'
                : 'text-[#526273] dark:text-[#93A5B8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36]'
            }`}
          >
            Existant
          </button>
          <button
            type="button"
            onClick={() => !pilotOverlayMeta.visible && togglePilotOverlayVisibility()}
            className={`px-2.5 py-1 rounded-lg font-medium transition cursor-pointer ${
              pilotOverlayMeta.visible
                ? 'bg-[#B45309] text-white'
                : 'text-[#526273] dark:text-[#93A5B8] hover:bg-[#EDF2F7] dark:hover:bg-[#1E2A36]'
            }`}
          >
            {pilotOverlayMeta.hasProject ? 'Projet 2K' : 'Miniworld 2K'}
          </button>
          <button
            type="button"
            onClick={clearPilotOverlay}
            title="Retirer la dalle pilote épinglée"
            className="p-1 text-[#64748B] hover:text-[#141C24] dark:hover:text-white rounded-lg cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* DEV-ONLY MINIWORLD 2K + PROJECT VISUAL STUDIO MODAL (excluded from public GitHub Pages builds) */}
      {ENABLE_DEV_STUDIO_TOOLS && stylizeOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/65 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => !stylizeBusy && setStylizeOpen(false)}
        >
          <div
            className="w-full max-w-[960px] max-h-[92vh] overflow-y-auto bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] rounded-2xl shadow-2xl p-4 sm:p-5 space-y-4 text-[#141C24] dark:text-[#ECF2F8]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 border-b border-[#E2E8F0] dark:border-[#243140] pb-3">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[#B45309]" />
                <h2 className="text-sm font-semibold">
                  Studio Pilote · Maquette Miniworld 2K &amp; Intégration de Projets
                </h2>
              </div>
              <button
                type="button"
                onClick={() => !stylizeBusy && setStylizeOpen(false)}
                className="p-1 text-[#64748B] hover:text-[#141C24] dark:hover:text-white rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Studio Configuration Controls */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 bg-[#F8FAFC] dark:bg-[#0F1720] border border-[#E2E8F0] dark:border-[#243140] rounded-xl p-3">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#334155] dark:text-[#CBD5E1]">Style de rendu 2K</span>
                  <div className="flex items-center gap-1 bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] rounded-lg p-0.5 text-xs">
                    <button
                      type="button"
                      onClick={() => setStylizeStylePreset('miniworld')}
                      className={`px-2.5 py-1 rounded-md font-medium cursor-pointer ${
                        stylizeStylePreset === 'miniworld'
                          ? 'bg-[#B45309] text-white'
                          : 'text-[#526273] dark:text-[#93A5B8]'
                      }`}
                    >
                      Maquette Miniworld
                    </button>
                    <button
                      type="button"
                      onClick={() => setStylizeStylePreset('ligne-claire')}
                      className={`px-2.5 py-1 rounded-md font-medium cursor-pointer ${
                        stylizeStylePreset === 'ligne-claire'
                          ? 'bg-[#1D5B79] text-white'
                          : 'text-[#526273] dark:text-[#93A5B8]'
                      }`}
                    >
                      Ligne Claire
                    </button>
                  </div>
                </div>

                <label className="flex items-center gap-2 text-xs text-[#475569] dark:text-[#94A3B8] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stylizeUseIgnOrtho}
                    onChange={(e) => setStylizeUseIgnOrtho(e.target.checked)}
                    className="accent-[#B45309] rounded"
                  />
                  <span>Projeter la vraie photo IGN BD ORTHO 20 cm/px sur le LiDAR 3D (verrou 1:1 sans dérive)</span>
                </label>

                <label className="flex items-center gap-2 text-xs text-[#475569] dark:text-[#94A3B8] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stylizeUsePanoramax}
                    onChange={(e) => setStylizeUsePanoramax(e.target.checked)}
                    className="accent-[#B45309] rounded"
                  />
                  <span>Utiliser les photos terrain Panoramax (façades &amp; matériaux réels)</span>
                </label>

                <label className="flex items-center gap-2 text-xs text-[#475569] dark:text-[#94A3B8] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stylizeNeutralLighting}
                    onChange={(e) => setStylizeNeutralLighting(e.target.checked)}
                    className="accent-[#B45309] rounded"
                  />
                  <span>Albédos diffus neutres (sans ombre figée, pour ombres dynamiques WebGL)</span>
                </label>

                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleRunStylizeTest()}
                    disabled={stylizeBusy}
                    className="flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#B45309] hover:bg-[#92400E] disabled:opacity-60 text-white text-xs font-semibold cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{stylizeBusy ? 'Génération 2K en cours…' : 'Générer ce secteur (2K)'}</span>
                  </button>
                  {stylizeResult && !stylizeBusy && !stylizeResult.capturedIs3D && (
                    <button
                      type="button"
                      onClick={() => void pinStylizeResultToMap()}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1D5B79] hover:bg-[#174A63] text-white text-xs font-semibold cursor-pointer"
                    >
                      <Layers className="w-3.5 h-3.5" />
                      <span>Épingler sur la carte</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Project visual injection */}
              <div className="space-y-2 border-t md:border-t-0 md:border-l border-[#E2E8F0] dark:border-[#243140] pt-2.5 md:pt-0 md:pl-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#334155] dark:text-[#CBD5E1]">
                    Visuels de projet à intégrer (optionnel)
                  </span>
                  <label className="flex items-center gap-1 px-2 py-1 rounded-lg bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] text-[11px] font-medium text-[#1D5B79] dark:text-[#7DD3FC] hover:bg-[#EDF2F7] cursor-pointer">
                    <Upload className="w-3 h-3" />
                    <span>Importer (max 2)</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        void handleUploadProjectVisuals(e.target.files);
                        e.target.value = '';
                      }}
                    />
                  </label>
                </div>

                {stylizeProjectImages.length > 0 && (
                  <div className="flex items-center gap-2">
                    {stylizeProjectImages.map((src, idx) => (
                      <div key={idx} className="relative group">
                        <img
                          src={src}
                          alt={`Visuel projet ${idx + 1}`}
                          className="h-12 w-16 object-cover rounded-lg border border-[#D8E0E8] dark:border-[#283544]"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setStylizeProjectImages((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-[#0F172A] text-white flex items-center justify-center text-[10px] cursor-pointer"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <input
                  type="text"
                  value={stylizeProjectBrief}
                  onChange={(e) => setStylizeProjectBrief(e.target.value)}
                  placeholder="Ex : Remplacer la parcelle centrale par cet immeuble bois/pierre R+4 avec parc…"
                  className="w-full px-2.5 py-1.5 text-xs rounded-lg bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] text-[#141C24] dark:text-white placeholder:text-[#94A3B8] focus:outline-none focus:ring-1 focus:ring-[#B45309]"
                />
              </div>
            </div>

            {stylizeBusy && (
              <div className="py-8 flex flex-col items-center justify-center gap-3 text-xs text-[#526273] dark:text-[#93A5B8]">
                <div className="w-6 h-6 border-2 border-[#B45309] border-t-transparent rounded-full animate-spin" />
                <span>
                  Synthèse 2K {stylizeStylePreset === 'miniworld' ? 'Maquette Miniworld' : 'Ligne Claire'} en cours…
                </span>
                {stylizeBeforeUrl && (
                  <img
                    src={stylizeBeforeUrl}
                    alt="Capture de la vue courante"
                    className="w-48 h-48 object-cover rounded-xl border border-[#D8E0E8] dark:border-[#283544] opacity-75"
                  />
                )}
              </div>
            )}

            {stylizeError && (
              <div className="bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] px-3.5 py-2.5 rounded-xl text-xs">
                {stylizeError}
              </div>
            )}

            {!stylizeResult && !stylizeBusy && stylizeBeforeUrl && (
              <div className="space-y-2">
                <div className="text-xs text-[#526273] dark:text-[#93A5B8]">
                  Cadrage source capturé (base 3D IGN/LiDAR corrigée) :
                </div>
                <div className="relative w-full max-w-[440px] aspect-square mx-auto rounded-xl overflow-hidden border border-[#D8E0E8] dark:border-[#283544] bg-[#E6E0D4]">
                  <img
                    src={stylizeBeforeUrl}
                    alt="Cadrage source de la carte"
                    className="w-full h-full object-contain"
                  />
                </div>
              </div>
            )}

            {stylizeResult && !stylizeBusy && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#526273] dark:text-[#93A5B8]">
                  <span>
                    {stylizeResult.label} · {stylizeResult.panoramaxCount} photo(s) Panoramax ·{' '}
                    {(stylizeResult.durationMs / 1000).toFixed(1)} s · 2K
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleRunStylizeTest()}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#EDF2F7] dark:bg-[#1E2A36] text-[#141C24] dark:text-white font-medium hover:bg-[#E2E8F0] cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Relancer</span>
                    </button>
                    <a
                      href={stylizeResult.afterUrl}
                      download={`${stylizeResult.stylePreset}_2k_${selectedPlaceId}.png`}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#1D5B79] text-white font-medium hover:bg-[#174A63]"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Télécharger PNG 2K</span>
                    </a>
                  </div>
                </div>

                <div className="relative w-full aspect-square max-h-[58vh] mx-auto rounded-xl overflow-hidden border border-[#D8E0E8] dark:border-[#283544] bg-[#E6E0D4]">
                  <img
                    src={stylizeResult.beforeUrl}
                    alt="Base 3D IGN actuelle"
                    className="absolute inset-0 w-full h-full object-contain"
                  />
                  <div
                    className="absolute inset-0 overflow-hidden"
                    style={{ clipPath: `inset(0 0 0 ${stylizeSplit}%)` }}
                  >
                    <img
                      src={stylizeResult.afterUrl}
                      alt="Rendu Miniworld 2K"
                      className="w-full h-full object-contain"
                    />
                  </div>
                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-white shadow"
                    style={{ left: `${stylizeSplit}%` }}
                  />
                  <span className="absolute top-2 left-2 px-2 py-0.5 text-[11px] font-semibold bg-black/65 text-white rounded">
                    Base IGN
                  </span>
                  <span className="absolute top-2 right-2 px-2 py-0.5 text-[11px] font-semibold bg-[#B45309]/90 text-white rounded">
                    {stylizeResult.hasProject
                      ? 'Projet 2K'
                      : stylizeResult.stylePreset === 'miniworld'
                        ? 'Miniworld 2K'
                        : 'Ligne Claire 2K'}
                  </span>
                </div>

                <div className="flex items-center gap-3 text-xs">
                  <span className="text-[#526273] whitespace-nowrap">Avant / Après</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={stylizeSplit}
                    onChange={(e) => setStylizeSplit(Number(e.target.value))}
                    className="w-full accent-[#B45309]"
                  />
                </div>

                {(stylizeResult.ignOrthoThumb || stylizeResult.panoramaxThumbs.length > 0) && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-[#526273]">
                      Sources réelles injectées ({stylizeResult.ignOrthoThumb ? `IGN BD ORTHO ${stylizeResult.spanM} m` : 'Sans ortho'}
                      {stylizeResult.panoramaxThumbs.length > 0 ? ` · ${stylizeResult.panoramaxThumbs.length} photo(s) Panoramax` : ''}) :
                    </div>
                    <div className="flex items-center gap-2 overflow-x-auto pb-1">
                      {stylizeResult.ignOrthoThumb && (
                        <div className="relative shrink-0">
                          <img
                            src={stylizeResult.ignOrthoThumb}
                            alt="Orthophoto aérienne IGN BD ORTHO 20 cm/px"
                            className="h-16 w-16 object-cover rounded-lg border border-[#B45309]/50"
                          />
                          <span className="absolute bottom-0.5 left-0.5 right-0.5 text-[9px] text-center font-semibold bg-black/70 text-white rounded px-0.5 truncate">
                            IGN Ortho
                          </span>
                        </div>
                      )}
                      {stylizeResult.panoramaxThumbs.map((src, idx) => (
                        <img
                          key={idx}
                          src={src}
                          alt={`Panoramax ${idx + 1}`}
                          className="h-16 w-24 object-cover rounded-lg border border-[#D8E0E8] dark:border-[#283544] shrink-0"
                        />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      <AboutModal open={aboutOpen} onClose={() => setAboutOpen(false)} />
    </div>
  );
}
