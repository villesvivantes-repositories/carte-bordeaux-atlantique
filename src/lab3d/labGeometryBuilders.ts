import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { createStylizedObjectMaterial, type SharedStyleUniforms } from './painterlyShaders';

export interface LabBuildingInput {
  ring: Array<[number, number]>;
  heightM: number;
  roofType: 'terracotta' | 'slate' | 'flat';
}

export interface LabForestZoneInput {
  ring: Array<[number, number]>;
  species: 'pin_maritime' | 'feuillus' | 'mixte';
}

export interface HeightfieldSampler {
  size: number;
  spanM: number;
  mns: Float32Array;
  mnt: Float32Array;
  minMnt: number;
  maxMnt: number;
  reliefScale: number;
}

export function sampleGridValue(
  grid: Float32Array,
  size: number,
  spanM: number,
  x: number,
  z: number,
): number {
  const half = spanM * 0.5;
  const u = Math.max(0, Math.min(1, (x + half) / spanM));
  // IGN row 0 is North (z = -half), last row is South (z = +half)
  const v = Math.max(0, Math.min(1, (z + half) / spanM));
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

export function sampleGroundY(hf: HeightfieldSampler, x: number, z: number): number {
  const mnt = sampleGridValue(hf.mnt, hf.size, hf.spanM, x, z);
  return Math.max(0, mnt - hf.minMnt) * hf.reliefScale;
}

function normalizeNonIndexed(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  if (g.getAttribute('uv')) g.deleteAttribute('uv');
  if (g.getAttribute('color')) g.deleteAttribute('color');
  return g;
}

function paintUniformColor(geo: THREE.BufferGeometry, color: THREE.Color): THREE.BufferGeometry {
  const g = normalizeNonIndexed(geo);
  const count = g.getAttribute('position').count;
  const arr = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    arr[i * 3] = color.r;
    arr[i * 3 + 1] = color.g;
    arr[i * 3 + 2] = color.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

/**
 * Bakes a smooth vertical sunlit-top / cool-underside vertex-color gradient on tree crowns
 * so every Pin maritime & Feuillu has immediate, painterly illustrated volume!
 */
function bakeCanopyGradient(
  geo: THREE.BufferGeometry,
  yMin: number,
  yMax: number,
  bottomTint: THREE.Color,
  topTint: THREE.Color,
): THREE.BufferGeometry {
  const pos = geo.getAttribute('position');
  const norm = geo.getAttribute('normal');
  const colors = new Float32Array(pos.count * 3);
  const tmp = new THREE.Color();
  const range = Math.max(0.01, yMax - yMin);
  for (let i = 0; i < pos.count; i++) {
    const yT = Math.max(0, Math.min(1, (pos.getY(i) - yMin) / range));
    const nUp = norm ? Math.max(0, Math.min(1, norm.getY(i) * 0.5 + 0.5)) : 0.5;
    const t = Math.max(0, Math.min(1, yT * 0.65 + nUp * 0.35));
    tmp.copy(bottomTint).lerp(topTint, t);
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geo;
}

/**
 * Sculpted Pin maritime (Pinus pinaster) umbrella parasol geometry — normalized to height = 1.0.
 * Iconic Landes/Gironde silhouette:
 * - Tall slender warm reddish-sienna trunk (0 -> 0.72 H) with 3 upper spreading V-branches!
 * - Wide, flat-topped, smooth multi-tier parasol umbrella needle pads (NO faceted icosahedron spikes!).
 */
export function buildPinMaritimeGeometries(clusterMode = false): {
  trunkGeo: THREE.BufferGeometry;
  crownGeo: THREE.BufferGeometry;
} {
  const trunkParts: THREE.BufferGeometry[] = [];
  const crownParts: THREE.BufferGeometry[] = [];

  const addSinglePine = (ox: number, oz: number, scaleH: number, scaleW: number, leanX: number) => {
    const trunkH = 0.70 * scaleH;
    const trunk = new THREE.CylinderGeometry(0.026 * scaleW, 0.048 * scaleW, trunkH, 7);
    trunk.rotateZ(leanX);
    trunk.translate(ox, trunkH * 0.5, oz);
    trunkParts.push(normalizeNonIndexed(trunk));
    trunk.dispose();

    // 3 visible upper spreading pine fork branches right under the parasol canopy
    const branchAngles = [0.2, 2.3, 4.4];
    for (const ang of branchAngles) {
      const br = new THREE.CylinderGeometry(0.014 * scaleW, 0.024 * scaleW, 0.24 * scaleH, 5);
      br.rotateZ(0.58);
      br.rotateY(ang);
      br.translate(
        ox + Math.cos(ang) * 0.08 * scaleW,
        0.64 * scaleH,
        oz + Math.sin(ang) * 0.08 * scaleW,
      );
      trunkParts.push(normalizeNonIndexed(br));
      br.dispose();
    }

    // Smooth wide flat-topped parasol umbrella pads (SphereGeometry 11x7 flattened cleanly!)
    const pads: Array<[number, number, number, number, number, number]> = [
      // [dx, y, dz, rx, ry, rz]
      [0.0, 0.83, 0.0, 0.42, 0.135, 0.40],
      [-0.21, 0.78, 0.10, 0.29, 0.115, 0.27],
      [0.20, 0.79, -0.11, 0.28, 0.115, 0.28],
      [0.08, 0.77, 0.19, 0.25, 0.105, 0.24],
      [-0.06, 0.90, -0.02, 0.30, 0.105, 0.28],
    ];
    for (const [dx, py, dz, rx, ry, rz] of pads) {
      const pad = new THREE.SphereGeometry(1, 11, 7);
      pad.scale(rx * scaleW, ry * scaleH, rz * scaleW);
      pad.translate(ox + dx * scaleW, py * scaleH, oz + dz * scaleW);
      crownParts.push(normalizeNonIndexed(pad));
      pad.dispose();
    }
  };

  if (clusterMode) {
    // Lush 4-tree interlocking maritime pine grove for 6-14 km panoramas (ZERO polka-dots!)
    addSinglePine(0.0, 0.0, 1.04, 1.15, 0.03);
    addSinglePine(-0.42, 0.26, 0.92, 1.05, -0.04);
    addSinglePine(0.40, -0.22, 0.96, 1.08, 0.04);
    addSinglePine(0.14, 0.40, 0.86, 0.98, -0.03);
  } else {
    addSinglePine(0.0, 0.0, 1.0, 1.0, 0.035);
  }

  const trunkMerged = mergeGeometries(trunkParts, false)!;
  const crownMerged = mergeGeometries(crownParts, false)!;
  for (const g of trunkParts) g.dispose();
  for (const g of crownParts) g.dispose();

  bakeCanopyGradient(
    crownMerged,
    0.66,
    1.0,
    new THREE.Color('#6b8882'), // cool coastal pine shadow underside
    new THREE.Color('#ffffff'), // bright sunlit crown top
  );

  return { trunkGeo: trunkMerged, crownGeo: crownMerged };
}

/**
 * Sculpted Feuillu / Chêne / Haie bocagère geometry — normalized to height = 1.0.
 * Lush, full billowing rounded broadleaf canopy (clearly distinct from tall flat maritime pines!).
 */
export function buildFeuilluGeometries(clusterMode = false): {
  trunkGeo: THREE.BufferGeometry;
  crownGeo: THREE.BufferGeometry;
} {
  const trunkParts: THREE.BufferGeometry[] = [];
  const crownParts: THREE.BufferGeometry[] = [];

  const addSingleOak = (ox: number, oz: number, scaleH: number, scaleW: number) => {
    const trunkH = 0.36 * scaleH;
    const trunk = new THREE.CylinderGeometry(0.042 * scaleW, 0.072 * scaleW, trunkH, 7);
    trunk.translate(ox, trunkH * 0.5, oz);
    trunkParts.push(normalizeNonIndexed(trunk));
    trunk.dispose();

    // Smooth billowing multi-cloud broadleaf puffs (SphereGeometry 11x8)
    const puffs: Array<[number, number, number, number, number, number]> = [
      [0.0, 0.62, 0.0, 0.34, 0.31, 0.33],
      [-0.20, 0.56, 0.12, 0.25, 0.23, 0.24],
      [0.21, 0.58, -0.09, 0.25, 0.23, 0.24],
      [0.08, 0.54, 0.21, 0.22, 0.20, 0.22],
      [-0.08, 0.77, -0.10, 0.24, 0.22, 0.23],
      [0.10, 0.78, 0.09, 0.22, 0.21, 0.21],
    ];
    for (const [dx, py, dz, rx, ry, rz] of puffs) {
      const puff = new THREE.SphereGeometry(1, 11, 8);
      puff.scale(rx * scaleW, ry * scaleH, rz * scaleW);
      puff.translate(ox + dx * scaleW, py * scaleH, oz + dz * scaleW);
      crownParts.push(normalizeNonIndexed(puff));
      puff.dispose();
    }
  };

  if (clusterMode) {
    // Lush 4-tree deciduous grove for 6-14 km panoramas (continuous billowing oak corridors!)
    addSingleOak(0.0, 0.0, 1.02, 1.16);
    addSingleOak(-0.38, 0.24, 0.90, 1.06);
    addSingleOak(0.38, -0.20, 0.94, 1.08);
    addSingleOak(0.10, 0.36, 0.84, 0.98);
  } else {
    addSingleOak(0.0, 0.0, 1.0, 1.0);
  }

  const trunkMerged = mergeGeometries(trunkParts, false)!;
  const crownMerged = mergeGeometries(crownParts, false)!;
  for (const g of trunkParts) g.dispose();
  for (const g of crownParts) g.dispose();

  bakeCanopyGradient(
    crownMerged,
    0.34,
    0.98,
    new THREE.Color('#749272'), // soft cool leaf shadow underside
    new THREE.Color('#ffffff'), // warm sunlit broadleaf top
  );

  return { trunkGeo: trunkMerged, crownGeo: crownMerged };
}

/**
 * Helper: Builds a clean, architecturally accurate Aquitaine 4-slope hipped / 2-slope ridge roof
 * oriented along the building's true principal axis (OBB), with eave overhang & horizontal faîtage.
 * NEVER creates distorted self-intersecting star-pyramids!
 */
function buildOrientedRidgeRoofGeometry(
  cx: number,
  cz: number,
  ux: number,
  uz: number,
  vx: number,
  vz: number,
  halfU: number,
  halfV: number,
  eaveY: number,
  pitchH: number,
): THREE.BufferGeometry {
  const over = 0.38;
  const hu = halfU + over;
  const hv = halfV + over;
  // Horizontal ridge half-length along the longer axis (0 = pyramid for near-square, positive = crisp ridge line!)
  const ridgeHalf = Math.max(0, hu - hv * 0.88);
  const apexY = eaveY + pitchH;

  const pt = (su: number, sv: number, y: number): [number, number, number] => [
    cx + ux * su + vx * sv,
    y,
    cz + uz * su + vz * sv,
  ];

  // 4 eave corners (CCW in XZ looking down: remember right-handed Y-up requires (p1-p0)x(p2-p0) pointing +Y!)
  // Check orientation: (ux, 0, uz) x (vx, 0, vz) where vx = -uz, vz = ux -> cross = (0, uz*vx - ux*vz, 0) = (0, -1, 0)!
  // So +u -> +v is CLOCKWISE from above; therefore CCW from above is: c0(-hu,-hv) -> c1(-hu,+hv) -> c2(+hu,+hv) -> c3(+hu,-hv)
  const c0 = pt(-hu, -hv, eaveY);
  const c1 = pt(-hu, hv, eaveY);
  const c2 = pt(hu, hv, eaveY);
  const c3 = pt(hu, -hv, eaveY);

  const r0 = pt(-ridgeHalf, 0, apexY);
  const r1 = pt(ridgeHalf, 0, apexY);

  const pos: number[] = [];
  const pushTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };

  if (ridgeHalf < 0.35) {
    const apex = pt(0, 0, apexY);
    pushTri(c0, c1, apex);
    pushTri(c1, c2, apex);
    pushTri(c2, c3, apex);
    pushTri(c3, c0, apex);
  } else {
    // West hip end (c0 -> c1 -> r0)
    pushTri(c0, c1, r0);
    // North/Front long slope (c1 -> c2 -> r1, c1 -> r1 -> r0)
    pushTri(c1, c2, r1);
    pushTri(c1, r1, r0);
    // East hip end (c2 -> c3 -> r1)
    pushTri(c2, c3, r1);
    // South/Back long slope (c3 -> c0 -> r0, c3 -> r0 -> r1)
    pushTri(c3, c0, r0);
    pushTri(c3, r0, r1);
  }

  // Subtle underside soffit cap so overhanging eaves never look paper-thin from low angles
  pushTri(c0, c3, c2);
  pushTri(c0, c2, c1);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds crisp, clean, 100% pure-vector architectural 3D buildings from IGN BD TOPO v3 footprints
 * (ZERO LiDAR point aberrations!).
 * Features:
 * - Exact oriented horizontal ridge roofs (toit 2 pans / croupe) along each building's true axis
 * - Warm sunlit Aquitaine limestone wall & terracotta tile variations (per-building vertex colors)
 * - Always-crisp architectural edge lines (subtle sepia in Gouache, bold charcoal ink in Ligne Claire)
 */
export function buildMergedBuildingsGroup(
  buildings: LabBuildingInput[],
  hf: HeightfieldSampler,
  castShadows: boolean,
  sharedUniforms: SharedStyleUniforms,
): {
  group: THREE.Group;
  edgeLines: THREE.LineSegments | null;
  edgeMaterial: THREE.LineBasicMaterial | null;
  occupancyMask: Uint8Array;
  maskSize: number;
} {
  const group = new THREE.Group();
  const maskSize = 512;
  const occupancyMask = new Uint8Array(maskSize * maskSize);
  const half = hf.spanM * 0.5;

  // Rasterize building footprints into occupancy mask so ZERO trees spawn inside roofs!
  const canvas = document.createElement('canvas');
  canvas.width = maskSize;
  canvas.height = maskSize;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, maskSize, maskSize);
    ctx.fillStyle = '#fff';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 3;
    for (const b of buildings) {
      if (b.ring.length < 3) continue;
      ctx.beginPath();
      for (let i = 0; i < b.ring.length; i++) {
        const px = ((b.ring[i][0] + half) / hf.spanM) * maskSize;
        const py = ((b.ring[i][1] + half) / hf.spanM) * maskSize;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    const img = ctx.getImageData(0, 0, maskSize, maskSize).data;
    for (let i = 0; i < maskSize * maskSize; i++) {
      if (img[i * 4] > 60) occupancyMask[i] = 1;
    }
  }

  const wallPalette = [
    new THREE.Color('#f7eedc'),
    new THREE.Color('#f1e4cc'),
    new THREE.Color('#fbf4e6'),
    new THREE.Color('#ebe0c8'),
  ];
  const terracottaPalette = [
    new THREE.Color('#dc6d42'),
    new THREE.Color('#cc5d38'),
    new THREE.Color('#e47e4f'),
    new THREE.Color('#c35634'),
  ];
  const slatePalette = [
    new THREE.Color('#5c7086'),
    new THREE.Color('#697d92'),
    new THREE.Color('#506478'),
  ];
  const flatPalette = [
    new THREE.Color('#d2cec4'),
    new THREE.Color('#c6c3ba'),
    new THREE.Color('#dad5ca'),
  ];

  const wallGeos: THREE.BufferGeometry[] = [];
  const roofGeos: THREE.BufferGeometry[] = [];
  const hash = (a: number, b: number) => {
    const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };

  // On wide panoramas (>= 6 km), gently boost building height slightly so coastal villages remain crisp & architectural
  const macroHeightBoost = hf.spanM >= 10000 ? 1.55 : hf.spanM >= 5000 ? 1.25 : 1.0;

  for (const b of buildings) {
    const ring = b.ring;
    if (ring.length < 4) continue;

    const nPts = ring.length - 1;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let cx = 0;
    let cz = 0;
    let area2 = 0;

    for (let i = 0; i < nPts; i++) {
      const [x, z] = ring[i];
      const [nx, nz] = ring[(i + 1) % nPts];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      cx += x;
      cz += z;
      area2 += x * nz - nx * z;
    }
    cx /= nPts;
    cz /= nPts;
    const polyArea = Math.abs(area2) * 0.5;
    const spanX = maxX - minX;
    const spanZ = maxZ - minZ;
    if (spanX < 2.4 || spanZ < 2.4 || spanX > 240 || spanZ > 240 || polyArea < 6) continue;

    // Find longest edge to determine building's true principal architectural axis
    let bestEdgeLenSq = 0;
    let ux = 1;
    let uz = 0;
    for (let i = 0; i < nPts; i++) {
      const dx = ring[(i + 1) % nPts][0] - ring[i][0];
      const dz = ring[(i + 1) % nPts][1] - ring[i][1];
      const lSq = dx * dx + dz * dz;
      if (lSq > bestEdgeLenSq) {
        bestEdgeLenSq = lSq;
        const l = Math.sqrt(lSq);
        ux = dx / l;
        uz = dz / l;
      }
    }
    let vx = -uz;
    let vz = ux;

    // Project onto principal axis to compute exact OBB dimensions
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (let i = 0; i < nPts; i++) {
      const rx = ring[i][0] - cx;
      const rz = ring[i][1] - cz;
      const pu = rx * ux + rz * uz;
      const pv = rx * vx + rz * vz;
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv;
      if (pv > maxV) maxV = pv;
    }
    let lenU = maxU - minU;
    let lenV = maxV - minV;
    // Ensure u is always the LONGER axis (for clean horizontal ridge line along the long dimension!)
    if (lenV > lenU) {
      const tmpUx = ux;
      const tmpUz = uz;
      ux = vx;
      uz = vz;
      vx = -tmpUx;
      vz = -tmpUz;
      const tmpMin = minU;
      const tmpMax = maxU;
      minU = minV;
      maxU = maxV;
      minV = tmpMin;
      maxV = tmpMax;
      const tmpLen = lenU;
      lenU = lenV;
      lenV = tmpLen;
    }

    const obbArea = Math.max(1, lenU * lenV);
    const rectRatio = polyArea / obbArea;
    const obbCenterX = cx + ux * ((minU + maxU) * 0.5) + vx * ((minV + maxV) * 0.5);
    const obbCenterZ = cz + uz * ((minU + maxU) * 0.5) + vz * ((minV + maxV) * 0.5);

    const groundY = sampleGroundY(hf, cx, cz);
    const baseY = groundY - 1.8;
    const wallH = Math.max(3.0, b.heightM) * macroHeightBoost;
    const eaveY = groundY + wallH;

    const hSeed = hash(cx * 0.17, cz * 0.23);
    const wallCol = wallPalette[Math.floor(hSeed * wallPalette.length)];
    const roofPal =
      b.roofType === 'slate'
        ? slatePalette
        : b.roofType === 'flat'
          ? flatPalette
          : terracottaPalette;
    const roofCol = roofPal[Math.floor(hash(cx * 0.31, cz * 0.11) * roofPal.length)];

    const shape = new THREE.Shape();
    for (let i = 0; i < nPts; i++) {
      const sx = ring[i][0];
      const sy = -ring[i][1];
      if (i === 0) shape.moveTo(sx, sy);
      else shape.lineTo(sx, sy);
    }
    shape.closePath();

    try {
      // 1. Clean extruded architectural walls
      const wallExt = new THREE.ExtrudeGeometry(shape, {
        depth: wallH + 1.8,
        bevelEnabled: false,
        curveSegments: 1,
      });
      wallExt.rotateX(-Math.PI / 2);
      wallExt.translate(0, baseY, 0);
      wallGeos.push(paintUniformColor(wallExt, wallCol));
      wallExt.dispose();

      // 2. Clean oriented ridge roof for residential buildings, OR crisp flat parapet cap for complex/industrial shapes
      const canHaveRidgeRoof =
        b.roofType !== 'flat' &&
        rectRatio >= 0.74 &&
        lenU <= 46 &&
        lenV >= 3.2 &&
        lenV <= 26;

      if (canHaveRidgeRoof) {
        const pitchH = Math.min(4.8, Math.max(1.6, lenV * 0.28)) * macroHeightBoost;
        const ridgeRoof = buildOrientedRidgeRoofGeometry(
          obbCenterX,
          obbCenterZ,
          ux,
          uz,
          vx,
          vz,
          lenU * 0.5,
          lenV * 0.5,
          eaveY,
          pitchH,
        );
        roofGeos.push(paintUniformColor(ridgeRoof, roofCol));
        ridgeRoof.dispose();
      } else {
        const cap = new THREE.ExtrudeGeometry(shape, {
          depth: 0.55 * macroHeightBoost,
          bevelEnabled: false,
          curveSegments: 1,
        });
        cap.rotateX(-Math.PI / 2);
        cap.translate(0, eaveY - 0.05, 0);
        roofGeos.push(paintUniformColor(cap, roofCol));
        cap.dispose();
      }
    } catch {
      // Skip degenerate polygon
    }
  }

  const edgeGeos: THREE.BufferGeometry[] = [];

  const addMergedColoredLayer = (geos: THREE.BufferGeometry[]) => {
    if (geos.length === 0) return;
    const merged = mergeGeometries(geos, false);
    for (const g of geos) g.dispose();
    if (!merged) return;
    const mat = createStylizedObjectMaterial(
      { color: '#ffffff', vertexColors: true, foliageRim: false },
      sharedUniforms,
    );
    const mesh = new THREE.Mesh(merged, mat);
    mesh.castShadow = castShadows;
    mesh.receiveShadow = true;
    group.add(mesh);
    edgeGeos.push(new THREE.EdgesGeometry(merged, 24));
  };

  addMergedColoredLayer(wallGeos);
  addMergedColoredLayer(roofGeos);

  let edgeLines: THREE.LineSegments | null = null;
  let edgeMaterial: THREE.LineBasicMaterial | null = null;
  if (edgeGeos.length > 0) {
    const mergedEdges = mergeGeometries(edgeGeos, false);
    for (const g of edgeGeos) g.dispose();
    if (mergedEdges) {
      edgeMaterial = new THREE.LineBasicMaterial({
        color: '#2c2926',
        transparent: true,
        opacity: 0.32, // Always crisp subtle architectural edge lines — stronger in Ligne Claire!
      });
      edgeLines = new THREE.LineSegments(mergedEdges, edgeMaterial);
      group.add(edgeLines);
    }
  }

  return { group, edgeLines, edgeMaterial, occupancyMask, maskSize };
}

/**
 * Rasterizes IGN BD Forêt v2 species zones into a fast 2D lookup table:
 * 0 = outside BD Forêt polygons
 * 1 = pin_maritime
 * 2 = feuillus
 * 3 = mixte
 */
export function buildForestSpeciesLookup(
  forestZones: LabForestZoneInput[],
  spanM: number,
  size = 512,
): Uint8Array {
  const out = new Uint8Array(size * size);
  if (forestZones.length === 0) return out;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return out;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, size, size);
  const half = spanM * 0.5;
  for (const fz of forestZones) {
    if (fz.ring.length < 3) continue;
    ctx.fillStyle =
      fz.species === 'pin_maritime'
        ? '#550000'
        : fz.species === 'feuillus'
          ? '#aa0000'
          : '#ff0000';
    ctx.beginPath();
    for (let i = 0; i < fz.ring.length; i++) {
      const px = ((fz.ring[i][0] + half) / spanM) * size;
      const py = ((fz.ring[i][1] + half) / spanM) * size;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
  }
  const data = ctx.getImageData(0, 0, size, size).data;
  for (let i = 0; i < size * size; i++) {
    const r = data[i * 4];
    if (r > 220) out[i] = 3;
    else if (r > 130) out[i] = 2;
    else if (r > 50) out[i] = 1;
  }
  return out;
}

export interface TreeInstanceRecord {
  x: number;
  y: number;
  z: number;
  heightM: number;
  widthScale: number;
  rotY: number;
  species: 'pin_maritime' | 'feuillus';
  tint: THREE.Color;
  inBurnZone: boolean;
}

/**
 * Places dense, lush, non-polka-dot Pin maritime & Feuillus trees / groves driven by real
 * IGN LiDAR HD canopy heights (MNS - MNT) + IGN BD Forêt v2 species + PLAN IGN v2 water/road exclusion!
 */
export function extractRealLidarTrees(params: {
  hf: HeightfieldSampler;
  orthoImg: HTMLImageElement;
  planImg: HTMLImageElement | null;
  buildingMask: Uint8Array;
  buildingMaskSize: number;
  speciesMask: Uint8Array;
  speciesMaskSize: number;
  maxTrees: number;
  clusterMode: boolean;
}): { pines: TreeInstanceRecord[]; oaks: TreeInstanceRecord[] } {
  const {
    hf,
    orthoImg,
    planImg,
    buildingMask,
    buildingMaskSize,
    speciesMask,
    speciesMaskSize,
    maxTrees,
    clusterMode,
  } = params;

  const sampleSize = 512;
  const readPixels = (img: HTMLImageElement | null): Uint8ClampedArray | null => {
    if (!img) return null;
    const c = document.createElement('canvas');
    c.width = sampleSize;
    c.height = sampleSize;
    const cx = c.getContext('2d');
    if (!cx) return null;
    cx.drawImage(img, 0, 0, sampleSize, sampleSize);
    return cx.getImageData(0, 0, sampleSize, sampleSize).data;
  };

  const orthoPixels = readPixels(orthoImg);
  const planPixels = readPixels(planImg);

  const pines: TreeInstanceRecord[] = [];
  const oaks: TreeInstanceRecord[] = [];

  // Tight adaptive spacing so forests interlock continuously with ZERO polka-dot holes!
  const targetCells = clusterMode ? 155 : 170;
  const stepM = Math.max(7.2, hf.spanM / targetCells);
  const half = hf.spanM * 0.5;
  const margin = stepM * 0.6;

  const hash = (a: number, b: number) => {
    const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };

  // Luminous sunlit Matt DesLauriers coastal foliage palettes (NEVER dark muddy black!)
  const pinePalette = [
    new THREE.Color('#3f7245'), // rich sunlit maritime pine
    new THREE.Color('#4a804c'), // bright Atlantic pine needle
    new THREE.Color('#366440'), // deep coastal pine
    new THREE.Color('#538850'), // warm golden-lit pine crown
  ];
  const oakPalette = [
    new THREE.Color('#699f44'), // bright sunlit oak / broadleaf
    new THREE.Color('#7cb04b'), // warm chartreuse-oak
    new THREE.Color('#5a8f3e'), // lush hedgerow green
    new THREE.Color('#8aba54'), // sunlit lime-olive leaf
  ];

  for (let z = -half + margin; z <= half - margin; z += stepM) {
    for (let x = -half + margin; x <= half - margin; x += stepM) {
      if (pines.length + oaks.length >= maxTrees) break;
      const jx = (hash(x, z) - 0.5) * stepM * 0.68;
      const jz = (hash(z, x) - 0.5) * stepM * 0.68;
      const wx = x + jx;
      const wz = z + jz;

      const u = (wx + half) / hf.spanM;
      const v = (wz + half) / hf.spanM;
      if (u <= 0.01 || u >= 0.99 || v <= 0.01 || v >= 0.99) continue;

      // 1. Skip building footprints!
      const bIdx =
        Math.floor(v * buildingMaskSize) * buildingMaskSize + Math.floor(u * buildingMaskSize);
      if (buildingMask[bIdx] > 0) continue;

      // 2. Check PLAN IGN v2 water, beaches & highways (guaranteed zero trees in Ocean, Bassin or on main roads!)
      if (planPixels) {
        const pi = (Math.floor(v * sampleSize) * sampleSize + Math.floor(u * sampleSize)) * 4;
        const pr = planPixels[pi];
        const pg = planPixels[pi + 1];
        const pb = planPixels[pi + 2];
        const isPlanWater = pb - pr > 18 && pb > 140;
        const isPlanOrangeRoad = pr - pb > 55 && pr > 180;
        const isPlanWhiteRoad = pr > 242 && pg > 242 && pb > 240;
        if (isPlanWater || isPlanOrangeRoad || isPlanWhiteRoad) continue;
      }

      // 3. Check IGN BD Forêt v2 & real IGN LiDAR HD canopy height (MNS - MNT)
      const sIdx =
        Math.floor(v * speciesMaskSize) * speciesMaskSize + Math.floor(u * speciesMaskSize);
      const spCode = speciesMask[sIdx];

      const mns = sampleGridValue(hf.mns, hf.size, hf.spanM, wx, wz);
      const mnt = sampleGridValue(hf.mnt, hf.size, hf.spanM, wx, wz);
      const canopyH = mns - mnt;

      // Inside an official BD Forêt polygon, accept lower canopy threshold (2.0m) so dense woods stay continuous;
      // outside forest polygons (villages/gardens/hedgerows), require clean LiDAR canopy >= 3.0m!
      const minCanopy = spCode > 0 ? 2.0 : 3.0;
      if (canopyH < minCanopy) continue;

      // 4. Filter out bright sand dunes, quarries & red roofs from BD ORTHO
      if (orthoPixels) {
        const oi = (Math.floor(v * sampleSize) * sampleSize + Math.floor(u * sampleSize)) * 4;
        const r = orthoPixels[oi];
        const g = orthoPixels[oi + 1];
        const b = orthoPixels[oi + 2];
        const isBlueWater = b > g + 8 && b > r + 14;
        const isBrightSandOrQuarry = r > 175 && g > 165 && b > 142;
        const isRedRoof = r > g + 20 && r > b + 24;
        if (isBlueWater || isBrightSandOrQuarry || isRedRoof) continue;
      }

      // 5. Species from IGN BD Forêt v2 (Pin maritime vs Feuillus)
      let species: 'pin_maritime' | 'feuillus';
      if (spCode === 1) {
        species = 'pin_maritime';
      } else if (spCode === 2) {
        species = 'feuillus';
      } else if (spCode === 3) {
        species = hash(wx * 0.25, wz * 0.25) > 0.44 ? 'pin_maritime' : 'feuillus';
      } else {
        // Gardens, village squares & riparian hedgerows: deciduous oaks/broadleaf for <= 11.5m, tall pines above!
        species = canopyH > 11.5 ? 'pin_maritime' : 'feuillus';
      }

      // 6. Scale trees/groves so adjacent forest canopies INTERLOCK seamlessly (ZERO polka-dots!)
      const realH = Math.min(26, Math.max(6.5, canopyH)) * hf.reliefScale;
      let heightM: number;
      let widthScale: number;

      if (clusterMode) {
        // On 6-14 km panoramas, each 4-crown grove spans ~1.35x stepM horizontally -> velvety continuous forest!
        const desiredCrownDia = stepM * (1.28 + hash(wx + 5, wz - 3) * 0.34);
        // Cluster geometry has diameter ~1.55 * widthScale * heightM
        heightM = Math.max(realH * 1.45, stepM * 0.72);
        widthScale = desiredCrownDia / Math.max(1, heightM * 1.32);
      } else {
        // On 1.2 - 3 km close/medium views, true architectural proportion with lush overlapping crowns!
        const minTreeH = Math.max(realH, stepM * 0.95);
        heightM = minTreeH * (0.88 + hash(wx * 0.7, wz * 1.3) * 0.26);
        widthScale = 1.05 + hash(wx + 7, wz - 3) * 0.35;
      }

      const groundY = Math.max(0, mnt - hf.minMnt) * hf.reliefScale;
      const bd = Math.hypot((u - 0.54) * 1.1, (1 - v - 0.48) * 0.9);
      const inBurnZone = bd < 0.23;

      const pal = species === 'pin_maritime' ? pinePalette : oakPalette;
      const tint = pal[Math.floor(hash(wx * 1.7, wz * 2.3) * pal.length)].clone();

      const rec: TreeInstanceRecord = {
        x: wx,
        y: groundY - 0.4,
        z: wz,
        heightM,
        widthScale,
        rotY: hash(wx, wz + 19) * Math.PI * 2,
        species,
        tint,
        inBurnZone,
      };

      if (species === 'pin_maritime') pines.push(rec);
      else oaks.push(rec);
    }
  }

  return { pines, oaks };
}
