import fs from 'node:fs';
import path from 'node:path';
import { lambert93ToWgs84, wgs84ToLambert93 } from '../shared/lambert93';
import {
  fetchArcachonOysterParks,
  isInArcachonBathyZone,
  type LabOysterParkPolygon,
} from './shomBathyService';

const LAB_CACHE_DIR = path.resolve(process.cwd(), '.tile-cache', 'lidar-lab');
fs.mkdirSync(LAB_CACHE_DIR, { recursive: true });

async function fetchIgnBinary(url: string, timeoutMs = 20000): Promise<Buffer | null> {
  for (let attempt = 0; attempt <= 1; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (res.ok) {
        return Buffer.from(await res.arrayBuffer());
      }
      if (res.status < 500 && res.status !== 429) return null;
    } catch {
      if (attempt === 1) return null;
    } finally {
      clearTimeout(timer);
    }
    await new Promise((r) => setTimeout(r, 700));
  }
  return null;
}

function sanitizeFloat32Bil(
  buf: Buffer | null,
  expectedCount: number,
  fallbackM = 0,
): { values: Float32Array; minM: number; maxM: number; validCount: number } {
  const values = new Float32Array(expectedCount);
  if (!buf || buf.byteLength < expectedCount * 4) {
    values.fill(fallbackM);
    return { values, minM: fallbackM, maxM: fallbackM + 1, validCount: 0 };
  }
  const src = new Float32Array(buf.buffer, buf.byteOffset, expectedCount);
  let minM = Infinity;
  let maxM = -Infinity;
  let validCount = 0;

  for (let i = 0; i < expectedCount; i++) {
    const v = src[i];
    if (Number.isFinite(v) && v > -25 && v < 4800) {
      const clamped = Math.max(-5, Math.min(3500, v));
      values[i] = clamped;
      validCount++;
      if (clamped < minM) minM = clamped;
      if (clamped > maxM) maxM = clamped;
    } else {
      values[i] = NaN;
    }
  }

  if (validCount === 0) {
    values.fill(fallbackM);
    return { values, minM: fallbackM, maxM: fallbackM + 1, validCount: 0 };
  }

  // Fill nodata voids (e.g. open Atlantic ocean pixels) smoothly with minM (sea level)
  const fillVal = Math.max(0, minM);
  for (let i = 0; i < expectedCount; i++) {
    if (!Number.isFinite(values[i])) {
      values[i] = fillVal;
    }
  }
  if (maxM - minM < 0.5) maxM = minM + 1;
  return { values, minM, maxM, validCount };
}

/**
 * Fetches high-resolution IGN LiDAR HD MNS (surface: terrain + trees + hedges + roofs)
 * paired with IGN RGE ALTI MNT (bare ground) and packs both into a compact 16-bit binary:
 * - Header: 8 × Float32 (32 bytes): [minMns, maxMns, minMnt, maxMnt, size, spanM, centerE, centerN]
 * - Body 1: Uint16Array(size * size) normalized MNS [0..65535]
 * - Body 2: Uint16Array(size * size) normalized MNT [0..65535]
 */
export async function getIgnLidarDsmPack(params: {
  centerE: number;
  centerN: number;
  spanM: number;
  size: number;
}): Promise<Buffer> {
  const cE = Math.round(params.centerE);
  const cN = Math.round(params.centerN);
  const spanM = Math.max(256, Math.min(16384, Math.round(params.spanM)));
  const size = Math.max(256, Math.min(768, Math.round(params.size)));
  const cachePath = path.join(LAB_CACHE_DIR, `dsm_v1_${cE}_${cN}_${spanM}_${size}.bin`);

  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }

  const half = Math.round(spanM / 2);
  const bbox = `${cE - half},${cN - half},${cE + half},${cN + half}`;
  const baseWms =
    'https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&STYLES=&CRS=EPSG:2154' +
    `&BBOX=${bbox}&WIDTH=${size}&HEIGHT=${size}&FORMAT=image/x-bil;bits=32`;

  const lidarHdMnsUrl = `${baseWms}&LAYERS=IGNF_LIDAR-HD_MNS_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93`;
  const fallbackMnsUrl = `${baseWms}&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES.MNS`;
  const lidarHdMntUrl = `${baseWms}&LAYERS=IGNF_LIDAR-HD_MNT_ELEVATION.ELEVATIONGRIDCOVERAGE.LAMB93`;
  const fallbackMntUrl = `${baseWms}&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES`;

  const [lidarHdBuf, lidarMntBuf] = await Promise.all([
    fetchIgnBinary(lidarHdMnsUrl, 24000),
    fetchIgnBinary(lidarHdMntUrl, 22000),
  ]);

  const count = size * size;
  let mns = sanitizeFloat32Bil(lidarHdBuf, count, 0);
  if (mns.validCount < count * 0.15) {
    const fbBuf = await fetchIgnBinary(fallbackMnsUrl, 22000);
    const fb = sanitizeFloat32Bil(fbBuf, count, 0);
    if (fb.validCount > mns.validCount) {
      mns = fb;
    }
  }

  let mnt = sanitizeFloat32Bil(lidarMntBuf, count, mns.minM);
  if (mnt.validCount < count * 0.15) {
    const fbMntBuf = await fetchIgnBinary(fallbackMntUrl, 22000);
    const fbMnt = sanitizeFloat32Bil(fbMntBuf, count, mns.minM);
    if (fbMnt.validCount > mnt.validCount) {
      mnt = fbMnt;
    }
  }

  // If MNS failed completely, gracefully fall back to MNT
  if (mns.validCount === 0 && mnt.validCount > 0) {
    mns = {
      values: new Float32Array(mnt.values),
      minM: mnt.minM,
      maxM: mnt.maxM,
      validCount: mnt.validCount,
    };
  }

  // Ensure MNS >= MNT everywhere so canopy/building height (MNS - MNT) is never negative
  let globalMinMns = Infinity;
  let globalMaxMns = -Infinity;
  for (let i = 0; i < count; i++) {
    const v = Math.max(mns.values[i], mnt.values[i]);
    mns.values[i] = v;
    if (v < globalMinMns) globalMinMns = v;
    if (v > globalMaxMns) globalMaxMns = v;
  }
  if (globalMaxMns - globalMinMns < 0.5) globalMaxMns = globalMinMns + 1;

  const headerBytes = 32;
  const layerBytes = count * 2;
  const out = Buffer.allocUnsafe(headerBytes + layerBytes * 2);

  out.writeFloatLE(globalMinMns, 0);
  out.writeFloatLE(globalMaxMns, 4);
  out.writeFloatLE(mnt.minM, 8);
  out.writeFloatLE(mnt.maxM, 12);
  out.writeFloatLE(size, 16);
  out.writeFloatLE(spanM, 20);
  out.writeFloatLE(cE, 24);
  out.writeFloatLE(cN, 28);

  const mnsRange = globalMaxMns - globalMinMns;
  const mntRange = Math.max(0.5, mnt.maxM - mnt.minM);

  let offsetMns = headerBytes;
  let offsetMnt = headerBytes + layerBytes;
  for (let i = 0; i < count; i++) {
    const qMns = Math.max(0, Math.min(65535, Math.round(((mns.values[i] - globalMinMns) / mnsRange) * 65535)));
    const qMnt = Math.max(0, Math.min(65535, Math.round(((mnt.values[i] - mnt.minM) / mntRange) * 65535)));
    out.writeUInt16LE(qMns, offsetMns);
    out.writeUInt16LE(qMnt, offsetMnt);
    offsetMns += 2;
    offsetMnt += 2;
  }

  if (mns.validCount > count * 0.08 || mnt.validCount > count * 0.08) {
    fs.writeFileSync(cachePath, out);
  }
  return out;
}

/**
 * High-resolution IGN BD ORTHO texture (up to 2048x2048) matching exact Lambert-93 BBOX of the LiDAR DSM pack.
 */
export async function getIgnLidarOrthoBuffer(params: {
  centerE: number;
  centerN: number;
  spanM: number;
  px: number;
}): Promise<Buffer> {
  const cE = Math.round(params.centerE);
  const cN = Math.round(params.centerN);
  const spanM = Math.max(256, Math.min(16384, Math.round(params.spanM)));
  const px = Math.max(512, Math.min(2048, Math.round(params.px)));
  const cachePath = path.join(LAB_CACHE_DIR, `ortho_v1_${cE}_${cN}_${spanM}_${px}.jpg`);

  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }

  const half = Math.round(spanM / 2);
  const bbox = `${cE - half},${cN - half},${cE + half},${cN + half}`;
  const url =
    'https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap' +
    `&LAYERS=ORTHOIMAGERY.ORTHOPHOTOS&STYLES=&CRS=EPSG:2154&BBOX=${bbox}&WIDTH=${px}&HEIGHT=${px}&FORMAT=image/jpeg`;

  const buf = await fetchIgnBinary(url, 24000);
  if (!buf || buf.byteLength < 2000) {
    throw new Error('IGN BD ORTHO indisponible pour cette emprise.');
  }
  fs.writeFileSync(cachePath, buf);
  return buf;
}

/**
 * Clean IGN PLAN IGN v2 raster (up to 2048x2048 PNG) providing razor-sharp coastal water, beaches,
 * roads, village fabric, fields & forest footprints for editorial painterly ground re-paletting (0 EUR).
 */
export async function getIgnLidarPlanBuffer(params: {
  centerE: number;
  centerN: number;
  spanM: number;
  px: number;
}): Promise<Buffer> {
  const cE = Math.round(params.centerE);
  const cN = Math.round(params.centerN);
  const spanM = Math.max(512, Math.min(14336, Math.round(params.spanM)));
  const px = Math.max(512, Math.min(2048, Math.round(params.px)));
  const cachePath = path.join(LAB_CACHE_DIR, `plan_v1_${cE}_${cN}_${spanM}_${px}.png`);

  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }

  const half = Math.round(spanM / 2);
  const bbox = `${cE - half},${cN - half},${cE + half},${cN + half}`;
  const url =
    'https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap' +
    `&LAYERS=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLES=&CRS=EPSG:2154&BBOX=${bbox}&WIDTH=${px}&HEIGHT=${px}&FORMAT=image/png`;

  const buf = await fetchIgnBinary(url, 24000);
  if (!buf || buf.byteLength < 1500) {
    throw new Error('IGN PLAN IGN v2 indisponible pour cette emprise.');
  }
  fs.writeFileSync(cachePath, buf);
  return buf;
}

export interface LabBuildingFootprint {
  /** Local meters relative to (centerE, centerN): x = East, z = -North */
  ring: Array<[number, number]>;
  heightM: number;
  roofType: 'terracotta' | 'slate' | 'flat';
  /** Enriched from live CSTB BDNB Open Data (mat_mur_txt, mat_toit_txt, annee_construction, nb_niveau, usage, menuiserie) */
  wallMat?: 'pierre' | 'brique' | 'bois' | 'enduit' | 'beton';
  era?: 'ancien' | 'entre_deux_guerres' | 'moderne' | 'contemporain';
  floors?: number;
  usage?: 'residentiel' | 'collectif' | 'tertiaire' | 'industriel';
  joinery?: 'bois' | 'alu' | 'pvc';
  yearBuilt?: number;
  bdnbMatched?: boolean;
}

export interface LabForestZone {
  ring: Array<[number, number]>;
  species: 'pin_maritime' | 'feuillus' | 'mixte';
}

function classifyLabForestSpecies(text: string): 'pin_maritime' | 'feuillus' | 'mixte' {
  const t = text.toLowerCase();
  if (
    t.includes('pin') ||
    t.includes('conif') ||
    t.includes('résineux') ||
    t.includes('resineux')
  ) {
    return 'pin_maritime';
  }
  if (
    t.includes('feuillu') ||
    t.includes('chêne') ||
    t.includes('chene') ||
    t.includes('châtaign') ||
    t.includes('peuplier') ||
    t.includes('robinier') ||
    t.includes('haie')
  ) {
    return 'feuillus';
  }
  return 'mixte';
}

/**
 * Fetches & caches compact IGN BD TOPO v3 building footprints + IGN BD Forêt v2 tree species polygons
 * (Pin maritime vs Feuillus) for the real-time 3D painterly lab.
 * Uses a 2x2 parallel WFS split on wide spans (>= 5 km) so villages across the entire Ocean<->Bassin
 * emprise load completely instead of hitting the single-request feature cap.
 */
export async function getIgnLidarBuildingsPack(params: {
  centerE: number;
  centerN: number;
  spanM: number;
}): Promise<{ buildings: LabBuildingFootprint[]; forestZones: LabForestZone[] }> {
  const cE = Math.round(params.centerE);
  const cN = Math.round(params.centerN);
  const spanM = Math.max(512, Math.min(14336, Math.round(params.spanM)));
  const cachePath = path.join(LAB_CACHE_DIR, `vec_v3_${cE}_${cN}_${spanM}.json`);

  if (fs.existsSync(cachePath)) {
    try {
      return JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as {
        buildings: LabBuildingFootprint[];
        forestZones: LabForestZone[];
      };
    } catch {
      // Refetch if corrupted
    }
  }

  const half = Math.round(spanM / 2);
  const fullBbox = `${cE - half},${cN - half},${cE + half},${cN + half}`;

  // Split wide spans into 2x2 quadrants so all coastal villages (Grand Crohot, Lège, Arès, Andernos) appear!
  const bldgBboxes =
    spanM >= 5000
      ? [
          `${cE - half},${cN - half},${cE},${cN}`,
          `${cE},${cN - half},${cE + half},${cN}`,
          `${cE - half},${cN},${cE},${cN + half}`,
          `${cE},${cN},${cE + half},${cN + half}`,
        ]
      : [fullBbox];

  const perReqCount = spanM >= 5000 ? 2200 : 4500;
  const bldgUrls = bldgBboxes.map(
    (bb) =>
      'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature' +
      '&OUTPUTFORMAT=application/json&SRSNAME=EPSG:2154' +
      `&TYPENAMES=BDTOPO_V3:batiment&BBOX=${bb},EPSG:2154&COUNT=${perReqCount}`,
  );

  const wfsForetUrl =
    'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature' +
    '&OUTPUTFORMAT=application/json&SRSNAME=EPSG:2154' +
    `&TYPENAMES=LANDCOVER.FORESTINVENTORY.V2:formation_vegetale&BBOX=${fullBbox},EPSG:2154&COUNT=600`;

  const [bldgBufs, foretBuf] = await Promise.all([
    Promise.all(bldgUrls.map((u) => fetchIgnBinary(u, 20000))),
    fetchIgnBinary(wfsForetUrl, 16000),
  ]);

  type WfsJson = {
    features?: Array<{
      geometry?: { type?: string; coordinates?: unknown };
      properties?: Record<string, unknown>;
    }>;
  };

  const buildings: LabBuildingFootprint[] = [];
  const seenBldgIds = new Set<string>();
  const stepSimplify = spanM > 4000 ? 2.2 : 0.7;

  for (const bldgBuf of bldgBufs) {
    if (!bldgBuf) continue;
    try {
      const parsed = JSON.parse(bldgBuf.toString('utf-8')) as WfsJson;
      for (const feat of parsed.features ?? []) {
        const props = feat.properties ?? {};
        const fid = String(props.cleabs ?? props.id ?? '');
        if (fid) {
          if (seenBldgIds.has(fid)) continue;
          seenBldgIds.add(fid);
        }
        const geom = feat.geometry;
        if (!geom || !geom.coordinates) continue;
        let rawRings: number[][][] = [];
        if (geom.type === 'Polygon') {
          const c = geom.coordinates as number[][][];
          if (c[0]) rawRings = [c[0]];
        } else if (geom.type === 'MultiPolygon') {
          const mp = geom.coordinates as number[][][][];
          rawRings = mp.map((p) => p?.[0]).filter(Boolean) as number[][][];
        }
        if (rawRings.length === 0) continue;

        const hRaw = Number(props.hauteur ?? props.HAUTEUR);
        const floors = Number(props.nombre_d_etages ?? 0);
        const heightM =
          Number.isFinite(hRaw) && hRaw >= 2.2
            ? Math.min(48, Math.max(2.8, hRaw))
            : floors > 0
              ? Math.min(36, 3.2 + floors * 2.9)
              : 4.8;

        const matToit = String(props.materiaux_de_la_toiture ?? '').toLowerCase();
        const nature = String(props.nature ?? '').toLowerCase();
        const usage = String(props.usage_1 ?? '').toLowerCase();

        let roofType: 'terracotta' | 'slate' | 'flat' = 'terracotta';
        if (matToit.includes('ardoise') || matToit.startsWith('2')) {
          roofType = 'slate';
        } else if (
          matToit.includes('béton') ||
          matToit.includes('beton') ||
          matToit.includes('zinc') ||
          matToit.includes('tôle') ||
          matToit.includes('tole') ||
          usage.includes('industriel') ||
          usage.includes('commercial') ||
          nature.includes('industriel')
        ) {
          roofType = 'flat';
        }

        for (const rawRing of rawRings) {
          if (rawRing.length < 4) continue;
          const ring: Array<[number, number]> = [];
          let prevX = Infinity;
          let prevZ = Infinity;
          for (let i = 0; i < rawRing.length; i++) {
            const x = rawRing[i][0] - cE;
            const z = -(rawRing[i][1] - cN);
            if (
              i === 0 ||
              i === rawRing.length - 1 ||
              Math.hypot(x - prevX, z - prevZ) >= stepSimplify
            ) {
              ring.push([Number(x.toFixed(1)), Number(z.toFixed(1))]);
              prevX = x;
              prevZ = z;
            }
          }
          if (ring.length >= 4) {
            buildings.push({ ring, heightM: Number(heightM.toFixed(1)), roofType });
          }
        }
      }
    } catch {
      // Ignore parse failure
    }
  }

  const forestZones: LabForestZone[] = [];
  if (foretBuf) {
    try {
      const parsed = JSON.parse(foretBuf.toString('utf-8')) as WfsJson;
      const stepSimplify = Math.max(4, spanM / 220);
      for (const feat of parsed.features ?? []) {
        const geom = feat.geometry;
        if (!geom || !geom.coordinates) continue;
        let rawRings: number[][][] = [];
        if (geom.type === 'Polygon') {
          const c = geom.coordinates as number[][][];
          if (c[0]) rawRings = [c[0]];
        } else if (geom.type === 'MultiPolygon') {
          const mp = geom.coordinates as number[][][][];
          rawRings = mp.map((p) => p?.[0]).filter(Boolean) as number[][][];
        }
        const props = feat.properties ?? {};
        const desc = `${props.tfv ?? ''} ${props.essence ?? ''} ${props.tfv_g11 ?? ''}`;
        const species = classifyLabForestSpecies(desc);

        for (const rawRing of rawRings) {
          if (rawRing.length < 4) continue;
          const ring: Array<[number, number]> = [];
          let prevX = Infinity;
          let prevZ = Infinity;
          for (let i = 0; i < rawRing.length; i++) {
            const x = rawRing[i][0] - cE;
            const z = -(rawRing[i][1] - cN);
            if (i === 0 || i === rawRing.length - 1 || Math.hypot(x - prevX, z - prevZ) >= stepSimplify) {
              ring.push([Number(x.toFixed(0)), Number(z.toFixed(0))]);
              prevX = x;
              prevZ = z;
            }
          }
          if (ring.length >= 4) {
            forestZones.push({ ring, species });
          }
        }
      }
    } catch {
      // Ignore parse failure
    }
  }

  const payload = { buildings, forestZones };
  if (buildings.length > 0 || forestZones.length > 0) {
    fs.writeFileSync(cachePath, JSON.stringify(payload));
  }
  return payload;
}

export interface LabWaterPolygon {
  ring: Array<[number, number]>;
  kind: 'bassin' | 'marsh' | 'pond';
}

export interface LabPolylineFeature {
  points: Array<[number, number]>;
  kind: 'primary' | 'secondary' | 'street' | 'forest_track' | 'cycle_path' | 'stream';
}

export interface LabParcelPolygon {
  ring: Array<[number, number]>;
}

export interface LabWallFeature {
  points: Array<[number, number]>;
  kind: 'mur' | 'cloture' | 'soutenement';
  heightM: number;
}

export interface LabPoolPolygon {
  ring: Array<[number, number]>;
  source: 'ign' | 'osm';
}

export interface LabFullVectorPack {
  buildings: LabBuildingFootprint[];
  forestZones: LabForestZone[];
  waterPolygons: LabWaterPolygon[];
  waterways: LabPolylineFeature[];
  roads: LabPolylineFeature[];
  parcels?: LabParcelPolygon[];
  walls?: LabWallFeature[];
  pools?: LabPoolPolygon[];
  oysterParks?: LabOysterParkPolygon[];
}

function classifyRoadKind(nature: string, importance: string): LabPolylineFeature['kind'] {
  const n = nature.toLowerCase();
  const imp = Number(importance);
  if (n.includes('cyclable')) return 'cycle_path';
  if (
    n.includes('chemin') ||
    n.includes('sentier') ||
    n.includes('empierr') ||
    n.includes('escalier')
  ) {
    return 'forest_track';
  }
  if (imp >= 1 && imp <= 3) return 'primary';
  if (imp === 4 || n.includes('2 chauss')) return 'secondary';
  return 'street';
}

function classifyWaterKind(nature: string): LabWaterPolygon['kind'] {
  const n = nature.toLowerCase();
  if (n.includes('marais') || n.includes('estran') || n.includes('sal')) return 'marsh';
  if (n.includes('mer') || n.includes('estuaire') || n.includes('bassin') || n.includes('lagune')) {
    return 'bassin';
  }
  return 'pond';
}

/**
 * Fetches & caches the complete vector cartographic stack (0 EUR) from IGN BD TOPO v3 + BD Forêt v2:
 * - Exact water surfaces (Bassin d'Arcachon, marais / prés salés, étangs)
 * - Exact waterways / crastes (troncon_hydrographique)
 * - Exact roads, streets, cycleways & forest tracks / pistes DFCI (troncon_de_route)
 * - Forest species polygons (Pin maritime vs Feuillus)
 * - Complete building footprints (2x2 quadrant split on >= 2.5 km so zero villages are truncated)
 */
export async function getIgnLidarVectorLayersPack(params: {
  centerE: number;
  centerN: number;
  spanM: number;
}): Promise<LabFullVectorPack> {
  const cE = Math.round(params.centerE);
  const cN = Math.round(params.centerN);
  const spanM = Math.max(256, Math.min(14336, Math.round(params.spanM)));
  const inBassinZone = isInArcachonBathyZone(cE, cN, spanM);
  const cachePath = path.join(
    LAB_CACHE_DIR,
    `${inBassinZone ? 'fullvec_v9' : 'fullvec_v8'}_${cE}_${cN}_${spanM}.json`,
  );

  if (fs.existsSync(cachePath)) {
    try {
      return JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as LabFullVectorPack;
    } catch {
      // Refetch if corrupted
    }
  }

  const half = Math.round(spanM / 2);
  const fullBbox = `${cE - half},${cN - half},${cE + half},${cN + half}`;

  // Split buildings across 2x2 quadrants above 1.4 km so 1.5–5 km captures never truncate at 2600 buildings!
  const bldgBboxes =
    spanM >= 1400
      ? [
          `${cE - half},${cN - half},${cE},${cN}`,
          `${cE},${cN - half},${cE + half},${cN}`,
          `${cE - half},${cN},${cE},${cN + half}`,
          `${cE},${cN},${cE + half},${cN + half}`,
        ]
      : [fullBbox];

  const mkWfs = (typeName: string, bb: string, count: number) =>
    'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature' +
    '&OUTPUTFORMAT=application/json&SRSNAME=EPSG:2154' +
    `&TYPENAMES=${typeName}&BBOX=${bb},EPSG:2154&COUNT=${count}`;

  // Live CSTB BDNB Open Data (0 EUR, no API key): paginate anonymous 10-row pages in fast parallel waves!
  const fetchBdnbRows = async (): Promise<Buffer | null> => {
    if (spanM > 1200) return null;
    const base =
      'https://api.bdnb.io/v1/bdnb/donnees/batiment_groupe_complet/bbox' +
      `?xmin=${cE - half}&ymin=${cN - half}&xmax=${cE + half}&ymax=${cN + half}&srid=2154&limit=10` +
      '&select=mat_mur_txt,mat_toit_txt,annee_construction,usage_niveau_1_txt,nb_niveau,hauteur_mean,type_materiaux_menuiserie,geom_groupe';
    const allRows: unknown[] = [];
    const maxPages = spanM <= 300 ? 15 : 20;
    const waveSize = 5;
    for (let start = 0; start < maxPages; start += waveSize) {
      const offsets: number[] = [];
      for (let p = start; p < Math.min(maxPages, start + waveSize); p++) offsets.push(p * 10);
      const bufs = await Promise.all(
        offsets.map((off) => fetchIgnBinary(`${base}&offset=${off}`, 9000)),
      );
      let reachedEnd = false;
      for (const b of bufs) {
        if (!b) {
          reachedEnd = true;
          continue;
        }
        try {
          const arr = JSON.parse(b.toString('utf-8')) as unknown[];
          if (!Array.isArray(arr) || arr.length === 0) {
            reachedEnd = true;
            continue;
          }
          allRows.push(...arr);
          if (arr.length < 10) reachedEnd = true;
        } catch {
          reachedEnd = true;
        }
      }
      if (reachedEnd) break;
    }
    return allRows.length > 0 ? Buffer.from(JSON.stringify(allRows), 'utf-8') : null;
  };

  // Official OpenStreetMap Map API (0 EUR, JSON, no Overpass rate-limit!) for residential & public swimming_pool vectors
  const fetchOsmPoolsJson = async (): Promise<Buffer | null> => {
    if (spanM > 1600) return null;
    const sw = lambert93ToWgs84(cE - half, cN - half);
    const ne = lambert93ToWgs84(cE + half, cN + half);
    const url = `https://api.openstreetmap.org/api/0.6/map.json?bbox=${sw.lon.toFixed(6)},${sw.lat.toFixed(6)},${ne.lon.toFixed(6)},${ne.lat.toFixed(6)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'AtelierCartoIso3D/1.0 (+https://ign.fr)',
        },
      });
      if (!res.ok) return null;
      return Buffer.from(await res.arrayBuffer());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const [
    bldgBufs,
    foretBuf,
    hydroSurfBuf,
    hydroLineBuf,
    routesBuf,
    parcelBuf,
    wallBuf,
    sportBuf,
    osmBuf,
    bdnbBuf,
    oysterParks,
  ] = await Promise.all([
    Promise.all(
      bldgBboxes.map(async (bb) => {
        const url = mkWfs('BDTOPO_V3:batiment', bb, 2600);
        return (await fetchIgnBinary(url, 22000)) ?? (await fetchIgnBinary(url, 24000));
      }),
    ),
    fetchIgnBinary(mkWfs('LANDCOVER.FORESTINVENTORY.V2:formation_vegetale', fullBbox, 600), 16000),
    fetchIgnBinary(mkWfs('BDTOPO_V3:surface_hydrographique', fullBbox, 400), 16000),
    fetchIgnBinary(mkWfs('BDTOPO_V3:troncon_hydrographique', fullBbox, 800), 16000),
    fetchIgnBinary(mkWfs('BDTOPO_V3:troncon_de_route', fullBbox, 3500), 20000),
    spanM <= 1600
      ? fetchIgnBinary(
          mkWfs('CADASTRALPARCELS.PARCELLAIRE_EXPRESS:parcelle', fullBbox, 2400),
          14000,
        )
      : Promise.resolve(null),
    spanM <= 1600
      ? fetchIgnBinary(mkWfs('BDTOPO_V3:construction_lineaire', fullBbox, 1200), 12000)
      : Promise.resolve(null),
    spanM <= 3500
      ? fetchIgnBinary(mkWfs('BDTOPO_V3:terrain_de_sport', fullBbox, 250), 10000)
      : Promise.resolve(null),
    fetchOsmPoolsJson(),
    fetchBdnbRows(),
    inBassinZone ? fetchArcachonOysterParks({ centerE: cE, centerN: cN, spanM }) : Promise.resolve([]),
  ]);

  type WfsJson = {
    features?: Array<{
      geometry?: { type?: string; coordinates?: unknown };
      properties?: Record<string, unknown>;
    }>;
  };

  const simplifyRing = (rawRing: number[][], minStep: number): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    let px = Infinity;
    let pz = Infinity;
    for (let i = 0; i < rawRing.length; i++) {
      const x = rawRing[i][0] - cE;
      const z = -(rawRing[i][1] - cN);
      if (i === 0 || i === rawRing.length - 1 || Math.hypot(x - px, z - pz) >= minStep) {
        out.push([Number(x.toFixed(1)), Number(z.toFixed(1))]);
        px = x;
        pz = z;
      }
    }
    return out;
  };

  const extractOuterRings = (geom: { type?: string; coordinates?: unknown }): number[][][] => {
    if (!geom.coordinates) return [];
    if (geom.type === 'Polygon') {
      const c = geom.coordinates as number[][][];
      return c[0] ? [c[0]] : [];
    }
    if (geom.type === 'MultiPolygon') {
      const mp = geom.coordinates as number[][][][];
      return mp.map((p) => p?.[0]).filter(Boolean) as number[][][];
    }
    return [];
  };

  const extractLines = (geom: { type?: string; coordinates?: unknown }): number[][][] => {
    if (!geom.coordinates) return [];
    if (geom.type === 'LineString') return [geom.coordinates as number[][]];
    if (geom.type === 'MultiLineString') return geom.coordinates as number[][][];
    return [];
  };

  // 1. Buildings
  const buildings: LabBuildingFootprint[] = [];
  const seenBldgIds = new Set<string>();
  const bldgStep = spanM > 4000 ? 1.8 : spanM <= 600 ? 0.35 : 0.7;
  for (const buf of bldgBufs) {
    if (!buf) continue;
    try {
      const parsed = JSON.parse(buf.toString('utf-8')) as WfsJson;
      for (const feat of parsed.features ?? []) {
        const props = feat.properties ?? {};
        const fid = String(props.cleabs ?? props.id ?? '');
        if (fid) {
          if (seenBldgIds.has(fid)) continue;
          seenBldgIds.add(fid);
        }
        if (!feat.geometry) continue;
        const etat = String(props.etat_de_l_objet ?? '').toLowerCase();
        const nature = String(props.nature ?? '').toLowerCase();
        const usage = String(props.usage_1 ?? '').toLowerCase();
        const matToit = String(props.materiaux_de_la_toiture ?? '').toLowerCase();
        const isLeger = props.leger === true || String(props.leger ?? '').toLowerCase() === 'true';

        // Ignore ruined, destroyed, or not-yet-built structures (e.g. collapsed WWII beach blockhaus / ruins)
        if (
          etat.includes('ruine') ||
          etat.includes('détruit') ||
          etat.includes('detruit') ||
          etat.includes('projet') ||
          nature.includes('ruine')
        ) {
          continue;
        }

        const isCoastalOrMilitaryConcrete =
          nature.includes('blockhaus') ||
          nature.includes('casemate') ||
          nature.includes('fort') ||
          nature.includes('bunker') ||
          nature.includes('réservoir') ||
          nature.includes('reservoir') ||
          nature.includes('silo') ||
          nature.includes('tribune') ||
          nature.includes('serre') ||
          nature.includes('abri') ||
          nature.includes('cabane');

        const hRaw = Number(props.hauteur ?? props.HAUTEUR);
        const floors = Number(props.nombre_d_etages ?? 0);
        const defaultH = isCoastalOrMilitaryConcrete || isLeger ? 2.8 : 4.8;
        const heightM =
          Number.isFinite(hRaw) && hRaw >= 1.8
            ? Math.min(48, Math.max(2.2, hRaw))
            : floors > 0
              ? Math.min(36, 3.2 + floors * 2.9)
              : defaultH;

        let roofType: 'terracotta' | 'slate' | 'flat' = 'terracotta';
        if (
          isCoastalOrMilitaryConcrete ||
          isLeger ||
          matToit.includes('béton') ||
          matToit.includes('beton') ||
          matToit.includes('zinc') ||
          matToit.includes('tôle') ||
          matToit.includes('tole') ||
          usage.includes('industriel') ||
          usage.includes('commercial') ||
          nature.includes('industriel')
        ) {
          roofType = 'flat';
        } else if (matToit.includes('ardoise') || matToit.startsWith('2')) {
          roofType = 'slate';
        }
        for (const rawRing of extractOuterRings(feat.geometry)) {
          if (rawRing.length < 4) continue;
          const ring = simplifyRing(rawRing, bldgStep);
          if (ring.length >= 4) {
            const bFloors = floors > 0 ? Math.min(12, Math.round(floors)) : undefined;
            const bUsage: LabBuildingFootprint['usage'] =
              isCoastalOrMilitaryConcrete || usage.includes('industriel')
                ? 'industriel'
                : usage.includes('commercial') || usage.includes('tertiaire') || usage.includes('public')
                  ? 'tertiaire'
                  : 'residentiel';
            buildings.push({
              ring,
              heightM: Number(heightM.toFixed(1)),
              roofType,
              wallMat: isCoastalOrMilitaryConcrete ? 'beton' : undefined,
              floors: bFloors,
              usage: bUsage,
            });
          }
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  // 1b. Enrich IGN buildings with live CSTB BDNB Open Data (materials, era, floors, usage, joinery!)
  if (bdnbBuf && buildings.length > 0) {
    try {
      type BdnbRow = {
        mat_mur_txt?: string | null;
        mat_toit_txt?: string | null;
        annee_construction?: number | null;
        usage_niveau_1_txt?: string | null;
        nb_niveau?: number | null;
        hauteur_mean?: number | null;
        type_materiaux_menuiserie?: string | null;
        geom_groupe?: { type?: string; coordinates?: unknown } | null;
      };
      const rows = JSON.parse(bdnbBuf.toString('utf-8')) as BdnbRow[];
      const bdnbIndex: Array<{
        cx: number;
        cz: number;
        minX: number;
        maxX: number;
        minZ: number;
        maxZ: number;
        row: BdnbRow;
      }> = [];

      for (const row of rows) {
        if (!row.geom_groupe) continue;
        const rings = extractOuterRings(row.geom_groupe);
        if (rings.length === 0 || rings[0].length < 3) continue;
        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        let sx = 0;
        let sz = 0;
        let cnt = 0;
        for (const pt of rings[0]) {
          const x = pt[0] - cE;
          const z = -(pt[1] - cN);
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (z < minZ) minZ = z;
          if (z > maxZ) maxZ = z;
          sx += x;
          sz += z;
          cnt++;
        }
        if (cnt > 0) {
          bdnbIndex.push({ cx: sx / cnt, cz: sz / cnt, minX, maxX, minZ, maxZ, row });
        }
      }

      for (const b of buildings) {
        const nPts = Math.max(1, b.ring.length - 1);
        let cx = 0;
        let cz = 0;
        for (let i = 0; i < nPts; i++) {
          cx += b.ring[i][0];
          cz += b.ring[i][1];
        }
        cx /= nPts;
        cz /= nPts;

        let best: BdnbRow | null = null;
        let bestScore = 6.0;
        for (const item of bdnbIndex) {
          const inside =
            cx >= item.minX - 1.2 &&
            cx <= item.maxX + 1.2 &&
            cz >= item.minZ - 1.2 &&
            cz <= item.maxZ + 1.2;
          const d = Math.hypot(cx - item.cx, cz - item.cz);
          if (!inside && d > 5.5) continue;
          // Prevent tiny 3m garden sheds from stealing neighboring multi-story house BDNB data!
          const bdnbH = Number(item.row.hauteur_mean);
          if (Number.isFinite(bdnbH) && bdnbH >= 2.0 && Math.abs(bdnbH - b.heightM) > 5.5) {
            continue;
          }
          const score = inside ? d * 0.25 : d;
          if (score < bestScore) {
            bestScore = score;
            best = item.row;
          }
        }
        if (!best) continue;

        b.bdnbMatched = true;
        const mur = String(best.mat_mur_txt ?? '').toLowerCase();
        if (mur.includes('pierre') || mur.includes('meuli') || mur.includes('moellon')) b.wallMat = 'pierre';
        else if (mur.includes('brique')) b.wallMat = 'brique';
        else if (mur.includes('bois')) b.wallMat = 'bois';
        else if (mur.includes('beton') || mur.includes('béton') || mur.includes('parpaing')) b.wallMat = 'beton';
        else if (mur.length > 1) b.wallMat = 'enduit';

        const toit = String(best.mat_toit_txt ?? '').toLowerCase();
        if (toit.includes('ardoise')) b.roofType = 'slate';
        else if (toit.includes('tuile')) b.roofType = 'terracotta';
        else if (
          toit.includes('beton') ||
          toit.includes('béton') ||
          toit.includes('zinc') ||
          toit.includes('tole') ||
          toit.includes('tôle') ||
          toit.includes('terrasse')
        ) {
          b.roofType = 'flat';
        }

        const yr = Number(best.annee_construction);
        if (Number.isFinite(yr) && yr >= 1600 && yr <= 2030) {
          b.yearBuilt = Math.round(yr);
          b.era =
            yr < 1919
              ? 'ancien'
              : yr < 1950
                ? 'entre_deux_guerres'
                : yr < 2000
                  ? 'moderne'
                  : 'contemporain';
        }

        // Physical coherence check on BDNB floor count (floor-to-floor height MUST lie in [2.35 m .. 4.4 m]!)
        const minPhysFloors = Math.max(1, Math.ceil(b.heightM / 4.4));
        const maxPhysFloors = Math.max(minPhysFloors, Math.floor(b.heightM / 2.35));
        const niv = Number(best.nb_niveau);
        if (Number.isFinite(niv) && niv >= 1 && niv <= 16) {
          const rounded = Math.round(niv);
          if (rounded >= minPhysFloors && rounded <= maxPhysFloors) {
            b.floors = rounded;
          } else {
            // BDNB group record disagreed with this specific sub-building's LiDAR/BDTOPO height -> clamp to physical height!
            b.floors = Math.max(minPhysFloors, Math.min(maxPhysFloors, Math.round(b.heightM / 3.1)));
          }
        }

        const uTxt = String(best.usage_niveau_1_txt ?? '').toLowerCase();
        if (uTxt.includes('collectif')) b.usage = 'collectif';
        else if (uTxt.includes('tertiaire') || uTxt.includes('commerc') || uTxt.includes('public')) b.usage = 'tertiaire';
        else if (uTxt.includes('industriel') || uTxt.includes('agricol')) b.usage = 'industriel';
        else if (uTxt.includes('résidentiel') || uTxt.includes('residentiel')) b.usage = 'residentiel';

        const men = String(best.type_materiaux_menuiserie ?? '').toLowerCase();
        if (men.includes('bois')) b.joinery = 'bois';
        else if (men.includes('alu') || men.includes('métal') || men.includes('metal')) b.joinery = 'alu';
        else if (men.includes('pvc')) b.joinery = 'pvc';
      }
    } catch {
      // Non-fatal: BDNB enrichment is optional
    }
  }

  // Always enforce physical floor-to-floor height coherence [2.35 m .. 4.4 m] on ALL buildings (BDNB or BD TOPO)
  for (const b of buildings) {
    const minF = Math.max(1, Math.ceil(b.heightM / 4.4));
    const maxF = Math.max(minF, Math.floor(b.heightM / 2.35));
    if (b.floors !== undefined) {
      b.floors = Math.max(minF, Math.min(maxF, b.floors));
    } else {
      b.floors = Math.max(minF, Math.min(maxF, Math.round(b.heightM / 3.05)));
    }
  }

  // 2. Forest species zones
  const forestZones: LabForestZone[] = [];
  if (foretBuf) {
    try {
      const parsed = JSON.parse(foretBuf.toString('utf-8')) as WfsJson;
      const step = Math.max(3, spanM / 320);
      for (const feat of parsed.features ?? []) {
        if (!feat.geometry) continue;
        const props = feat.properties ?? {};
        const desc = `${props.tfv ?? ''} ${props.essence ?? ''} ${props.tfv_g11 ?? ''}`;
        const species = classifyLabForestSpecies(desc);
        for (const rawRing of extractOuterRings(feat.geometry)) {
          if (rawRing.length < 4) continue;
          const ring = simplifyRing(rawRing, step);
          if (ring.length >= 4) forestZones.push({ ring, species });
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  // 3. Water polygons (Bassin d'Arcachon, marais, prés salés, étangs)
  const waterPolygons: LabWaterPolygon[] = [];
  if (hydroSurfBuf) {
    try {
      const parsed = JSON.parse(hydroSurfBuf.toString('utf-8')) as WfsJson;
      const step = Math.max(2, spanM / 500);
      for (const feat of parsed.features ?? []) {
        if (!feat.geometry) continue;
        const props = feat.properties ?? {};
        const kind = classifyWaterKind(String(props.nature ?? ''));
        for (const rawRing of extractOuterRings(feat.geometry)) {
          if (rawRing.length < 4) continue;
          const ring = simplifyRing(rawRing, step);
          if (ring.length >= 4) waterPolygons.push({ ring, kind });
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  // 4. Waterways / crastes (troncon_hydrographique)
  const waterways: LabPolylineFeature[] = [];
  if (hydroLineBuf) {
    try {
      const parsed = JSON.parse(hydroLineBuf.toString('utf-8')) as WfsJson;
      const step = Math.max(2, spanM / 500);
      for (const feat of parsed.features ?? []) {
        if (!feat.geometry) continue;
        for (const rawLine of extractLines(feat.geometry)) {
          if (rawLine.length < 2) continue;
          const points = simplifyRing(rawLine, step);
          if (points.length >= 2) waterways.push({ points, kind: 'stream' });
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  // 5. Roads, streets, cycle paths & forest tracks / pistes DFCI
  const roads: LabPolylineFeature[] = [];
  if (routesBuf) {
    try {
      const parsed = JSON.parse(routesBuf.toString('utf-8')) as WfsJson;
      const step = Math.max(2, spanM / 450);
      for (const feat of parsed.features ?? []) {
        if (!feat.geometry) continue;
        const props = feat.properties ?? {};
        const kind = classifyRoadKind(String(props.nature ?? ''), String(props.importance ?? '5'));
        for (const rawLine of extractLines(feat.geometry)) {
          if (rawLine.length < 2) continue;
          const points = simplifyRing(rawLine, step);
          if (points.length >= 2) roads.push({ points, kind });
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  // 6. Official IGN Cadastre parcels (for authentic garden plots, walls, courtyards & urban blocks!)
  const parcels: LabParcelPolygon[] = [];
  if (parcelBuf) {
    try {
      const parsed = JSON.parse(parcelBuf.toString('utf-8')) as WfsJson;
      const step = Math.max(0.8, spanM / 420);
      for (const feat of parsed.features ?? []) {
        if (!feat.geometry) continue;
        for (const rawRing of extractOuterRings(feat.geometry)) {
          if (rawRing.length < 4) continue;
          const ring = simplifyRing(rawRing, step);
          if (ring.length >= 4) parcels.push({ ring });
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  // 7. Official IGN BD TOPO v3 Linear Constructions (Murs, Murs de soutènement, Clôtures, Grilles)
  const walls: LabWallFeature[] = [];
  if (wallBuf) {
    try {
      const parsed = JSON.parse(wallBuf.toString('utf-8')) as WfsJson;
      const step = Math.max(0.6, spanM / 480);
      for (const feat of parsed.features ?? []) {
        if (!feat.geometry) continue;
        const nature = String(feat.properties?.nature ?? '').toLowerCase();
        let kind: LabWallFeature['kind'] | null = null;
        let heightM = 1.75;
        if (nature.includes('sout') || nature.includes('digue') || nature.includes('quai')) {
          kind = 'soutenement';
          heightM = 2.0;
        } else if (nature.includes('clot') || nature.includes('clôt') || nature.includes('grille') || nature.includes('paliss')) {
          kind = 'cloture';
          heightM = 1.55;
        } else if (nature.includes('mur') || nature.includes('ruine')) {
          kind = 'mur';
          heightM = 1.85;
        }
        if (!kind) continue;
        const rawH = Number(feat.properties?.hauteur);
        if (Number.isFinite(rawH) && rawH >= 0.8 && rawH <= 5.5) heightM = rawH;
        for (const rawLine of extractLines(feat.geometry)) {
          if (rawLine.length < 2) continue;
          const pts = simplifyRing(rawLine, step);
          if (pts.length >= 2) walls.push({ points: pts, kind, heightM });
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  // 8. Swimming pools from IGN BD TOPO terrain_de_sport ("Bassin de natation") + Official OSM Map API (leisure=swimming_pool)
  const pools: LabPoolPolygon[] = [];
  if (sportBuf) {
    try {
      const parsed = JSON.parse(sportBuf.toString('utf-8')) as WfsJson;
      for (const feat of parsed.features ?? []) {
        if (!feat.geometry) continue;
        const props = feat.properties ?? {};
        const nat = `${String(props.nature ?? '')} ${String(props.nature_detaillee ?? '')}`.toLowerCase();
        if (!nat.includes('natation') && !nat.includes('piscine')) continue;
        for (const rawRing of extractOuterRings(feat.geometry)) {
          if (rawRing.length < 4) continue;
          const ring = simplifyRing(rawRing, 0.35);
          if (ring.length >= 4) pools.push({ ring, source: 'ign' });
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  if (osmBuf) {
    try {
      const parsed = JSON.parse(osmBuf.toString('utf-8')) as {
        elements?: Array<{
          type: 'node' | 'way' | 'relation';
          id: number;
          lat?: number;
          lon?: number;
          nodes?: number[];
          tags?: Record<string, string>;
        }>;
      };
      const nodeMap = new Map<number, [number, number]>();
      for (const el of parsed.elements ?? []) {
        if (el.type === 'node' && typeof el.lat === 'number' && typeof el.lon === 'number') {
          const l93 = wgs84ToLambert93(el.lon, el.lat);
          nodeMap.set(el.id, [
            Number((l93.E - cE).toFixed(2)),
            Number((-(l93.N - cN)).toFixed(2)),
          ]);
        }
      }
      for (const el of parsed.elements ?? []) {
        if (el.type !== 'way' || !el.nodes || el.nodes.length < 4) continue;
        const tags = el.tags ?? {};
        if (tags.leisure !== 'swimming_pool' && tags.amenity !== 'swimming_pool') continue;
        if (tags.building) continue;
        const ring: Array<[number, number]> = [];
        for (const nid of el.nodes) {
          const pt = nodeMap.get(nid);
          if (pt) ring.push(pt);
        }
        if (ring.length >= 4) {
          pools.push({ ring, source: 'osm' });
        }
      }
    } catch {
      // Ignore parse error
    }
  }

  const payload: LabFullVectorPack = {
    buildings,
    forestZones,
    waterPolygons,
    waterways,
    roads,
    parcels,
    walls,
    pools,
    oysterParks,
  };
  const bldgFetchOk = bldgBufs.every((b) => b !== null);
  if (
    bldgFetchOk &&
    (buildings.length > 0 || roads.length > 0 || waterPolygons.length > 0 || oysterParks.length > 0)
  ) {
    fs.writeFileSync(cachePath, JSON.stringify(payload));
  }
  return payload;
}

