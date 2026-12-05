import fs from 'node:fs';
import path from 'node:path';
import {
  IGN_CAPTURE_SPAN_M,
  TILE_PROJECTED_SPAN_M,
  lambert93ToWgs84,
  makeTileId,
  wgs84ToLambert93,
} from '../shared/lambert93.js';
import type {
  CommuneBoundary,
  ForestSpeciesClass,
  IgnBuildingFeature,
  IgnPolygonSurface,
  IgnRoadFeature,
  IgnTileBundle,
  IgnWaterFeature,
  PanoramaxPhoto,
} from '../shared/types.js';

const CACHE_DIR = path.resolve(process.cwd(), '.tile-cache', 'ign-v3');
fs.mkdirSync(CACHE_DIR, { recursive: true });

const GRID_SIZE = 192;
const ORTHO_PX = 1536;

async function fetchWithTimeout(
  url: string,
  timeoutMs = 15000,
  init?: RequestInit,
  retries = 2,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      if (res.ok || (res.status < 500 && res.status !== 429) || attempt === retries) {
        return res;
      }
    } catch (err) {
      lastErr = err;
      if (attempt === retries) throw err;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 900 * (attempt + 1)));
  }
  throw lastErr ?? new Error('IGN fetch failed');
}

export async function getIgnOverviewImage(params: {
  minE: number;
  minN: number;
  maxE: number;
  maxN: number;
  layer: 'ortho' | 'plan';
  width: number;
  height: number;
}): Promise<{ buffer: Buffer; contentType: string }> {
  const w = Math.min(2048, Math.max(256, Math.round(params.width)));
  const h = Math.min(2048, Math.max(256, Math.round(params.height)));
  const minE = Math.round(params.minE);
  const minN = Math.round(params.minN);
  const maxE = Math.round(params.maxE);
  const maxN = Math.round(params.maxN);
  const layerName =
    params.layer === 'plan'
      ? 'GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2'
      : 'ORTHOIMAGERY.ORTHOPHOTOS';
  const ext = params.layer === 'plan' ? 'png' : 'jpg';
  const format = params.layer === 'plan' ? 'image/png' : 'image/jpeg';

  const key = `overview_${params.layer}_${minE}_${minN}_${maxE}_${maxN}_${w}x${h}.${ext}`;
  const cachePath = path.join(CACHE_DIR, key);
  if (fs.existsSync(cachePath)) {
    return { buffer: fs.readFileSync(cachePath), contentType: format };
  }

  const url =
    `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
    `&LAYERS=${layerName}&STYLES=&CRS=EPSG:2154` +
    `&BBOX=${minE},${minN},${maxE},${maxN}&WIDTH=${w}&HEIGHT=${h}&FORMAT=${encodeURIComponent(format)}`;

  const resp = await fetchWithTimeout(url, 18000);
  if (!resp.ok) {
    throw new Error(`IGN WMS overview (${layerName}) HTTP ${resp.status}`);
  }
  const buffer = Buffer.from(await resp.arrayBuffer());
  if (buffer.byteLength < 1000) throw new Error('Réponse IGN WMS vide.');
  fs.writeFileSync(cachePath, buffer);
  return { buffer, contentType: format };
}

export async function getIgnTileOrthoBuffer(
  centerE: number,
  centerN: number,
  spanM = IGN_CAPTURE_SPAN_M,
): Promise<Buffer> {
  const cE = Math.round(centerE);
  const cN = Math.round(centerN);
  const half = Math.round(spanM / 2);
  const cachePath = path.join(CACHE_DIR, `ortho_${cE}_${cN}_${spanM}.jpg`);

  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }

  const bbox = `${cE - half},${cN - half},${cE + half},${cN + half}`;
  const url =
    `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
    `&LAYERS=ORTHOIMAGERY.ORTHOPHOTOS&STYLES=&CRS=EPSG:2154` +
    `&BBOX=${bbox}&WIDTH=${ORTHO_PX}&HEIGHT=${ORTHO_PX}&FORMAT=image/jpeg`;

  const resp = await fetchWithTimeout(url, 20000);
  if (!resp.ok) throw new Error(`IGN BD ORTHO HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  fs.writeFileSync(cachePath, buf);
  return buf;
}

function cleanBilElevations(
  rawFloat32: Float32Array,
  fallbackVal: number,
): { dm: Int16Array; minM: number; maxM: number } {
  const dm = new Int16Array(rawFloat32.length);
  let minM = Infinity;
  let maxM = -Infinity;
  for (let i = 0; i < rawFloat32.length; i++) {
    const v = rawFloat32[i];
    if (Number.isFinite(v) && v > -50 && v < 4800) {
      const clamped = Math.max(-5, Math.min(3000, v));
      dm[i] = Math.round(clamped * 10);
      if (clamped < minM) minM = clamped;
      if (clamped > maxM) maxM = clamped;
    } else {
      dm[i] = Math.round(fallbackVal * 10);
    }
  }
  if (!Number.isFinite(minM)) {
    minM = fallbackVal;
    maxM = fallbackVal;
  }
  return { dm, minM, maxM };
}

function extractExteriorRings(geometry: { type?: string; coordinates?: unknown }): number[][][] {
  if (!geometry || !geometry.coordinates) return [];
  if (geometry.type === 'Polygon') {
    const coords = geometry.coordinates as number[][][];
    return coords[0] ? [coords[0]] : [];
  }
  if (geometry.type === 'MultiPolygon') {
    const polys = geometry.coordinates as number[][][][];
    return polys.map((p) => p[0]).filter(Boolean);
  }
  return [];
}

function extractPolygonsWithHoles(geometry: {
  type?: string;
  coordinates?: unknown;
}): Array<{ outer: number[][]; holes: number[][][] }> {
  if (!geometry || !geometry.coordinates) return [];
  if (geometry.type === 'Polygon') {
    const coords = geometry.coordinates as number[][][];
    return coords[0] ? [{ outer: coords[0], holes: coords.slice(1).filter(Boolean) }] : [];
  }
  if (geometry.type === 'MultiPolygon') {
    const polys = geometry.coordinates as number[][][][];
    return polys
      .filter((p) => p && p[0])
      .map((p) => ({ outer: p[0], holes: p.slice(1).filter(Boolean) }));
  }
  return [];
}

function extractLines(geometry: { type?: string; coordinates?: unknown }): number[][][] {
  if (!geometry || !geometry.coordinates) return [];
  if (geometry.type === 'LineString') return [geometry.coordinates as number[][]];
  if (geometry.type === 'MultiLineString') return geometry.coordinates as number[][][];
  return [];
}

function simplifyLocalRing(
  rawRing: number[][],
  centerE: number,
  centerN: number,
  minStepM = 0.6,
): [number, number][] {
  const out: [number, number][] = [];
  let prevX = Infinity;
  let prevZ = Infinity;
  for (let i = 0; i < rawRing.length; i++) {
    // Keep exact un-clamped Lambert-93 local coordinates so large water/forest/parcel polygons
    // NEVER distort against an artificial box boundary (Canvas2D clips cleanly to the viewport!)
    const x = rawRing[i][0] - centerE;
    const z = -(rawRing[i][1] - centerN);
    if (i === 0 || i === rawRing.length - 1 || Math.hypot(x - prevX, z - prevZ) >= minStepM) {
      out.push([Number(x.toFixed(2)), Number(z.toFixed(2))]);
      prevX = x;
      prevZ = z;
    }
  }
  return out;
}

function ringCentroid(ring: [number, number][]): [number, number] {
  let sx = 0;
  let sz = 0;
  for (const [x, z] of ring) {
    sx += x;
    sz += z;
  }
  return [sx / Math.max(1, ring.length), sz / Math.max(1, ring.length)];
}

/** In Gironde / Landes coastal belt, conifers are predominantly Pin maritime (NEVER alpine sapins) */
function classifyForestSpecies(text: string): ForestSpeciesClass {
  const t = text.toLowerCase();
  if (
    t.includes('pin maritime') ||
    t.includes('pin ') ||
    t.includes('conif') ||
    t.includes('résineux') ||
    t.includes('resineux')
  ) {
    return 'pin_maritime';
  }
  if (t.includes('mixte') || t.includes('mélange') || t.includes('melange')) return 'mixte';
  if (
    t.includes('feuillu') ||
    t.includes('chêne') ||
    t.includes('chene') ||
    t.includes('haie') ||
    t.includes('verger')
  ) {
    return 'feuillus';
  }
  return 'mixte';
}

interface WfsFeatureCollection {
  features?: Array<{
    id?: string;
    geometry?: { type?: string; coordinates?: unknown };
    properties?: Record<string, unknown>;
  }>;
}

async function fetchWfsJson(url: string, timeoutMs = 14000): Promise<WfsFeatureCollection | null> {
  try {
    const r = await fetchWithTimeout(url, timeoutMs);
    if (!r.ok) return null;
    return (await r.json()) as WfsFeatureCollection;
  } catch {
    return null;
  }
}

interface OsmElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  members?: Array<{ type: string; ref: number; role: string }>;
  tags?: Record<string, string>;
}

/**
 * Fetch live OpenStreetMap Overpass data for exact tile bbox (buildings enrichment, swimming pools,
 * parkings, plazas, beaches/dunes, cycleways/footways, sports courts, landuse, waterways)
 */
async function fetchOsmTileData(
  swLat: number,
  swLon: number,
  neLat: number,
  neLon: number,
): Promise<OsmElement[]> {
  // Primary: Official OpenStreetMap CGIMap API v0.6 JSON (~400ms on 512m x 512m tiles!)
  const osmMapUrl = `https://api.openstreetmap.org/api/0.6/map.json?bbox=${swLon.toFixed(5)},${swLat.toFixed(5)},${neLon.toFixed(5)},${neLat.toFixed(5)}`;
  try {
    const r = await fetchWithTimeout(osmMapUrl, 10000, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'AtelierCartoIso3D/1.0 (+https://ign.fr)',
      },
    });
    if (r.ok) {
      const json = (await r.json()) as { elements?: OsmElement[] };
      if (Array.isArray(json.elements) && json.elements.length > 0) {
        return json.elements;
      }
    }
  } catch {
    // Fall through to Overpass mirror
  }

  // Fallback: Overpass API spatial query
  const bboxStr = `${swLat.toFixed(5)},${swLon.toFixed(5)},${neLat.toFixed(5)},${neLon.toFixed(5)}`;
  const query = `[out:json][timeout:10];(way(${bboxStr}););out body;>;out skel qt;`;
  try {
    const r = await fetchWithTimeout('https://overpass-api.de/api/interpreter', 10000, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'AtelierCartoIso3D/1.0 (+https://ign.fr)',
      },
      body: `data=${encodeURIComponent(query)}`,
    });
    if (r.ok) {
      const json = (await r.json()) as { elements?: OsmElement[] };
      if (Array.isArray(json.elements) && json.elements.length > 0) {
        return json.elements;
      }
    }
  } catch {
    // Ignore fallback failure
  }

  return [];
}

/**
 * Full Hand-Off Multi-Source Geospatial Ingestion for a 256m tile (512m capture):
 * 1. IGN Cadastre Parcellaire Express (exact building footprints + parcels!)
 * 2. IGN BD TOPO v3 (building heights/floors/roof & wall materials, roads, parkings, sports, hydro, vegetation)
 * 3. IGN BD Forêt v2 (Pin maritime / Feuillus / Mixte species inventory)
 * 4. IGN HIGHRES MNT & MNS (Float32 ground altitude + real roof/canopy height model)
 * 5. OpenStreetMap Overpass (swimming pools, parkings, plazas, beaches/dunes, footways/cycleways, gardens)
 * 6. Panoramax IGN (street-level facade reference photos)
 */
export async function getIgnTileBundle(
  rawCenterE: number,
  rawCenterN: number,
  forceRefresh = false,
): Promise<IgnTileBundle> {
  const centerE = Math.round(rawCenterE);
  const centerN = Math.round(rawCenterN);
  const tileId = makeTileId(centerE, centerN);
  const bundleCachePath = path.join(CACHE_DIR, `bundle_v7_${tileId}.json`);

  if (!forceRefresh && fs.existsSync(bundleCachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(bundleCachePath, 'utf-8')) as IgnTileBundle;
      // Never reuse a poisoned inland cache where IGN MNT timed out to flat 0..0 m
      const poisonedZeroMnt =
        centerE >= 367200 &&
        centerN >= 6416600 &&
        cached.stats?.mntMinM === 0 &&
        cached.stats?.mntMaxM === 0;
      if (!poisonedZeroMnt) {
        return { ...cached, stats: { ...cached.stats, fromCache: true } };
      }
    } catch {
      // Refetch if corrupted
    }
  }

  const half = IGN_CAPTURE_SPAN_M / 2;
  const bbox = `${centerE - half},${centerN - half},${centerE + half},${centerN + half}`;
  const swWgs = lambert93ToWgs84(centerE - half, centerN - half);
  const neWgs = lambert93ToWgs84(centerE + half, centerN + half);
  const panoSw = lambert93ToWgs84(centerE - 140, centerN - 140);
  const panoNe = lambert93ToWgs84(centerE + 140, centerN + 140);

  const wfsBase =
    'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&OUTPUTFORMAT=application/json&SRSNAME=EPSG:2154';

  const mntUrl =
    `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
    `&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES&STYLES=&CRS=EPSG:2154` +
    `&BBOX=${bbox}&WIDTH=${GRID_SIZE}&HEIGHT=${GRID_SIZE}&FORMAT=image/x-bil;bits=32`;

  const mnsUrl =
    `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
    `&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS&STYLES=&CRS=EPSG:2154` +
    `&BBOX=${bbox}&WIDTH=${GRID_SIZE}&HEIGHT=${GRID_SIZE}&FORMAT=image/x-bil;bits=32`;

  const panoUrl = `https://api.panoramax.xyz/api/search?bbox=${panoSw.lon.toFixed(5)},${panoSw.lat.toFixed(5)},${panoNe.lon.toFixed(5)},${panoNe.lat.toFixed(5)}&limit=6`;

  const [
    mntRes,
    mnsRes,
    cadBatiJson,
    bdTopoBatiJson,
    roadJson,
    hydroLineJson,
    hydroSurfJson,
    parkingJson,
    sportJson,
    vegJson,
    bdForetJson,
    parcelJson,
    osmElements,
    panoRes,
  ] = await Promise.all([
    fetchWithTimeout(mntUrl, 16000).catch(() => null),
    fetchWithTimeout(mnsUrl, 16000).catch(() => null),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=CADASTRALPARCELS.PARCELLAIRE_EXPRESS:batiment&BBOX=${bbox},EPSG:2154&COUNT=2500`,
      18000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=BDTOPO_V3:batiment&BBOX=${bbox},EPSG:2154&COUNT=1800`,
      18000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=BDTOPO_V3:troncon_de_route&BBOX=${bbox},EPSG:2154&COUNT=900`,
      14000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=BDTOPO_V3:troncon_hydrographique&BBOX=${bbox},EPSG:2154&COUNT=220`,
      12000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=BDTOPO_V3:surface_hydrographique&BBOX=${bbox},EPSG:2154&COUNT=160`,
      12000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=BDTOPO_V3:equipement_de_transport&BBOX=${bbox},EPSG:2154&COUNT=100`,
      10000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=BDTOPO_V3:terrain_de_sport&BBOX=${bbox},EPSG:2154&COUNT=80`,
      10000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=BDTOPO_V3:zone_de_vegetation&BBOX=${bbox},EPSG:2154&COUNT=350`,
      14000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=LANDCOVER.FORESTINVENTORY.V2:formation_vegetale&BBOX=${bbox},EPSG:2154&COUNT=60`,
      14000,
    ),
    fetchWfsJson(
      `${wfsBase}&TYPENAMES=CADASTRALPARCELS.PARCELLAIRE_EXPRESS:parcelle&BBOX=${bbox},EPSG:2154&COUNT=1200`,
      14000,
    ),
    fetchOsmTileData(swWgs.lat, swWgs.lon, neWgs.lat, neWgs.lon),
    fetchWithTimeout(panoUrl, 5000).catch(() => null),
    getIgnTileOrthoBuffer(centerE, centerN, IGN_CAPTURE_SPAN_M).catch(() => null),
  ]);

  // 1. MNT & MNS Float32 BIL
  const expectedCount = GRID_SIZE * GRID_SIZE;
  let mntFloat = new Float32Array(expectedCount);
  let mnsFloat = new Float32Array(expectedCount);
  let mntOk = false;
  let mnsOk = false;
  if (mntRes && mntRes.ok) {
    const ab = await mntRes.arrayBuffer();
    if (ab.byteLength === expectedCount * 4) {
      mntFloat = new Float32Array(ab);
      mntOk = true;
    }
  }
  if (mnsRes && mnsRes.ok) {
    const ab = await mnsRes.arrayBuffer();
    if (ab.byteLength === expectedCount * 4) {
      mnsFloat = new Float32Array(ab);
      mnsOk = true;
    }
  } else {
    mnsFloat.set(mntFloat);
  }

  const mntClean = cleanBilElevations(mntFloat, 0);
  const mnsClean = cleanBilElevations(mnsFloat, mntClean.minM);

  let maxSurfaceHeightM = 0;
  for (let i = 0; i < expectedCount; i++) {
    if (mnsClean.dm[i] < mntClean.dm[i]) mnsClean.dm[i] = mntClean.dm[i];
    const diffM = (mnsClean.dm[i] - mntClean.dm[i]) / 10;
    if (diffM > 85) mnsClean.dm[i] = mntClean.dm[i] + 850;
    else if (diffM > maxSurfaceHeightM) maxSurfaceHeightM = diffM;
  }

  const sampleMnhAt = (lx: number, lz: number): { mnt: number; mnh: number } => {
    const c = Math.max(
      0,
      Math.min(GRID_SIZE - 1, Math.round(((lx + half) / IGN_CAPTURE_SPAN_M) * (GRID_SIZE - 1))),
    );
    const r = Math.max(
      0,
      Math.min(GRID_SIZE - 1, Math.round(((lz + half) / IGN_CAPTURE_SPAN_M) * (GRID_SIZE - 1))),
    );
    const idx = r * GRID_SIZE + c;
    const mnt = mntClean.dm[idx] * 0.1;
    const mns = mnsClean.dm[idx] * 0.1;
    return { mnt, mnh: Math.max(0, mns - mnt) };
  };

  // 2. Parse BD TOPO v3 Buildings into an attribute lookup table (height, floors, roof/wall materials, usage)
  interface BdTopoBldgRecord {
    cx: number;
    cz: number;
    ring: [number, number][];
    heightM: number;
    floors: number;
    groundZ: number;
    roofZ: number;
    roofMaterialCode: string;
    wallMaterialCode: string;
    usage: string;
    matched: boolean;
  }

  const bdTopoList: BdTopoBldgRecord[] = [];
  for (const feat of bdTopoBatiJson?.features ?? []) {
    const props = feat.properties ?? {};
    const rings = extractExteriorRings(feat.geometry ?? {});
    const rawHeight = Number(props.hauteur);
    const minSol = Number(props.altitude_minimale_sol);
    const maxToit = Number(props.altitude_maximale_toit);
    const heightM =
      Number.isFinite(rawHeight) && rawHeight > 1.5
        ? Math.min(80, rawHeight)
        : Number.isFinite(maxToit) && Number.isFinite(minSol) && maxToit - minSol > 1.5
          ? Math.min(80, maxToit - minSol)
          : 4.8;
    const rawFloors = Number(props.nombre_d_etages);
    const floors =
      Number.isFinite(rawFloors) && rawFloors >= 1
        ? Math.min(18, Math.round(rawFloors))
        : Math.max(1, Math.round(heightM / 3.1));
    const groundZ = Number.isFinite(minSol) ? minSol : mntClean.minM;
    const roofZ = Number.isFinite(maxToit) ? maxToit : groundZ + heightM;

    for (const ring of rings) {
      if (!ring || ring.length < 3) continue;
      const localRing: [number, number][] = ring.map((pt) => [
        Number((pt[0] - centerE).toFixed(2)),
        Number((-(pt[1] - centerN)).toFixed(2)),
      ]);
      const [cx, cz] = ringCentroid(localRing);
      bdTopoList.push({
        cx,
        cz,
        ring: localRing,
        heightM: Number(heightM.toFixed(1)),
        floors,
        groundZ: Number(groundZ.toFixed(1)),
        roofZ: Number(roofZ.toFixed(1)),
        roofMaterialCode: String(props.materiaux_de_la_toiture ?? ''),
        wallMaterialCode: String(props.materiaux_des_murs ?? ''),
        usage: String(props.usage_1 ?? 'Résidentiel'),
        matched: false,
      });
    }
  }

  // 3. Prioritize EXACT CADASTRE BUILDING FOOTPRINTS (`PARCELLAIRE_EXPRESS:batiment`) enriched by BD TOPO + real MNS!
  const buildings: IgnBuildingFeature[] = [];
  let cadastreBuildingCount = 0;

  for (const feat of cadBatiJson?.features ?? []) {
    const props = feat.properties ?? {};
    const isLight = String(props.type ?? '').toLowerCase().includes('léger') || props.type === '02';
    const rings = extractExteriorRings(feat.geometry ?? {});
    for (let rIdx = 0; rIdx < rings.length; rIdx++) {
      const ring = rings[rIdx];
      if (!ring || ring.length < 3) continue;
      const localRing: [number, number][] = ring.map((pt) => [
        Number((pt[0] - centerE).toFixed(2)),
        Number((-(pt[1] - centerN)).toFixed(2)),
      ]);
      const [cx, cz] = ringCentroid(localRing);

      // Find nearest BD TOPO building record within 14 m for official height/roof/wall materials
      let bestMatch: BdTopoBldgRecord | null = null;
      let bestDist = 14.0;
      for (const b of bdTopoList) {
        const d = Math.hypot(b.cx - cx, b.cz - cz);
        if (d < bestDist) {
          bestDist = d;
          bestMatch = b;
        }
      }

      const mnhSample = sampleMnhAt(cx, cz);
      let heightM: number;
      let floors: number;
      let roofMaterialCode = '';
      let wallMaterialCode = '';
      let usage = 'Résidentiel';
      let groundZ = mnhSample.mnt;

      if (bestMatch) {
        bestMatch.matched = true;
        heightM = bestMatch.heightM;
        floors = bestMatch.floors;
        roofMaterialCode = bestMatch.roofMaterialCode;
        wallMaterialCode = bestMatch.wallMaterialCode;
        usage = bestMatch.usage;
        groundZ = bestMatch.groundZ;
      } else {
        // Derive real height from IGN MNS - MNT right at the Cadastre footprint!
        heightM =
          mnhSample.mnh >= 2.2 && mnhSample.mnh <= 45
            ? Number(mnhSample.mnh.toFixed(1))
            : isLight
              ? 3.0
              : 4.5;
        floors = Math.max(1, Math.round(heightM / 3.1));
      }

      cadastreBuildingCount++;
      buildings.push({
        id: `cad_${feat.id ?? cadastreBuildingCount}_${rIdx}`,
        source: 'cadastre',
        ring: localRing,
        heightM,
        floors,
        groundZ: Number(groundZ.toFixed(1)),
        roofZ: Number((groundZ + heightM).toFixed(1)),
        roofMaterialCode,
        wallMaterialCode,
        usage,
      });
    }
  }

  // Append any unmatched BD TOPO buildings (e.g., brand-new constructions not yet in PCI)
  for (let i = 0; i < bdTopoList.length; i++) {
    const b = bdTopoList[i];
    if (b.matched) continue;
    buildings.push({
      id: `bdtopo_${i}`,
      source: 'bdtopo',
      ring: b.ring,
      heightM: b.heightM,
      floors: b.floors,
      groundZ: b.groundZ,
      roofZ: b.roofZ,
      roofMaterialCode: b.roofMaterialCode,
      wallMaterialCode: b.wallMaterialCode,
      usage: b.usage,
    });
  }

  // 4. BD TOPO v3 Roads
  const roads: IgnRoadFeature[] = [];
  const roadNamesSet = new Set<string>();
  for (const feat of roadJson?.features ?? []) {
    const props = feat.properties ?? {};
    const name = String(
      props.nom_collaboratif_gauche ||
        props.nom_1_gauche ||
        props.numero ||
        props.nature ||
        '',
    ).trim();
    if (name && name !== 'Chemin' && name !== 'Sentier') roadNamesSet.add(name);
    const nature = String(props.nature ?? 'Route à 1 chaussée');
    const rawW = Number(props.largeur_de_chaussee);
    const widthM =
      Number.isFinite(rawW) && rawW > 0.8
        ? rawW
        : nature.includes('Sentier')
          ? 2.0
          : nature.includes('Chemin') || nature.includes('empierrée')
            ? 3.6
            : nature.includes('2 chaussées')
              ? 10.5
              : 6.0;
    const lanes = Math.max(1, Number(props.nombre_de_voies) || (widthM >= 6 ? 2 : 1));
    for (const line of extractLines(feat.geometry ?? {})) {
      if (line.length < 2) continue;
      roads.push({
        id: String(feat.id ?? `rd_${roads.length}`),
        name,
        nature,
        widthM,
        lanes,
        points: line.map((pt) => [
          Number((pt[0] - centerE).toFixed(2)),
          Number((-(pt[1] - centerN)).toFixed(2)),
        ]),
      });
    }
  }

  // 5. Hydrography lines
  const waterways: IgnWaterFeature[] = [];
  for (const feat of hydroLineJson?.features ?? []) {
    const props = feat.properties ?? {};
    const name = String(
      props.toponyme || props.cpx_toponyme_de_cours_d_eau || 'Craste / Écoulement',
    ).trim();
    for (const line of extractLines(feat.geometry ?? {})) {
      if (line.length < 2) continue;
      waterways.push({
        id: String(feat.id ?? `w_${waterways.length}`),
        name,
        nature: String(props.nature ?? 'Écoulement'),
        points: line.map((pt) => [
          Number((pt[0] - centerE).toFixed(2)),
          Number((-(pt[1] - centerN)).toFixed(2)),
        ]),
      });
    }
  }

  // 6. Polygon Surfaces from Cadastre, BD Forêt v2, BD TOPO, AND OpenStreetMap!
  const surfaces: IgnPolygonSurface[] = [];

  // Keep only interior holes whose bbox actually intersects the tile capture area (with margin)
  const simplifyRelevantHoles = (
    rawHoles: number[][][],
    minStepM: number,
  ): [number, number][][] | undefined => {
    if (!rawHoles.length) return undefined;
    const limit = half + 64;
    const kept: [number, number][][] = [];
    for (const hr of rawHoles) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let i = 0; i < hr.length; i++) {
        const x = hr[i][0] - centerE;
        const z = -(hr[i][1] - centerN);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
      if (maxX < -limit || minX > limit || maxZ < -limit || minZ > limit) continue;
      const simpleHole = simplifyLocalRing(hr, centerE, centerN, minStepM);
      if (simpleHole.length >= 3) kept.push(simpleHole);
    }
    return kept.length > 0 ? kept : undefined;
  };

  let parcelCount = 0;
  for (const feat of parcelJson?.features ?? []) {
    for (const poly of extractPolygonsWithHoles(feat.geometry ?? {})) {
      const simple = simplifyLocalRing(poly.outer, centerE, centerN, 0.6);
      if (simple.length >= 3) {
        parcelCount++;
        const holes = simplifyRelevantHoles(poly.holes, 0.8);
        surfaces.push({
          id: `parc_${parcelCount}`,
          kind: 'parcel',
          subType: 'parcelle',
          ring: simple,
          ...(holes ? { holes } : {}),
        });
      }
    }
  }

  let bdForetZoneCount = 0;
  for (const feat of bdForetJson?.features ?? []) {
    const props = feat.properties ?? {};
    const tfv = String(props.tfv || props.essence || props.tfv_g11 || 'Pin maritime');
    const species = classifyForestSpecies(tfv);
    for (const poly of extractPolygonsWithHoles(feat.geometry ?? {})) {
      const simple = simplifyLocalRing(poly.outer, centerE, centerN, 1.5);
      if (simple.length >= 3) {
        bdForetZoneCount++;
        const holes = simplifyRelevantHoles(poly.holes, 1.5);
        surfaces.push({
          id: `bdf_${bdForetZoneCount}`,
          kind: 'vegetation',
          subType: `BDForet:${tfv}`,
          species,
          ring: simple,
          ...(holes ? { holes } : {}),
        });
      }
    }
  }

  let vegetationZoneCount = 0;
  for (const feat of vegJson?.features ?? []) {
    const props = feat.properties ?? {};
    const nature = String(props.nature ?? 'Bois');
    const species = classifyForestSpecies(nature);
    for (const poly of extractPolygonsWithHoles(feat.geometry ?? {})) {
      const simple = simplifyLocalRing(poly.outer, centerE, centerN, 1.4);
      if (simple.length >= 3) {
        vegetationZoneCount++;
        const holes = simplifyRelevantHoles(poly.holes, 1.4);
        surfaces.push({
          id: `veg_${vegetationZoneCount}`,
          kind: 'vegetation',
          subType: nature,
          species,
          ring: simple,
          ...(holes ? { holes } : {}),
        });
      }
    }
  }

  let waterSurfaceCount = 0;
  for (const feat of hydroSurfJson?.features ?? []) {
    const props = feat.properties ?? {};
    for (const poly of extractPolygonsWithHoles(feat.geometry ?? {})) {
      const simple = simplifyLocalRing(poly.outer, centerE, centerN, 1.2);
      if (simple.length >= 3) {
        waterSurfaceCount++;
        const holes = simplifyRelevantHoles(poly.holes, 1.2);
        surfaces.push({
          id: `hsurf_${waterSurfaceCount}`,
          kind: 'water',
          subType: String(props.nature ?? 'Plan d’eau'),
          ring: simple,
          ...(holes ? { holes } : {}),
        });
      }
    }
  }

  let parkingCount = 0;
  for (const feat of parkingJson?.features ?? []) {
    const props = feat.properties ?? {};
    const rawNature = String(props.nature ?? 'Parking');
    const natLow = rawNature.toLowerCase();
    const isPortWater =
      natLow.includes('port') ||
      natLow.includes('cale') ||
      natLow.includes('quai') ||
      natLow.includes('marina') ||
      natLow.includes('embarcad') ||
      natLow.includes('bassin');
    const isTrueParking =
      natLow.includes('parking') ||
      natLow.includes('stationnement') ||
      natLow.includes('aire de repos');

    if (!isPortWater && !isTrueParking) continue;

    for (const ring of extractExteriorRings(feat.geometry ?? {})) {
      const simple = simplifyLocalRing(ring, centerE, centerN, 0.6);
      if (simple.length >= 3) {
        if (isPortWater) {
          waterSurfaceCount++;
          surfaces.push({
            id: `port_${waterSurfaceCount}`,
            kind: 'water',
            subType: rawNature,
            ring: simple,
          });
        } else {
          parkingCount++;
          surfaces.push({
            id: `park_${parkingCount}`,
            kind: 'parking',
            subType: rawNature,
            ring: simple,
          });
        }
      }
    }
  }

  for (const feat of sportJson?.features ?? []) {
    const props = feat.properties ?? {};
    for (const ring of extractExteriorRings(feat.geometry ?? {})) {
      const simple = simplifyLocalRing(ring, centerE, centerN, 0.6);
      if (simple.length >= 3) {
        surfaces.push({
          id: `sport_${surfaces.length}`,
          kind: 'sport',
          subType: String(props.nature ?? 'Terrain de sport'),
          ring: simple,
        });
      }
    }
  }

  // 7. Parse LIVE OpenStreetMap features (ways + multipolygon relations: pools, parkings, beaches/dunes, plazas, forests/parks, paths/cycleways, waterways)
  const osmNodes = new Map<number, [number, number]>();
  const osmWayPts = new Map<number, [number, number][]>();
  for (const el of osmElements) {
    if (el.type === 'node' && typeof el.lon === 'number' && typeof el.lat === 'number') {
      const l93 = wgs84ToLambert93(el.lon, el.lat);
      osmNodes.set(el.id, [
        Number((l93.E - centerE).toFixed(2)),
        Number((-(l93.N - centerN)).toFixed(2)),
      ]);
    }
  }
  for (const el of osmElements) {
    if (el.type === 'way' && el.nodes) {
      const pts: [number, number][] = [];
      for (const nid of el.nodes) {
        const p = osmNodes.get(nid);
        if (p) pts.push(p);
      }
      if (pts.length >= 2) osmWayPts.set(el.id, pts);
    }
  }

  let osmFeatureCount = 0;
  let poolCount = 0;
  const hasBdTopoRoads = roads.length > 0;
  const isCoastalPineBelt = centerE < 395000;

  const classifyOsmPolygon = (
    idPrefix: string,
    tags: Record<string, string>,
    pts: [number, number][],
    holes?: [number, number][][],
  ) => {
    const holeProp = holes && holes.length > 0 ? { holes } : {};
    if (tags.building) return;
    if (tags.leisure === 'swimming_pool') {
      osmFeatureCount++;
      poolCount++;
      surfaces.push({ id: `${idPrefix}_pool`, kind: 'pool', subType: 'Piscine OSM', ring: pts, ...holeProp });
    } else if (tags.amenity === 'parking') {
      osmFeatureCount++;
      parkingCount++;
      surfaces.push({ id: `${idPrefix}_park`, kind: 'parking', subType: 'Parking OSM', ring: pts, ...holeProp });
    } else if (
      tags.natural === 'beach' ||
      tags.natural === 'sand' ||
      tags.natural === 'dune' ||
      tags.natural === 'shoal'
    ) {
      osmFeatureCount++;
      surfaces.push({ id: `${idPrefix}_sand`, kind: 'sand', subType: tags.natural, ring: pts, ...holeProp });
    } else if (
      tags.natural === 'water' ||
      tags.water ||
      tags.landuse === 'basin' ||
      tags.landuse === 'reservoir' ||
      tags.leisure === 'marina' ||
      tags.harbour === 'yes'
    ) {
      osmFeatureCount++;
      waterSurfaceCount++;
      surfaces.push({
        id: `${idPrefix}_water`,
        kind: 'water',
        subType: tags.water || tags.leisure || 'Eau OSM',
        ring: pts,
        ...holeProp,
      });
    } else if (
      tags.natural === 'wetland' ||
      tags.natural === 'mud' ||
      tags.wetland
    ) {
      osmFeatureCount++;
      surfaces.push({
        id: `${idPrefix}_wetland`,
        kind: 'vegetation',
        subType: `OSM:wetland:${tags.wetland || tags.natural}`,
        ring: pts,
        ...holeProp,
      });
    } else if (tags.leisure === 'pitch' || tags.leisure === 'track') {
      osmFeatureCount++;
      surfaces.push({
        id: `${idPrefix}_sport`,
        kind: 'sport',
        subType: tags.sport || 'Sport OSM',
        ring: pts,
        ...holeProp,
      });
    } else if (
      tags.natural === 'wood' ||
      tags.natural === 'scrub' ||
      tags.natural === 'heath' ||
      tags.landuse === 'forest' ||
      tags.landuse === 'orchard' ||
      tags.landuse === 'vineyard'
    ) {
      osmFeatureCount++;
      const species: ForestSpeciesClass =
        tags.leaf_type === 'needleleaved' || (isCoastalPineBelt && tags.leaf_type !== 'broadleaved')
          ? 'pin_maritime'
          : 'feuillus';
      surfaces.push({
        id: `${idPrefix}_wood`,
        kind: 'vegetation',
        subType: `OSM:${tags.natural || tags.landuse}`,
        species,
        ring: pts,
        ...holeProp,
      });
    } else if (
      tags.leisure === 'park' ||
      tags.leisure === 'garden' ||
      tags.leisure === 'playground' ||
      tags.leisure === 'common' ||
      tags.landuse === 'grass' ||
      tags.landuse === 'meadow' ||
      tags.landuse === 'village_green' ||
      tags.landuse === 'recreation_ground' ||
      tags.landuse === 'cemetery'
    ) {
      osmFeatureCount++;
      surfaces.push({
        id: `${idPrefix}_garden`,
        kind: 'vegetation',
        subType: 'OSM:garden',
        species: 'feuillus',
        ring: pts,
        ...holeProp,
      });
    } else if (
      tags.highway === 'pedestrian' ||
      tags.place === 'square' ||
      tags.amenity === 'marketplace'
    ) {
      osmFeatureCount++;
      surfaces.push({
        id: `${idPrefix}_plaza`,
        kind: 'plaza',
        subType: 'Place piétonne OSM',
        ring: pts,
        ...holeProp,
      });
    }
  };

  for (const el of osmElements) {
    if (el.type !== 'way' || !el.nodes || !el.tags) continue;
    const pts = osmWayPts.get(el.id);
    if (!pts || pts.length < 2) continue;

    const tags = el.tags;
    if (tags.building) continue; // Cadastre + BD TOPO already provide exact metric building polygons
    const isClosed =
      pts.length >= 4 &&
      (el.nodes[0] === el.nodes[el.nodes.length - 1] || tags.area === 'yes');

    if (isClosed) {
      classifyOsmPolygon(`osm_${el.id}`, tags, pts);
    } else if (tags.highway) {
      const hw = tags.highway;
      const isSecondaryPathOrCycle = [
        'cycleway',
        'footway',
        'path',
        'track',
        'pedestrian',
        'service',
        'bridleway',
        'steps',
      ].includes(hw);
      const isMajorRoadFallback =
        !hasBdTopoRoads &&
        ['primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street'].includes(
          hw,
        );

      if (isSecondaryPathOrCycle || isMajorRoadFallback) {
        osmFeatureCount++;
        const parsedWidth = Number.parseFloat(String(tags.width ?? ''));
        const defaultW =
          hw === 'cycleway'
            ? 2.4
            : hw === 'footway' || hw === 'path' || hw === 'steps'
              ? 1.6
              : hw === 'track' || hw === 'bridleway'
                ? 3.2
                : hw === 'service'
                  ? 3.4
                  : hw === 'pedestrian'
                    ? 4.0
                    : 6.0;
        const widthM =
          Number.isFinite(parsedWidth) && parsedWidth >= 0.8 && parsedWidth <= 24
            ? parsedWidth
            : defaultW;
        roads.push({
          id: `osm_rd_${el.id}`,
          name: tags.name || hw,
          nature:
            hw === 'track' || hw === 'path' || hw === 'bridleway'
              ? 'Chemin'
              : hw === 'cycleway'
                ? 'Piste cyclable'
                : hw === 'footway' || hw === 'steps'
                  ? 'Sentier'
                  : hw === 'service'
                    ? 'Route de desserte'
                    : hw === 'pedestrian'
                      ? 'Voie piétonne'
                      : 'Route à 1 chaussée',
          widthM,
          lanes: widthM >= 5.5 ? 2 : 1,
          points: pts,
        });
      }
    } else if (tags.waterway) {
      osmFeatureCount++;
      waterways.push({
        id: `osm_ww_${el.id}`,
        name: tags.name || tags.waterway,
        nature: tags.waterway,
        points: pts,
      });
    }
  }

  // Also stitch OSM multipolygon outer AND inner ways (critical for Bassin d'Arcachon, islands, clearings & forests!)
  const chainWays = (ways: [number, number][][]): [number, number][][] => {
    const remaining = ways.map((w) => [...w]);
    const chains: [number, number][][] = [];
    while (remaining.length > 0) {
      const chain = remaining.shift()!;
      let extended = true;
      while (extended) {
        extended = false;
        const tail = chain[chain.length - 1];
        for (let i = 0; i < remaining.length; i++) {
          const seg = remaining[i];
          const head = seg[0];
          const end = seg[seg.length - 1];
          if (Math.hypot(tail[0] - head[0], tail[1] - head[1]) < 0.5) {
            chain.push(...seg.slice(1));
            remaining.splice(i, 1);
            extended = true;
            break;
          } else if (Math.hypot(tail[0] - end[0], tail[1] - end[1]) < 0.5) {
            chain.push(...seg.slice(0, -1).reverse());
            remaining.splice(i, 1);
            extended = true;
            break;
          }
        }
      }
      if (chain.length >= 4) chains.push(chain);
    }
    return chains;
  };

  for (const el of osmElements) {
    if (el.type !== 'relation' || !el.tags || el.tags.type !== 'multipolygon' || !el.members) {
      continue;
    }
    const outerWays: [number, number][][] = [];
    const innerWays: [number, number][][] = [];
    for (const mem of el.members) {
      if (mem.type === 'way') {
        const pts = osmWayPts.get(mem.ref);
        if (pts && pts.length >= 2) {
          if (mem.role === 'inner') innerWays.push([...pts]);
          else if (mem.role === 'outer' || mem.role === '') outerWays.push([...pts]);
        }
      }
    }
    if (outerWays.length === 0) continue;

    const outerRings = chainWays(outerWays);
    const innerRings = chainWays(innerWays);
    let ringIdx = 0;
    for (const chain of outerRings) {
      ringIdx++;
      classifyOsmPolygon(
        `osm_rel_${el.id}_${ringIdx}`,
        el.tags,
        chain,
        innerRings.length > 0 ? innerRings : undefined,
      );
    }
  }

  // 8. Real Panoramax street-level facade photos
  const panoramaxPhotos: PanoramaxPhoto[] = [];
  if (panoRes && panoRes.ok) {
    try {
      const pJson = (await panoRes.json()) as {
        features?: Array<{
          id?: string;
          geometry?: { coordinates?: [number, number] };
          assets?: { thumb?: { href?: string }; sd?: { href?: string } };
          properties?: { 'view:azimuth'?: number; datetime?: string };
        }>;
      };
      for (const f of pJson.features ?? []) {
        const thumbUrl = f.assets?.thumb?.href || f.assets?.sd?.href;
        const coords = f.geometry?.coordinates;
        if (thumbUrl && coords) {
          panoramaxPhotos.push({
            id: String(f.id ?? panoramaxPhotos.length),
            lon: coords[0],
            lat: coords[1],
            thumbUrl,
            headingDeg: f.properties?.['view:azimuth'],
            capturedAt: f.properties?.datetime,
          });
        }
      }
    } catch {
      // Ignore
    }
  }

  const wgs = lambert93ToWgs84(centerE, centerN);

  const bundle: IgnTileBundle = {
    tileId,
    centerE,
    centerN,
    centerLon: Number(wgs.lon.toFixed(6)),
    centerLat: Number(wgs.lat.toFixed(6)),
    captureSpanM: IGN_CAPTURE_SPAN_M,
    projectedSpanM: TILE_PROJECTED_SPAN_M,
    gridSize: GRID_SIZE,
    mntDmBase64: Buffer.from(mntClean.dm.buffer).toString('base64'),
    mnsDmBase64: Buffer.from(mnsClean.dm.buffer).toString('base64'),
    orthoUrl: `/api/ign/tile-ortho?centerE=${centerE}&centerN=${centerN}`,
    buildings,
    roads,
    waterways,
    surfaces,
    panoramaxPhotos,
    stats: {
      mntMinM: Number(mntClean.minM.toFixed(1)),
      mntMaxM: Number(mntClean.maxM.toFixed(1)),
      maxSurfaceHeightM: Number(maxSurfaceHeightM.toFixed(1)),
      buildingCount: buildings.length,
      cadastreBuildingCount,
      osmFeatureCount,
      roadCount: roads.length,
      parkingCount,
      parcelCount,
      poolCount,
      waterwayCount: waterways.length,
      waterSurfaceCount,
      vegetationZoneCount,
      bdForetZoneCount,
      panoramaxCount: panoramaxPhotos.length,
      roadNames: Array.from(roadNamesSet).slice(0, 12),
      fetchedAt: new Date().toISOString(),
      fromCache: false,
    },
  };

  // Only persist bundle to disk when core IGN elevation + building feeds actually responded
  // so transient IGN throttling can NEVER poison the cache with flat 0m MNT or empty buildings!
  const coreFeedsHealthy = mntOk && (mnsOk || centerE < 367200) && (cadBatiJson !== null || bdTopoBatiJson !== null);
  if (coreFeedsHealthy) {
    fs.writeFileSync(bundleCachePath, JSON.stringify(bundle), 'utf-8');
  }
  return bundle;
}

/**
 * Fetches official IGN ADMIN EXPRESS COG communal boundaries in Lambert-93 (EPSG:2154)
 * for Gironde / Bassin d'Arcachon / Bordeaux and caches them on disk.
 */
export async function getGirondeCommunalBoundaries(): Promise<CommuneBoundary[]> {
  const cachePath = path.join(CACHE_DIR, 'communes_gironde_v1.json');
  if (fs.existsSync(cachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as CommuneBoundary[];
      if (Array.isArray(cached) && cached.length > 0) return cached;
    } catch {
      // Refetch if corrupted
    }
  }

  const bbox = '350000,6395000,440000,6460000';
  const url =
    'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature' +
    '&OUTPUTFORMAT=application/json&SRSNAME=EPSG:2154' +
    `&TYPENAMES=ADMINEXPRESS-COG-CARTO.LATEST:commune&BBOX=${bbox},EPSG:2154&COUNT=200`;

  const json = await fetchWfsJson(url, 18000);
  const communes: CommuneBoundary[] = [];

  for (const feat of json?.features ?? []) {
    const props = feat.properties ?? {};
    const nom = String(props.nom_officiel ?? props.nom ?? 'Commune');
    const codeInsee = String(props.code_insee ?? props.insee_com ?? feat.id ?? nom);
    const polys = extractPolygonsWithHoles(feat.geometry ?? {});
    const rings: [number, number][][] = [];

    let bestArea = -1;
    let labelE = 0;
    let labelN = 0;

    for (const poly of polys) {
      const allRaw = [poly.outer, ...poly.holes];
      for (let rIdx = 0; rIdx < allRaw.length; rIdx++) {
        const raw = allRaw[rIdx];
        const simplified: [number, number][] = [];
        let prevE = Infinity;
        let prevN = Infinity;
        let minE = Infinity;
        let maxE = -Infinity;
        let minN = Infinity;
        let maxN = -Infinity;

        for (let i = 0; i < raw.length; i++) {
          const e = raw[i][0];
          const n = raw[i][1];
          if (e < minE) minE = e;
          if (e > maxE) maxE = e;
          if (n < minN) minN = n;
          if (n > maxN) maxN = n;
          if (i === 0 || i === raw.length - 1 || Math.hypot(e - prevE, n - prevN) >= 12) {
            simplified.push([Math.round(e), Math.round(n)]);
            prevE = e;
            prevN = n;
          }
        }
        if (simplified.length >= 3) {
          rings.push(simplified);
          if (rIdx === 0) {
            const area = (maxE - minE) * (maxN - minN);
            if (area > bestArea) {
              bestArea = area;
              labelE = Math.round((minE + maxE) * 0.5);
              labelN = Math.round((minN + maxN) * 0.5);
            }
          }
        }
      }
    }

    if (rings.length > 0) {
      communes.push({ codeInsee, nom, rings, labelE, labelN });
    }
  }

  if (communes.length > 0) {
    fs.writeFileSync(cachePath, JSON.stringify(communes), 'utf-8');
  }
  return communes;
}
