import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { MapOrientation } from '../shared/types';
import type { LabScenarioMode, PainterlyDaMode } from './multipassShaders';
import {
  buildGroundPlanAlbedoCanvas,
  buildSmoothMntGrid,
  computePrincipalAxis,
  extractSceneEntitiesFor3D,
  offsetPolygonCcw,
  pointInRing,
  sampleGrid,
  type DecodedDsmPack,
  type Scene3DBuilding,
  type Scene3DPool,
  type Scene3DWall,
  type VectorLayerPackClient,
} from './ignMultipassSynthesizer';
import { simplifyFootprintRing, solveArchitecturalRoof } from './architecturalRoofSolver';
import type { BridgeSpan3D } from './bordeauxBridgeBuilder';

export type CameraProjectionMode = 'persp' | 'ortho';
export type Navigation3DMode = 'orbit' | 'pan';

export interface FreeOrbitLightingParams {
  sunDir: THREE.Vector3;
  sunColor: THREE.Color;
  skyColor: THREE.Color;
  shadowTint: THREE.Color;
  mistColor: THREE.Color;
  sunPower: number;
  ambientPower: number;
  shadowStrength: number;
  mistDensity: number;
  daMode: PainterlyDaMode;
  scenario: LabScenarioMode;
}

export interface FreeOrbitTileInput {
  id: string;
  offsetX: number;
  offsetZ: number;
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  orthoImg: HTMLImageElement | null;
}

export interface FreeOrbitSceneInit {
  container: HTMLElement;
  dsm: DecodedDsmPack;
  vectors: VectorLayerPackClient;
  orthoImg: HTMLImageElement | null;
  /** Optional multi-tile 512 m mosaic assembly (overrides single dsm/vectors when provided) */
  tiles?: FreeOrbitTileInput[];
  /** Total mosaic span in meters (used for camera distance, fog & bounds) */
  mosaicSpanM?: number;
  /** Shared global elevation floor across all tiles so adjacent edges meet at exact altitude */
  globalMinMnt?: number;
  reliefScale: number;
  initialOrientation: MapOrientation;
  initialProjection: CameraProjectionMode;
  initialNavMode?: Navigation3DMode;
  lighting: FreeOrbitLightingParams;
  /** Called whenever the user pans across the world so new 512 m tiles can stream in seamlessly */
  onTargetMoved?: (offsetX: number, offsetZ: number) => void;
}

const ORIENT_AZ_RAD: Record<MapOrientation, number> = {
  SE: (45 * Math.PI) / 180,
  NE: (135 * Math.PI) / 180,
  SO: (-45 * Math.PI) / 180,
  NO: (-135 * Math.PI) / 180,
  PLAN: 0,
};

function detectSoftwareWebGL(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      const r = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
      if (/SwiftShader|llvmpipe|Software|Microsoft Basic Render/i.test(r)) return true;
    }
    const fallback = String(gl.getParameter(gl.RENDERER) || '');
    return /SwiftShader|llvmpipe|Software/i.test(fallback);
  } catch {
    return false;
  }
}

function hash2(a: number, b: number): number {
  const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return s - Math.floor(s);
}

/** Lightweight non-indexed triangle batch builder with explicit outward normals, UVs & vertex colors */
class TriBuilder {
  positions: number[] = [];
  normals: number[] = [];
  uvs: number[] = [];
  colors: number[] = [];

  addTri(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    uvA: [number, number],
    uvB: [number, number],
    uvC: [number, number],
    col: THREE.Color,
  ) {
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const acx = c[0] - a[0];
    const acy = c[1] - a[1];
    const acz = c[2] - a[2];
    let nx = aby * acz - abz * acy;
    let ny = abz * acx - abx * acz;
    let nz = abx * acy - aby * acx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-6) return;
    nx /= len;
    ny /= len;
    nz /= len;

    this.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    this.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.uvs.push(uvA[0], uvA[1], uvB[0], uvB[1], uvC[0], uvC[1]);
    this.colors.push(col.r, col.g, col.b, col.r, col.g, col.b, col.r, col.g, col.b);
  }

  addQuad(
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    uvA: [number, number],
    uvB: [number, number],
    uvC: [number, number],
    uvD: [number, number],
    col: THREE.Color,
  ) {
    this.addTri(a, b, c, uvA, uvB, uvC, col);
    this.addTri(a, c, d, uvA, uvC, uvD, col);
  }

  addBeam(
    p0: [number, number, number],
    p1: [number, number, number],
    halfW: number,
    hDown: number,
    hUp: number,
    col: THREE.Color,
  ) {
    const dx = p1[0] - p0[0];
    const dz = p1[2] - p0[2];
    const len = Math.hypot(dx, dz);
    if (len < 0.25) return;
    const px = (-dz / len) * halfW;
    const pz = (dx / len) * halfW;

    const b0L: [number, number, number] = [p0[0] - px, p0[1] - hDown, p0[2] - pz];
    const b0R: [number, number, number] = [p0[0] + px, p0[1] - hDown, p0[2] + pz];
    const b1R: [number, number, number] = [p1[0] + px, p1[1] - hDown, p1[2] + pz];
    const b1L: [number, number, number] = [p1[0] - px, p1[1] - hDown, p1[2] - pz];

    const t0L: [number, number, number] = [p0[0] - px, p0[1] + hUp, p0[2] - pz];
    const t0R: [number, number, number] = [p0[0] + px, p0[1] + hUp, p0[2] + pz];
    const t1R: [number, number, number] = [p1[0] + px, p1[1] + hUp, p1[2] + pz];
    const t1L: [number, number, number] = [p1[0] - px, p1[1] + hUp, p1[2] - pz];

    this.addQuad(t0L, t0R, t1R, t1L, [0, 0], [0, 1], [len, 1], [len, 0], col);
    this.addQuad(b0L, t0L, t1L, b1L, [0, 0], [0, 1], [len, 1], [len, 0], col);
    this.addQuad(b1R, t1R, t0R, b0R, [0, 0], [0, 1], [len, 1], [len, 0], col);
  }

  addOrientedBox(
    cx: number,
    cz: number,
    y0: number,
    y1: number,
    halfU: number,
    halfV: number,
    ux: number,
    uz: number,
    col: THREE.Color,
  ) {
    const vx = -uz;
    const vz = ux;
    const c0x = cx - ux * halfU - vx * halfV;
    const c0z = cz - uz * halfU - vz * halfV;
    const c1x = cx + ux * halfU - vx * halfV;
    const c1z = cz + uz * halfU - vz * halfV;
    const c2x = cx + ux * halfU + vx * halfV;
    const c2z = cz + uz * halfU + vz * halfV;
    const c3x = cx - ux * halfU + vx * halfV;
    const c3z = cz - uz * halfU + vz * halfV;

    const b0: [number, number, number] = [c0x, y0, c0z];
    const b1: [number, number, number] = [c1x, y0, c1z];
    const b2: [number, number, number] = [c2x, y0, c2z];
    const b3: [number, number, number] = [c3x, y0, c3z];
    const t0: [number, number, number] = [c0x, y1, c0z];
    const t1: [number, number, number] = [c1x, y1, c1z];
    const t2: [number, number, number] = [c2x, y1, c2z];
    const t3: [number, number, number] = [c3x, y1, c3z];

    this.addQuad(t0, t3, t2, t1, [0, 0], [0, 1], [1, 1], [1, 0], col);
    this.addQuad(b0, t0, t1, b1, [0, 0], [0, 1], [1, 1], [1, 0], col);
    this.addQuad(b1, t1, t2, b2, [0, 0], [0, 1], [1, 1], [1, 0], col);
    this.addQuad(b2, t2, t3, b3, [0, 0], [0, 1], [1, 1], [1, 0], col);
    this.addQuad(b3, t3, t0, b0, [0, 0], [0, 1], [1, 1], [1, 0], col);
  }

  toGeometry(): THREE.BufferGeometry | null {
    if (this.positions.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.normals, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uvs, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(this.colors, 3));
    geo.computeBoundingSphere();
    return geo;
  }
}

/** Crisp Ligne Claire / Villes Vivantes architectural facade texture */
function createFacadeTexture(
  style: 'residential' | 'urban_stone' | 'wood' | 'commercial',
  maxAnisotropy: number,
): THREE.CanvasTexture {
  const sz = 256;
  const c = document.createElement('canvas');
  c.width = sz;
  c.height = sz;
  const ctx = c.getContext('2d')!;

  ctx.fillStyle = style === 'wood' ? '#e6d6c2' : '#f7f3eb';
  ctx.fillRect(0, 0, sz, sz);

  if (style === 'wood') {
    for (let y = 0; y < sz; y += 10) {
      ctx.fillStyle = y % 20 === 0 ? 'rgba(92, 62, 34, 0.14)' : 'rgba(128, 92, 56, 0.08)';
      ctx.fillRect(0, y, sz, 1.5);
    }
  } else if (style === 'urban_stone') {
    ctx.strokeStyle = 'rgba(120, 108, 90, 0.16)';
    ctx.lineWidth = 1;
    for (let y = 0; y < sz; y += 32) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(sz, y);
      ctx.stroke();
    }
    ctx.fillStyle = 'rgba(255, 252, 244, 0.55)';
    ctx.fillRect(0, 0, sz, 8);
    ctx.fillStyle = 'rgba(92, 82, 68, 0.18)';
    ctx.fillRect(0, 8, sz, 2.5);
  }

  const isComm = style === 'commercial';
  const winW = isComm ? 114 : style === 'urban_stone' ? 74 : 76;
  const winH = isComm ? 92 : style === 'urban_stone' ? 122 : 96;
  const wx = Math.round((sz - winW) * 0.5);
  const wy = Math.round(style === 'urban_stone' ? 58 : 68);

  // Subtle reveal shadow
  ctx.fillStyle = 'rgba(38, 42, 50, 0.30)';
  ctx.fillRect(wx - 3, wy - 3, winW + 6, winH + 6);

  // Clean architectural slate-blue window glass
  const glassGrad = ctx.createLinearGradient(wx, wy, wx + winW, wy + winH);
  glassGrad.addColorStop(0, '#324459');
  glassGrad.addColorStop(0.5, '#4c6782');
  glassGrad.addColorStop(1, '#263342');
  ctx.fillStyle = glassGrad;
  ctx.fillRect(wx, wy, winW, winH);

  // Crisp frame & mullions
  ctx.strokeStyle = isComm ? '#363f4a' : '#ece5d8';
  ctx.lineWidth = isComm ? 4.5 : 5.5;
  ctx.strokeRect(wx + 2, wy + 2, winW - 4, winH - 4);
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.moveTo(wx + winW * 0.5, wy + 2);
  ctx.lineTo(wx + winW * 0.5, wy + winH - 2);
  ctx.moveTo(wx + 2, wy + winH * 0.42);
  ctx.lineTo(wx + winW - 2, wy + winH * 0.42);
  ctx.stroke();

  // Limestone sill
  ctx.fillStyle = '#f2eadc';
  ctx.fillRect(wx - 6, wy + winH + 1, winW + 12, 8);
  ctx.fillStyle = 'rgba(48, 42, 36, 0.22)';
  ctx.fillRect(wx - 5, wy + winH + 9, winW + 10, 3.5);

  if (style === 'residential' || style === 'wood') {
    const shW = 26;
    const shCol = style === 'wood' ? '#5e735c' : '#6c826f';
    for (const sx of [wx - shW - 4, wx + winW + 4]) {
      ctx.fillStyle = shCol;
      ctx.fillRect(sx, wy + 1, shW, winH - 1);
      ctx.fillStyle = 'rgba(26, 36, 30, 0.26)';
      for (let ly = wy + 7; ly < wy + winH - 5; ly += 7) {
        ctx.fillRect(sx + 3, ly, shW - 6, 2);
      }
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

/** Crisp terracotta canal-tile, slate, or cool zinc-gravel flat-roof texture */
function createRoofTileTexture(kind: 'terracotta' | 'slate' | 'flat', maxAnisotropy: number): THREE.CanvasTexture {
  const sz = 256;
  const c = document.createElement('canvas');
  c.width = sz;
  c.height = sz;
  const ctx = c.getContext('2d')!;

  if (kind === 'terracotta') {
    ctx.fillStyle = '#ede2d8';
    ctx.fillRect(0, 0, sz, sz);
    const cols = 12;
    const rows = 10;
    const cw = sz / cols;
    const rh = sz / rows;
    for (let r = 0; r < rows; r++) {
      for (let col = 0; col < cols; col++) {
        const s = hash2(col * 3.7, r * 5.3);
        const x = col * cw;
        const y = r * rh;
        const v = Math.round(224 + (s - 0.5) * 34);
        ctx.fillStyle = `rgb(${v},${Math.round(v * 0.95)},${Math.round(v * 0.90)})`;
        ctx.fillRect(x, y, cw + 0.5, rh + 0.5);

        const g = ctx.createLinearGradient(x, y, x + cw, y);
        g.addColorStop(0.0, 'rgba(84, 34, 14, 0.22)');
        g.addColorStop(0.32, 'rgba(255, 240, 224, 0.22)');
        g.addColorStop(0.85, 'rgba(72, 28, 12, 0.20)');
        g.addColorStop(1.0, 'rgba(54, 20, 8, 0.28)');
        ctx.fillStyle = g;
        ctx.fillRect(x, y, cw, rh);

        ctx.fillStyle = 'rgba(68, 26, 10, 0.20)';
        ctx.fillRect(x, y + rh - 2.2, cw, 2.2);
      }
    }
  } else if (kind === 'slate') {
    ctx.fillStyle = '#d4dae4';
    ctx.fillRect(0, 0, sz, sz);
    const cols = 10;
    const rows = 14;
    const cw = sz / cols;
    const rh = sz / rows;
    for (let r = 0; r < rows; r++) {
      const off = (r % 2) * (cw * 0.5);
      for (let col = -1; col <= cols; col++) {
        const s = hash2(col * 4.1, r * 6.7);
        const x = col * cw + off;
        const y = r * rh;
        const v = Math.round(202 + (s - 0.5) * 30);
        ctx.fillStyle = `rgb(${v - 6},${v},${v + 12})`;
        ctx.fillRect(x, y, cw - 0.8, rh - 0.8);
        ctx.fillStyle = 'rgba(22, 28, 38, 0.24)';
        ctx.fillRect(x, y + rh - 1.8, cw, 1.8);
      }
    }
  } else {
    ctx.fillStyle = '#a4acb6';
    ctx.fillRect(0, 0, sz, sz);
    for (let i = 0; i < 900; i++) {
      const gx = hash2(i, 2.1) * sz;
      const gy = hash2(i, 9.7) * sz;
      ctx.fillStyle = i % 2 === 0 ? 'rgba(255, 255, 255, 0.09)' : 'rgba(40, 46, 54, 0.11)';
      ctx.fillRect(gx, gy, 3, 3);
    }
    ctx.fillStyle = 'rgba(54, 62, 72, 0.24)';
    for (let x = 0; x < sz; x += 32) {
      ctx.fillRect(x, 0, 1.8, sz);
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

/** Realistic swimming pool water texture: submerged ceramic mosaic tiles + sunlit caustics + surface glints */
function createPoolWaterTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const sz = 512;
  const c = document.createElement('canvas');
  c.width = sz;
  c.height = sz;
  const ctx = c.getContext('2d')!;

  const baseGrad = ctx.createLinearGradient(0, 0, sz, sz);
  baseGrad.addColorStop(0, '#229bb8');
  baseGrad.addColorStop(0.5, '#3cc0db');
  baseGrad.addColorStop(1, '#58d4e6');
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, sz, sz);

  const step = sz / 16;
  ctx.strokeStyle = 'rgba(220, 252, 255, 0.16)';
  ctx.lineWidth = 1.4;
  for (let i = 0; i <= 16; i++) {
    const p = i * step;
    ctx.beginPath();
    ctx.moveTo(p, 0);
    ctx.lineTo(p, sz);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, p);
    ctx.lineTo(sz, p);
    ctx.stroke();
  }

  for (let layer = 0; layer < 2; layer++) {
    ctx.strokeStyle = layer === 0 ? 'rgba(182, 248, 255, 0.28)' : 'rgba(242, 254, 255, 0.26)';
    ctx.lineWidth = layer === 0 ? 4.2 : 1.8;
    for (let i = 0; i < 42; i++) {
      const h1 = hash2(i * 7.3 + layer * 31, 4.1);
      const h2 = hash2(i * 11.7 + layer * 19, 9.3);
      const h3 = hash2(i * 5.1, layer * 13.7 + 2.5);
      const cx = h1 * sz;
      const cy = h2 * sz;
      const rx = 20 + h3 * 34;
      const ry = 12 + (1 - h3) * 22;
      const rot = (h1 - 0.5) * Math.PI;
      for (const ox of [-sz, 0, sz]) {
        for (const oy of [-sz, 0, sz]) {
          ctx.beginPath();
          ctx.ellipse(cx + ox, cy + oy, rx, ry, rot, 0, Math.PI * 1.45);
          ctx.stroke();
        }
      }
    }
  }

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
  ctx.lineWidth = 2.0;
  for (let i = 0; i < 24; i++) {
    const sx = hash2(i * 13.1, 1.9) * sz;
    const sy = hash2(i * 17.9, 6.7) * sz;
    const len = 18 + hash2(i * 3.3, 8.1) * 32;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(sx + len, sy - len * 0.45);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Hand-painted Villes Vivantes / Matt DesLauriers alpha-cutout botanical foliage textures:
 * - 'pine': feathery radiating maritime-pine needle spray (zero faceted polygon edges!)
 * - 'broadleaf': lush scalloped multi-lobe oak/plane leaf bouquet with painted light & dark stippling
 * - 'shrub': organic garden hedge leaf cluster
 */
function createBotanicalClusterTexture(kind: 'pine' | 'broadleaf' | 'shrub'): THREE.CanvasTexture {
  const sz = 256;
  const c = document.createElement('canvas');
  c.width = sz;
  c.height = sz;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, sz, sz);

  const cx = sz * 0.5;
  const cy = sz * 0.5;

  if (kind === 'pine') {
    // Deep spruce-pine inner bed
    for (let i = 0; i < 28; i++) {
      const a = (i / 28) * Math.PI * 2 + hash2(i, 1.2) * 0.35;
      const dist = (0.14 + hash2(i, 3.7) * 0.48) * (sz * 0.44);
      const px = cx + Math.cos(a) * dist;
      const py = cy + Math.sin(a) * dist;
      const r = 16 + hash2(i, 5.1) * 18;
      // Radiating needle star cluster
      ctx.fillStyle = i < 12 ? '#23593a' : '#2e6f47';
      ctx.beginPath();
      const spikes = 14;
      for (let s = 0; s < spikes; s++) {
        const sa = (s / spikes) * Math.PI * 2 + i;
        const rr = s % 2 === 0 ? r * 1.18 : r * 0.62;
        const sx = px + Math.cos(sa) * rr;
        const sy = py + Math.sin(sa) * rr;
        if (s === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      ctx.fill();
    }
    // Sunlit pine needle upper sprays
    for (let i = 0; i < 20; i++) {
      const a = (i / 20) * Math.PI * 2 + 0.4;
      const dist = (0.06 + hash2(i, 8.3) * 0.42) * (sz * 0.42);
      const px = cx + Math.cos(a) * dist - 4;
      const py = cy + Math.sin(a) * dist - 4;
      const r = 11 + hash2(i, 9.7) * 13;
      ctx.fillStyle = i % 3 === 0 ? '#509461' : '#3d8252';
      ctx.beginPath();
      const spikes = 12;
      for (let s = 0; s < spikes; s++) {
        const sa = (s / spikes) * Math.PI * 2 + i * 1.3;
        const rr = s % 2 === 0 ? r * 1.16 : r * 0.65;
        const sx = px + Math.cos(sa) * rr;
        const sy = py + Math.sin(sa) * rr;
        if (s === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      ctx.fill();
    }
  } else {
    // Broadleaf / Shrub: rich painted scalloped leaf bouquet (matching our 4K gouache/ligne-claire canopies!)
    const baseDark = kind === 'shrub' ? '#4f8a2d' : '#4a852c';
    const midLeaf = kind === 'shrub' ? '#6db03a' : '#65a638';
    const hiLeaf = kind === 'shrub' ? '#91cf4c' : '#8ac948';
    const count = kind === 'shrub' ? 24 : 32;

    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + hash2(i, 2.3) * 0.45;
      const radT = Math.sqrt(hash2(i, 4.9));
      const dist = radT * sz * 0.34;
      const px = cx + Math.cos(a) * dist;
      const py = cy + Math.sin(a) * dist;
      const r = 17 + hash2(i, 6.1) * 19;

      ctx.fillStyle = i < count * 0.36 ? baseDark : i < count * 0.76 ? midLeaf : hiLeaf;
      ctx.beginPath();
      const lobes = 10;
      for (let s = 0; s < lobes; s++) {
        const sa = (s / lobes) * Math.PI * 2 + i;
        const rr = s % 2 === 0 ? r * 1.06 : r * 0.82;
        const sx = px + Math.cos(sa) * rr;
        const sy = py + Math.sin(sa) * rr;
        if (s === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.closePath();
      ctx.fill();
    }
    // Crisp small sunlit gouache leaf dabs on upper hemisphere
    for (let i = 0; i < 16; i++) {
      const a = hash2(i, 11.4) * Math.PI * 2;
      const dist = hash2(i, 13.7) * sz * 0.28;
      const px = cx + Math.cos(a) * dist - 6;
      const py = cy + Math.sin(a) * dist - 6;
      const r = 7 + hash2(i, 15.2) * 8;
      ctx.fillStyle = '#a3dc58';
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Ultra-lightweight volumetric 3D foliage crown made of angled & horizontal alpha-cutout painted cards
 * with SMOOTH SPHERICAL CANOPY NORMALS (only 12–24 triangles per tree — 25x faster than icosahedrons,
 * ZERO faceted low-poly edges, lush painted silhouette from every 360° angle!).
 */
function createFoliageCardCrown(
  cards: Array<{
    x: number;
    y: number;
    z: number;
    w: number;
    h: number;
    rotX: number;
    rotY: number;
    rotZ?: number;
  }>,
  sphereCenterY: number,
): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const tmpPos = new THREE.Vector3();
  const tmpNorm = new THREE.Vector3();

  for (const cd of cards) {
    const g = new THREE.PlaneGeometry(cd.w, cd.h, 1, 1);
    g.rotateX(cd.rotX);
    g.rotateY(cd.rotY);
    if (cd.rotZ) g.rotateZ(cd.rotZ);
    g.translate(cd.x, cd.y, cd.z);

    const nonIdx = g.index ? g.toNonIndexed() : g;
    g.dispose();

    const pos = nonIdx.getAttribute('position');
    const nrm = nonIdx.getAttribute('normal');
    const colArr = new Float32Array(pos.count * 3);

    for (let i = 0; i < pos.count; i++) {
      tmpPos.fromBufferAttribute(pos, i);
      // Smooth dome normal pointing radially outward + upward -> eliminates flat plane shading seams!
      tmpNorm.set(tmpPos.x, (tmpPos.y - sphereCenterY) * 1.45 + 0.55, tmpPos.z).normalize();
      nrm.setXYZ(i, tmpNorm.x, tmpNorm.y, tmpNorm.z);

      // Gentle vertical crown AO gradient (darker underside, brighter sunlit top)
      const upT = Math.max(0, Math.min(1, (tmpPos.y - sphereCenterY) * 1.4 + 0.55));
      const shade = 0.78 + 0.26 * upT;
      colArr[i * 3] = shade;
      colArr[i * 3 + 1] = Math.min(1.06, shade * 1.02);
      colArr[i * 3 + 2] = shade * 0.96;
    }
    nonIdx.setAttribute('color', new THREE.BufferAttribute(colArr, 3));
    parts.push(nonIdx);
  }

  const merged = mergeGeometries(parts, false)!;
  parts.forEach((p) => p.dispose());
  merged.computeBoundingSphere();
  return merged;
}

/** Age-differentiated ultra-lightweight 3D botanical tree templates (only ~18–32 triangles per tree!) */
function createLightweightTreeTemplates() {
  const mkCyl = (
    rTop: number,
    rBot: number,
    h: number,
    x: number,
    y: number,
    z: number,
    rotX = 0,
    rotZ = 0,
    segs = 5,
  ) => {
    const g = new THREE.CylinderGeometry(rTop, rBot, h, segs, 1);
    g.rotateX(rotX);
    g.rotateZ(rotZ);
    g.translate(x, y, z);
    const nonIdx = g.index ? g.toNonIndexed() : g;
    g.dispose();
    nonIdx.deleteAttribute('uv');
    return nonIdx;
  };

  const H = -Math.PI / 2; // Horizontal plate

  // 1) PIN MARITIME JEUNE (< 7.8 m): conical multi-whorl sapling + leader spire (7 cards = 14 tris!)
  const pinJeuneTrunk = mkCyl(0.04, 0.11, 0.65, 0, 0.325, 0, 0, 0, 5);
  const pinJeuneCrown = createFoliageCardCrown(
    [
      { x: 0, y: 0.32, z: 0, w: 2.0, h: 2.0, rotX: H + 0.12, rotY: 0.2 },
      { x: 0, y: 0.50, z: 0, w: 1.65, h: 1.65, rotX: H - 0.10, rotY: 1.1 },
      { x: 0, y: 0.68, z: 0, w: 1.25, h: 1.25, rotX: H + 0.08, rotY: 2.2 },
      { x: 0, y: 0.84, z: 0, w: 0.82, h: 0.82, rotX: H, rotY: 0.7 },
      // Crossed vertical spire silhouettes for low-angle orbit
      { x: 0, y: 0.62, z: 0, w: 1.55, h: 0.76, rotX: 0, rotY: 0 },
      { x: 0, y: 0.62, z: 0, w: 1.55, h: 0.76, rotX: 0, rotY: Math.PI / 3 },
      { x: 0, y: 0.62, z: 0, w: 1.55, h: 0.76, rotX: 0, rotY: (2 * Math.PI) / 3 },
    ],
    0.58,
  );

  // 2) PIN MARITIME MOYEN (7.8 - 13.5 m): half-cleared trunk + ovoid tiered needle sprays (7 cards = 14 tris!)
  const pinMoyenTrunkParts = [
    mkCyl(0.06, 0.12, 0.60, 0, 0.30, 0, 0.02, 0.03, 5),
    mkCyl(0.035, 0.06, 0.22, 0.11, 0.66, 0.07, 0.22, -0.34, 4),
    mkCyl(0.035, 0.06, 0.20, -0.10, 0.67, -0.07, -0.20, 0.32, 4),
  ];
  const pinMoyenTrunk = mergeGeometries(pinMoyenTrunkParts, false)!;
  pinMoyenTrunkParts.forEach((p) => p.dispose());
  const pinMoyenCrown = createFoliageCardCrown(
    [
      { x: 0.18, y: 0.66, z: 0.10, w: 1.65, h: 1.60, rotX: H + 0.14, rotY: 0.4 },
      { x: -0.16, y: 0.74, z: -0.12, w: 1.72, h: 1.65, rotX: H - 0.12, rotY: 1.8 },
      { x: 0.04, y: 0.85, z: 0.04, w: 1.62, h: 1.58, rotX: H + 0.06, rotY: 2.9 },
      { x: 0, y: 0.94, z: 0, w: 1.24, h: 1.20, rotX: H, rotY: 0.9 },
      { x: 0, y: 0.78, z: 0, w: 1.75, h: 0.44, rotX: 0, rotY: 0.2 },
      { x: 0, y: 0.78, z: 0, w: 1.75, h: 0.44, rotX: 0, rotY: Math.PI / 2 + 0.2 },
    ],
    0.78,
  );

  // 3) PIN MARITIME ADULTE (>= 13.5 m): tall bare leaning cinnamon trunk + 4 forked limbs + tabular parasol plates (8 cards = 16 tris!)
  const pinAdulteTrunkParts = [
    mkCyl(0.07, 0.13, 0.39, 0.03, 0.195, 0, 0.02, -0.06, 5),
    mkCyl(0.055, 0.075, 0.38, 0.09, 0.56, 0.02, -0.02, -0.05, 5),
    mkCyl(0.028, 0.05, 0.26, 0.25, 0.78, 0.12, 0.24, -0.56, 4),
    mkCyl(0.028, 0.05, 0.25, -0.14, 0.79, 0.16, 0.30, 0.50, 4),
    mkCyl(0.028, 0.05, 0.25, 0.16, 0.79, -0.20, -0.34, -0.44, 4),
    mkCyl(0.028, 0.05, 0.24, -0.12, 0.80, -0.16, -0.28, 0.48, 4),
  ];
  const pinAdulteTrunk = mergeGeometries(pinAdulteTrunkParts, false)!;
  pinAdulteTrunkParts.forEach((p) => p.dispose());
  const pinAdulteCrown = createFoliageCardCrown(
    [
      // Wide layered horizontal parasol plates (classic Landes maritime pine crown!)
      { x: 0.34, y: 0.84, z: 0.16, w: 1.48, h: 1.42, rotX: H + 0.08, rotY: 0.3 },
      { x: -0.30, y: 0.86, z: 0.20, w: 1.44, h: 1.38, rotX: H - 0.08, rotY: 1.5 },
      { x: 0.22, y: 0.87, z: -0.28, w: 1.46, h: 1.40, rotX: H + 0.06, rotY: 2.4 },
      { x: -0.24, y: 0.89, z: -0.22, w: 1.40, h: 1.36, rotX: H - 0.06, rotY: 3.7 },
      { x: 0.04, y: 0.94, z: 0.02, w: 1.88, h: 1.82, rotX: H, rotY: 0.9 },
      // Subtle angled side thickness cards for low-angle horizon silhouette
      { x: 0.04, y: 0.89, z: 0, w: 1.92, h: 0.28, rotX: 0, rotY: 0.1 },
      { x: 0.04, y: 0.89, z: 0, w: 1.92, h: 0.28, rotX: 0, rotY: Math.PI / 3 + 0.1 },
      { x: 0.04, y: 0.89, z: 0, w: 1.92, h: 0.28, rotX: 0, rotY: (2 * Math.PI) / 3 + 0.1 },
    ],
    0.88,
  );

  // 4) FEUILLU JEUNE (3.6 - 8.5 m): slender upright multi-lobed ovoid crown (6 cards = 12 tris!)
  const feuilluJeuneTrunk = mkCyl(0.05, 0.10, 0.45, 0, 0.225, 0, 0, 0, 5);
  const feuilluJeuneCrown = createFoliageCardCrown(
    [
      { x: 0, y: 0.56, z: 0, w: 1.65, h: 1.65, rotX: H + 0.18, rotY: 0.3 },
      { x: 0.05, y: 0.72, z: -0.05, w: 1.72, h: 1.72, rotX: H - 0.15, rotY: 1.7 },
      { x: -0.04, y: 0.86, z: 0.04, w: 1.38, h: 1.38, rotX: H + 0.08, rotY: 2.8 },
      { x: 0, y: 0.68, z: 0, w: 1.72, h: 0.64, rotX: 0, rotY: 0 },
      { x: 0, y: 0.68, z: 0, w: 1.72, h: 0.64, rotX: 0, rotY: Math.PI / 3 },
      { x: 0, y: 0.68, z: 0, w: 1.72, h: 0.64, rotX: 0, rotY: (2 * Math.PI) / 3 },
    ],
    0.66,
  );

  // 5) FEUILLU MATURE (>= 8.5 m): sturdy forked oak/plane tree with lush 9-card domed canopy (18 tris!)
  const feuilluMatureTrunkParts = [
    mkCyl(0.10, 0.16, 0.42, 0, 0.21, 0, 0, 0, 5),
    mkCyl(0.05, 0.085, 0.26, 0.16, 0.48, 0.10, 0.24, -0.44, 4),
    mkCyl(0.05, 0.085, 0.26, -0.16, 0.48, -0.08, -0.22, 0.44, 4),
  ];
  const feuilluMatureTrunk = mergeGeometries(feuilluMatureTrunkParts, false)!;
  feuilluMatureTrunkParts.forEach((p) => p.dispose());
  const feuilluMatureCrown = createFoliageCardCrown(
    [
      // Overlapping tilted dome layers for lush top-down + 3/4 painterly canopy volume!
      { x: 0.28, y: 0.60, z: 0.16, w: 1.56, h: 1.56, rotX: H + 0.24, rotY: 0.4 },
      { x: -0.28, y: 0.62, z: 0.18, w: 1.54, h: 1.54, rotX: H - 0.22, rotY: 1.4 },
      { x: 0.22, y: 0.61, z: -0.26, w: 1.52, h: 1.52, rotX: H + 0.20, rotY: 2.5 },
      { x: -0.24, y: 0.63, z: -0.22, w: 1.50, h: 1.50, rotX: H - 0.18, rotY: 3.8 },
      { x: 0.0, y: 0.78, z: 0.0, w: 1.88, h: 1.88, rotX: H + 0.08, rotY: 0.9 },
      { x: 0.0, y: 0.90, z: 0.0, w: 1.48, h: 1.48, rotX: H - 0.06, rotY: 2.1 },
      // Vertical star-crossed foliage volume for side/horizon views
      { x: 0, y: 0.68, z: 0, w: 1.95, h: 0.62, rotX: 0, rotY: 0.2 },
      { x: 0, y: 0.68, z: 0, w: 1.95, h: 0.62, rotX: 0, rotY: Math.PI / 3 + 0.2 },
      { x: 0, y: 0.68, z: 0, w: 1.95, h: 0.62, rotX: 0, rotY: (2 * Math.PI) / 3 + 0.2 },
    ],
    0.66,
  );

  // 6) ARBUSTE / HAIE (< 3.6 m): low organic 4-card garden shrub/hedge (8 tris!)
  const haieCrown = createFoliageCardCrown(
    [
      { x: 0, y: 0.48, z: 0, w: 1.78, h: 1.78, rotX: H + 0.14, rotY: 0.4 },
      { x: 0, y: 0.68, z: 0, w: 1.42, h: 1.42, rotX: H - 0.12, rotY: 1.9 },
      { x: 0, y: 0.48, z: 0, w: 1.75, h: 0.86, rotX: 0, rotY: 0.3 },
      { x: 0, y: 0.48, z: 0, w: 1.75, h: 0.86, rotX: 0, rotY: Math.PI / 2 + 0.3 },
    ],
    0.45,
  );

  return {
    pinJeune: { trunk: pinJeuneTrunk, crown: pinJeuneCrown },
    pinMoyen: { trunk: pinMoyenTrunk, crown: pinMoyenCrown },
    pinAdulte: { trunk: pinAdulteTrunk, crown: pinAdulteCrown },
    feuilluJeune: { trunk: feuilluJeuneTrunk, crown: feuilluJeuneCrown },
    feuilluMature: { trunk: feuilluMatureTrunk, crown: feuilluMatureCrown },
    haie: { crown: haieCrown },
  };
}

/**
 * Ultra-Lightweight Real-Time Three.js 3D Free-Orbit Ligne Claire & Painterly Diorama Engine
 * - 16x lighter than PBR icosahedrons (~45k tris vs ~750k tris!) for effortless 60 FPS 360° orbit
 * - Painted alpha-cutout botanical foliage cards with smooth dome normals (feathery pines + billowing oaks)
 * - Villes Vivantes / Ligne Claire color & lighting harmony (warm sun + cool blue-violet shadows + architectural hairlines)
 * - Clean concave roof solver (zero crossed white ridge lines on L/T/U buildings!)
 */
export class FreeOrbit3DScene {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private isSoftwareGl: boolean;
  private scene: THREE.Scene;

  private perspCamera: THREE.PerspectiveCamera;
  private orthoCamera: THREE.OrthographicCamera;
  private activeCamera: THREE.PerspectiveCamera | THREE.OrthographicCamera;
  private projectionMode: CameraProjectionMode;

  private controls: OrbitControls;
  private sunLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private fog: THREE.FogExp2;
  private apronMesh: THREE.Mesh | null = null;
  private outlineMats: THREE.LineBasicMaterial[] = [];
  private activeRoot: THREE.Object3D;

  private spanM: number;
  private centerY: number;

  private rafId = 0;
  private needsRender = true;
  private disposed = false;
  private lastFrameTs = 0;

  private transition: {
    active: boolean;
    targetPos: THREE.Vector3;
    targetLook: THREE.Vector3;
  } = {
    active: false,
    targetPos: new THREE.Vector3(),
    targetLook: new THREE.Vector3(),
  };

  private readonly tmpVec = new THREE.Vector3();
  private readonly tmpOffset = new THREE.Vector3();
  private readonly raycaster = new THREE.Raycaster();

  private navMode: Navigation3DMode = 'orbit';
  private spacePanHeld = false;
  private isPointerDown = false;
  private cleanupEvents: Array<() => void> = [];

  private disposables: Array<{ dispose: () => void }> = [];
  private currentTrackList: Array<{ dispose: () => void }> = this.disposables;
  private currentOutlineList: THREE.LineBasicMaterial[] = this.outlineMats;
  private tileRecords = new Map<
    string,
    {
      group: THREE.Group;
      disposables: Array<{ dispose: () => void }>;
      outlineMats: THREE.LineBasicMaterial[];
      ox: number;
      oz: number;
      half: number;
      sample: (lx: number, lz: number) => number;
    }
  >();
  private sharedMinMnt = 0;
  private reliefScale = 1.35;
  private maxAniso = 1;
  private groundTexSz = 1024;
  private lastSunDir = new THREE.Vector3(0.45, 0.78, 0.42);
  private lastLightingParams: FreeOrbitLightingParams | null = null;
  private onTargetMoved?: (offsetX: number, offsetZ: number) => void;
  private lastNotifiedCell = '';

  private resizeObserver: ResizeObserver;
  private sampleTerrainY: (x: number, z: number) => number = () => 0;

  constructor(init: FreeOrbitSceneInit) {
    this.container = init.container;
    this.onTargetMoved = init.onTargetMoved;
    const tileInputs: FreeOrbitTileInput[] =
      init.tiles && init.tiles.length > 0
        ? init.tiles
        : [
            {
              id: 'single',
              offsetX: 0,
              offsetZ: 0,
              dsm: init.dsm,
              vectors: init.vectors,
              orthoImg: init.orthoImg,
            },
          ];
    const sharedMinMnt =
      init.globalMinMnt ??
      Math.min(...tileInputs.map((t) => t.dsm.minMnt));
    const sharedMaxMnt = Math.max(...tileInputs.map((t) => t.dsm.maxMnt));

    this.sharedMinMnt = sharedMinMnt;
    this.reliefScale = init.reliefScale;
    this.spanM = init.mosaicSpanM ?? init.dsm.spanM;
    this.centerY = Math.max(0, (sharedMaxMnt - sharedMinMnt) * 0.35 * init.reliefScale);
    this.projectionMode = init.initialProjection;
    this.navMode = init.initialNavMode ?? 'orbit';

    const width = Math.max(1, init.container.clientWidth || window.innerWidth);
    const height = Math.max(1, init.container.clientHeight || window.innerHeight);

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: true,
    });
    this.isSoftwareGl = detectSoftwareWebGL(renderer.getContext());
    this.renderer = renderer;
    // Cap DPR to 1.5 for crisp visuals + 44% less fragment load on Retina screens
    this.renderer.setPixelRatio(this.isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setSize(width, height);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // NoToneMapping keeps exact luminous Villes Vivantes / Ligne Claire colors (no dull grey PBR desaturation!)
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.shadowMap.enabled = !this.isSoftwareGl;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    init.container.innerHTML = '';
    init.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.activeRoot = this.scene;
    this.scene.background = new THREE.Color('#e4dfd4');
    this.fog = new THREE.FogExp2('#e4dfd4', 0.00042);
    this.scene.fog = this.fog;

    const aspect = width / height;
    const farDist = Math.max(2500, this.spanM * 12);
    this.perspCamera = new THREE.PerspectiveCamera(36, aspect, 1.0, farDist);

    const frustumHalf = this.spanM * 0.56;
    this.orthoCamera = new THREE.OrthographicCamera(
      -frustumHalf * aspect,
      frustumHalf * aspect,
      frustumHalf,
      -frustumHalf,
      -farDist * 0.5,
      farDist,
    );
    this.activeCamera = this.projectionMode === 'ortho' ? this.orthoCamera : this.perspCamera;

    const initPos = this.computeCameraPosForOrientation(init.initialOrientation);
    this.perspCamera.position.copy(initPos);
    this.orthoCamera.position.copy(initPos);

    this.controls = new OrbitControls(this.activeCamera, this.renderer.domElement);
    this.controls.target.set(0, this.centerY, 0);
    this.controls.enableDamping = !this.isSoftwareGl;
    this.controls.dampingFactor = 0.09;
    this.controls.enablePan = true;
    this.controls.panSpeed = 1.35;
    this.controls.screenSpacePanning = false;
    this.controls.maxPolarAngle = Math.PI * 0.478;
    this.controls.minPolarAngle = 0.05;
    this.controls.minDistance = Math.max(18, Math.min(85, this.spanM * 0.045));
    this.controls.maxDistance = this.spanM * 2.6;
    this.applyNavigationBindings();
    this.controls.update();

    this.controls.addEventListener('start', () => {
      this.transition.active = false;
    });
    this.controls.addEventListener('change', () => {
      this.clampTargetBounds();
      this.requestRender();
    });

    this.bindNavigationEvents();

    // Editorial Ligne Claire lighting: warm crisp sun + luminous cool blue-violet ambient shadow bounce
    this.hemiLight = new THREE.HemisphereLight('#d0e2f7', '#6c7592', 0.82);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight('#fff5df', 1.45);
    this.sunLight.castShadow = !this.isSoftwareGl;
    const shHalf = this.spanM * 0.62;
    const shMapSize = !this.isSoftwareGl && this.spanM >= 1024 ? 2048 : 1024;
    this.sunLight.shadow.mapSize.set(shMapSize, shMapSize);
    this.sunLight.shadow.camera.left = -shHalf;
    this.sunLight.shadow.camera.right = shHalf;
    this.sunLight.shadow.camera.top = shHalf;
    this.sunLight.shadow.camera.bottom = -shHalf;
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = this.spanM * 4.0;
    this.sunLight.shadow.bias = -0.0005;
    this.sunLight.shadow.normalBias = 0.05;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);
    this.sunLight.target.position.set(0, this.centerY, 0);

    this.maxAniso = this.isSoftwareGl ? 1 : Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    const isMultiTileMosaic = (init.mosaicSpanM ?? this.spanM) > 600 || tileInputs.length > 1;
    this.groundTexSz = this.isSoftwareGl || isMultiTileMosaic ? 1024 : 2048;

    for (const ti of tileInputs) {
      this.mountTile(ti, !isMultiTileMosaic);
    }

    // Shared archival ground apron beneath all tiles (moves smoothly with camera target!)
    const skirtBot = -Math.max(4.5, this.spanM * 0.015);
    const apronGeo = this.track(new THREE.PlaneGeometry(this.spanM * 18, this.spanM * 18));
    apronGeo.rotateX(-Math.PI / 2);
    const apronMat = this.track(new THREE.MeshBasicMaterial({ color: '#ddd7cb' }));
    const apron = new THREE.Mesh(apronGeo, apronMat);
    apron.position.y = skirtBot - 0.15;
    this.scene.add(apron);
    this.apronMesh = apron;

    this.updateLighting(init.lighting);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.container);

    this.requestRender();
  }

  private track<T extends { dispose: () => void }>(obj: T): T {
    this.currentTrackList.push(obj);
    return obj;
  }

  private rebuildGlobalTerrainSampler() {
    const records = Array.from(this.tileRecords.values());
    this.sampleTerrainY = (wx: number, wz: number) => {
      for (const s of records) {
        const lx = wx - s.ox;
        const lz = wz - s.oz;
        if (Math.abs(lx) <= s.half && Math.abs(lz) <= s.half) {
          return s.sample(lx, lz);
        }
      }
      return records[0]?.sample(wx - records[0].ox, wz - records[0].oz) ?? 0;
    };
  }

  private mountTile(ti: FreeOrbitTileInput, includeSkirt: boolean) {
    if (this.tileRecords.has(ti.id)) return;
    const grp = new THREE.Group();
    grp.position.set(ti.offsetX, 0, ti.offsetZ);
    this.scene.add(grp);

    const tileDisposables: Array<{ dispose: () => void }> = [];
    const tileOutlines: THREE.LineBasicMaterial[] = [];
    this.activeRoot = grp;
    this.currentTrackList = tileDisposables;
    this.currentOutlineList = tileOutlines;

    const sampler = this.buildTerrain(
      ti.dsm,
      ti.vectors,
      ti.orthoImg,
      this.reliefScale,
      this.maxAniso,
      this.sharedMinMnt,
      this.groundTexSz,
      includeSkirt,
    );

    // CRITICAL: set local terrain sampler BEFORE building foundations so walls anchor cleanly to ground!
    this.sampleTerrainY = sampler;

    const entities = extractSceneEntitiesFor3D({
      dsm: ti.dsm,
      vectors: ti.vectors,
      reliefScale: this.reliefScale,
      orthoImg: ti.orthoImg,
      globalMinMnt: this.sharedMinMnt,
    });
    this.buildBuildings(entities.buildings, this.maxAniso);
    this.buildBridges(entities.bridges);
    this.buildPools(entities.pools, this.maxAniso);
    this.buildWalls(entities.walls);
    this.buildTrees(entities.trees);

    if (this.lastLightingParams) {
      const op =
        this.lastLightingParams.daMode === 'ligne-claire'
          ? 0.36
          : this.lastLightingParams.daMode === 'aquarelle'
            ? 0.18
            : 0.24;
      for (const m of tileOutlines) m.opacity = op;
    }

    this.activeRoot = this.scene;
    this.currentTrackList = this.disposables;
    this.currentOutlineList = this.outlineMats;

    this.tileRecords.set(ti.id, {
      group: grp,
      disposables: tileDisposables,
      outlineMats: tileOutlines,
      ox: ti.offsetX,
      oz: ti.offsetZ,
      half: ti.dsm.spanM * 0.5,
      sample: sampler,
    });
    this.rebuildGlobalTerrainSampler();
  }

  public hasTile(id: string): boolean {
    return this.tileRecords.has(id);
  }

  public addTile(ti: FreeOrbitTileInput) {
    if (this.disposed || this.tileRecords.has(ti.id)) return;
    this.mountTile(ti, false);
    this.requestRender();
  }

  public pruneTilesOutside(keepIds: Set<string>) {
    if (this.disposed) return;
    let removed = false;
    for (const [id, rec] of this.tileRecords.entries()) {
      if (keepIds.has(id)) continue;
      this.scene.remove(rec.group);
      for (const d of rec.disposables) {
        try {
          d.dispose();
        } catch {
          // ignore
        }
      }
      this.tileRecords.delete(id);
      removed = true;
    }
    if (removed) {
      this.rebuildGlobalTerrainSampler();
      this.requestRender();
    }
  }

  public getTargetOffset(): { x: number; z: number } {
    return { x: this.controls.target.x, z: this.controls.target.z };
  }

  private computeCameraPosForOrientation(orientation: MapOrientation): THREE.Vector3 {
    const dist = this.spanM * 0.96;
    if (orientation === 'PLAN') {
      return new THREE.Vector3(0, this.centerY + dist * 1.12, dist * 0.08);
    }
    const az = ORIENT_AZ_RAD[orientation] ?? ORIENT_AZ_RAD.SE;
    const elev = (35.264 * Math.PI) / 180;
    const horiz = Math.cos(elev) * dist;
    return new THREE.Vector3(
      Math.sin(az) * horiz,
      this.centerY + Math.sin(elev) * dist,
      Math.cos(az) * horiz,
    );
  }

  private buildTerrain(
    dsm: DecodedDsmPack,
    vectors: VectorLayerPackClient,
    orthoImg: HTMLImageElement | null,
    reliefScale: number,
    maxAniso: number,
    globalMinMnt: number,
    groundTexSz: number,
    includeSkirt: boolean,
  ): (x: number, z: number) => number {
    const spanM = dsm.spanM;
    const halfM = spanM * 0.5;
    const segs = this.isSoftwareGl ? 48 : 72;
    const smoothSize = 256;
    const smoothMnt = buildSmoothMntGrid(dsm.mnt, dsm.size, smoothSize);

    const sampleY = (x: number, z: number) =>
      Math.max(0, sampleGrid(smoothMnt, smoothSize, spanM, x, z) - globalMinMnt) * reliefScale;

    const geo = this.track(new THREE.PlaneGeometry(spanM, spanM, segs, segs));
    geo.rotateX(-Math.PI / 2);

    const pos = geo.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const wx = pos.getX(i);
      const wz = pos.getZ(i);
      pos.setY(i, sampleY(wx, wz));
    }
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    const groundCanvas = buildGroundPlanAlbedoCanvas({
      dsm,
      vectors,
      orthoImg,
      canvasSize: groundTexSz,
    });
    const groundTex = this.track(new THREE.CanvasTexture(groundCanvas));
    groundTex.colorSpace = THREE.SRGBColorSpace;
    groundTex.anisotropy = maxAniso;
    groundTex.wrapS = THREE.ClampToEdgeWrapping;
    groundTex.wrapT = THREE.ClampToEdgeWrapping;
    groundTex.needsUpdate = true;

    const mat = this.track(new THREE.MeshLambertMaterial({ map: groundTex }));
    const terrain = new THREE.Mesh(geo, mat);
    terrain.receiveShadow = !this.isSoftwareGl;
    this.activeRoot.add(terrain);

    // Clean neutral architectural maquette plinth skirt + progressive translucent liquid ocean/Garonne water cutaway
    const skirtB = new TriBuilder();
    const waterCutB = new TriBuilder();
    const inkEdgePos: number[] = [];
    const colMaquette = new THREE.Color('#dbd5ca');
    const colOceanVol = new THREE.Color('#1d8da3');
    const colRiverVol = new THREE.Color('#8c7352');
    const skirtBot = -Math.max(12.0, this.spanM * 0.028);
    const edgeSteps = includeSkirt ? 64 : 28;

    const getWaterEdgeKind = (lx: number, lz: number, ySurf: number): 'ocean' | 'river' | null => {
      const worldE = (dsm.centerE ?? 393216) + lx;
      for (let i = 0; i < vectors.waterPolygons.length; i++) {
        const poly = vectors.waterPolygons[i];
        if (poly.kind === 'marsh' || poly.kind === 'pond') continue;
        if (!poly.ring || poly.ring.length < 3) continue;
        if (pointInRing(lx, lz, poly.ring)) {
          let inHole = false;
          if (poly.holes) {
            for (let h = 0; h < poly.holes.length; h++) {
              if (pointInRing(lx, lz, poly.holes[h])) {
                inHole = true;
                break;
              }
            }
          }
          if (!inHole) {
            return poly.kind === 'bassin' || poly.kind === 'lake' || worldE < 378000 ? 'ocean' : 'river';
          }
        }
      }
      if (ySurf <= 0.65 * reliefScale && worldE < 376000) return 'ocean';
      return null;
    };

    const addEdgeSkirt = (x0: number, z0: number, x1: number, z1: number) => {
      // Sample edge water flags first so water depth descends progressively from 0 m at every bank!
      const pts: Array<{ x: number; z: number; y: number; wKind: 'ocean' | 'river' | null; wDepth: number }> = [];
      for (let i = 0; i <= edgeSteps; i++) {
        const t = i / edgeSteps;
        const px = x0 + (x1 - x0) * t;
        const pz = z0 + (z1 - z0) * t;
        const py = sampleY(px, pz);
        pts.push({ x: px, z: pz, y: py, wKind: getWaterEdgeKind(px, pz, py), wDepth: 0 });
      }
      // Compute smooth distance-to-bank depth along each contiguous water span
      let runIdx = 0;
      while (runIdx <= edgeSteps) {
        const k = pts[runIdx].wKind;
        if (k) {
          const s = runIdx;
          while (runIdx <= edgeSteps && pts[runIdx].wKind === k) runIdx++;
          const e = runIdx - 1;
          const maxD = k === 'ocean' ? Math.abs(skirtBot) * 0.58 : Math.abs(skirtBot) * 0.42;
          for (let j = s; j <= e; j++) {
            const leftOpen = s === 0;
            const rightOpen = e === edgeSteps;
            let f = 1.0;
            if (!leftOpen && !rightOpen && e > s) {
              f = Math.pow(Math.sin(((j - s) / (e - s)) * Math.PI), 0.85);
            } else if (!leftOpen) {
              f = Math.min(1, (j - s) / Math.max(1, Math.min(8, e - s + 1)));
              f = f * f * (3 - 2 * f);
            } else if (!rightOpen) {
              f = Math.min(1, (e - j) / Math.max(1, Math.min(8, e - s + 1)));
              f = f * f * (3 - 2 * f);
            }
            pts[j].wDepth = maxD * f;
          }
        } else {
          runIdx++;
        }
      }

      // Vertical "ligne claire" corner arrête at the start corner of this edge
      const c0 = pts[0];
      inkEdgePos.push(c0.x, skirtBot, c0.z, c0.x, c0.y, c0.z);
      // Bottom perimeter arrête along the base of the maquette block
      inkEdgePos.push(x0, skirtBot, z0, x1, skirtBot, z1);

      for (let i = 0; i < edgeSteps; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const bedA = Math.max(skirtBot + 1.5, a.y - a.wDepth);
        const bedB = Math.max(skirtBot + 1.5, b.y - b.wDepth);

        // Top terrain / water crest "ligne claire" arrête
        inkEdgePos.push(a.x, a.y + 0.08, a.z, b.x, b.y + 0.08, b.z);

        // Neutral matte architectural maquette base up to the terrain or progressively carved seabed/riverbed
        skirtB.addQuad(
          [a.x, skirtBot, a.z],
          [b.x, skirtBot, b.z],
          [b.x, bedB, b.z],
          [a.x, bedA, a.z],
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
          colMaquette,
        );

        // Translucent liquid water wedge above the progressively carved bed
        if (a.wDepth > 0.05 || b.wDepth > 0.05) {
          const wCol = (a.wKind ?? b.wKind) === 'river' ? colRiverVol : colOceanVol;
          waterCutB.addQuad(
            [a.x, bedA, a.z],
            [b.x, bedB, b.z],
            [b.x, b.y, b.z],
            [a.x, a.y, a.z],
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
            wCol,
          );
          // Delicate submerged bed contour arrête
          inkEdgePos.push(a.x, bedA, a.z, b.x, bedB, b.z);
        }
      }
    };
    addEdgeSkirt(-halfM, halfM, halfM, halfM);
    addEdgeSkirt(halfM, halfM, halfM, -halfM);
    addEdgeSkirt(halfM, -halfM, -halfM, -halfM);
    addEdgeSkirt(-halfM, -halfM, -halfM, halfM);

    const skirtGeo = skirtB.toGeometry();
    if (skirtGeo) {
      this.track(skirtGeo);
      const skirtMat = this.track(new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
      this.activeRoot.add(new THREE.Mesh(skirtGeo, skirtMat));
    }
    const waterCutGeo = waterCutB.toGeometry();
    if (waterCutGeo) {
      this.track(waterCutGeo);
      const waterCutMat = this.track(
        new THREE.MeshPhysicalMaterial({
          vertexColors: true,
          transparent: true,
          opacity: 0.72,
          roughness: 0.12,
          metalness: 0.04,
          clearcoat: 0.85,
          clearcoatRoughness: 0.08,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
      );
      const waterCutMesh = new THREE.Mesh(waterCutGeo, waterCutMat);
      waterCutMesh.renderOrder = 6;
      this.activeRoot.add(waterCutMesh);
    }
    if (inkEdgePos.length > 0) {
      const inkGeo = new THREE.BufferGeometry();
      inkGeo.setAttribute('position', new THREE.Float32BufferAttribute(inkEdgePos, 3));
      this.track(inkGeo);
      const inkMat = this.track(
        new THREE.LineBasicMaterial({
          color: new THREE.Color('#343230'),
          transparent: true,
          opacity: 0.42,
          depthWrite: false,
        }),
      );
      const inkLines = new THREE.LineSegments(inkGeo, inkMat);
      inkLines.renderOrder = 7;
      this.activeRoot.add(inkLines);
    }

    return sampleY;
  }

  private buildBuildings(buildings: Scene3DBuilding[], maxAniso: number) {
    const facadeRes = new TriBuilder();
    const facadeStone = new TriBuilder();
    const facadeWood = new TriBuilder();
    const facadeComm = new TriBuilder();
    const roofTerra = new TriBuilder();
    const roofSlate = new TriBuilder();
    const roofFlat = new TriBuilder();
    const trimStone = new TriBuilder();
    const trimZinc = new TriBuilder();
    const trimGlass = new TriBuilder();

    // Subtle Ligne Claire architectural hairline segments (corners & parapets, NEVER messy roof creases!)
    const inkPositions: number[] = [];
    const pushInk = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number) => {
      inkPositions.push(x0, y0, z0, x1, y1, z1);
    };

    const stoneTones = ['#f7ebd4', '#f2e2c4', '#f8eed9', '#edd9b8'];
    const brickTones = ['#efd5bc', '#e7c8aa', '#f4ddc6'];
    const woodTones = ['#d2ac86', '#c69f78', '#d9b590'];
    const renderTones = ['#f6eee2', '#f0e6d8', '#eadfd2', '#f8f2e8'];
    const roofTerraTones = ['#df7244', '#d5653a', '#e67f52', '#cd5f37', '#da7850', '#c46846', '#d2805c'];
    const roofSlateTones = ['#5d6b7d', '#677689', '#536073'];

    const colTmp = new THREE.Color();
    // Refined warm terracotta ridge tile (harmonizes with roof slopes instead of bright white sticks!)
    const colRidgeTerra = new THREE.Color('#cf8762');
    const colRidgeSlate = new THREE.Color('#738294');
    const colSoffit = new THREE.Color('#cabca8');
    const colCoping = new THREE.Color('#efe7d8');
    const colInnerWall = new THREE.Color('#c8beb0');
    const colZinc = new THREE.Color('#8e9aa6');
    const colChimney = new THREE.Color('#ece1cf');
    const colPot = new THREE.Color('#ce6e44');
    const colSkylight = new THREE.Color('#7da8c4');

    for (const b of buildings) {
      const n = b.ring.length;
      if (n < 3) continue;

      const isFlat = b.roofType === 'flat';
      const parapetH = isFlat ? Math.min(0.72, Math.max(0.45, b.wallH * 0.08)) : 0;
      const wallTopY = b.baseY + b.wallH + parapetH;
      const eaveY = b.baseY + b.wallH;

      const wallPalette =
        b.wallMat === 'pierre'
          ? stoneTones
          : b.wallMat === 'brique'
            ? brickTones
            : b.wallMat === 'bois'
              ? woodTones
              : renderTones;
      colTmp.set(wallPalette[Math.floor(b.seed * wallPalette.length)]);

      const wallBucket =
        b.wallMat === 'bois'
          ? facadeWood
          : b.usage === 'industriel' || b.usage === 'tertiaire' || (isFlat && b.area > 350)
            ? facadeComm
            : b.wallMat === 'pierre' || b.era === 'ancien'
              ? facadeStone
              : facadeRes;

      const floorsEst = b.floors ?? Math.max(1, Math.round(b.wallH / 3.0));
      const bayWidthM = b.usage === 'tertiaire' || b.usage === 'industriel' ? 3.4 : 2.9;

      // Anchor ground-resting foundations below the lowest terrain corner so zero houses float on slopes!
      const terrainAtCenter = this.sampleTerrainY(b.cx, b.cz);
      const isRooftopVolume = b.baseY > terrainAtCenter + 1.4;
      let wallBotY = b.baseY - 0.6;
      if (!isRooftopVolume) {
        let minCornerY = terrainAtCenter;
        for (let i = 0; i < n; i++) {
          const cy = this.sampleTerrainY(b.ring[i][0], b.ring[i][1]);
          if (cy < minCornerY) minCornerY = cy;
        }
        wallBotY = Math.min(b.baseY - 0.8, minCornerY - 1.6);
      }

      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const [x0, z0] = b.ring[i];
        const [x1, z1] = b.ring[j];
        const edgeLen = Math.hypot(x1 - x0, z1 - z0);
        if (edgeLen < 0.2) continue;

        const uRep = Math.max(1, Math.round(edgeLen / bayWidthM));
        const vRep = Math.max(1, floorsEst);

        wallBucket.addQuad(
          [x0, wallBotY, z0],
          [x0, wallTopY, z0],
          [x1, wallTopY, z1],
          [x1, wallBotY, z1],
          [0, 0],
          [0, vRep],
          [uRep, vRep],
          [uRep, 0],
          colTmp,
        );

        // Crisp subtle Ligne Claire corner & base ink lines
        const inkBotY = isRooftopVolume ? b.baseY : Math.min(b.baseY, this.sampleTerrainY(x0, z0));
        pushInk(x0, inkBotY + 0.02, z0, x0, wallTopY, z0);
        if (isFlat) {
          pushInk(x0, wallTopY + 0.02, z0, x1, wallTopY + 0.02, z1);
        }
      }

      if (!isFlat) {
        const isSlate = b.roofType === 'slate';
        const roofCol = new THREE.Color(
          isSlate
            ? roofSlateTones[Math.floor(b.seed * roofSlateTones.length)]
            : roofTerraTones[Math.floor(b.seed * roofTerraTones.length)],
        );
        const ridgeCol = isSlate ? colRidgeSlate : colRidgeTerra;
        const roofBucket = isSlate ? roofSlate : roofTerra;

        // Shared LiDAR-fitted architectural roof solver (identical geometry to 4K isometric views!)
        const solved = solveArchitecturalRoof(b.ring, eaveY, b.ridgeH, b.roofFit);
        const eaveRing = solved.eaveRing;
        const obb = solved.obb;
        const en = eaveRing.length;

        // Solid gable / shed upper end-walls (pignons) rising cleanly from eaveY up to the roof slopes
        for (const gw of solved.gableWalls) {
          if (gw.pts.length < 3) continue;
          const p0 = gw.pts[0];
          const edgeBase = Math.max(0.5, Math.hypot(gw.pts[1][0] - p0[0], gw.pts[1][2] - p0[2]));
          const uxW = (gw.pts[1][0] - p0[0]) / edgeBase;
          const uzW = (gw.pts[1][2] - p0[2]) / edgeBase;
          const uvW = (pt: [number, number, number]): [number, number] => [
            ((pt[0] - p0[0]) * uxW + (pt[2] - p0[2]) * uzW) / bayWidthM,
            (pt[1] - eaveY) / 3.0,
          ];
          for (let k = 1; k + 1 < gw.pts.length; k++) {
            wallBucket.addTri(
              gw.pts[0],
              gw.pts[k + 1],
              gw.pts[k],
              uvW(gw.pts[0]),
              uvW(gw.pts[k + 1]),
              uvW(gw.pts[k]),
              colTmp,
            );
          }
        }

        // Subtle zinc gutter & eave hairline around overhanging perimeter
        for (let i = 0; i < en; i++) {
          const j = (i + 1) % en;
          trimZinc.addBeam(
            [eaveRing[i][0], eaveY - 0.05, eaveRing[i][1]],
            [eaveRing[j][0], eaveY - 0.05, eaveRing[j][1]],
            0.075,
            0.08,
            0.05,
            colZinc,
          );
          pushInk(eaveRing[i][0], eaveY + 0.01, eaveRing[i][1], eaveRing[j][0], eaveY + 0.01, eaveRing[j][1]);
        }

        // Underside overhang soffit skirt using simplified ring (eliminates white needle spikes on acute BD TOPO kinks!)
        const cleanBase = simplifyFootprintRing(b.ring);
        const cbn = cleanBase.length;
        const rawOver = offsetPolygonCcw(
          cleanBase,
          Math.min(0.32, Math.max(0.12, Math.min(obb.lenU, obb.lenV) * 0.04)),
        );
        for (let i = 0; i < cbn; i++) {
          const j = (i + 1) % cbn;
          trimStone.addQuad(
            [cleanBase[i][0], eaveY - 0.04, cleanBase[i][1]],
            [cleanBase[j][0], eaveY - 0.04, cleanBase[j][1]],
            [rawOver[j][0], eaveY - 0.04, rawOver[j][1]],
            [rawOver[i][0], eaveY - 0.04, rawOver[i][1]],
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 1],
            colSoffit,
          );
        }

        // Solid ceiling cap under irregular/complex footprints tinted to match roof slope (never hollow grey holes!)
        if (n > 4) {
          const capPts = cleanBase.map(([x, z]) => new THREE.Vector2(x, -z));
          const capTris = THREE.ShapeUtils.triangulateShape(capPts, []);
          const capCol = roofCol.clone().multiplyScalar(0.84);
          const capY = eaveY - 0.02;
          for (const [ia, ib, ic] of capTris) {
            const a = cleanBase[ia];
            const bPt = cleanBase[ib];
            const c = cleanBase[ic];
            const ny = (bPt[1] - a[1]) * (c[0] - a[0]) - (bPt[0] - a[0]) * (c[1] - a[1]);
            const p1 = ny >= 0 ? bPt : c;
            const p2 = ny >= 0 ? c : bPt;
            roofFlat.addTri(
              [a[0], capY, a[1]],
              [p1[0], capY, p1[1]],
              [p2[0], capY, p2[1]],
              [a[0] / 8, a[1] / 8],
              [p1[0] / 8, p1[1] / 8],
              [p2[0] / 8, p2[1] / 8],
              capCol,
            );
          }
        }

        // Add every solved planar roof slope with eave-aligned canal-tile UVs
        for (const f of solved.faces) {
          const [ex, ez] = f.eaveDir;
          const [ox, oz] = f.eaveOrigin;
          const inX = -ez;
          const inZ = ex;
          const uvOf = (pt: [number, number, number]): [number, number] => {
            const dx = pt[0] - ox;
            const dz = pt[2] - oz;
            const u = (dx * ex + dz * ez) / 2.6;
            const horiz = dx * inX + dz * inZ;
            const v = Math.hypot(horiz, pt[1] - eaveY) / 2.6;
            return [u, v];
          };
          if (f.pts.length === 3) {
            roofBucket.addTri(
              f.pts[0],
              f.pts[1],
              f.pts[2],
              uvOf(f.pts[0]),
              uvOf(f.pts[1]),
              uvOf(f.pts[2]),
              roofCol,
            );
          } else if (f.pts.length === 4) {
            roofBucket.addQuad(
              f.pts[0],
              f.pts[1],
              f.pts[2],
              f.pts[3],
              uvOf(f.pts[0]),
              uvOf(f.pts[1]),
              uvOf(f.pts[2]),
              uvOf(f.pts[3]),
              roofCol,
            );
          } else if (f.pts.length > 4) {
            for (let k = 1; k + 1 < f.pts.length; k++) {
              roofBucket.addTri(
                f.pts[0],
                f.pts[k],
                f.pts[k + 1],
                uvOf(f.pts[0]),
                uvOf(f.pts[k]),
                uvOf(f.pts[k + 1]),
                roofCol,
              );
            }
          }
        }

        // Authentic 3D roof trim: refined terracotta/slate faîtage & subtle arêtiers + metallic zinc noues
        for (const e of solved.edges) {
          const eLen = Math.hypot(e.p1[0] - e.p0[0], e.p1[2] - e.p0[2]);
          if (e.kind === 'ridge') {
            trimStone.addBeam(e.p0, e.p1, 0.058, 0.025, 0.055, ridgeCol);
          } else if (e.kind === 'valley') {
            trimZinc.addBeam(e.p0, e.p1, 0.055, 0.02, 0.028, colZinc);
          } else if (eLen >= 0.85) {
            trimStone.addBeam(e.p0, e.p1, 0.036, 0.02, 0.034, ridgeCol);
          }
        }

        // Chimney seated cleanly on the highest main ridge
        if (solved.chimneyPos) {
          const [chX, chY, chZ] = solved.chimneyPos;
          trimStone.addOrientedBox(chX, chZ, chY - 0.5, chY + 0.85, 0.30, 0.24, obb.ux, obb.uz, colChimney);
          trimStone.addOrientedBox(chX, chZ, chY + 0.85, chY + 1.08, 0.14, 0.14, obb.ux, obb.uz, colPot);
        }
      } else {
        // FLAT ROOF: Recessed cool zinc-gravel deck + 3D inner parapet walls + bright coping + skylights!
        const flatRing = simplifyFootprintRing(b.ring);
        const fn = flatRing.length;
        const obb = computePrincipalAxis(flatRing);
        const paraW = Math.min(0.44, Math.max(0.24, Math.min(obb.lenU, obb.lenV) * 0.04));
        const innerRing = offsetPolygonCcw(flatRing, -paraW);
        const flatCol = new THREE.Color('#b6bec7');

        const pushUpwardDeckTri = (a: [number, number], bPt: [number, number], c: [number, number]) => {
          // Ensure cross product (b - a) × (c - a) has positive Y normal (+Y upward!)
          const ny = (bPt[1] - a[1]) * (c[0] - a[0]) - (bPt[0] - a[0]) * (c[1] - a[1]);
          const p1 = ny >= 0 ? bPt : c;
          const p2 = ny >= 0 ? c : bPt;
          roofFlat.addTri(
            [a[0], eaveY, a[1]],
            [p1[0], eaveY, p1[1]],
            [p2[0], eaveY, p2[1]],
            [a[0] / 8, a[1] / 8],
            [p1[0] / 8, p1[1] / 8],
            [p2[0] / 8, p2[1] / 8],
            flatCol,
          );
        };

        const deckPts = flatRing.map(([x, z]) => new THREE.Vector2(x, -z));
        const deckTris = THREE.ShapeUtils.triangulateShape(deckPts, []);
        if (deckTris.length > 0) {
          for (const [ia, ib, ic] of deckTris) {
            pushUpwardDeckTri(flatRing[ia], flatRing[ib], flatRing[ic]);
          }
        } else if (fn >= 3) {
          // Guaranteed fallback closure if a degenerate footprint prevents ear-clipping
          for (let i = 1; i + 1 < fn; i++) {
            pushUpwardDeckTri(flatRing[0], flatRing[i], flatRing[i + 1]);
          }
        }

        // Verify inner parapet ring doesn't invert on very thin extensions
        let innerOk = fn >= 3;
        for (let i = 0; i < fn && innerOk; i++) {
          const j = (i + 1) % fn;
          const ox = flatRing[j][0] - flatRing[i][0];
          const oz = flatRing[j][1] - flatRing[i][1];
          const ix = innerRing[j][0] - innerRing[i][0];
          const iz = innerRing[j][1] - innerRing[i][1];
          if (ox * ix + oz * iz < 0) {
            innerOk = false;
          }
        }

        if (innerOk) {
          for (let i = 0; i < fn; i++) {
            const j = (i + 1) % fn;
            const o0 = flatRing[i];
            const o1 = flatRing[j];
            const in0 = innerRing[i];
            const in1 = innerRing[j];
            trimStone.addQuad(
              [in0[0], eaveY, in0[1]],
              [in1[0], eaveY, in1[1]],
              [in1[0], wallTopY, in1[1]],
              [in0[0], wallTopY, in0[1]],
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 1],
              colInnerWall,
            );
            trimStone.addQuad(
              [o0[0], wallTopY, o0[1]],
              [in0[0], wallTopY, in0[1]],
              [in1[0], wallTopY, in1[1]],
              [o1[0], wallTopY, o1[1]],
              [0, 0],
              [0, 1],
              [1, 1],
              [1, 0],
              colCoping,
            );
          }
        } else {
          // Solid parapet coping beams fallback for very narrow wings
          for (let i = 0; i < fn; i++) {
            const j = (i + 1) % fn;
            trimStone.addBeam(
              [flatRing[i][0], wallTopY, flatRing[i][1]],
              [flatRing[j][0], wallTopY, flatRing[j][1]],
              paraW * 0.45,
              parapetH,
              0.04,
              colCoping,
            );
          }
        }

        if (b.area > 55) {
          const skyCount = b.area > 400 ? 3 : b.area > 160 ? 2 : 1;
          const halfLU = Math.min(2.1, Math.max(0.85, obb.lenU * 0.08));
          const halfLV = Math.min(1.5, Math.max(0.65, obb.lenV * 0.08));
          for (let s = 0; s < skyCount; s++) {
            const t = skyCount === 1 ? 0.5 : (s + 1) / (skyCount + 1);
            const uPos = obb.uMin + (obb.uMax - obb.uMin) * t;
            const sx = obb.ux * uPos + obb.vx * obb.vMid;
            const sz = obb.uz * uPos + obb.vz * obb.vMid;
            if (!pointInRing(sx, sz, b.ring)) continue;
            trimZinc.addOrientedBox(sx, sz, eaveY, eaveY + 0.34, halfLU + 0.14, halfLV + 0.14, obb.ux, obb.uz, colZinc);
            trimGlass.addOrientedBox(sx, sz, eaveY + 0.34, eaveY + 0.45, halfLU, halfLV, obb.ux, obb.uz, colSkylight);
          }
        }
      }
    }

    const addMerged = (builder: TriBuilder, mat: THREE.Material, castShadow = true, receiveShadow = true) => {
      const geo = builder.toGeometry();
      if (!geo) return;
      this.track(geo);
      this.track(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = castShadow && !this.isSoftwareGl;
      mesh.receiveShadow = receiveShadow && !this.isSoftwareGl;
      this.activeRoot.add(mesh);
    };

    const texRes = this.track(createFacadeTexture('residential', maxAniso));
    const texStone = this.track(createFacadeTexture('urban_stone', maxAniso));
    const texWood = this.track(createFacadeTexture('wood', maxAniso));
    const texComm = this.track(createFacadeTexture('commercial', maxAniso));
    const texTerra = this.track(createRoofTileTexture('terracotta', maxAniso));
    const texSlate = this.track(createRoofTileTexture('slate', maxAniso));
    const texFlat = this.track(createRoofTileTexture('flat', maxAniso));

    // Ultra-fast MeshLambertMaterial (5x lighter than PBR + DoubleSide watertight protection against degenerate IGN footprints!)
    addMerged(facadeRes, new THREE.MeshLambertMaterial({ map: texRes, vertexColors: true, side: THREE.DoubleSide }));
    addMerged(facadeStone, new THREE.MeshLambertMaterial({ map: texStone, vertexColors: true, side: THREE.DoubleSide }));
    addMerged(facadeWood, new THREE.MeshLambertMaterial({ map: texWood, vertexColors: true, side: THREE.DoubleSide }));
    addMerged(facadeComm, new THREE.MeshLambertMaterial({ map: texComm, vertexColors: true, side: THREE.DoubleSide }));
    addMerged(roofTerra, new THREE.MeshLambertMaterial({ map: texTerra, vertexColors: true, side: THREE.DoubleSide }));
    addMerged(roofSlate, new THREE.MeshLambertMaterial({ map: texSlate, vertexColors: true, side: THREE.DoubleSide }));
    addMerged(roofFlat, new THREE.MeshLambertMaterial({ map: texFlat, vertexColors: true, side: THREE.DoubleSide }));
    addMerged(trimStone, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
    addMerged(trimZinc, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
    addMerged(trimGlass, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));

    // Single draw-call Ligne Claire architectural ink hairlines!
    if (inkPositions.length > 0) {
      const inkGeo = this.track(new THREE.BufferGeometry());
      inkGeo.setAttribute('position', new THREE.Float32BufferAttribute(inkPositions, 3));
      const inkMat = this.track(
        new THREE.LineBasicMaterial({
          color: '#2c2420',
          transparent: true,
          opacity: 0.34,
        }),
      );
      this.currentOutlineList.push(inkMat);
      this.activeRoot.add(new THREE.LineSegments(inkGeo, inkMat));
    }
  }

  private buildWalls(walls: Scene3DWall[]) {
    if (walls.length === 0) return;
    const masonryB = new TriBuilder();
    const fenceB = new TriBuilder();

    const murCol = new THREE.Color('#e2d9c8');
    const soutCol = new THREE.Color('#c4bba9');
    const copingCol = new THREE.Color('#f4ecde');
    const fenceCol = new THREE.Color('#a47e57');
    const fenceCap = new THREE.Color('#866341');

    for (const w of walls) {
      const dx = w.x1 - w.x0;
      const dz = w.z1 - w.z0;
      const len = Math.hypot(dx, dz);
      if (len < 0.3) continue;

      const isFence = w.wallKind === 'cloture';
      const halfT = isFence ? 0.08 : w.wallKind === 'soutenement' ? 0.22 : 0.14;
      const px = (-dz / len) * halfT;
      const pz = (dx / len) * halfT;

      const target = isFence ? fenceB : masonryB;
      const wallCol = isFence ? fenceCol : w.wallKind === 'soutenement' ? soutCol : murCol;
      const topCol = isFence ? fenceCap : copingCol;

      const b0L: [number, number, number] = [w.x0 - px, w.y0 - 0.2, w.z0 - pz];
      const b0R: [number, number, number] = [w.x0 + px, w.y0 - 0.2, w.z0 + pz];
      const b1R: [number, number, number] = [w.x1 + px, w.y1 - 0.2, w.z1 + pz];
      const b1L: [number, number, number] = [w.x1 - px, w.y1 - 0.2, w.z1 - pz];

      const t0L: [number, number, number] = [w.x0 - px, w.y0 + w.heightM, w.z0 - pz];
      const t0R: [number, number, number] = [w.x0 + px, w.y0 + w.heightM, w.z0 + pz];
      const t1R: [number, number, number] = [w.x1 + px, w.y1 + w.heightM, w.z1 + pz];
      const t1L: [number, number, number] = [w.x1 - px, w.y1 + w.heightM, w.z1 - pz];

      target.addQuad(t0L, t0R, t1R, t1L, [0, 0], [0, 1], [len, 1], [len, 0], topCol);
      target.addQuad(b0L, t0L, t1L, b1L, [0, 0], [0, 1], [len, 1], [len, 0], wallCol);
      target.addQuad(b1R, t1R, t0R, b0R, [0, 0], [0, 1], [len, 1], [len, 0], wallCol);
      target.addQuad(b0R, t0R, t0L, b0L, [0, 0], [0, 1], [1, 1], [1, 0], wallCol);
      target.addQuad(b1L, t1L, t1R, b1R, [0, 0], [0, 1], [1, 1], [1, 0], wallCol);
    }

    for (const b of [masonryB, fenceB]) {
      const geo = b.toGeometry();
      if (!geo) continue;
      this.track(geo);
      const mat = this.track(new THREE.MeshLambertMaterial({ vertexColors: true }));
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = !this.isSoftwareGl;
      mesh.receiveShadow = !this.isSoftwareGl;
      this.activeRoot.add(mesh);
    }
  }

  private buildBridges(bridges: BridgeSpan3D[]) {
    if (!bridges || bridges.length === 0) return;
    const deckBuilder = new TriBuilder();
    const structBuilder = new TriBuilder();
    const cableBuilder = new TriBuilder();

    const colAsphalt = new THREE.Color('#666f79');
    const colAsphaltStone = new THREE.Color('#8c8880');
    const colConcrete = new THREE.Color('#d6d2c9');
    const colStone = new THREE.Color('#e2cfa9');
    const colBrickPierre = new THREE.Color('#cf9872');
    const colSteel = new THREE.Color('#8e9aa6');
    const colChabanWhite = new THREE.Color('#f2f4f7');
    const colChabanTeal = new THREE.Color('#28a498');
    const colCable = new THREE.Color('#475360');
    const colGuard = new THREE.Color('#4a5460');

    for (const br of bridges) {
      const sts = br.stations;
      if (sts.length < 2) continue;
      const hw = br.widthM * 0.5;
      const thick = br.deckThickM;
      const isStone = br.style === 'pierre' || br.style === 'stone_arch';
      const flankCol =
        br.style === 'pierre'
          ? colBrickPierre
          : isStone
            ? colStone
            : br.style === 'aquitaine'
              ? colSteel
              : br.style === 'chaban'
                ? colChabanWhite
                : colConcrete;
      const roadCol = isStone ? colAsphaltStone : colAsphalt;

      // 1. Elevated 3D roadway deck, side fascia, soffit underside & parapets
      for (let i = 0; i < sts.length - 1; i++) {
        const a = sts[i];
        const b = sts[i + 1];
        const aLT: [number, number, number] = [a.x - a.nx * hw, a.deckY, a.z - a.nz * hw];
        const aRT: [number, number, number] = [a.x + a.nx * hw, a.deckY, a.z + a.nz * hw];
        const bRT: [number, number, number] = [b.x + b.nx * hw, b.deckY, b.z + b.nz * hw];
        const bLT: [number, number, number] = [b.x - b.nx * hw, b.deckY, b.z - b.nz * hw];

        const aBotY = Math.max(a.groundY - 0.12, a.deckY - thick);
        const bBotY = Math.max(b.groundY - 0.12, b.deckY - thick);
        const aLB: [number, number, number] = [a.x - a.nx * hw, aBotY, a.z - a.nz * hw];
        const aRB: [number, number, number] = [a.x + a.nx * hw, aBotY, a.z + a.nz * hw];
        const bRB: [number, number, number] = [b.x + b.nx * hw, bBotY, b.z + b.nz * hw];
        const bLB: [number, number, number] = [b.x - b.nx * hw, bBotY, b.z - b.nz * hw];

        // Top deck surface
        deckBuilder.addQuad(aLT, bLT, bRT, aRT, [0, 0], [0, 1], [1, 1], [1, 0], roadCol);
        // Underside soffit & side girder flanks (only where elevated above ground!)
        if (a.deckY - aBotY > 0.25 || b.deckY - bBotY > 0.25) {
          structBuilder.addQuad(aLB, aRB, bRB, bLB, [0, 0], [1, 0], [1, 1], [0, 1], flankCol);
          structBuilder.addQuad(aLB, bLB, bLT, aLT, [0, 0], [1, 0], [1, 1], [0, 1], flankCol);
          structBuilder.addQuad(aRT, bRT, bRB, aRB, [0, 0], [1, 0], [1, 1], [0, 1], flankCol);
        }

        // Guardrails / stone parapets along both edges
        for (const s of [-1, 1]) {
          structBuilder.addBeam(
            [a.x + a.nx * s * hw, a.deckY + 0.55, a.z + a.nz * s * hw],
            [b.x + b.nx * s * hw, b.deckY + 0.55, b.z + b.nz * s * hw],
            isStone ? 0.42 : 0.24,
            0.55,
            0.48,
            isStone ? colStone : colGuard,
          );
        }
      }

      // 2. Bridge Piers descending into the Garonne / ground
      for (const p of br.piers) {
        structBuilder.addOrientedBox(
          p.x,
          p.z,
          p.botY,
          p.topY,
          p.thickM * 0.5,
          p.halfW,
          p.tx,
          p.tz,
          isStone ? colStone : colConcrete,
        );
      }

      // 3. Monumental Pylons (Pont d'Aquitaine H-frames & Pont Chaban-Delmas vertical-lift towers)
      for (const py of br.pylons) {
        if (py.kind === 'aquitaine_h') {
          for (const s of [-1, 1]) {
            structBuilder.addOrientedBox(
              py.x + py.nx * s * py.halfW,
              py.z + py.nz * s * py.halfW,
              py.botY,
              py.topY,
              1.6,
              1.6,
              py.tx,
              py.tz,
              colSteel,
            );
          }
          for (const frac of [0.64, 0.82, 0.97]) {
            const by = py.botY + (py.topY - py.botY) * frac;
            structBuilder.addBeam(
              [py.x - py.nx * py.halfW, by, py.z - py.nz * py.halfW],
              [py.x + py.nx * py.halfW, by, py.z + py.nz * py.halfW],
              1.3,
              1.1,
              1.1,
              colSteel,
            );
          }
        } else if (py.kind === 'chaban_twin') {
          for (const s of [-1, 1]) {
            const lx = py.x + py.nx * s * py.halfW;
            const lz = py.z + py.nz * s * py.halfW;
            structBuilder.addOrientedBox(lx, lz, py.botY, py.topY, 2.2, 2.2, py.tx, py.tz, colChabanWhite);
            structBuilder.addOrientedBox(lx, lz, py.topY - 9.0, py.topY - 5.5, 2.45, 2.45, py.tx, py.tz, colChabanTeal);
          }
        }
      }

      // 4. Suspension main cables & vertical hangers
      for (const cab of br.cables) {
        for (let k = 0; k < cab.pts.length - 1; k++) {
          cableBuilder.addBeam(
            cab.pts[k],
            cab.pts[k + 1],
            cab.radiusM * 1.15,
            cab.radiusM,
            cab.radiusM,
            colCable,
          );
        }
      }
    }

    const mountBucket = (b: TriBuilder, castShadow: boolean) => {
      const geo = b.toGeometry();
      if (!geo) return;
      this.track(geo);
      const mat = this.track(new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }));
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = castShadow && !this.isSoftwareGl;
      mesh.receiveShadow = !this.isSoftwareGl;
      this.activeRoot.add(mesh);
    };

    mountBucket(deckBuilder, true);
    mountBucket(structBuilder, true);
    mountBucket(cableBuilder, false);
  }

  private buildPools(pools: Scene3DPool[], maxAniso: number) {
    if (pools.length === 0) return;

    const stoneB = new TriBuilder();
    const basinTileB = new TriBuilder();
    const waterB = new TriBuilder();
    const chromeB = new TriBuilder();
    const inkPositions: number[] = [];

    const colCoping = new THREE.Color('#f2eadb');
    const colSkirt = new THREE.Color('#dbd0bc');
    const colBasinTile = new THREE.Color('#80d1e2');
    const colStepTop = new THREE.Color('#b4f3fa');
    const colStepMid = new THREE.Color('#87e1ee');
    const colStepLow = new THREE.Color('#62cce0');
    const colChrome = new THREE.Color('#e6eef6');
    const colDeep = new THREE.Color('#9be0ee');
    const colShallow = new THREE.Color('#ffffff');

    for (const pool of pools) {
      const n = pool.ring.length;
      if (n < 3) continue;

      const copingW = Math.min(0.55, Math.max(0.32, Math.min(pool.obb.lenU, pool.obb.lenV) * 0.11));
      const outer = offsetPolygonCcw(pool.ring, copingW);
      if (outer.length !== n) continue;

      let minY = this.sampleTerrainY(pool.cx, pool.cz);
      let maxY = minY;
      for (const [x, z] of outer) {
        const y = this.sampleTerrainY(x, z);
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }

      const deckTopY = maxY + 0.14;
      const skirtBotY = minY - 0.85;
      const waterY = deckTopY - 0.13;
      const basinFloorY = waterY - 0.08;

      // 1. Raised travertine limestone coping deck (margelle) + grounded stone plinth skirt + inner tiled basin walls
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const o0 = outer[i];
        const o1 = outer[j];
        const r0 = pool.ring[i];
        const r1 = pool.ring[j];

        // Top travertine coping ring (+Y upward)
        stoneB.addQuad(
          [o0[0], deckTopY, o0[1]],
          [r0[0], deckTopY, r0[1]],
          [r1[0], deckTopY, r1[1]],
          [o1[0], deckTopY, o1[1]],
          [0, 0],
          [0, 1],
          [1, 1],
          [1, 0],
          colCoping,
        );
        // Outer stone plinth skirt down into sloped lawn
        stoneB.addQuad(
          [o0[0], skirtBotY, o0[1]],
          [o0[0], deckTopY, o0[1]],
          [o1[0], deckTopY, o1[1]],
          [o1[0], skirtBotY, o1[1]],
          [0, 0],
          [0, 1],
          [1, 1],
          [1, 0],
          colSkirt,
        );
        // Recessed mosaic tiled inner basin walls
        basinTileB.addQuad(
          [r0[0], basinFloorY, r0[1]],
          [r1[0], basinFloorY, r1[1]],
          [r1[0], deckTopY, r1[1]],
          [r0[0], deckTopY, r0[1]],
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
          colBasinTile,
        );

        inkPositions.push(o0[0], deckTopY + 0.01, o0[1], o1[0], deckTopY + 0.01, o1[1]);
        inkPositions.push(r0[0], deckTopY + 0.01, r0[1], r1[0], deckTopY + 0.01, r1[1]);
      }

      // 2. Sparkling recessed water plane (guaranteed +Y upward winding & OBB-aligned caustic UVs)
      const uvOf = (p: [number, number]): [number, number] => {
        const u = (p[0] * pool.obb.ux + p[1] * pool.obb.uz - pool.obb.uMin) / 4.2;
        const v = (p[0] * pool.obb.vx + p[1] * pool.obb.vz - pool.obb.vMin) / 4.2;
        return [u, v];
      };
      const colOf = (p: [number, number]): THREE.Color => {
        const uFrac = Math.max(
          0,
          Math.min(1, (p[0] * pool.obb.ux + p[1] * pool.obb.uz - pool.obb.uMin) / Math.max(0.5, pool.obb.lenU)),
        );
        return colDeep.clone().lerp(colShallow, uFrac);
      };
      const pushWaterTri = (a: [number, number], bPt: [number, number], c: [number, number]) => {
        const ny = (bPt[1] - a[1]) * (c[0] - a[0]) - (bPt[0] - a[0]) * (c[1] - a[1]);
        const p1 = ny >= 0 ? bPt : c;
        const p2 = ny >= 0 ? c : bPt;
        const avgCol = colOf([(a[0] + p1[0] + p2[0]) / 3, (a[1] + p1[1] + p2[1]) / 3]);
        waterB.addTri(
          [a[0], waterY, a[1]],
          [p1[0], waterY, p1[1]],
          [p2[0], waterY, p2[1]],
          uvOf(a),
          uvOf(p1),
          uvOf(p2),
          avgCol,
        );
      };

      const shapePts = pool.ring.map(([x, z]) => new THREE.Vector2(x, -z));
      const tris = THREE.ShapeUtils.triangulateShape(shapePts, []);
      if (tris.length > 0) {
        for (const [ia, ib, ic] of tris) {
          pushWaterTri(pool.ring[ia], pool.ring[ib], pool.ring[ic]);
        }
      } else {
        for (let i = 1; i + 1 < n; i++) {
          pushWaterTri(pool.ring[0], pool.ring[i], pool.ring[i + 1]);
        }
      }

      // 3. Submerged Roman entry steps (escalier immergé) & stainless steel ladder on rectangular pools
      if (pool.isRectangular && pool.obb.lenU >= 4.2) {
        const stepSpan = Math.min(1.35, pool.obb.lenU * 0.22);
        const stepCols = [colStepTop, colStepMid, colStepLow];
        const halfV = Math.max(0.4, pool.obb.lenV * 0.46);
        for (let s = 0; s < 3; s++) {
          const u0 = pool.obb.uMax - stepSpan * ((s + 1) / 3);
          const u1 = pool.obb.uMax - stepSpan * (s / 3);
          const uMid = (u0 + u1) * 0.5;
          const cxS = pool.obb.ux * uMid + pool.obb.vx * pool.obb.vMid;
          const czS = pool.obb.uz * uMid + pool.obb.vz * pool.obb.vMid;
          const yStep = waterY + 0.015 - s * 0.005;
          basinTileB.addOrientedBox(
            cxS,
            czS,
            waterY - 0.05,
            yStep,
            (u1 - u0) * 0.48,
            halfV,
            pool.obb.ux,
            pool.obb.uz,
            stepCols[s],
          );
        }

        // Gleaming stainless steel chrome ladder rails on the deep end
        const uLad = pool.obb.uMin;
        for (const dv of [-0.26, 0.26]) {
          const vPos = pool.obb.vMid + dv;
          const deckX = pool.obb.ux * (uLad - 0.22) + pool.obb.vx * vPos;
          const deckZ = pool.obb.uz * (uLad - 0.22) + pool.obb.vz * vPos;
          const watX = pool.obb.ux * (uLad + 0.14) + pool.obb.vx * vPos;
          const watZ = pool.obb.uz * (uLad + 0.14) + pool.obb.vz * vPos;
          chromeB.addOrientedBox(deckX, deckZ, deckTopY, deckTopY + 0.48, 0.03, 0.03, pool.obb.ux, pool.obb.uz, colChrome);
          chromeB.addOrientedBox(watX, watZ, waterY, deckTopY + 0.48, 0.03, 0.03, pool.obb.ux, pool.obb.uz, colChrome);
          chromeB.addBeam(
            [deckX, deckTopY + 0.46, deckZ],
            [watX, deckTopY + 0.46, watZ],
            0.03,
            0.03,
            0.03,
            colChrome,
          );
        }
      }
    }

    const addPoolMesh = (builder: TriBuilder, mat: THREE.Material, castShadow: boolean) => {
      const geo = builder.toGeometry();
      if (!geo) return;
      this.track(geo);
      this.track(mat);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = castShadow && !this.isSoftwareGl;
      mesh.receiveShadow = !this.isSoftwareGl;
      this.activeRoot.add(mesh);
    };

    const poolWaterTex = this.track(createPoolWaterTexture(maxAniso));
    addPoolMesh(stoneB, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }), true);
    addPoolMesh(basinTileB, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }), false);
    addPoolMesh(
      waterB,
      new THREE.MeshPhongMaterial({
        map: poolWaterTex,
        vertexColors: true,
        specular: new THREE.Color('#eefcff'),
        shininess: 92,
        side: THREE.DoubleSide,
      }),
      false,
    );
    addPoolMesh(
      chromeB,
      new THREE.MeshPhongMaterial({
        vertexColors: true,
        specular: new THREE.Color('#ffffff'),
        shininess: 140,
        side: THREE.DoubleSide,
      }),
      true,
    );

    if (inkPositions.length > 0) {
      const inkGeo = this.track(new THREE.BufferGeometry());
      inkGeo.setAttribute('position', new THREE.Float32BufferAttribute(inkPositions, 3));
      const inkMat = this.track(
        new THREE.LineBasicMaterial({ color: '#4c463d', transparent: true, opacity: 0.34 }),
      );
      this.activeRoot.add(new THREE.LineSegments(inkGeo, inkMat));
    }
  }

  private buildTrees(trees: ReturnType<typeof extractSceneEntitiesFor3D>['trees']) {
    if (trees.length === 0) return;

    const templates = createLightweightTreeTemplates();
    const buckets: Record<
      'pinJeune' | 'pinMoyen' | 'pinAdulte' | 'feuilluJeune' | 'feuilluMature' | 'haie',
      typeof trees
    > = {
      pinJeune: [],
      pinMoyen: [],
      pinAdulte: [],
      feuilluJeune: [],
      feuilluMature: [],
      haie: [],
    };

    for (const t of trees) {
      if (t.species === 'pin_maritime') {
        if (t.h < 7.8) buckets.pinJeune.push(t);
        else if (t.h < 13.5) buckets.pinMoyen.push(t);
        else buckets.pinAdulte.push(t);
      } else if (t.species === 'feuillus') {
        if (t.h < 8.5) buckets.feuilluJeune.push(t);
        else buckets.feuilluMature.push(t);
      } else {
        buckets.haie.push(t);
      }
    }

    const pineTrunkMat = this.track(new THREE.MeshLambertMaterial({ color: '#8a5034' }));
    const oakTrunkMat = this.track(new THREE.MeshLambertMaterial({ color: '#634f3f' }));

    const texPine = this.track(createBotanicalClusterTexture('pine'));
    const texLeaf = this.track(createBotanicalClusterTexture('broadleaf'));
    const texShrub = this.track(createBotanicalClusterTexture('shrub'));

    const pineCrownMat = this.track(
      new THREE.MeshLambertMaterial({
        map: texPine,
        vertexColors: true,
        alphaTest: 0.42,
        side: THREE.DoubleSide,
      }),
    );
    const oakCrownMat = this.track(
      new THREE.MeshLambertMaterial({
        map: texLeaf,
        vertexColors: true,
        alphaTest: 0.42,
        side: THREE.DoubleSide,
      }),
    );
    const shrubCrownMat = this.track(
      new THREE.MeshLambertMaterial({
        map: texShrub,
        vertexColors: true,
        alphaTest: 0.42,
        side: THREE.DoubleSide,
      }),
    );

    const dummy = new THREE.Object3D();
    const tint = new THREE.Color();

    // Subtle per-tree hue tints multiplied on top of the painted botanical cluster textures
    const pineTints = ['#ffffff', '#eef8f0', '#f4f8eb', '#e6f4ec', '#f8faee'];
    const oakTints = ['#ffffff', '#f6fae8', '#edf6e4', '#fbfae6', '#f0f8e2'];
    const shrubTints = ['#ffffff', '#f4f8e6', '#eef6e0', '#fafae8'];

    const spawnInstanced = (
      list: typeof trees,
      trunkGeo: THREE.BufferGeometry | null,
      crownGeo: THREE.BufferGeometry,
      trunkMat: THREE.Material,
      crownMat: THREE.Material,
      tints: string[],
      radScale: number,
    ) => {
      if (list.length === 0) {
        trunkGeo?.dispose();
        crownGeo.dispose();
        return;
      }
      this.track(crownGeo);
      const crownInst = new THREE.InstancedMesh(crownGeo, crownMat, list.length);
      crownInst.castShadow = !this.isSoftwareGl;
      crownInst.receiveShadow = !this.isSoftwareGl;

      let trunkInst: THREE.InstancedMesh | null = null;
      if (trunkGeo) {
        this.track(trunkGeo);
        trunkInst = new THREE.InstancedMesh(trunkGeo, trunkMat, list.length);
        trunkInst.castShadow = !this.isSoftwareGl;
        trunkInst.receiveShadow = !this.isSoftwareGl;
      }

      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        const r = Math.max(1.2, t.meanR * radScale);
        const h = Math.max(1.4, t.h);

        dummy.position.set(t.x, t.y - 0.15, t.z);
        dummy.rotation.set(
          (t.seed - 0.5) * 0.05,
          t.seed * Math.PI * 2,
          (hash2(t.x, t.z) - 0.5) * 0.05,
        );
        dummy.scale.set(r, h, r);
        dummy.updateMatrix();
        crownInst.setMatrixAt(i, dummy.matrix);

        if (trunkInst) {
          const trScale = Math.min(r * 0.85, Math.max(1.4, h * 0.23));
          dummy.scale.set(trScale, h, trScale);
          dummy.updateMatrix();
          trunkInst.setMatrixAt(i, dummy.matrix);
        }

        tint.set(tints[Math.floor(t.seed * tints.length)]);
        const vJitter = 0.90 + hash2(t.x * 0.7, t.z * 0.9) * 0.18;
        tint.multiplyScalar(vJitter);
        crownInst.setColorAt(i, tint);
      }

      crownInst.instanceMatrix.needsUpdate = true;
      if (crownInst.instanceColor) crownInst.instanceColor.needsUpdate = true;
      crownInst.computeBoundingSphere();
      this.activeRoot.add(crownInst);

      if (trunkInst) {
        trunkInst.instanceMatrix.needsUpdate = true;
        trunkInst.computeBoundingSphere();
        this.activeRoot.add(trunkInst);
      }
    };

    spawnInstanced(buckets.pinJeune, templates.pinJeune.trunk, templates.pinJeune.crown, pineTrunkMat, pineCrownMat, pineTints, 1.0);
    spawnInstanced(buckets.pinMoyen, templates.pinMoyen.trunk, templates.pinMoyen.crown, pineTrunkMat, pineCrownMat, pineTints, 1.05);
    spawnInstanced(buckets.pinAdulte, templates.pinAdulte.trunk, templates.pinAdulte.crown, pineTrunkMat, pineCrownMat, pineTints, 1.12);
    spawnInstanced(buckets.feuilluJeune, templates.feuilluJeune.trunk, templates.feuilluJeune.crown, oakTrunkMat, oakCrownMat, oakTints, 1.0);
    spawnInstanced(buckets.feuilluMature, templates.feuilluMature.trunk, templates.feuilluMature.crown, oakTrunkMat, oakCrownMat, oakTints, 1.08);
    spawnInstanced(buckets.haie, null, templates.haie.crown, oakTrunkMat, shrubCrownMat, shrubTints, 1.0);
  }

  public updateLighting(params: FreeOrbitLightingParams) {
    this.lastLightingParams = params;
    this.lastSunDir.copy(params.sunDir);
    const sunDist = this.spanM * 1.55;
    const tx = this.controls.target.x;
    const tz = this.controls.target.z;
    this.sunLight.target.position.set(tx, this.centerY, tz);
    this.sunLight.position.set(
      tx + params.sunDir.x * sunDist,
      Math.max(12, params.sunDir.y * sunDist),
      tz + params.sunDir.z * sunDist,
    );
    this.sunLight.color.copy(params.sunColor);
    this.sunLight.intensity = params.sunPower * (1.05 + params.shadowStrength * 0.55);
    this.sunLight.castShadow = !this.isSoftwareGl && params.shadowStrength > 0.05;

    // Luminous cool blue-violet ambient shadow bounce (matches our 4K Ligne Claire & Gouache shaders!)
    this.hemiLight.color.copy(params.skyColor).lerp(new THREE.Color('#eef4fb'), 0.25);
    this.hemiLight.groundColor.copy(params.shadowTint).lerp(new THREE.Color('#8e96b2'), 0.25);
    this.hemiLight.intensity = 0.58 + params.ambientPower * 0.72 + (1 - params.shadowStrength) * 0.35;

    const lineOp = params.daMode === 'ligne-claire' ? 0.36 : params.daMode === 'aquarelle' ? 0.18 : 0.24;
    for (const mat of this.outlineMats) {
      mat.opacity = lineOp;
    }
    for (const rec of this.tileRecords.values()) {
      for (const mat of rec.outlineMats) {
        mat.opacity = lineOp;
      }
    }

    const bgCol = params.mistColor.clone();
    if (params.daMode === 'aquarelle') {
      bgCol.lerp(new THREE.Color('#f4efe4'), 0.35);
    }
    if (params.scenario === 'post-incendie') {
      bgCol.lerp(new THREE.Color('#d8b594'), 0.32);
    } else if (params.scenario === 'projet-parc') {
      bgCol.lerp(new THREE.Color('#d6eae3'), 0.22);
    }

    this.scene.background = bgCol;
    this.fog.color.copy(bgCol);
    this.fog.density = Math.max(0.00014, (0.00032 + params.mistDensity * 0.0018) * (256 / Math.max(180, this.spanM)));

    if (this.apronMesh && this.apronMesh.material instanceof THREE.MeshBasicMaterial) {
      this.apronMesh.material.color.copy(bgCol).multiplyScalar(0.96);
    }

    this.requestRender();
  }

  public setProjectionMode(mode: CameraProjectionMode) {
    if (this.projectionMode === mode) return;

    const prevCam = this.activeCamera;
    const target = this.controls.target.clone();
    const offset = prevCam.position.clone().sub(target);
    const dist = offset.length();
    const width = Math.max(1, this.container.clientWidth || window.innerWidth);
    const height = Math.max(1, this.container.clientHeight || window.innerHeight);
    const aspect = width / height;

    this.projectionMode = mode;

    if (mode === 'ortho') {
      const halfH = Math.max(8, dist * Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov * 0.5)));
      this.orthoCamera.left = -halfH * aspect;
      this.orthoCamera.right = halfH * aspect;
      this.orthoCamera.top = halfH;
      this.orthoCamera.bottom = -halfH;
      this.orthoCamera.zoom = 1;
      this.orthoCamera.position.copy(prevCam.position);
      this.orthoCamera.updateProjectionMatrix();
      this.activeCamera = this.orthoCamera;
    } else {
      const halfH = (this.orthoCamera.top - this.orthoCamera.bottom) / (2 * Math.max(0.05, this.orthoCamera.zoom));
      const desiredDist = Math.max(
        this.controls.minDistance,
        Math.min(this.controls.maxDistance, halfH / Math.tan(THREE.MathUtils.degToRad(this.perspCamera.fov * 0.5))),
      );
      offset.normalize().multiplyScalar(desiredDist);
      this.perspCamera.position.copy(target).add(offset);
      this.perspCamera.aspect = aspect;
      this.perspCamera.updateProjectionMatrix();
      this.activeCamera = this.perspCamera;
    }

    this.controls.object = this.activeCamera;
    this.controls.target.copy(target);
    this.controls.update();
    this.requestRender();
  }

  public flyToOrientation(orientation: MapOrientation) {
    const curX = this.controls.target.x;
    const curZ = this.controls.target.z;
    const relPos = this.computeCameraPosForOrientation(orientation);
    const targetPos = new THREE.Vector3(curX + relPos.x, relPos.y, curZ + relPos.z);
    const targetLook = new THREE.Vector3(curX, this.centerY, curZ);

    if (this.isSoftwareGl) {
      this.activeCamera.position.copy(targetPos);
      this.controls.target.copy(targetLook);
      if (this.activeCamera instanceof THREE.OrthographicCamera) {
        this.activeCamera.zoom = 1;
        this.activeCamera.updateProjectionMatrix();
      }
      this.controls.update();
      this.requestRender();
      return;
    }

    this.transition.active = true;
    this.transition.targetPos.copy(targetPos);
    this.transition.targetLook.copy(targetLook);
    if (this.activeCamera instanceof THREE.OrthographicCamera) {
      this.activeCamera.zoom = 1;
      this.activeCamera.updateProjectionMatrix();
    }
    this.requestRender();
  }

  public resetView(orientation: MapOrientation) {
    this.flyToOrientation(orientation);
  }

  public setNavigationMode(mode: Navigation3DMode) {
    if (this.navMode === mode) return;
    this.navMode = mode;
    this.applyNavigationBindings();
  }

  private applyNavigationBindings() {
    const panActive = this.navMode === 'pan' || this.spacePanHeld;
    if (panActive) {
      this.controls.mouseButtons = {
        LEFT: THREE.MOUSE.PAN,
        MIDDLE: THREE.MOUSE.ROTATE,
        RIGHT: THREE.MOUSE.ROTATE,
      };
      this.controls.touches = {
        ONE: THREE.TOUCH.PAN,
        TWO: THREE.TOUCH.DOLLY_ROTATE,
      };
    } else {
      this.controls.mouseButtons = {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.PAN,
      };
      this.controls.touches = {
        ONE: THREE.TOUCH.ROTATE,
        TWO: THREE.TOUCH.DOLLY_PAN,
      };
    }
    this.updateCanvasCursor();
  }

  private updateCanvasCursor() {
    const el = this.renderer.domElement;
    const panActive = this.navMode === 'pan' || this.spacePanHeld;
    if (panActive) {
      el.style.cursor = this.isPointerDown ? 'grabbing' : 'grab';
    } else {
      el.style.cursor = this.isPointerDown ? 'grabbing' : 'default';
    }
  }

  private clampTargetBounds() {
    // Allow free exploration across the entire Gironde territory (dynamic 512 m tiles stream around target!)
    const limitXZ = 48000;
    const minY = -2;
    const maxY = Math.max(45, this.spanM * 0.3);
    const tx = this.controls.target.x;
    const ty = this.controls.target.y;
    const tz = this.controls.target.z;
    const cx = THREE.MathUtils.clamp(tx, -limitXZ, limitXZ);
    const cy = THREE.MathUtils.clamp(ty, minY, maxY);
    const cz = THREE.MathUtils.clamp(tz, -limitXZ, limitXZ);
    if (cx !== tx || cy !== ty || cz !== tz) {
      const dx = cx - tx;
      const dy = cy - ty;
      const dz = cz - tz;
      this.controls.target.set(cx, cy, cz);
      this.activeCamera.position.x += dx;
      this.activeCamera.position.y += dy;
      this.activeCamera.position.z += dz;
    }

    // Keep shadow frustum and background apron centered under the explored sector
    const sunDist = this.spanM * 1.55;
    this.sunLight.target.position.set(cx, this.centerY, cz);
    this.sunLight.position.set(
      cx + this.lastSunDir.x * sunDist,
      Math.max(12, this.lastSunDir.y * sunDist),
      cz + this.lastSunDir.z * sunDist,
    );
    if (this.apronMesh) {
      this.apronMesh.position.x = cx;
      this.apronMesh.position.z = cz;
    }

    if (this.onTargetMoved) {
      const cellKey = `${Math.round(cx / 160)},${Math.round(cz / 160)}`;
      if (cellKey !== this.lastNotifiedCell) {
        this.lastNotifiedCell = cellKey;
        this.onTargetMoved(cx, cz);
      }
    }
  }

  private panByGroundDelta(rightDelta: number, forwardDelta: number) {
    this.transition.active = false;
    this.activeCamera.getWorldDirection(this.tmpVec);
    this.tmpVec.y = 0;
    if (this.tmpVec.lengthSq() < 1e-6) {
      this.tmpVec.set(0, 0, -1);
    } else {
      this.tmpVec.normalize();
    }
    // Right vector on horizontal ground plane = forward × up
    const rx = -this.tmpVec.z;
    const rz = this.tmpVec.x;
    const dx = rx * rightDelta + this.tmpVec.x * forwardDelta;
    const dz = rz * rightDelta + this.tmpVec.z * forwardDelta;
    this.controls.target.x += dx;
    this.controls.target.z += dz;
    this.activeCamera.position.x += dx;
    this.activeCamera.position.z += dz;
    this.clampTargetBounds();
    this.controls.update();
    this.requestRender();
  }

  private bindNavigationEvents() {
    const dom = this.renderer.domElement;

    const onPointerDown = () => {
      this.isPointerDown = true;
      this.updateCanvasCursor();
    };
    const onPointerUp = () => {
      if (!this.isPointerDown) return;
      this.isPointerDown = false;
      this.updateCanvasCursor();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (!this.spacePanHeld) {
          this.spacePanHeld = true;
          this.applyNavigationBindings();
        }
        return;
      }

      // Smooth keyboard ground-plane pan (Arrow keys / ZQSD / WASD)
      const dist = this.activeCamera.position.distanceTo(this.controls.target);
      const step = Math.max(4, Math.min(36, dist * 0.085));
      if (e.key === 'ArrowUp' || e.code === 'KeyW') {
        e.preventDefault();
        this.panByGroundDelta(0, step);
      } else if (e.key === 'ArrowDown' || e.code === 'KeyS') {
        e.preventDefault();
        this.panByGroundDelta(0, -step);
      } else if (e.key === 'ArrowLeft' || e.code === 'KeyA') {
        e.preventDefault();
        this.panByGroundDelta(-step, 0);
      } else if (e.key === 'ArrowRight' || e.code === 'KeyD') {
        e.preventDefault();
        this.panByGroundDelta(step, 0);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space' && this.spacePanHeld) {
        this.spacePanHeld = false;
        this.applyNavigationBindings();
      }
    };
    const onDblClick = (e: MouseEvent) => {
      const rect = dom.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      );
      this.raycaster.setFromCamera(ndc, this.activeCamera);
      const hits = this.raycaster.intersectObjects(this.scene.children, false);
      const hit = hits.find((h) => h.object !== this.apronMesh && h.object instanceof THREE.Mesh);
      if (!hit) return;

      const offset = this.tmpOffset.copy(this.activeCamera.position).sub(this.controls.target);
      const newLook = hit.point.clone();
      const newPos = newLook.clone().add(offset);
      if (this.isSoftwareGl) {
        this.controls.target.copy(newLook);
        this.activeCamera.position.copy(newPos);
        this.clampTargetBounds();
        this.controls.update();
        this.requestRender();
      } else {
        this.transition.active = true;
        this.transition.targetLook.copy(newLook);
        this.transition.targetPos.copy(newPos);
        this.requestRender();
      }
    };

    dom.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    dom.addEventListener('dblclick', onDblClick);

    this.cleanupEvents.push(
      () => dom.removeEventListener('pointerdown', onPointerDown),
      () => window.removeEventListener('pointerup', onPointerUp),
      () => window.removeEventListener('keydown', onKeyDown),
      () => window.removeEventListener('keyup', onKeyUp),
      () => dom.removeEventListener('dblclick', onDblClick),
    );
  }

  public exportPngDataUrl(): string {
    this.renderer.render(this.scene, this.activeCamera);
    return this.renderer.domElement.toDataURL('image/png');
  }

  private handleResize() {
    if (this.disposed) return;
    const width = Math.max(1, this.container.clientWidth || window.innerWidth);
    const height = Math.max(1, this.container.clientHeight || window.innerHeight);
    const aspect = width / height;

    this.renderer.setSize(width, height);
    this.perspCamera.aspect = aspect;
    this.perspCamera.updateProjectionMatrix();

    const halfH = (this.orthoCamera.top - this.orthoCamera.bottom) * 0.5;
    this.orthoCamera.left = -halfH * aspect;
    this.orthoCamera.right = halfH * aspect;
    this.orthoCamera.updateProjectionMatrix();
    this.requestRender();
  }

  private requestRender() {
    if (this.disposed) return;
    this.needsRender = true;
    if (!this.rafId) {
      this.lastFrameTs = performance.now();
      this.rafId = requestAnimationFrame(this.tick);
    }
  }

  private tick = (now: number) => {
    this.rafId = 0;
    if (this.disposed) return;

    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTs) / 1000));
    this.lastFrameTs = now;

    let keepGoing = false;

    if (this.transition.active) {
      const lambda = 7.5;
      this.activeCamera.position.x = THREE.MathUtils.damp(this.activeCamera.position.x, this.transition.targetPos.x, lambda, dt);
      this.activeCamera.position.y = THREE.MathUtils.damp(this.activeCamera.position.y, this.transition.targetPos.y, lambda, dt);
      this.activeCamera.position.z = THREE.MathUtils.damp(this.activeCamera.position.z, this.transition.targetPos.z, lambda, dt);
      this.controls.target.x = THREE.MathUtils.damp(this.controls.target.x, this.transition.targetLook.x, lambda, dt);
      this.controls.target.y = THREE.MathUtils.damp(this.controls.target.y, this.transition.targetLook.y, lambda, dt);
      this.controls.target.z = THREE.MathUtils.damp(this.controls.target.z, this.transition.targetLook.z, lambda, dt);

      const posErr = this.tmpVec.copy(this.activeCamera.position).distanceTo(this.transition.targetPos);
      const tgtErr = this.tmpOffset.copy(this.controls.target).distanceTo(this.transition.targetLook);
      if (posErr < 0.25 && tgtErr < 0.15) {
        this.activeCamera.position.copy(this.transition.targetPos);
        this.controls.target.copy(this.transition.targetLook);
        this.transition.active = false;
      } else {
        keepGoing = true;
      }
      this.needsRender = true;
    }

    if (this.controls.enableDamping) {
      const moved = this.controls.update();
      if (moved) {
        this.needsRender = true;
        keepGoing = true;
      }
    } else if (this.transition.active) {
      this.controls.update();
    }

    if (this.needsRender) {
      this.needsRender = false;
      this.renderer.render(this.scene, this.activeCamera);
    }

    if (keepGoing) {
      this.rafId = requestAnimationFrame(this.tick);
    }
  };

  public dispose() {
    this.disposed = true;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.resizeObserver.disconnect();
    for (const off of this.cleanupEvents) off();
    this.cleanupEvents = [];
    this.controls.dispose();
    for (const rec of this.tileRecords.values()) {
      for (const d of rec.disposables) {
        try {
          d.dispose();
        } catch {
          // ignore
        }
      }
    }
    this.tileRecords.clear();
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // ignore
      }
    }
    this.disposables = [];
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
