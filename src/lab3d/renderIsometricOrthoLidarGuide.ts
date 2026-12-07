import * as THREE from 'three';
import { CANONICAL_HD_SPAN_M, fetchTileDsmBuffer } from './tileDataSource';
import { decodeIgnDsmPack, sampleGrid } from './ignMultipassSynthesizer';
import type { MapOrientation } from '../shared/types';

const ORIENT_AZ_RAD: Record<MapOrientation, number> = {
  SE: (45 * Math.PI) / 180,
  NE: (135 * Math.PI) / 180,
  SO: (-45 * Math.PI) / 180,
  NO: (-135 * Math.PI) / 180,
  PLAN: 0,
};

const ISO_PITCH_RAD = (35.264389682754654 * Math.PI) / 180;

export interface IsometricOrthoLidarGuideResult {
  dataUrl: string;
  frustumWidthM: number;
  fetchSpanM: number;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Impossible de charger l'orthophoto IGN (${url})`));
    img.src = url;
  });
}

/**
 * Renders a pixel-exact 3D isometric orthographic image of the current viewport square
 * by draping the real 20 cm/px IGN BD ORTHO aerial photograph directly onto the real
 * IGN LiDAR HD MNS (surface heightfield).
 *
 * Because the real aerial photo is already projected into the EXACT isometric angle
 * and EXACT zoom scale of the map canvas, Gemini 2K receives a single geometrically
 * locked, artifact-free reference with zero angle conflict and zero geographic drift.
 */
export async function renderIsometricOrthoLidarGuide(params: {
  centerE: number;
  centerN: number;
  zoom: number;
  orientation: MapOrientation;
  sunDir?: THREE.Vector3;
  neutralLighting?: boolean;
  outputPx?: number;
}): Promise<IsometricOrthoLidarGuideResult> {
  const {
    centerE,
    centerN,
    zoom,
    orientation,
    sunDir,
    neutralLighting = true,
    outputPx = 1024,
  } = params;
  const isPlan = orientation === 'PLAN';
  const scalePerM = isPlan ? 0.94 / CANONICAL_HD_SPAN_M : 0.95 / (CANONICAL_HD_SPAN_M * 1.4142);

  // Exact ground width (in meters) across the centered square crop of the map viewport
  const frustumWidthM = 1.0 / Math.max(0.05, zoom) / scalePerM;
  const halfFrustumM = frustumWidthM * 0.5;

  // Isometric 35.264° + 45° rotation projects up to (1 + sqrt(3))/sqrt(2) = 1.932x along E/N
  const fetchSpanM = Math.max(
    256,
    Math.min(2800, Math.ceil(frustumWidthM * (isPlan ? 1.08 : 2.12))),
  );
  const dsmGridPx = 256;
  const orthoPx = fetchSpanM <= 1200 ? 1536 : 2048;

  const orthoUrl = `/api/ign/lidar-ortho?centerE=${Math.round(centerE)}&centerN=${Math.round(centerN)}&spanM=${fetchSpanM}&px=${orthoPx}`;

  const [dsmBuf, orthoImg] = await Promise.all([
    fetchTileDsmBuffer(centerE, centerN, fetchSpanM, dsmGridPx),
    loadImage(orthoUrl),
  ]);

  const dsm = decodeIgnDsmPack(dsmBuf);
  const segs = 255;

  // Reference ground altitude around the center so the camera looks right at street level
  const centerGroundZ = sampleGrid(dsm.mnt, dsm.size, fetchSpanM, 0, 0);

  const geo = new THREE.PlaneGeometry(fetchSpanM, fetchSpanM, segs, segs);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const wx = pos.getX(i);
    const wz = pos.getZ(i);
    const zSurf = sampleGrid(dsm.mns, dsm.size, fetchSpanM, wx, wz);
    // Clamp extreme outlier LiDAR noise (cranes/birds) while preserving true building/monument heights
    const relY = Math.max(-12, Math.min(140, zSurf - centerGroundZ));
    pos.setY(i, relY);
  }
  geo.computeVertexNormals();

  // Keep roofs/ground 100% pure IGN BD ORTHO, gently lift vertical wall planes toward warm Bordeaux limestone
  const norm = geo.getAttribute('normal');
  const colors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const ny = Math.abs(norm.getY(i));
    const wallBlend = Math.max(0, Math.min(1, (0.52 - ny) / 0.38));
    colors[i * 3 + 0] = 1.0 + wallBlend * 0.16;
    colors[i * 3 + 1] = 1.0 + wallBlend * 0.12;
    colors[i * 3 + 2] = 1.0 + wallBlend * 0.05;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const orthoTex = new THREE.Texture(orthoImg);
  orthoTex.colorSpace = THREE.SRGBColorSpace;
  orthoTex.minFilter = THREE.LinearMipmapLinearFilter;
  orthoTex.magFilter = THREE.LinearFilter;
  orthoTex.generateMipmaps = true;
  orthoTex.anisotropy = 8;
  orthoTex.needsUpdate = true;

  const mat = new THREE.MeshStandardMaterial({
    map: orthoTex,
    vertexColors: true,
    roughness: 0.94,
    metalness: 0.0,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = !neutralLighting;
  mesh.receiveShadow = !neutralLighting;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#e6e0d4');
  scene.add(mesh);

  if (neutralLighting) {
    // Even, soft shadow-free museum studio daylight so WebGL real-time shadows cast cleanly without double shadows
    const hemi = new THREE.HemisphereLight('#ffffff', '#ddd4c5', 2.05);
    scene.add(hemi);
    const softFill = new THREE.DirectionalLight('#fffaf0', 0.42);
    softFill.position.set(0.25, 1.0, 0.35).normalize().multiplyScalar(fetchSpanM * 1.5);
    scene.add(softFill);
  } else {
    const hemi = new THREE.HemisphereLight('#f5f8ff', '#8d806e', 1.18);
    scene.add(hemi);

    const dir = new THREE.DirectionalLight('#fff2d9', 1.35);
    const sDir = sunDir
      ? sunDir.clone().normalize()
      : new THREE.Vector3(-0.62, 0.58, 0.52).normalize();
    const lightDist = fetchSpanM * 1.4;
    dir.position.copy(sDir).multiplyScalar(lightDist);
    dir.castShadow = true;
    dir.shadow.mapSize.set(2048, 2048);
    const shHalf = fetchSpanM * 0.65;
    dir.shadow.camera.left = -shHalf;
    dir.shadow.camera.right = shHalf;
    dir.shadow.camera.top = shHalf;
    dir.shadow.camera.bottom = -shHalf;
    dir.shadow.camera.near = 10;
    dir.shadow.camera.far = lightDist * 3.0;
    dir.shadow.bias = -0.0005;
    scene.add(dir);
  }

  // Exact orthographic camera matching LidarPainterlyLab's computeTileUvOffset projection
  const camDist = fetchSpanM * 2.2;
  const camera = new THREE.OrthographicCamera(
    -halfFrustumM,
    halfFrustumM,
    halfFrustumM,
    -halfFrustumM,
    1,
    camDist * 4,
  );

  if (isPlan) {
    camera.position.set(0, camDist, 0);
    camera.up.set(0, 0, -1);
    camera.lookAt(0, 0, 0);
  } else {
    const az = ORIENT_AZ_RAD[orientation];
    const fx = -Math.sin(az);
    const fz = -Math.cos(az);
    const cosIso = Math.cos(ISO_PITCH_RAD);
    const sinIso = Math.sin(ISO_PITCH_RAD);
    camera.position.set(-fx * cosIso * camDist, sinIso * camDist, -fz * cosIso * camDist);
    camera.up.set(0, 1, 0);
    camera.lookAt(0, 0, 0);
  }
  camera.updateProjectionMatrix();

  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(1);
  renderer.setSize(outputPx, outputPx, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  renderer.render(scene, camera);
  const dataUrl = renderer.domElement.toDataURL('image/jpeg', 0.93);

  // Clean GPU disposal
  geo.dispose();
  mat.dispose();
  orthoTex.dispose();
  renderer.dispose();

  return {
    dataUrl,
    frustumWidthM: Math.round(frustumWidthM),
    fetchSpanM,
  };
}
