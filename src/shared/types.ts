export type MapOrientation = 'NE' | 'SE' | 'SO' | 'NO' | 'PLAN';

export type TileVariantId = 'base' | 'projet';

export type RenderEngineMode = 'ign-3d-rebuilt' | 'gemini-1k' | 'gemini-2k';

export type ForestSpeciesClass =
  | 'pin_maritime'
  | 'feuillus'
  | 'mixte'
  | 'conifere_indetermine';

export interface DAProfile {
  id: string;
  name: string;
  subtitle: string;
  pixelSize: number;
  outlineStrength: number;
  saturation: number;
  warmth: number;
  sunContrast: number;
  paletteSteps: number;
  stylePromptDirective: string;
}

export interface IgnBuildingFeature {
  id: string;
  /** Source of the footprint polygon: Cadastre Etalab/IGN (highest precision) or BD TOPO v3 */
  source: 'cadastre' | 'bdtopo' | 'osm';
  /** Exterior ring in local meters relative to tile center (x = dE, z = -dN) */
  ring: [number, number][];
  heightM: number;
  floors: number;
  groundZ: number;
  roofZ: number;
  roofMaterialCode: string;
  wallMaterialCode: string;
  usage: string;
}

export interface IgnRoadFeature {
  id: string;
  name: string;
  nature: string;
  widthM: number;
  lanes: number;
  points: [number, number][];
}

export interface IgnWaterFeature {
  id: string;
  name: string;
  nature: string;
  points: [number, number][];
}

export interface IgnPolygonSurface {
  id: string;
  kind: 'parking' | 'sport' | 'water' | 'parcel' | 'vegetation' | 'pool' | 'sand' | 'plaza';
  subType: string;
  species?: ForestSpeciesClass;
  ring: [number, number][];
  /** Optional interior hole rings (e.g. Bassin, clearings, towns cut out of regional BD Forêt polygons) */
  holes?: [number, number][][];
}

export interface PanoramaxPhoto {
  id: string;
  lon: number;
  lat: number;
  thumbUrl: string;
  headingDeg?: number;
  capturedAt?: string;
}

export interface IgnTileBundle {
  tileId: string;
  centerE: number;
  centerN: number;
  centerLon: number;
  centerLat: number;
  captureSpanM: number;
  projectedSpanM: number;
  gridSize: number;
  /** Base64-encoded Int16Array of MNT elevation in decimeters */
  mntDmBase64: string;
  /** Base64-encoded Int16Array of MNS elevation in decimeters */
  mnsDmBase64: string;
  orthoUrl: string;
  buildings: IgnBuildingFeature[];
  roads: IgnRoadFeature[];
  waterways: IgnWaterFeature[];
  surfaces: IgnPolygonSurface[];
  panoramaxPhotos: PanoramaxPhoto[];
  stats: {
    mntMinM: number;
    mntMaxM: number;
    maxSurfaceHeightM: number;
    buildingCount: number;
    cadastreBuildingCount: number;
    osmFeatureCount: number;
    roadCount: number;
    parkingCount: number;
    parcelCount: number;
    poolCount: number;
    waterwayCount: number;
    waterSurfaceCount: number;
    vegetationZoneCount: number;
    bdForetZoneCount: number;
    panoramaxCount: number;
    roadNames: string[];
    fetchedAt: string;
    fromCache: boolean;
  };
}

export interface PublishedTileMeta {
  key: string;
  tileId: string;
  sectorId: string;
  centerE: number;
  centerN: number;
  centerLon: number;
  centerLat: number;
  projectedSpanM: number;
  /** Screen-space spacing between adjacent tiles (256 m edge-to-edge, or 208 m with 48 m Level 2 overlap) */
  overlapStepM?: number;
  /** Number of local Panoramax street-level facade photos injected as material reference */
  panoramaxUsedCount?: number;
  view: MapOrientation;
  variantId: TileVariantId;
  daProfileId: string;
  engine: RenderEngineMode;
  resolutionPx: number;
  sha256: string;
  costUsd: number;
  label?: string;
  projectNotes?: string;
  generatedAt: string;
  imageUrl: string;
}

export interface TileCatalogResponse {
  activeDaProfileId: string;
  publishedAt: string | null;
  tileCount: number;
  totalApiCostUsd: number;
  tiles: Record<string, PublishedTileMeta>;
}

export interface BanGeocodeResult {
  id: string;
  label: string;
  city: string;
  postcode: string;
  type: string;
  lon: number;
  lat: number;
  lambertE: number;
  lambertN: number;
  score: number;
}

export interface CommuneBoundary {
  codeInsee: string;
  nom: string;
  /** Exterior and interior boundary rings in Lambert-93 meters [E, N] */
  rings: [number, number][][];
  /** Representative label coordinate in Lambert-93 meters */
  labelE: number;
  labelN: number;
}
