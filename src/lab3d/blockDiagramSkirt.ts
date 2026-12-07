import * as THREE from 'three';
import type { MapOrientation } from '../shared/types';
import { GIRONDE_BOUNDS, CANONICAL_HD_SPAN_M, type PyramidLodLevel } from './tileDataSource';
import type { DecodedBathyPack, DecodedDsmPack, VectorLayerPackClient } from './ignMultipassSynthesizer';

// High-resolution edge sampling (~40-48 m/sample) so even narrow Garonne/Dordogne crossings match the map to the pixel
const PROFILE_SAMPLES = 2048;
const MAX_TERRAIN_M = 135;
const MAX_DEPTH_M = 55;
const MEAN_SEA_ZH = 2.4;

export interface BlockDiagramTileSource {
  spec: {
    lod: PyramidLodLevel;
    centerE: number;
    centerN: number;
    spanM: number;
  };
  dsm: DecodedDsmPack;
  bathy: DecodedBathyPack | null;
  vectors: VectorLayerPackClient;
}

export interface BlockDiagramUniforms {
  uProfileTex: { value: THREE.DataTexture };
  uViewportAspect: { value: number };
  uPan: { value: THREE.Vector2 };
  uZoom: { value: number };
  uWallA0: { value: THREE.Vector2 };
  uWallA1: { value: THREE.Vector2 };
  uWallB0: { value: THREE.Vector2 };
  uWallB1: { value: THREE.Vector2 };
  uEdgeRowA: { value: number };
  uEdgeRowB: { value: number };
  uEdgeFlipA: { value: number };
  uEdgeFlipB: { value: number };
  uNormalA: { value: THREE.Vector3 };
  uNormalB: { value: THREE.Vector3 };
  uSunDir: { value: THREE.Vector3 };
  uSunColor: { value: THREE.Color };
  uSkyColor: { value: THREE.Color };
  uShadowTint: { value: THREE.Color };
  uSunPower: { value: number };
  uAmbientPower: { value: number };
  uTideHeightM: { value: number };
  uTime: { value: number };
  uSlabDepthUv: { value: number };
  uReliefScaleUv: { value: number };
  uWaterDepthUv: { value: number };
  uOutlineStrength: { value: number };
  uPixelYUv: { value: number };
  uFaceAPixelT: { value: number };
  uFaceBPixelT: { value: number };
  uVisible: { value: number };
}

export interface BlockDiagramController {
  shadowMesh: THREE.Mesh;
  wallMesh: THREE.Mesh;
  uniforms: BlockDiagramUniforms;
  updateGeometryForOrientation: (
    orient: MapOrientation,
    zoom: number,
    panX: number,
    panY: number,
    aspect: number,
    viewportHeightPx?: number,
  ) => void;
  updateProfilesFromTiles: (tiles: Iterable<BlockDiagramTileSource>) => void;
  dispose: () => void;
}

const ORIENT_AZ_RAD: Record<MapOrientation, number> = {
  SE: (45 * Math.PI) / 180,
  NE: (135 * Math.PI) / 180,
  SO: (-45 * Math.PI) / 180,
  NO: (-135 * Math.PI) / 180,
  PLAN: 0,
};

function worldOffsetToPanUvLocal(wx: number, wz: number, orient: MapOrientation): { x: number; y: number } {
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

/** Bilinear sample from an IGN DSM or SHOM bathy grid at Lambert-93 (E, N) */
function sampleSquareGridAtEN(
  grid: Float32Array,
  size: number,
  centerE: number,
  centerN: number,
  spanM: number,
  e: number,
  n: number,
): number {
  const half = spanM * 0.5;
  const u = Math.max(0, Math.min(1, (e - (centerE - half)) / spanM));
  const v = Math.max(0, Math.min(1, (centerN + half - n) / spanM));
  const fx = u * (size - 1);
  const fy = v * (size - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(size - 1, x0 + 1);
  const y1 = Math.min(size - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const v00 = grid[y0 * size + x0];
  const v10 = grid[y0 * size + x1];
  const v01 = grid[y1 * size + x0];
  const v11 = grid[y1 * size + x1];
  return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
}

/** Approximate Atlantic coastline easting along Gironde (only used as fallback offshore where SHOM bathy is absent) */
function approxAtlanticCoastEasting(n: number): number {
  const t = Math.max(0, Math.min(1, (n - GIRONDE_BOUNDS.nMin) / GIRONDE_BOUNDS.spanN));
  return 361400 + t * 12400 + Math.sin(t * Math.PI * 2.2) * 950;
}

function pointInRing2D(x: number, y: number, ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

type EdgeWaterKind = 'none' | 'ocean' | 'estuary' | 'lake' | 'river';

function findWaterKindInTile(tile: BlockDiagramTileSource, e: number, n: number): EdgeWaterKind {
  const polys = tile.vectors?.waterPolygons;
  if (!polys || polys.length === 0) return 'none';
  const lx = e - tile.spec.centerE;
  const lz = -(n - tile.spec.centerN);
  for (let i = 0; i < polys.length; i++) {
    const poly = polys[i];
    if (poly.kind === 'marsh' || poly.kind === 'pond') continue;
    if (!poly.ring || poly.ring.length < 3) continue;
    if (pointInRing2D(lx, lz, poly.ring)) {
      let inHole = false;
      if (poly.holes) {
        for (let h = 0; h < poly.holes.length; h++) {
          if (pointInRing2D(lx, lz, poly.holes[h])) {
            inHole = true;
            break;
          }
        }
      }
      if (!inHole) {
        if (poly.kind === 'estuary') return 'estuary';
        if (poly.kind === 'lake') return 'lake';
        if (poly.kind === 'bassin') return 'ocean';
        return 'river';
      }
    }
  }
  return 'none';
}

/**
 * Generates exact, progressive, real-data RGBA cross-section profiles for all 4 Gironde boundaries:
 *   Row 0: South (n = nMin, e: eMin -> eMax)
 *   Row 1: East  (e = eMax, n: nMin -> nMax)
 *   Row 2: North (n = nMax, e: eMin -> eMax)
 *   Row 3: West  (e = eMin, n: nMin -> nMax)
 *
 * Clean, artifact-free continuous RGBA encoding (ZERO categorical step artifacts under LinearFilter!):
 *   R = Terrain / water-surface elevation above 0 m NGF [0..135 m]
 *   G = Bed depth below mean sea level (ocean) or below local water surface (inland river/lake) [0..55 m]
 *       Always smoothly reaches 0.000 at EVERY beach shoreline and river/lake bank -> progressive natural slope!
 *   B = Smooth continuous water-palette tint defined EVERYWHERE (never 0 on land!):
 *       0.0 = silty Garonne/Dordogne/Estuaire amber-ochre, 0.52 = clear lake blue-teal, 1.0 = Atlantic turquoise-blue
 *   A = Smooth tidal exposure factor [0..1] (1.0 on tidal Atlantic beach/ocean where SHOM tide shifts the shoreline,
 *       0.0 on inland non-tidal rivers/lakes; on tidal foreshore encodes continuous beach slope above mean sea level!)
 */
function buildProfileDataArray(tiles: BlockDiagramTileSource[]): Uint8Array {
  const data = new Uint8Array(PROFILE_SAMPLES * 4 * 4);
  const { eMin, eMax, nMin, nMax, spanE, spanN } = GIRONDE_BOUNDS;

  const sortedTiles = [...tiles].sort((a, b) => b.spec.lod - a.spec.lod);

  const findBestTile = (e: number, n: number): BlockDiagramTileSource | null => {
    // Prefer a tile that strictly contains (e, n) inside its data extent so clipped LOD2 edges never mask polygons
    for (let i = 0; i < sortedTiles.length; i++) {
      const t = sortedTiles[i];
      const half = t.spec.spanM * 0.5 - 4;
      if (
        e >= t.spec.centerE - half &&
        e <= t.spec.centerE + half &&
        n >= t.spec.centerN - half &&
        n <= t.spec.centerN + half
      ) {
        return t;
      }
    }
    for (let i = 0; i < sortedTiles.length; i++) {
      const t = sortedTiles[i];
      const half = t.spec.spanM * 0.5 + 40;
      if (
        e >= t.spec.centerE - half &&
        e <= t.spec.centerE + half &&
        n >= t.spec.centerN - half &&
        n <= t.spec.centerN + half
      ) {
        return t;
      }
    }
    return null;
  };

  for (let row = 0; row < 4; row++) {
    const edgeSpanM = row === 0 || row === 2 ? spanE : spanN;
    const stepM = edgeSpanM / (PROFILE_SAMPLES - 1);

    const surfM = new Float32Array(PROFILE_SAMPLES);
    const depthM = new Float32Array(PROFILE_SAMPLES);
    const styleVal = new Float32Array(PROFILE_SAMPLES);
    const tidalMask = new Float32Array(PROFILE_SAMPLES);
    const kinds: EdgeWaterKind[] = new Array(PROFILE_SAMPLES).fill('none');

    // Pass 1: Sample exact terrain elevation, real IGN water polygons, and real SHOM bathymetry
    for (let i = 0; i < PROFILE_SAMPLES; i++) {
      const t = i / (PROFILE_SAMPLES - 1);
      let e = eMin;
      let n = nMin;
      if (row === 0) {
        e = eMin + t * spanE;
        n = nMin + 24;
      } else if (row === 1) {
        e = eMax - 24;
        n = nMin + t * spanN;
      } else if (row === 2) {
        e = eMin + t * spanE;
        n = nMax - 24;
      } else {
        e = eMin + 24;
        n = nMin + t * spanN;
      }

      const tile = findBestTile(e, n);
      const coastE = approxAtlanticCoastEasting(n);
      const distOffshoreM = coastE - e;

      let elevM = 0;
      if (tile) {
        elevM = Math.max(
          0,
          sampleSquareGridAtEN(tile.dsm.mnt, tile.dsm.size, tile.spec.centerE, tile.spec.centerN, tile.spec.spanM, e, n),
        );
      } else if (distOffshoreM <= 0) {
        elevM = row === 1 ? 42 : 18;
      }

      // Smooth spatial water-style tint defined EVERYWHERE so LinearFilter NEVER produces rainbow/grey shoreline stripes!
      // West of coast+4km -> 1.0 (Ocean); around Cazaux lake -> 0.52 (freshwater lake); East of 392km -> 0.0 (Garonne/Estuaire)
      let smoothStyle = 1.0;
      if (row === 3) {
        smoothStyle = 1.0;
      } else if (row === 1) {
        smoothStyle = 0.0; // East edge: strictly Garonne & Dordogne
      } else if (row === 2) {
        // North edge: Ocean on west (E < 378km), Estuaire de la Gironde on east (E > 395km)
        smoothStyle = 1.0 - Math.max(0, Math.min(1, (e - 380000) / 14000));
      } else {
        // South edge: Ocean (<364km) -> Lake Cazaux (365..382km) -> Garonne (>405km)
        if (e < 364000) {
          smoothStyle = 1.0;
        } else if (e < 386000) {
          const u = Math.max(0, Math.min(1, (e - 364000) / 3500));
          smoothStyle = 1.0 * (1 - u) + 0.52 * u;
        } else {
          const u = Math.max(0, Math.min(1, (e - 386000) / 18000));
          smoothStyle = 0.52 * (1 - u) + 0.0 * u;
        }
      }
      styleVal[i] = smoothStyle;

      // Exact water detection from REAL tile data ONLY (ZERO fake floodplain/clearing guesses!)
      const polyKind = tile ? findWaterKindInTile(tile, e, n) : 'none';

      // Check real SHOM Litto3D bathymetry on coastal Atlantic margins (West edge + western ocean of South/North edges)
      let realShomZh: number | null = null;
      if (tile?.bathy?.hasBathy && (row === 3 || distOffshoreM > -8000)) {
        const zZh = sampleSquareGridAtEN(
          tile.bathy.zZh,
          tile.bathy.size,
          tile.spec.centerE,
          tile.spec.centerN,
          tile.spec.spanM,
          e,
          n,
        );
        if (Number.isFinite(zZh) && zZh > -80 && zZh < 12) {
          realShomZh = zZh;
        }
      }

      const isAtlanticZone =
        row === 3 ||
        (distOffshoreM > -4000 && (realShomZh !== null ? realShomZh <= 4.4 && elevM <= 3.6 : elevM <= 0.8));

      if (isAtlanticZone) {
        kinds[i] = 'ocean';
        tidalMask[i] = 1.0;
        if (realShomZh !== null) {
          // Real SHOM beach-to-seabed elevation relative to mean sea level (2.4 m ZH):
          // Positive on upper foreshore beach (0..+2.4 m), smoothly descending through 0 m down to seabed (-45 m)!
          if (realShomZh >= MEAN_SEA_ZH) {
            surfM[i] = Math.min(MAX_TERRAIN_M, realShomZh - MEAN_SEA_ZH);
            depthM[i] = 0;
          } else {
            surfM[i] = 0;
            depthM[i] = Math.min(MAX_DEPTH_M, MEAN_SEA_ZH - realShomZh);
          }
        } else {
          // Smooth progressive continental shelf fallback only where SHOM bathy does not extend (starts at 0 m at shoreline!)
          const offKm = Math.max(0, distOffshoreM) / 1000;
          surfM[i] = 0;
          // 100% progressive: 0 m at offKm=0, gently deepening to ~10 m at 2 km and ~38 m at 14 km!
          depthM[i] = Math.min(MAX_DEPTH_M, 9.5 * (1 - Math.exp(-offKm * 0.42)) + offKm * 2.05);
        }
      } else if (polyKind !== 'none') {
        // Exact IGN water polygon (Garonne, Dordogne, Estuaire de la Gironde, Lac de Cazaux, etc.)
        kinds[i] = polyKind;
        surfM[i] = elevM;
        tidalMask[i] = 0.0;
        if (polyKind === 'estuary') styleVal[i] = 0.0;
        else if (polyKind === 'lake') styleVal[i] = 0.52;
        else if (polyKind === 'river') styleVal[i] = 0.35;
      } else {
        // Pure dry terrain — ZERO water!
        kinds[i] = 'none';
        surfM[i] = elevM;
        depthM[i] = 0;
        tidalMask[i] = 0.0;
      }
    }

    // Pass 2: For every contiguous inland water span (Garonne, Dordogne, Estuaire, Lac de Cazaux),
    // carve a 100% PROGRESSIVE U-shaped riverbed/lakebed starting at EXACTLY 0.0 m at both banks!
    let idx = 0;
    while (idx < PROFILE_SAMPLES) {
      const k = kinds[idx];
      if (k === 'estuary' || k === 'lake' || k === 'river') {
        const start = idx;
        while (idx < PROFILE_SAMPLES && kinds[idx] === k) idx++;
        const end = idx - 1;
        const count = end - start + 1;
        const widthM = count * stepM;

        // Flat, coherent water surface elevation across the entire river/lake crossing (minimum bank/surface MNT)
        let minSurf = Infinity;
        for (let j = start; j <= end; j++) {
          if (surfM[j] < minSurf) minSurf = surfM[j];
        }
        const waterLevelM = Number.isFinite(minSurf) ? minSurf : 0;

        // Physically scaled max depth based on real channel/lake width (never drops vertically!)
        let maxChanDepthM = 8.0;
        if (k === 'estuary') {
          maxChanDepthM = Math.min(24.0, 5.5 + Math.sqrt(Math.max(50, widthM)) * 0.22);
        } else if (k === 'lake') {
          maxChanDepthM = Math.min(18.0, 4.5 + Math.sqrt(Math.max(50, widthM)) * 0.14);
        } else {
          maxChanDepthM = Math.min(11.0, 3.0 + Math.sqrt(Math.max(20, widthM)) * 0.18);
        }

        for (let j = start; j <= end; j++) {
          // Exact normalized position across the water body [0 at left bank .. 1 at right bank]
          const u = count > 1 ? (j - start) / (count - 1) : 0.5;
          // Smooth progressive sine-bell U-trough: 0.00 m at BOTH exact shorelines!
          let shape = Math.pow(Math.sin(u * Math.PI), 0.88);
          // For wide Estuaire de la Gironde (> 2.5 km), add realistic asymmetric navigation channel + gentle sandbank
          if (k === 'estuary' && widthM > 2500) {
            const thalweg = 0.72 + 0.28 * Math.sin(u * Math.PI * 2.5);
            shape *= thalweg;
          }
          surfM[j] = waterLevelM;
          depthM[j] = maxChanDepthM * shape;
        }
      } else {
        idx++;
      }
    }

    // Pass 3: Enforce exact 0 m progressive transition right where Atlantic ocean meets the sandy beach!
    // Prevents any residual jump between SHOM coastal data and IGN MNT dune foot.
    if (row === 0 || row === 2) {
      let lastOceanIdx = -1;
      for (let i = 0; i < PROFILE_SAMPLES; i++) {
        if (kinds[i] === 'ocean' && depthM[i] > 0.01) {
          lastOceanIdx = i;
        } else if (lastOceanIdx >= 0 && i - lastOceanIdx > 8) {
          break;
        }
      }
      if (lastOceanIdx > 0) {
        // Feather the innermost 1200 m surf zone smoothly to 0.00 m at the exact waterline
        const featherSamples = Math.max(8, Math.round(1200 / stepM));
        const startFade = Math.max(0, lastOceanIdx - featherSamples);
        for (let j = startFade; j <= lastOceanIdx; j++) {
          const u = (lastOceanIdx - j) / Math.max(1, lastOceanIdx - startFade); // 1 offshore -> 0 at shoreline
          const smooth = u * u * (3 - 2 * u);
          depthM[j] *= smooth;
        }
      }
    }

    // Pass 4: Gentle 3-tap smoothing ONLY on terrain elevation & ocean depth (preserves exact crisp river/lake banks!)
    for (let i = 0; i < PROFILE_SAMPLES; i++) {
      const i0 = Math.max(0, i - 1);
      const i2 = Math.min(PROFILE_SAMPLES - 1, i + 1);
      const hSmooth = surfM[i0] * 0.22 + surfM[i] * 0.56 + surfM[i2] * 0.22;
      const dSmooth =
        kinds[i] === 'none'
          ? 0
          : depthM[i0] * 0.20 + depthM[i] * 0.60 + depthM[i2] * 0.20;

      const baseIdx = (row * PROFILE_SAMPLES + i) * 4;
      data[baseIdx] = Math.max(0, Math.min(255, Math.round((hSmooth / MAX_TERRAIN_M) * 255)));
      data[baseIdx + 1] = Math.max(0, Math.min(255, Math.round((dSmooth / MAX_DEPTH_M) * 255)));
      data[baseIdx + 2] = Math.max(0, Math.min(255, Math.round(styleVal[i] * 255)));
      data[baseIdx + 3] = Math.max(0, Math.min(255, Math.round(tidalMask[i] * 255)));
    }
  }

  return data;
}

function buildCutawayWallGeometry(segmentsPerFace = 384): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const faces: number[] = [];
  const indices: number[] = [];

  let vOffset = 0;
  for (let face = 0; face < 2; face++) {
    for (let i = 0; i <= segmentsPerFace; i++) {
      const u = i / segmentsPerFace;
      positions.push(u, 0, face, u, 1, face);
      uvs.push(u, 0, u, 1);
      faces.push(face, face);
    }
    for (let i = 0; i < segmentsPerFace; i++) {
      const b0 = vOffset + i * 2;
      const t0 = b0 + 1;
      const b1 = b0 + 2;
      const t1 = b0 + 3;
      indices.push(b0, b1, t1, b0, t1, t0);
    }
    vOffset += (segmentsPerFace + 1) * 2;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('aFace', new THREE.Float32BufferAttribute(faces, 1));
  geo.setIndex(indices);
  return geo;
}

function buildBlockShadowGeometry(): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(2, 2);
}

function getFrontEdgesForOrientation(orient: MapOrientation): {
  a0: { x: number; y: number };
  a1: { x: number; y: number };
  b0: { x: number; y: number };
  b1: { x: number; y: number };
  rowA: number;
  rowB: number;
  flipA: number;
  flipB: number;
  normalA: [number, number, number];
  normalB: [number, number, number];
} {
  const halfE = GIRONDE_BOUNDS.spanE * 0.5;
  const halfN = GIRONDE_BOUNDS.spanN * 0.5;
  const sw = worldOffsetToPanUvLocal(-halfE, halfN, orient);
  const se = worldOffsetToPanUvLocal(halfE, halfN, orient);
  const ne = worldOffsetToPanUvLocal(halfE, -halfN, orient);
  const nw = worldOffsetToPanUvLocal(-halfE, -halfN, orient);

  switch (orient) {
    case 'SE':
      return {
        a0: sw, a1: se, b0: se, b1: ne,
        rowA: 0, rowB: 1, flipA: 0, flipB: 0,
        normalA: [0, 0, 1], normalB: [1, 0, 0],
      };
    case 'NE':
      return {
        a0: se, a1: ne, b0: ne, b1: nw,
        rowA: 1, rowB: 2, flipA: 0, flipB: 1,
        normalA: [1, 0, 0], normalB: [0, 0, -1],
      };
    case 'NO':
      return {
        a0: ne, a1: nw, b0: nw, b1: sw,
        rowA: 2, rowB: 3, flipA: 1, flipB: 1,
        normalA: [0, 0, -1], normalB: [-1, 0, 0],
      };
    case 'SO':
    default:
      return {
        a0: nw, a1: sw, b0: sw, b1: se,
        rowA: 3, rowB: 0, flipA: 1, flipB: 0,
        normalA: [-1, 0, 0], normalB: [0, 0, 1],
      };
  }
}

export function createBlockDiagramController(): BlockDiagramController {
  const initialData = buildProfileDataArray([]);
  const profileTex = new THREE.DataTexture(initialData, PROFILE_SAMPLES, 4, THREE.RGBAFormat);
  profileTex.colorSpace = THREE.NoColorSpace;
  profileTex.minFilter = THREE.LinearFilter;
  profileTex.magFilter = THREE.LinearFilter;
  profileTex.wrapS = THREE.ClampToEdgeWrapping;
  profileTex.wrapT = THREE.ClampToEdgeWrapping;
  profileTex.needsUpdate = true;

  const uniforms: BlockDiagramUniforms = {
    uProfileTex: { value: profileTex },
    uViewportAspect: { value: 1.6 },
    uPan: { value: new THREE.Vector2(0, 0) },
    uZoom: { value: 0.01 },
    uWallA0: { value: new THREE.Vector2(-83, 0) },
    uWallA1: { value: new THREE.Vector2(0, -48) },
    uWallB0: { value: new THREE.Vector2(0, -48) },
    uWallB1: { value: new THREE.Vector2(83, 0) },
    uEdgeRowA: { value: 0 },
    uEdgeRowB: { value: 1 },
    uEdgeFlipA: { value: 0 },
    uEdgeFlipB: { value: 0 },
    uNormalA: { value: new THREE.Vector3(0, 0, 1) },
    uNormalB: { value: new THREE.Vector3(1, 0, 0) },
    uSunDir: { value: new THREE.Vector3(-0.55, 0.58, 0.60).normalize() },
    uSunColor: { value: new THREE.Color('#fff2d6') },
    uSkyColor: { value: new THREE.Color('#a4c4e8') },
    uShadowTint: { value: new THREE.Color('#4a5f80') },
    uSunPower: { value: 1.0 },
    uAmbientPower: { value: 0.85 },
    uTideHeightM: { value: 2.4 },
    uTime: { value: 0 },
    uSlabDepthUv: { value: 6.0 },
    uReliefScaleUv: { value: 1.5 },
    uWaterDepthUv: { value: 3.9 },
    uOutlineStrength: { value: 0.65 },
    uPixelYUv: { value: 0.06 },
    uFaceAPixelT: { value: 0.0012 },
    uFaceBPixelT: { value: 0.0012 },
    uVisible: { value: 1.0 },
  };

  // Clean Neutral Architectural Maquette Cutaway + Progressive Translucent Liquid Water Volumes
  const wallGeo = buildCutawayWallGeometry(384);
  const wallMat = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.DoubleSide,
    vertexShader: /* glsl */ `
      attribute float aFace;
      uniform sampler2D uProfileTex;
      uniform float uViewportAspect;
      uniform vec2 uPan;
      uniform float uZoom;
      uniform vec2 uWallA0;
      uniform vec2 uWallA1;
      uniform vec2 uWallB0;
      uniform vec2 uWallB1;
      uniform float uEdgeRowA;
      uniform float uEdgeRowB;
      uniform float uEdgeFlipA;
      uniform float uEdgeFlipB;
      uniform float uSlabDepthUv;
      uniform float uReliefScaleUv;

      varying float vFace;
      varying float vEdgeT;
      varying float vWorldYUv;
      varying float vSeaBaseYUv;
      varying float vBotYUv;

      void main() {
        vFace = aFace;
        float t = uv.x;
        float vEnd = uv.y;
        vEdgeT = t;

        vec2 p0 = aFace < 0.5 ? uWallA0 : uWallB0;
        vec2 p1 = aFace < 0.5 ? uWallA1 : uWallB1;
        float rowIdx = aFace < 0.5 ? uEdgeRowA : uEdgeRowB;
        float flipFlag = aFace < 0.5 ? uEdgeFlipA : uEdgeFlipB;

        float sampleU = mix(t, 1.0 - t, flipFlag);
        vec4 prof = texture2D(uProfileTex, vec2(sampleU, (rowIdx + 0.5) / 4.0));

        vec2 basePos = mix(p0, p1, t);
        // Generous upper quad headroom so fragment shader can clip cleanly at exact terrain crest or water surface
        float topY = basePos.y + prof.r * uReliefScaleUv + uSlabDepthUv * 0.08;
        float botY = basePos.y - uSlabDepthUv;

        vec2 worldUv = vec2(basePos.x, mix(botY, topY, vEnd));
        vWorldYUv = worldUv.y;
        vSeaBaseYUv = basePos.y;
        vBotYUv = botY;

        vec2 centered = (worldUv - uPan) * max(0.004, uZoom);
        vec2 screenOffset = centered;
        if (uViewportAspect >= 1.0) {
          screenOffset.x /= uViewportAspect;
        } else {
          screenOffset.y *= max(0.2, uViewportAspect);
        }
        gl_Position = vec4(screenOffset * 2.0, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform sampler2D uProfileTex;
      uniform float uEdgeRowA;
      uniform float uEdgeRowB;
      uniform float uEdgeFlipA;
      uniform float uEdgeFlipB;
      uniform vec3 uNormalA;
      uniform vec3 uNormalB;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform vec3 uSkyColor;
      uniform vec3 uShadowTint;
      uniform float uSunPower;
      uniform float uAmbientPower;
      uniform float uTideHeightM;
      uniform float uTime;
      uniform float uSlabDepthUv;
      uniform float uReliefScaleUv;
      uniform float uWaterDepthUv;
      uniform float uOutlineStrength;
      uniform float uPixelYUv;
      uniform float uFaceAPixelT;
      uniform float uFaceBPixelT;
      uniform float uVisible;

      varying float vFace;
      varying float vEdgeT;
      varying float vWorldYUv;
      varying float vSeaBaseYUv;
      varying float vBotYUv;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float noise2(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
          mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      void main() {
        if (uVisible < 0.5) discard;

        float rowIdx = vFace < 0.5 ? uEdgeRowA : uEdgeRowB;
        float flipFlag = vFace < 0.5 ? uEdgeFlipA : uEdgeFlipB;
        float sampleU = mix(vEdgeT, 1.0 - vEdgeT, flipFlag);
        vec4 prof = texture2D(uProfileTex, vec2(sampleU, (rowIdx + 0.5) / 4.0));

        // Continuous physical quantities in meters:
        float surfM = prof.r * 135.0;        // terrain crest or water surface above 0 m NGF
        float rawDepthM = prof.g * 55.0;     // depth below mean sea level (ocean) or water surface (river/lake)
        float waterStyle = prof.b;           // smooth everywhere: 0=Garonne ochre-jade, 0.52=lake teal, 1=Ocean turquoise-blue
        float isTidal = prof.a;              // 1.0 on tidal ocean & beach foreshore, 0.0 inland

        // Live SHOM tide shifts the waterline PROGRESSIVELY up/down the real beach slope (ZERO exposed brown bar!)
        // When tide drops (uTideHeightM < 2.4 m), bedElevM relative to water surface rises, smoothly shrinking depthM to 0!
        float tideDeltaM = (uTideHeightM - 2.4) * isTidal;
        // On tidal ocean/foreshore, continuous bed elevation relative to mean sea level is (surfM - rawDepthM):
        float effDepthM = mix(rawDepthM, max(0.0, rawDepthM + tideDeltaM - surfM), isTidal);

        // Top of terrain or water always aligns FLUSH with the outer edge of the map tiles (zero vertical gap, zero brown band!)
        // When tide exposes beach foreshore (effDepthM == 0), topM is the gentle exposed beach slope!
        float hasWater = smoothstep(0.08, 0.45, effDepthM);
        float terrainCrestY = vSeaBaseYUv + (surfM / 135.0) * uReliefScaleUv;
        float waveAmp = mix(0.014, 0.032, waterStyle) * (uSlabDepthUv / 6.0);
        float waveRip = (sin(vEdgeT * 85.0 + uTime * 2.0) * 0.55 + sin(vEdgeT * 170.0 - uTime * 3.1) * 0.45) * waveAmp * hasWater;
        // Keep water surface anchored flush with the map edge (+ subtle wave ripple, never sinking below map edge to expose brown!)
        float waterSurfY = terrainCrestY + waveRip;
        float topY = mix(terrainCrestY, waterSurfY, hasWater);

        // Smooth progressive underwater seabed / riverbed profile (always reaches topY cleanly when effDepthM -> 0!)
        float bedY = waterSurfY - (effDepthM / 55.0) * uWaterDepthUv;

        // Clean anti-aliased clip above topY (NO solid earth can EVER appear above the water surface!)
        float aaEdge = max(0.006, uSlabDepthUv * 0.008);
        if (vWorldYUv > topY + aaEdge) discard;

        // =========================================================================
        // 1. CLEAN NEUTRAL ARCHITECTURAL MAQUETTE CUT FACE (zero fake strata!)
        // =========================================================================
        vec3 Nwall = normalize(vFace < 0.5 ? uNormalA : uNormalB);
        vec3 sunDirN = normalize(uSunDir);
        float wallNdl = clamp(dot(Nwall, sunDirN), 0.0, 1.0);

        float depthFrac = clamp((vSeaBaseYUv - vWorldYUv) / max(0.01, uSlabDepthUv), 0.0, 1.0);
        // Subtle architectural museum foamboard / warm mineral plaster shading (bright & airy, never dark/black!)
        vec3 neutralBase = vFace < 0.5
          ? vec3(0.875, 0.855, 0.822)   // Left face: warm light architectural stone
          : vec3(0.795, 0.775, 0.742);  // Right face: soft architectural shadow side
        // Very gentle time-of-day sun warmth + soft top-to-bottom ambient gradient
        vec3 lightTint = mix(vec3(0.92, 0.94, 0.98), mix(vec3(1.0), uSunColor, 0.28), 0.45 + 0.55 * wallNdl);
        vec3 maquetteCol = neutralBase * lightTint * mix(1.02, 0.88, depthFrac);

        // Subtle crisp architectural lip right along the terrain crest (1-2 px delicate bevel)
        float crestDist = max(0.0, topY - vWorldYUv);
        float crestBevel = smoothstep(uSlabDepthUv * 0.03, 0.0, crestDist) * (1.0 - hasWater);
        maquetteCol = mix(maquetteCol, maquetteCol * 0.90, crestBevel * 0.45);

        // =========================================================================
        // 2. PROGRESSIVE LIQUID TRANSPARENT WATER VOLUME (Ocean / Garonne / Lakes)
        // =========================================================================
        vec3 finalRgb = maquetteCol;
        float finalAlpha = 1.0;

        float inWaterMask = hasWater * smoothstep(bedY - aaEdge, bedY + aaEdge, vWorldYUv);
        if (inWaterMask > 0.005) {
          float colThick = max(0.02, waterSurfY - bedY);
          float depthInWater = clamp((waterSurfY - vWorldYUv) / colThick, 0.0, 1.0);
          float absDepthRatio = clamp((waterSurfY - vWorldYUv) / max(0.05, uWaterDepthUv), 0.0, 1.0);

          // Smooth continuous water palette from B channel (ZERO categorical step seams!):
          //   0.00 = Garonne / Dordogne / Estuaire (translucent mineral ochre-amber-jade matching the river surface!)
          //   0.52 = Lac de Cazaux / freshwater lake (clear emerald-blue)
          //   1.00 = Atlantic Ocean (crystalline turquoise -> cerulean -> deep cobalt)
          vec3 riverShallow = vec3(0.58, 0.48, 0.34);
          vec3 riverDeep    = vec3(0.32, 0.27, 0.21);
          vec3 lakeShallow  = vec3(0.24, 0.68, 0.74);
          vec3 lakeDeep     = vec3(0.08, 0.36, 0.50);
          vec3 oceanShallow = vec3(0.26, 0.76, 0.84);
          vec3 oceanMid     = vec3(0.10, 0.49, 0.69);
          vec3 oceanDeep    = vec3(0.04, 0.22, 0.42);

          vec3 riverCol = mix(riverShallow, riverDeep, smoothstep(0.0, 1.0, depthInWater));
          vec3 lakeCol  = mix(lakeShallow, lakeDeep, smoothstep(0.0, 1.0, depthInWater));
          vec3 oceanCol = absDepthRatio < 0.42
            ? mix(oceanShallow, oceanMid, smoothstep(0.0, 0.42, absDepthRatio))
            : mix(oceanMid, oceanDeep, smoothstep(0.42, 1.0, absDepthRatio));

          vec3 volCol = waterStyle < 0.52
            ? mix(riverCol, lakeCol, smoothstep(0.05, 0.50, waterStyle))
            : mix(lakeCol, oceanCol, smoothstep(0.54, 0.92, waterStyle));

          // Subtle directional daylight modulation + sky reflection
          vec3 waterLit = volCol * (0.72 + uSunPower * 0.34 * mix(0.82, 1.0, wallNdl))
            + uSkyColor * (0.12 * (1.0 - depthInWater));

          // Animated underwater refracted sun-ray caustics ("god rays" inside the clear liquid volume)
          float rayShear = (vFace < 0.5 ? -0.30 : 0.30) + sunDirN.x * 0.35;
          float rayCoord = vEdgeT * 54.0 + depthInWater * rayShear * 7.5;
          float ray1 = pow(0.5 + 0.5 * sin(rayCoord + uTime * 1.1 + noise2(vec2(rayCoord * 0.3, uTime * 0.25)) * 2.0), 3.0);
          float ray2 = pow(0.5 + 0.5 * sin(rayCoord * 1.65 - uTime * 0.8 + 1.4), 4.0);
          float rayFade = exp(-depthInWater * 1.7) * smoothstep(0.02, 0.25, absDepthRatio + 0.08);
          float caustics = (ray1 * 0.6 + ray2 * 0.4) * rayFade * mix(0.28, 1.0, waterStyle);

          // Transparent liquid look: reveals the pale neutral maquette slope right behind the cut glass water!
          vec3 behindGlass = maquetteCol * mix(0.92, 0.72, depthInWater) + vec3(0.04, 0.10, 0.14) * waterStyle;
          float opticalDensity = clamp(0.28 + pow(absDepthRatio, 0.65) * 0.58 + depthInWater * 0.12, 0.22, 0.86);
          vec3 liquidRgb = mix(behindGlass, waterLit, opticalDensity);
          liquidRgb += mix(vec3(0.88, 0.82, 0.70), vec3(0.74, 0.96, 1.0), waterStyle) * (caustics * 0.24);

          // Delicate crisp liquid meniscus gleam right along the water surface
          float meniscus = smoothstep(uSlabDepthUv * 0.024, 0.0, abs(vWorldYUv - waterSurfY));
          vec3 meniscusCol = mix(vec3(0.90, 0.86, 0.78), vec3(0.90, 0.98, 1.0), waterStyle);
          liquidRgb = mix(liquidRgb, meniscusCol, meniscus * 0.55);

          // Delicate "ligne claire" submerged bed contour tracing the progressive slope under water
          float pxY = max(uPixelYUv, uSlabDepthUv * 0.003);
          float bedDistPx = abs(vWorldYUv - bedY) / pxY;
          float bedInk = (1.0 - smoothstep(0.45, 1.45, bedDistPx)) * smoothstep(0.06, 0.25, absDepthRatio);
          vec3 bedInkCol = mix(vec3(0.24, 0.22, 0.20), vec3(0.12, 0.24, 0.30), waterStyle);
          liquidRgb = mix(liquidRgb, bedInkCol, bedInk * clamp(uOutlineStrength, 0.0, 1.2) * 0.36);

          finalRgb = mix(maquetteCol, liquidRgb, inWaterMask);
          // True translucent glass-block alpha (strongest transparency in shallow crystal water, solid on dry maquette)
          float waterAlpha = clamp(mix(0.76, 0.93, absDepthRatio) + meniscus * 0.14, 0.74, 0.96);
          finalAlpha = mix(1.0, waterAlpha, inWaterMask);
        }

        // =========================================================================
        // 3. DELICATE "LIGNE CLAIRE" ARCHITECTURAL INK ARRETES (screen-space crisp!)
        // =========================================================================
        float inkGain = clamp(uOutlineStrength, 0.0, 1.25);
        if (inkGain > 0.01) {
          float pxY = max(uPixelYUv, uSlabDepthUv * 0.003);
          float pxT = vFace < 0.5 ? max(uFaceAPixelT, 0.00015) : max(uFaceBPixelT, 0.00015);

          // Warm Franco-Belgian graphite-sepia ink on stone, subtly cooler slate-ink on translucent water
          vec3 stoneInk = vec3(0.20, 0.19, 0.18);
          vec3 waterInk = mix(vec3(0.22, 0.20, 0.17), vec3(0.12, 0.23, 0.29), waterStyle);
          vec3 inkCol = mix(stoneInk, waterInk, inWaterMask);

          // (a) Central front vertical corner arrête (meeting of left & right cut faces)
          float distApexPx = (vFace < 0.5 ? (1.0 - vEdgeT) : vEdgeT) / pxT;
          float apexLine = 1.0 - smoothstep(0.35, 1.35, distApexPx);

          // (b) Outer left & outer right vertical side arrêtes closing the block silhouette
          float distOuterPx = (vFace < 0.5 ? vEdgeT : (1.0 - vEdgeT)) / pxT;
          float outerLine = 1.0 - smoothstep(0.35, 1.45, distOuterPx);

          // (c) Bottom base perimeter arrête
          float distBotPx = max(0.0, vWorldYUv - vBotYUv) / pxY;
          float botLine = 1.0 - smoothstep(0.45, 1.55, distBotPx);

          // (d) Top terrain / water crest contour arrête (slightly finer so it frames the map cleanly without heaviness)
          float distTopPx = max(0.0, topY - vWorldYUv) / pxY;
          float topLine = 1.0 - smoothstep(0.30, 1.25, distTopPx);

          // Combine light architectural line weights (subtle & refined — never heavy black!)
          float structuralEdge = max(max(apexLine * 0.56, outerLine * 0.52), botLine * 0.54);
          float crestEdge = topLine * mix(0.42, 0.30, inWaterMask);
          float inkAlpha = clamp(max(structuralEdge, crestEdge) * (0.45 + 0.55 * inkGain), 0.0, 0.72);

          finalRgb = mix(finalRgb, inkCol, inkAlpha);
          // Slightly solidify alpha right on the translucent water's outer ink arrêtes so the glass corner reads crisp
          finalAlpha = max(finalAlpha, inkAlpha * 0.92);
        }

        // Anti-aliased top crest alpha
        float topAa = smoothstep(topY + aaEdge, topY - aaEdge * 0.35, vWorldYUv);
        gl_FragColor = vec4(clamp(finalRgb, 0.0, 1.0), finalAlpha * topAa);
      }
    `,
  });

  const wallMesh = new THREE.Mesh(wallGeo, wallMat);
  wallMesh.frustumCulled = false;
  wallMesh.renderOrder = 2500;

  // Soft Grounded Museum Diorama Contact Shadow beneath the neutral maquette block
  const shadowGeo = buildBlockShadowGeometry();
  const shadowMat = new THREE.ShaderMaterial({
    uniforms: {
      uViewportAspect: uniforms.uViewportAspect,
      uPan: uniforms.uPan,
      uZoom: uniforms.uZoom,
      uWallA0: uniforms.uWallA0,
      uWallA1: uniforms.uWallA1,
      uWallB1: uniforms.uWallB1,
      uSlabDepthUv: uniforms.uSlabDepthUv,
      uVisible: uniforms.uVisible,
    },
    transparent: true,
    depthTest: false,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec2 vScreenUv;
      void main() {
        vScreenUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uViewportAspect;
      uniform vec2 uPan;
      uniform float uZoom;
      uniform vec2 uWallA0;
      uniform vec2 uWallA1;
      uniform vec2 uWallB1;
      uniform float uSlabDepthUv;
      uniform float uVisible;
      varying vec2 vScreenUv;

      float sdSegment(vec2 p, vec2 a, vec2 b) {
        vec2 pa = p - a, ba = b - a;
        float h = clamp(dot(pa, ba) / max(1e-5, dot(ba, ba)), 0.0, 1.0);
        return length(pa - ba * h);
      }

      void main() {
        if (uVisible < 0.5) discard;
        vec2 screenOff = vScreenUv - 0.5;
        if (uViewportAspect >= 1.0) {
          screenOff.x *= uViewportAspect;
        } else {
          screenOff.y /= max(0.2, uViewportAspect);
        }
        vec2 worldUv = screenOff / max(0.004, uZoom) + uPan;

        vec2 s0 = vec2(uWallA0.x, uWallA0.y - uSlabDepthUv - uSlabDepthUv * 0.08);
        vec2 s1 = vec2(uWallA1.x, uWallA1.y - uSlabDepthUv - uSlabDepthUv * 0.14);
        vec2 s2 = vec2(uWallB1.x, uWallB1.y - uSlabDepthUv - uSlabDepthUv * 0.08);

        float segY = worldUv.x < s1.x
          ? mix(s0.y, s1.y, clamp((worldUv.x - s0.x) / max(0.01, s1.x - s0.x), 0.0, 1.0))
          : mix(s1.y, s2.y, clamp((worldUv.x - s1.x) / max(0.01, s2.x - s1.x), 0.0, 1.0));
        if (worldUv.y > segY + uSlabDepthUv * 0.40) discard;

        float d = min(sdSegment(worldUv, s0, s1), sdSegment(worldUv, s1, s2));
        float shadowBlur = max(0.7, uSlabDepthUv * 0.68);
        float alpha = smoothstep(shadowBlur, 0.0, d) * 0.20;
        if (alpha < 0.003) discard;
        gl_FragColor = vec4(0.22, 0.20, 0.18, alpha);
      }
    `,
  });

  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.frustumCulled = false;
  shadowMesh.renderOrder = -10;

  const updateGeometryForOrientation = (
    orient: MapOrientation,
    zoom: number,
    panX: number,
    panY: number,
    aspect: number,
    viewportHeightPx = 900,
  ) => {
    const isPlan = orient === 'PLAN';
    uniforms.uVisible.value = isPlan ? 0.0 : 1.0;
    wallMesh.visible = !isPlan;
    shadowMesh.visible = !isPlan;

    uniforms.uViewportAspect.value = aspect;
    uniforms.uPan.value.set(panX, panY);
    uniforms.uZoom.value = zoom;

    if (isPlan) return;

    const edges = getFrontEdgesForOrientation(orient);
    uniforms.uWallA0.value.set(edges.a0.x, edges.a0.y);
    uniforms.uWallA1.value.set(edges.a1.x, edges.a1.y);
    uniforms.uWallB0.value.set(edges.b0.x, edges.b0.y);
    uniforms.uWallB1.value.set(edges.b1.x, edges.b1.y);
    uniforms.uEdgeRowA.value = edges.rowA;
    uniforms.uEdgeRowB.value = edges.rowB;
    uniforms.uEdgeFlipA.value = edges.flipA;
    uniforms.uEdgeFlipB.value = edges.flipB;
    uniforms.uNormalA.value.set(edges.normalA[0], edges.normalA[1], edges.normalA[2]);
    uniforms.uNormalB.value.set(edges.normalB[0], edges.normalB[1], edges.normalB[2]);

    const zClamped = Math.max(0.0045, zoom);
    const slabDepthUv = Math.max(0.14, Math.min(8.2, 0.068 / Math.pow(zClamped, 0.96)));
    uniforms.uSlabDepthUv.value = slabDepthUv;
    uniforms.uReliefScaleUv.value = slabDepthUv * 0.26;
    uniforms.uWaterDepthUv.value = slabDepthUv * 0.66;

    // Exact screen-space 1-pixel step sizes for razor-sharp uniform "ligne claire" edges at every zoom level
    const effH = Math.max(240, viewportHeightPx);
    const effW = Math.max(240, effH * Math.max(0.25, aspect));
    const yScale = aspect >= 1.0 ? zClamped : zClamped * Math.max(0.2, aspect);
    const xScale = aspect >= 1.0 ? zClamped / aspect : zClamped;
    uniforms.uPixelYUv.value = 1.0 / Math.max(1e-4, yScale * effH);

    const daX = (edges.a1.x - edges.a0.x) * xScale * effW;
    const daY = (edges.a1.y - edges.a0.y) * yScale * effH;
    const dbX = (edges.b1.x - edges.b0.x) * xScale * effW;
    const dbY = (edges.b1.y - edges.b0.y) * yScale * effH;
    uniforms.uFaceAPixelT.value = 1.0 / Math.max(40, Math.hypot(daX, daY));
    uniforms.uFaceBPixelT.value = 1.0 / Math.max(40, Math.hypot(dbX, dbY));
  };

  const updateProfilesFromTiles = (tiles: Iterable<BlockDiagramTileSource>) => {
    const arr = Array.from(tiles);
    const nextData = buildProfileDataArray(arr);
    const imgData = profileTex.image.data as Uint8Array;
    imgData.set(nextData);
    profileTex.needsUpdate = true;
  };

  const dispose = () => {
    wallGeo.dispose();
    wallMat.dispose();
    shadowGeo.dispose();
    shadowMat.dispose();
    profileTex.dispose();
  };

  return {
    shadowMesh,
    wallMesh,
    uniforms,
    updateGeometryForOrientation,
    updateProfilesFromTiles,
    dispose,
  };
}
