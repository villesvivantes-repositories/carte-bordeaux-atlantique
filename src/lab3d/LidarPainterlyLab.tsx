import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import {
  Aperture,
  Box,
  Calendar,
  Camera,
  Clock,
  Cloud,
  Compass,
  Flame,
  Hand,
  MapPin,
  Minus,
  Orbit,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sun,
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
  synthesizeIgnVectorMultipass,
  type DecodedBathyPack,
  type DecodedDsmPack,
  type VectorLayerPackClient,
} from './ignMultipassSynthesizer';
import type { MultipassOrientationBitmaps } from './multipassZipLoader';
import {
  FreeOrbit3DScene,
  type CameraProjectionMode,
  type FreeOrbitTileInput,
  type Navigation3DMode,
} from './FreeOrbit3DScene';
import {
  CANONICAL_HD_SPAN_M,
  EMPTY_VECTOR_PACK,
  enumerateLodTilesInBounds,
  EXPLORER_PLACES,
  fetchTidesJson,
  fetchTileBathyBuffer,
  fetchTileDsmBuffer,
  fetchTileVectorsJson,
  GIRONDE_BOUNDS,
  loadTileOrthoImage,
  OVERVIEW_SPAN_M,
  REGIONAL_SPAN_M,
  searchGirondePlace,
  type ExplorerPlace,
  type GeocodeResultClient,
  type PyramidLodLevel,
  type PyramidTileSpec,
} from './tileDataSource';
import type { MapOrientation } from '../shared/types';

export interface LidarPainterlyLabProps {
  initialCenterE?: number;
  initialCenterN?: number;
  onBackToStudio?: () => void;
}

const GLOBAL_MIN_MNT = 0;
const GLOBAL_MAX_ELEV_SPAN = 68;
const MIN_ZOOM = 0.011;
const MAX_ZOOM = 10.0;
const LOD1_ENTER_ZOOM = 0.036;
const LOD1_EXIT_ZOOM = 0.028;
const LOD2_ENTER_ZOOM = 0.22;
const LOD2_EXIT_ZOOM = 0.16;
const HD_PROMOTE_ZOOM = 1.45;

const DA_MODES: Array<{ id: PainterlyDaMode; label: string }> = [
  { id: 'gouache', label: 'Gouache' },
  { id: 'ligne-claire', label: 'Ligne Claire' },
  { id: 'aquarelle', label: 'Aquarelle' },
  { id: 'pixel', label: 'Pixel Iso' },
];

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
  tileScale: number;
  centerE: number;
  centerN: number;
  px: number;
  offsetU: number;
  offsetV: number;
  depthFwd: number;
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  uniforms: MultipassShaderUniforms;
  textures: THREE.Texture[];
}

interface TileUploadItem {
  spec: PyramidTileSpec;
  px: number;
  bitmaps: MultipassOrientationBitmaps;
  offsetU: number;
  offsetV: number;
  depthFwd: number;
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

  const cosHa0 = Math.cos(90.833 * DEG2RAD) / (cosL * cosD) - Math.tan(latRad) * Math.tan(declRad);
  const ha0Deg = Math.acos(Math.max(-1, Math.min(1, cosHa0))) * RAD2DEG;
  const solarNoonMin = 720 - 4 * lonDeg - eotMin + 60 * utcOffset;
  const sunriseHour = Math.max(0, (solarNoonMin - ha0Deg * 4) / 60);
  const sunsetHour = Math.min(24, (solarNoonMin + ha0Deg * 4) / 60);

  const isNight = elevationDeg < 0.2;
  const effElevRad = Math.max(2.2, elevationDeg) * DEG2RAD;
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

  if (isNight) {
    return {
      sunDir,
      sunDir2D,
      heightRaySlope,
      elevationDeg,
      azimuthDeg,
      sunriseHour,
      sunsetHour,
      utcOffset,
      sunColor: new THREE.Color('#6f8fc2'),
      skyColor: new THREE.Color('#47628f'),
      shadowTint: new THREE.Color('#2c3e5e'),
      mistColor: new THREE.Color('#2c3e56'),
      sunPower: 0.24,
      ambientPower: 0.42,
    };
  }

  const rawSunUp = Math.sin(effElevRad);
  const golden = Math.pow(1 - Math.min(1, rawSunUp / 0.54), 1.45);
  return {
    sunDir,
    sunDir2D,
    heightRaySlope,
    elevationDeg,
    azimuthDeg,
    sunriseHour,
    sunsetHour,
    utcOffset,
    sunColor: new THREE.Color('#fff5de').lerp(new THREE.Color('#ffbe6e'), golden),
    skyColor: new THREE.Color('#c8ddf2').lerp(new THREE.Color('#b6c3d8'), golden),
    shadowTint: new THREE.Color('#5a627c').lerp(new THREE.Color('#47556e'), golden),
    mistColor: new THREE.Color('#e8e2d6').lerp(new THREE.Color('#ebd5bc'), golden),
    sunPower: 0.88 + 0.30 * Math.min(1, rawSunUp * 1.65),
    ambientPower: 0.35 + 0.14 * Math.min(1, rawSunUp * 1.35),
  };
}

function formatHourLabel(hour: number): string {
  const wrapped = ((hour % 24) + 24) % 24;
  const h = Math.floor(wrapped);
  const m = Math.floor((wrapped - h) * 60);
  return `${String(h).padStart(2, '0')}h${String(m).padStart(2, '0')}`;
}

function makePassTexture(source: HTMLImageElement | HTMLCanvasElement): THREE.Texture {
  const tex = new THREE.Texture(source);
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

function getCanvasPxForLod(lod: PyramidLodLevel): number {
  if (lod === 0) return 768;
  if (lod === 1) return 1024;
  return 1024;
}

export function LidarPainterlyLab({ initialCenterE, initialCenterN }: LidarPainterlyLabProps) {
  const initialPlace: ExplorerPlace = useMemo(() => {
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
        zoom: 0.42,
      };
    }
    return EXPLORER_PLACES[0];
  }, [initialCenterE, initialCenterN]);

  const [selectedPlaceId, setSelectedPlaceId] = useState<string>(initialPlace.id);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [searchResults, setSearchResults] = useState<GeocodeResultClient[]>([]);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [searching, setSearching] = useState<boolean>(false);

  const [orientation, setOrientation] = useState<MapOrientation>('SE');
  const [daMode, setDaMode] = useState<PainterlyDaMode>('ligne-claire');
  const [scenario, setScenario] = useState<LabScenarioMode>('actuel');
  const [solarDate, setSolarDate] = useState<string>(() => getFrenchNow().dateStr);
  const [hour, setHour] = useState<number>(15.5);
  const [liveNowMode, setLiveNowMode] = useState<boolean>(false);
  const [playingSun, setPlayingSun] = useState<boolean>(false);
  const [mistDensity, setMistDensity] = useState<number>(0.08);
  const [shadowStrength, setShadowStrength] = useState<number>(0.86);
  const [painterlyStrength, setPainterlyStrength] = useState<number>(1.0);
  const [outlineStrength, setOutlineStrength] = useState<number>(0.65);
  const [tiltShiftAmount, setTiltShiftAmount] = useState<number>(0.0);
  const [tiltFocusY, setTiltFocusY] = useState<number>(0.5);
  const [tiltFocusBand, setTiltFocusBand] = useState<number>(0.18);
  const [cloudAmount, setCloudAmount] = useState<number>(0.0);
  const [cloudAltitude, setCloudAltitude] = useState<number>(0.52);
  const [cloudSeed, setCloudSeed] = useState<number>(1.37);
  const [showAdjustments, setShowAdjustments] = useState<boolean>(false);
  const [isFree3D, setIsFree3D] = useState<boolean>(false);
  const [projection3D, setProjection3D] = useState<CameraProjectionMode>('persp');
  const [nav3DMode, setNav3DMode] = useState<Navigation3DMode>('orbit');
  const [shomTides, setShomTides] = useState<ShomArcachonTidesClient | null>(null);
  const [focusCoords, setFocusCoords] = useState<{ e: number; n: number }>({
    e: initialPlace.centerE,
    n: initialPlace.centerN,
  });

  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [loading3D, setLoading3D] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const mountRef = useRef<HTMLDivElement | null>(null);
  const mount3dRef = useRef<HTMLDivElement | null>(null);
  const scene3dRef = useRef<FreeOrbit3DScene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.OrthographicCamera | null>(null);
  const quadGeoRef = useRef<THREE.PlaneGeometry | null>(null);
  const tileEntriesRef = useRef<WebGlTileEntry[]>([]);
  const sceneRtRef = useRef<THREE.WebGLRenderTarget | null>(null);
  const cloudRtRef = useRef<THREE.WebGLRenderTarget | null>(null);
  const cloudSceneRef = useRef<THREE.Scene | null>(null);
  const cloudUniformsRef = useRef<CloudCompositeUniforms | null>(null);
  const tiltSceneRef = useRef<THREE.Scene | null>(null);
  const tiltUniformsRef = useRef<TiltShiftUniforms | null>(null);

  // Persistent RAM caches across LOD 0 (16 km), LOD 1 (4 km), LOD 2 (512 m)
  const rawTileCacheRef = useRef<Map<string, LoadedPyramidTile>>(new Map());
  const inFlightTilesRef = useRef<Map<string, Promise<LoadedPyramidTile | null>>>(new Map());
  const synthTileCacheRef = useRef<Map<string, MultipassOrientationBitmaps>>(new Map());
  const failedTilesRef = useRef<Set<string>>(new Set());

  const syncUniformsRef = useRef<() => void>(() => {});
  const orientationRef = useRef<MapOrientation>(orientation);
  orientationRef.current = orientation;
  const prevOrientationRef = useRef<MapOrientation>(orientation);
  const isFree3DRef = useRef<boolean>(isFree3D);
  isFree3DRef.current = isFree3D;

  const oceanTimeRef = useRef<number>(0);
  const streamTimerRef = useRef<number | null>(null);
  const streamSeqRef = useRef<number>(0);
  const hdPromoteTimerRef = useRef<number | null>(null);
  const hdPromoteBusyRef = useRef<boolean>(false);
  const scheduleStreamRef = useRef<() => void>(() => {});
  const scheduleHdPromotionRef = useRef<() => void>(() => {});

  const initialPan = worldOffsetToPanUv(
    initialPlace.centerE - GIRONDE_BOUNDS.originE,
    -(initialPlace.centerN - GIRONDE_BOUNDS.originN),
    'SE',
  );
  const panRef = useRef<{ x: number; y: number }>(initialPan);
  const zoomRef = useRef<number>(initialPlace.zoom);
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

    const drawSize = new THREE.Vector2();
    renderer.getDrawingBufferSize(drawSize);
    const rtW = Math.max(1, Math.round(drawSize.x));
    const rtH = Math.max(1, Math.round(drawSize.y));

    const ensureRt = (ref: React.MutableRefObject<THREE.WebGLRenderTarget | null>) => {
      if (!ref.current) {
        ref.current = new THREE.WebGLRenderTarget(rtW, rtH, {
          minFilter: THREE.LinearFilter,
          magFilter: THREE.LinearFilter,
          depthBuffer: false,
          stencilBuffer: false,
        });
      } else if (ref.current.width !== rtW || ref.current.height !== rtH) {
        ref.current.setSize(rtW, rtH);
      }
      return ref.current;
    };

    const sceneRt = ensureRt(sceneRtRef);
    renderer.setRenderTarget(sceneRt);
    renderer.render(scene, camera);

    if (needClouds && cloudU && cloudScene) {
      cloudU.tScene.value = sceneRt.texture;
      cloudU.uPan.value.set(panRef.current.x, panRef.current.y);
      cloudU.uZoom.value = zoomRef.current;
      cloudU.uViewportAspect.value = rtW / Math.max(1, rtH);
      cloudU.uTime.value = oceanTimeRef.current;

      if (needTilt && tiltU && tiltScene) {
        const cloudRt = ensureRt(cloudRtRef);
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
    const prev = tileEntriesRef.current;
    for (const entry of prev) {
      if (scene) scene.remove(entry.mesh);
      entry.material.dispose();
      entry.textures.forEach((t) => t.dispose());
    }
    tileEntriesRef.current = [];
  }, []);

  const sortAndAssignRenderOrders = useCallback(() => {
    // Draw strictly by LOD (LOD 0 overview underneath -> LOD 1 regional -> LOD 2 HD on top),
    // and back-to-front painter's order (largest depthFwd first) within each LOD!
    tileEntriesRef.current.sort((a, b) => {
      if (a.lod !== b.lod) return a.lod - b.lod;
      return b.depthFwd - a.depthFwd;
    });
    const lodCounters: Record<PyramidLodLevel, number> = { 0: 0, 1: 0, 2: 0 };
    for (const e of tileEntriesRef.current) {
      e.mesh.renderOrder = e.lod * 500 + lodCounters[e.lod]++;
    }
  }, []);

  const buildTileEntry = useCallback(
    (item: TileUploadItem, aspect: number): WebGlTileEntry | null => {
      const quadGeo = quadGeoRef.current;
      if (!quadGeo) return null;
      const tAlb = makePassTexture(item.bitmaps.albedo);
      const tNrm = makePassTexture(item.bitmaps.normal);
      const tHao = makePassTexture(item.bitmaps.heightAo);
      const sz =
        'width' in item.bitmaps.albedo && item.bitmaps.albedo.width > 0
          ? item.bitmaps.albedo.width
          : item.px || 1024;
      const { material, uniforms } = createMultipassPainterlyMaterial(tAlb, tNrm, tHao, sz);
      uniforms.uViewportAspect.value = aspect;
      uniforms.uPan.value.set(panRef.current.x, panRef.current.y);
      uniforms.uZoom.value = zoomRef.current;
      uniforms.uTileOffset.value.set(item.offsetU, item.offsetV);
      uniforms.uTileScale.value = item.spec.tileScale;
      uniforms.uTransparentBg.value = 1.0;
      uniforms.uTime.value = oceanTimeRef.current;

      const mesh = new THREE.Mesh(quadGeo, material);
      mesh.frustumCulled = false;
      return {
        tileId: item.spec.id,
        lod: item.spec.lod,
        tileScale: item.spec.tileScale,
        centerE: item.spec.centerE,
        centerN: item.spec.centerN,
        px: sz,
        offsetU: item.offsetU,
        offsetV: item.offsetV,
        depthFwd: item.depthFwd,
        mesh,
        material,
        uniforms,
        textures: [tAlb, tNrm, tHao],
      };
    },
    [],
  );

  const upsertTileEntry = useCallback(
    (item: TileUploadItem) => {
      const scene = sceneRef.current;
      const container = mountRef.current;
      if (!scene) return;

      const width = container?.clientWidth || window.innerWidth;
      const height = container?.clientHeight || window.innerHeight;
      const aspect = width / Math.max(1, height);

      const entry = buildTileEntry(item, aspect);
      if (!entry) return;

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
      sortAndAssignRenderOrders();
      syncUniformsRef.current();
    },
    [buildTileEntry, sortAndAssignRenderOrders],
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

  const syncAllShaderUniforms = useCallback(() => {
    const entries = tileEntriesRef.current;
    const uvSpanMeters =
      orientation === 'PLAN'
        ? CANONICAL_HD_SPAN_M / 0.94
        : (CANONICAL_HD_SPAN_M * 1.4142) / 0.95;

    const geo = lambert93ToWgs84(focusCoords.e, focusCoords.n);
    const sun = computeSunUniforms(
      solarDate,
      hour,
      geo.latDeg,
      geo.lonDeg,
      orientation,
      uvSpanMeters,
      GLOBAL_MAX_ELEV_SPAN,
    );
    const tide = computeArcachonTide(solarDate, hour, shomTides, focusCoords.e, focusCoords.n);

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
      u.uDaMode.value = PAINTERLY_DA_INDEX[daMode];
      u.uScenarioMode.value = LAB_SCENARIO_INDEX[scenario];
      u.uMistDensity.value = mistDensity;
      u.uShadowStrength.value = shadowStrength;
      u.uPainterlyStrength.value = painterlyStrength;
      u.uOutlineStrength.value = outlineStrength;
      u.uPackVersion.value = 0.0;
    }

    if (cloudUniformsRef.current) {
      const cu = cloudUniformsRef.current;
      cu.uCloudAmount.value = cloudAmount;
      cu.uCloudSeed.value = cloudSeed;
      cu.uCloudAltitude.value = cloudAltitude;
      const tilesAcross = GIRONDE_BOUNDS.spanE / CANONICAL_HD_SPAN_M; // 160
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

    if (entries.length > 0) {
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
  }, [
    solarDate,
    hour,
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
  ]);

  syncUniformsRef.current = syncAllShaderUniforms;

  // Fetch official live 7-day SHOM tide tables (supports both Bunny CDN tides.json & live /api/shom/tides)
  useEffect(() => {
    let cancelled = false;
    fetchTidesJson<ShomArcachonTidesClient>()
      .then((data) => {
        if (!cancelled && data && data.harbors) {
          setShomTides(data);
        }
      })
      .catch(() => {
        // Fallback smoothly to harmonic tide model if offline
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    syncAllShaderUniforms();
  }, [syncAllShaderUniforms]);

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

  // Animated sun & tide loop
  useEffect(() => {
    if (!playingSun) return;
    let raf = 0;
    let last = performance.now();
    const minH = Math.max(5.0, solarReadout.sunriseHour - 0.15);
    const maxH = Math.min(22.5, solarReadout.sunsetHour + 0.15);
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      setHour((prev) => {
        const next = prev + dt * 1.1;
        return next > maxH ? minH : next < minH ? minH : next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playingSun, solarReadout.sunriseHour, solarReadout.sunsetHour]);

  // Helper: fetch a pyramid tile (LOD 0 = 16 km, LOD 1 = 4 km, LOD 2 = 512 m HD) with deduplication & bounded LRU cache
  const fetchPyramidTile = useCallback(async (spec: PyramidTileSpec): Promise<LoadedPyramidTile | null> => {
    const cached = rawTileCacheRef.current.get(spec.id);
    if (cached) {
      rawTileCacheRef.current.delete(spec.id);
      rawTileCacheRef.current.set(spec.id, cached);
      return cached;
    }
    if (failedTilesRef.current.has(spec.id)) return null;

    const existingPromise = inFlightTilesRef.current.get(spec.id);
    if (existingPromise) return existingPromise;

    const job = (async (): Promise<LoadedPyramidTile | null> => {
      try {
        const dsmSize = spec.lod === 2 ? 384 : 256;
        const orthoPx = spec.lod === 2 ? 1536 : 1024;
        const bathySize = 256;

        const [dsmBuf, vectors, orthoImg, bathyBuf] = await Promise.all([
          fetchTileDsmBuffer(spec.centerE, spec.centerN, spec.spanM, dsmSize),
          spec.lod === 2
            ? fetchTileVectorsJson(spec.centerE, spec.centerN, spec.spanM).catch(() => EMPTY_VECTOR_PACK)
            : Promise.resolve(EMPTY_VECTOR_PACK),
          loadTileOrthoImage(spec.centerE, spec.centerN, spec.spanM, orthoPx),
          fetchTileBathyBuffer(spec.centerE, spec.centerN, spec.spanM, bathySize),
        ]);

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
        const loaded: LoadedPyramidTile = { spec, dsm, vectors, orthoImg, bathy };
        if (rawTileCacheRef.current.size >= 220) {
          // Prefer evicting LOD 2 / LOD 1 before LOD 0 overview tiles
          for (const [k, v] of rawTileCacheRef.current) {
            if (v.spec.lod > 0) {
              rawTileCacheRef.current.delete(k);
              break;
            }
          }
        }
        rawTileCacheRef.current.set(spec.id, loaded);
        return loaded;
      } catch {
        failedTilesRef.current.add(spec.id);
        return null;
      } finally {
        inFlightTilesRef.current.delete(spec.id);
      }
    })();

    inFlightTilesRef.current.set(spec.id, job);
    return job;
  }, []);

  const getOrSynthPyramidTile = useCallback(
    (lt: LoadedPyramidTile, orient: MapOrientation, pxOverride?: number): MultipassOrientationBitmaps => {
      const px = pxOverride ?? getCanvasPxForLod(lt.spec.lod);
      const seamlessPadM = 1.8 * lt.spec.tileScale;
      const synthKey = `${lt.spec.id}|${orient}|${px}`;
      const cached = synthTileCacheRef.current.get(synthKey);
      if (cached) {
        synthTileCacheRef.current.delete(synthKey);
        synthTileCacheRef.current.set(synthKey, cached);
        return cached;
      }
      const bitmaps = synthesizeIgnVectorMultipass({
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
      });
      if (synthTileCacheRef.current.size >= 220) {
        const oldest = synthTileCacheRef.current.keys().next().value;
        if (oldest) synthTileCacheRef.current.delete(oldest);
      }
      synthTileCacheRef.current.set(synthKey, bitmaps);
      return bitmaps;
    },
    [],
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
    const orient = orientationRef.current;
    const z = zoomRef.current;
    const vis = computeVisibleBounds();

    setFocusCoords((prev) =>
      Math.hypot(prev.e - vis.focusE, prev.n - vis.focusN) > 400
        ? { e: Math.round(vis.focusE), n: Math.round(vis.focusN) }
        : prev,
    );

    const byDist = (a: PyramidTileSpec, b: PyramidTileSpec) =>
      Math.hypot(a.centerE - vis.focusE, a.centerN - vis.focusN) -
      Math.hypot(b.centerE - vis.focusE, b.centerN - vis.focusN);

    // 1. Desired LOD 0 (all 25 16384 m overview tiles covering the full 81.92 × 81.92 km territory)
    const desiredLod0 = enumerateLodTilesInBounds(
      0,
      GIRONDE_BOUNDS.eMin,
      GIRONDE_BOUNDS.eMax - 1,
      GIRONDE_BOUNDS.nMin,
      GIRONDE_BOUNDS.nMax - 1,
    ).sort(byDist);

    // 2. Desired LOD 1 (4096 m regional tiles visible in viewport when zoomed >= 0.036)
    const wantLod1 = z >= LOD1_ENTER_ZOOM;
    const desiredLod1 = wantLod1
      ? enumerateLodTilesInBounds(
          1,
          vis.eMin - REGIONAL_SPAN_M * 0.6,
          vis.eMax + REGIONAL_SPAN_M * 0.6,
          vis.nMin - REGIONAL_SPAN_M * 0.6,
          vis.nMax + REGIONAL_SPAN_M * 0.6,
        )
          .sort(byDist)
          .slice(0, 28)
      : [];

    // 3. Desired LOD 2 (512 m full architectural HD tiles visible in viewport when zoomed >= 0.22)
    const wantLod2 = z >= LOD2_ENTER_ZOOM;
    const desiredLod2 = wantLod2
      ? enumerateLodTilesInBounds(
          2,
          vis.eMin - CANONICAL_HD_SPAN_M * 0.7,
          vis.eMax + CANONICAL_HD_SPAN_M * 0.7,
          vis.nMin - CANONICAL_HD_SPAN_M * 0.7,
          vis.nMax + CANONICAL_HD_SPAN_M * 0.7,
        )
          .sort(byDist)
          .slice(0, 24)
      : [];

    // Evict off-screen / out-of-range LOD 1 & LOD 2 GPU entries to keep VRAM crisp & fast
    const keepLod1Ids = new Set(desiredLod1.map((t) => t.id));
    const keepLod2Ids = new Set(desiredLod2.map((t) => t.id));
    const visHalfSpan = Math.max(vis.eMax - vis.eMin, vis.nMax - vis.nMin) * 0.5;
    let evictedAny = false;
    for (const e of [...tileEntriesRef.current]) {
      if (e.lod === 1) {
        const dist = Math.hypot(e.centerE - vis.focusE, e.centerN - vis.focusN);
        if (z < LOD1_EXIT_ZOOM || (!keepLod1Ids.has(e.tileId) && dist > visHalfSpan * 1.9 + REGIONAL_SPAN_M)) {
          removeTileEntryById(e.tileId);
          evictedAny = true;
        }
      } else if (e.lod === 2) {
        const dist = Math.hypot(e.centerE - vis.focusE, e.centerN - vis.focusN);
        if (z < LOD2_EXIT_ZOOM || (!keepLod2Ids.has(e.tileId) && dist > visHalfSpan * 1.8 + CANONICAL_HD_SPAN_M * 2)) {
          removeTileEntryById(e.tileId);
          evictedAny = true;
        }
      }
    }
    if (evictedAny) {
      sortAndAssignRenderOrders();
      renderFrame();
    }

    const loadedGpuIds = new Set(tileEntriesRef.current.map((e) => e.tileId));

    // Build center-out priority queue: visible overview tiles first so screen is never empty,
    // then active zoom's highest-detail visible tiles, then off-screen overview tiles!
    const visLod0 = desiredLod0.filter(
      (t) =>
        t.centerE + OVERVIEW_SPAN_M * 0.6 >= vis.eMin &&
        t.centerE - OVERVIEW_SPAN_M * 0.6 <= vis.eMax &&
        t.centerN + OVERVIEW_SPAN_M * 0.6 >= vis.nMin &&
        t.centerN - OVERVIEW_SPAN_M * 0.6 <= vis.nMax,
    );
    const bgLod0 = desiredLod0.filter((t) => !visLod0.includes(t));

    const queue: PyramidTileSpec[] = [
      ...visLod0.filter((t) => !loadedGpuIds.has(t.id)),
      ...desiredLod1.filter((t) => !loadedGpuIds.has(t.id)),
      ...desiredLod2.filter((t) => !loadedGpuIds.has(t.id)),
      ...bgLod0.filter((t) => !loadedGpuIds.has(t.id)),
    ];

    if (queue.length === 0) {
      setInitialLoading(false);
      return;
    }

    let nextIdx = 0;
    const CONCURRENCY = 4;

    const worker = async () => {
      while (seq === streamSeqRef.current) {
        const idx = nextIdx++;
        if (idx >= queue.length) break;
        const spec = queue[idx];
        const lt = await fetchPyramidTile(spec);
        if (seq !== streamSeqRef.current || orientationRef.current !== orient) return;
        if (!lt) continue;

        await new Promise((r) => setTimeout(r, 0));
        if (seq !== streamSeqRef.current || orientationRef.current !== orient) return;

        const px = getCanvasPxForLod(spec.lod);
        const bitmaps = getOrSynthPyramidTile(lt, orient, px);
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

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker()));
    if (seq === streamSeqRef.current) {
      setInitialLoading(false);
      if (zoomRef.current >= HD_PROMOTE_ZOOM) {
        scheduleHdPromotionRef.current();
      }
    }
  }, [
    computeVisibleBounds,
    fetchPyramidTile,
    getOrSynthPyramidTile,
    removeTileEntryById,
    renderFrame,
    sortAndAssignRenderOrders,
    upsertTileEntry,
  ]);

  scheduleStreamRef.current = () => {
    if (streamTimerRef.current !== null) {
      window.clearTimeout(streamTimerRef.current);
    }
    streamTimerRef.current = window.setTimeout(() => {
      streamTimerRef.current = null;
      void runViewportStreaming();
    }, 120);
  };

  // Auto-promote centered 512 m HD tiles to crisp 2048 px when zoomed in closely
  scheduleHdPromotionRef.current = () => {
    if (isFree3DRef.current) return;
    if (hdPromoteTimerRef.current !== null) {
      window.clearTimeout(hdPromoteTimerRef.current);
      hdPromoteTimerRef.current = null;
    }
    if (zoomRef.current < HD_PROMOTE_ZOOM) return;
    hdPromoteTimerRef.current = window.setTimeout(async () => {
      if (hdPromoteBusyRef.current || zoomRef.current < HD_PROMOTE_ZOOM) return;
      const orientSnapshot = orientationRef.current;
      const candidates = tileEntriesRef.current
        .filter((e) => e.lod === 2 && e.px < 2048)
        .map((e) => ({
          entry: e,
          dist: Math.hypot(e.offsetU - panRef.current.x, e.offsetV - panRef.current.y),
        }))
        .filter((c) => c.dist < 0.85)
        .sort((a, b) => a.dist - b.dist)
        .slice(0, 3);

      if (candidates.length === 0) return;
      hdPromoteBusyRef.current = true;
      try {
        for (const cand of candidates) {
          if (orientationRef.current !== orientSnapshot || zoomRef.current < HD_PROMOTE_ZOOM - 0.15) {
            break;
          }
          const lt = rawTileCacheRef.current.get(cand.entry.tileId);
          if (!lt) continue;
          await new Promise((r) => setTimeout(r, 0));
          if (orientationRef.current !== orientSnapshot) break;
          const bitmaps = getOrSynthPyramidTile(lt, orientSnapshot, 2048);
          const off = computeTileUvOffset(lt.spec.centerE, lt.spec.centerN, orientSnapshot);
          upsertTileEntry({
            spec: lt.spec,
            px: 2048,
            bitmaps,
            offsetU: off.u,
            offsetV: off.v,
            depthFwd: off.depthFwd,
          });
        }
      } finally {
        hdPromoteBusyRef.current = false;
      }
    }, 260);
  };

  // Mount WebGL2 multi-scale compositor once
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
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
      for (const entry of tileEntriesRef.current) {
        entry.uniforms.uViewportAspect.value = aspect;
      }
      renderFrame();
      scheduleStreamRef.current();
    };
    window.addEventListener('resize', onResize);

    const dom = renderer.domElement;
    const onPointerDown = (e: PointerEvent) => {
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
      renderFrame();
    };
    const onPointerUp = (e: PointerEvent) => {
      if (!dragStateRef.current.down) return;
      dragStateRef.current.down = false;
      try {
        dom.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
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
      renderFrame();
      scheduleStreamRef.current();
      scheduleHdPromotionRef.current();
    };

    dom.addEventListener('pointerdown', onPointerDown);
    dom.addEventListener('pointermove', onPointerMove);
    dom.addEventListener('pointerup', onPointerUp);
    dom.addEventListener('wheel', onWheel, { passive: false });

    // Kick off initial multi-scale streaming immediately
    void runViewportStreaming();

    return () => {
      streamSeqRef.current++;
      if (streamTimerRef.current !== null) window.clearTimeout(streamTimerRef.current);
      if (hdPromoteTimerRef.current !== null) window.clearTimeout(hdPromoteTimerRef.current);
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
      quadGeo.dispose();
      quadGeoRef.current = null;
      renderer.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renderFrame]);

  // Subtle ~24 fps water & cloud animation loop
  useEffect(() => {
    if (isFree3D) return;
    let raf = 0;
    const t0 = performance.now();
    let lastDraw = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - lastDraw < 42) return;
      const entries = tileEntriesRef.current;
      if (entries.length === 0) return;
      lastDraw = now;
      const sec = (now - t0) / 1000;
      oceanTimeRef.current = sec;
      for (const entry of entries) {
        entry.uniforms.uTime.value = sec;
      }
      renderFrame();
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isFree3D, renderFrame]);

  // Switch active orientation seamlessly around the exact geographic point under screen center!
  useEffect(() => {
    const prevOrient = prevOrientationRef.current;
    prevOrientationRef.current = orientation;
    if (prevOrient === orientation) return;

    const worldFocus = panUvToWorldOffset(panRef.current.x, panRef.current.y, prevOrient);
    const nextPan = clampPanToGironde(
      ...(() => {
        const p = worldOffsetToPanUv(worldFocus.wx, worldFocus.wz, orientation);
        return [p.x, p.y] as const;
      })(),
      orientation,
    );
    panRef.current = nextPan;

    const focusE = GIRONDE_BOUNDS.originE + worldFocus.wx;
    const focusN = GIRONDE_BOUNDS.originN - worldFocus.wz;

    // Re-synthesize currently loaded GPU tiles in the new orientation center-out, then stream any newly visible tiles
    const snapshotIds = [...tileEntriesRef.current]
      .sort((a, b) => {
        if (a.lod !== b.lod) return a.lod - b.lod;
        return (
          Math.hypot(a.centerE - focusE, a.centerN - focusN) -
          Math.hypot(b.centerE - focusE, b.centerN - focusN)
        );
      })
      .map((e) => e.tileId);

    let cancelled = false;
    streamSeqRef.current++;
    clearTileEntries();

    (async () => {
      for (let i = 0; i < snapshotIds.length; i++) {
        if (cancelled) return;
        const lt = rawTileCacheRef.current.get(snapshotIds[i]);
        if (!lt) continue;
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 0));
          if (cancelled) return;
        }
        const px = getCanvasPxForLod(lt.spec.lod);
        const bitmaps = getOrSynthPyramidTile(lt, orientation, px);
        const off = computeTileUvOffset(lt.spec.centerE, lt.spec.centerN, orientation);
        upsertTileEntry({
          spec: lt.spec,
          px,
          bitmaps,
          offsetU: off.u,
          offsetV: off.v,
          depthFwd: off.depthFwd,
        });
      }
      if (!cancelled) {
        void runViewportStreaming();
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [orientation, clearTileEntries, getOrSynthPyramidTile, upsertTileEntry, runViewportStreaming]);

  // Mount & dispose the real-time 3D Free-Orbit Engine centered on the current viewport location
  useEffect(() => {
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
    setLoading3D(true);

    const vis = computeVisibleBounds();
    const cx = vis.focusE;
    const cy = vis.focusN;
    // Fetch/reuse a 3×3 (1.5 × 1.5 km) neighborhood of 512 m HD tiles around the viewport center
    const specs = enumerateLodTilesInBounds(
      2,
      cx - CANONICAL_HD_SPAN_M * 1.1,
      cx + CANONICAL_HD_SPAN_M * 1.1,
      cy - CANONICAL_HD_SPAN_M * 1.1,
      cy + CANONICAL_HD_SPAN_M * 1.1,
    )
      .sort((a, b) => Math.hypot(a.centerE - cx, a.centerN - cy) - Math.hypot(b.centerE - cx, b.centerN - cy))
      .slice(0, 9);

    (async () => {
      const results = await Promise.all(specs.map((s) => fetchPyramidTile(s)));
      if (cancelled) return;
      const valid = results.filter((r): r is LoadedPyramidTile => r !== null);
      setLoading3D(false);
      if (valid.length === 0) {
        setError('Impossible de charger les dalles 3D sur ce secteur.');
        setIsFree3D(false);
        return;
      }

      const centerTile = valid[0];
      const geo = lambert93ToWgs84(centerTile.spec.centerE, centerTile.spec.centerN);
      const sun = computeSunUniforms(
        solarDate,
        hour,
        geo.latDeg,
        geo.lonDeg,
        orientationRef.current,
        CANONICAL_HD_SPAN_M,
        GLOBAL_MAX_ELEV_SPAN,
      );

      const tileInputs: FreeOrbitTileInput[] = valid.map((lt) => ({
        id: lt.spec.id,
        offsetX: lt.spec.centerE - centerTile.spec.centerE,
        offsetZ: -(lt.spec.centerN - centerTile.spec.centerN),
        dsm: lt.dsm,
        vectors: lt.vectors,
        orthoImg: lt.orthoImg,
      }));

      const engine = new FreeOrbit3DScene({
        container,
        dsm: centerTile.dsm,
        vectors: centerTile.vectors,
        orthoImg: centerTile.orthoImg,
        tiles: tileInputs,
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
      });
      scene3dRef.current = engine;
    })();

    return () => {
      cancelled = true;
      if (scene3dRef.current) {
        scene3dRef.current.dispose();
        scene3dRef.current = null;
      }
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
      flyToCoordinates(place.centerE, place.centerN, place.zoom);
    }
  };

  const handleZoomStep = (mult: number) => {
    if (isFree3D) return;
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
    const overview = EXPLORER_PLACES[1] ?? EXPLORER_PLACES[0];
    setSelectedPlaceId(overview.id);
    flyToCoordinates(overview.centerE, overview.centerN, overview.zoom);
  };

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
    const a = document.createElement('a');
    a.href = renderer.domElement.toDataURL('image/png');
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
      {isFree3D && (
        <div
          ref={mount3dRef}
          className="w-full h-full cursor-grab active:cursor-grabbing"
          title="Clic gauche : orbiter 360° · Clic droit : déplacer · Molette : zoomer"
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

          <div className="h-4 w-px bg-[#D8E0E8] dark:bg-[#283544] shrink-0 hidden sm:block" />

          <div className="relative hidden sm:flex items-center">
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
              placeholder="Aller à une commune, plage, adresse…"
              className="w-48 md:w-64 pl-7 pr-6 py-1 text-xs bg-[#F1F5F9]/80 dark:bg-[#1E2A36] text-[#141C24] dark:text-[#ECF2F8] placeholder:text-[#64748B] rounded-lg focus:outline-none focus:ring-1 focus:ring-[#1D5B79]"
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

            {searchOpen && (searchResults.length > 0 || searching) && (
              <div className="absolute top-full left-0 right-0 mt-1.5 bg-white dark:bg-[#141C24] border border-[#D8E0E8] dark:border-[#283544] rounded-xl shadow-lg overflow-hidden z-30">
                {searching && searchResults.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-[#64748B]">Recherche…</div>
                ) : (
                  searchResults.map((res, i) => (
                    <button
                      key={`${res.centerE}_${res.centerN}_${i}`}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setSearchQuery(res.label);
                        setSearchOpen(false);
                        flyToCoordinates(res.centerE, res.centerN, 0.52);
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

          <button
            type="button"
            onClick={handleExportPng}
            title="Exporter l'image affichée en PNG"
            className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-white bg-[#1D5B79] hover:bg-[#174A63] rounded-lg whitespace-nowrap cursor-pointer"
          >
            <Camera className="w-3.5 h-3.5" />
            <span>PNG</span>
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

            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E2E8F0] dark:border-[#243140]">
              <span className="font-semibold flex items-center gap-1.5">
                <Flame className="w-3.5 h-3.5 text-[#C2592B]" />
                <span>Scénario territorial</span>
              </span>
              <div className="flex items-center gap-1 bg-[#EDF2F7] dark:bg-[#1E2A36] p-0.5 rounded-lg">
                {(
                  [
                    { id: 'actuel', label: 'État actuel' },
                    { id: 'post-incendie', label: 'Post-incendie' },
                    { id: 'projet-parc', label: 'Projet éco-parc' },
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

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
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
                    if (isFree3D && scene3dRef.current) {
                      scene3dRef.current.flyToOrientation(o);
                    }
                  }}
                  className={`px-2 py-1 text-xs font-semibold rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                    orientation === o && !isFree3D
                      ? 'bg-[#1D5B79] text-white shadow-xs'
                      : orientation === o && isFree3D
                        ? 'bg-white dark:bg-[#141C24] text-[#1D5B79] dark:text-white shadow-xs'
                        : 'text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24]'
                  }`}
                >
                  {o}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-0.5 bg-[#EDF2F7] dark:bg-[#1E2A36] p-0.5 rounded-lg">
              <button
                type="button"
                onClick={() => setIsFree3D((v) => !v)}
                title={
                  isFree3D
                    ? 'Revenir à la carte navigable'
                    : 'Explorer le secteur centré en 3D temps réel (orbite 360°)'
                }
                className={`flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                  isFree3D
                    ? 'bg-[#1D5B79] text-white shadow-xs'
                    : 'text-[#1D5B79] dark:text-[#7EC4E0] hover:bg-white/80 dark:hover:bg-[#141C24]'
                }`}
              >
                <Box className="w-3.5 h-3.5" />
                <span>3D Libre</span>
              </button>
              {isFree3D && (
                <>
                  <button
                    type="button"
                    onClick={() => setNav3DMode((m) => (m === 'orbit' ? 'pan' : 'orbit'))}
                    className={`flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md shadow-xs whitespace-nowrap cursor-pointer transition-colors ${
                      nav3DMode === 'pan'
                        ? 'bg-[#D97706] text-white'
                        : 'bg-white dark:bg-[#141C24] text-[#141C24] dark:text-white'
                    }`}
                  >
                    {nav3DMode === 'pan' ? <Hand className="w-3 h-3" /> : <Orbit className="w-3 h-3" />}
                    <span>{nav3DMode === 'pan' ? 'Pan' : 'Orbite'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setProjection3D((p) => (p === 'persp' ? 'ortho' : 'persp'))}
                    className="px-2 py-1 text-[11px] font-medium rounded-md bg-white dark:bg-[#141C24] text-[#141C24] dark:text-white shadow-xs whitespace-nowrap cursor-pointer"
                  >
                    {projection3D === 'persp' ? 'Persp' : 'Iso'}
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="h-4 w-px bg-[#D8E0E8] dark:bg-[#283544] shrink-0" />

          <div className="flex items-center gap-0.5 bg-[#EDF2F7] dark:bg-[#1E2A36] p-0.5 rounded-lg shrink-0">
            {DA_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setDaMode(m.id)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                  daMode === m.id
                    ? 'bg-white dark:bg-[#141C24] text-[#141C24] dark:text-white shadow-xs'
                    : 'text-[#526273] dark:text-[#93A5B8] hover:text-[#141C24]'
                }`}
              >
                {m.label}
              </button>
            ))}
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
                aria-label="Date solaire"
                type="date"
                value={solarDate}
                onChange={(e) => {
                  if (e.target.value) {
                    setLiveNowMode(false);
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
              aria-label="Heure du soleil"
              type="range"
              min={0.0}
              max={23.95}
              step={0.05}
              value={hour}
              onChange={(e) => {
                setLiveNowMode(false);
                setPlayingSun(false);
                setHour(Number(e.target.value));
              }}
              className="w-20 sm:w-24 accent-[#D97706] cursor-pointer"
            />
            <span
              title={`Hauteur solaire ${solarReadout.elevationDeg.toFixed(1)}° · Azimut ${Math.round(solarReadout.azimuthDeg)}° (${formatCompassDir(solarReadout.azimuthDeg)})`}
              className="text-[11px] font-mono tabular-nums text-[#526273] dark:text-[#93A5B8] whitespace-nowrap"
            >
              {formatHourLabel(hour)} · {Math.max(0, Math.round(solarReadout.elevationDeg))}°
            </span>
            <span
              title={`${tideReadout.isOfficialShom ? 'Marée officielle SHOM' : 'Marée astronomique'} · ${tideReadout.portLabel} : ${tideReadout.heightM.toFixed(2)} m ZH · ${tideReadout.trend} · Coeff ${tideReadout.coeff}${tideReadout.nextEventLabel ? ` · Prochaine ${tideReadout.nextEventLabel}` : ''}`}
              className="flex items-center gap-1 text-[11px] font-mono tabular-nums text-[#1D5B79] dark:text-[#7EC4E0] bg-[#EDF2F7] dark:bg-[#1E2A36] rounded-lg px-2 py-1 whitespace-nowrap"
            >
              <Waves className="w-3 h-3 shrink-0" />
              <span>
                {tideReadout.heightM.toFixed(2)}m{' '}
                {tideReadout.trend === 'Montante' ? '↗' : tideReadout.trend === 'Descendante' ? '↘' : '·'}
              </span>
            </span>
          </div>

          <div className="h-4 w-px bg-[#D8E0E8] dark:bg-[#283544] shrink-0" />

          <div className="flex items-center gap-1 shrink-0">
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
    </div>
  );
}
