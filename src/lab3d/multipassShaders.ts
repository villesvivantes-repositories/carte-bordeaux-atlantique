import * as THREE from 'three';

export type PainterlyDaMode = 'gouache' | 'ligne-claire' | 'aquarelle';
export type LabScenarioMode = 'actuel' | 'post-incendie' | 'projet-parc';

export const PAINTERLY_DA_INDEX: Record<PainterlyDaMode, number> = {
  gouache: 0,
  'ligne-claire': 1,
  aquarelle: 2,
};

export const LAB_SCENARIO_INDEX: Record<LabScenarioMode, number> = {
  actuel: 0,
  'post-incendie': 1,
  'projet-parc': 2,
};

export interface MultipassShaderUniforms {
  uAlbedoMap: { value: THREE.Texture };
  uNormalMap: { value: THREE.Texture };
  uHeightAoMap: { value: THREE.Texture };
  uTexelSize: { value: THREE.Vector2 };
  uAlbedoTexelSize: { value: THREE.Vector2 };
  uViewportAspect: { value: number };
  uPan: { value: THREE.Vector2 };
  uZoom: { value: number };
  uTileOffset: { value: THREE.Vector2 };
  /** Spatial scale multiplier relative to canonical 512 m tile (1.0 = 512 m HD, 8.0 = 4096 m regional macro-tile) */
  uTileScale: { value: number };
  uTransparentBg: { value: number };
  uIsPlan: { value: number };
  uTime: { value: number };
  /** 0.0 = basse mer .. 1.0 = pleine mer */
  uTideLevel: { value: number };
  /** Official SHOM water surface height in meters above Zero Hydrographique (e.g. 0.65 .. 4.45 m) */
  uTideHeightM: { value: number };
  uSunDir: { value: THREE.Vector3 };
  uSunDir2D: { value: THREE.Vector2 };
  uSunColor: { value: THREE.Color };
  uSkyColor: { value: THREE.Color };
  uShadowTint: { value: THREE.Color };
  uMistColor: { value: THREE.Color };
  uSunPower: { value: number };
  uAmbientPower: { value: number };
  uDaMode: { value: number };
  uScenarioMode: { value: number };
  uPainterlyStrength: { value: number };
  uOutlineStrength: { value: number };
  uMistDensity: { value: number };
  uShadowStrength: { value: number };
  /** 0.0 = IGN linear synth, 1.0 = Blender v1 sRGB-encoded data, 2.0 = Blender v2 RAW Linear + Cycles ray-traced sun shadow in height_ao.b */
  uPackVersion: { value: number };
  /** Physically exact normalized height gain per 1.0 UV unit along uSunDir2D: (sunDir.y / projLen) * (uvSpanM / maxSceneZ) */
  uHeightRaySlope: { value: number };
  /** Baked Cycles GPU sun direction in WebGL coords (+X=East, +Y=Up, +Z=South) */
  uBakedSunDir: { value: THREE.Vector3 };
  /** Official Copernicus EFFIS 2026 Gironde Lambert-93 burn-mask texture (R=exact perimeter, G=core depth) */
  uBurnMask: { value: THREE.Texture };
  uHasBurnMask: { value: number };
  /** Active camera orientation azimuth in radians (SE=45°, NE=135°, SO=-45°, NO=-135°, PLAN=0°) */
  uOrientAz: { value: number };
  /** 1.0 when uAlbedoMap is a pre-baked Miniworld 2K photographic maquette albedo (preserves pure colors + dynamic LiDAR shadows, disables cartoon ink/noise) */
  uIsMiniworld: { value: number };
  /** 1.0 when real uHeightAoMap/uNormalMap G-buffers are bound; 0.0 for zero-G-buffer fast Miniworld mode (analytical diamond clip) */
  uHasGbuffer: { value: number };
  /** Dual-resolution real public street-lighting lightmaps (R=amber lamps, G=architectural highlights/bridges, B=residential windows) */
  uNightLightMap: { value: THREE.Texture };
  uNightLightHdMap: { value: THREE.Texture };
  uHasNightLights: { value: number };
  /** 0.0 during full daylight -> smoothly ramps to 1.0 at dusk/night */
  uNightFactor: { value: number };
  /** 1.0 evening (18h-23h30) -> smoothly dims to 0.45 late night (00h30-05h00) */
  uLateNightDim: { value: number };
}

let dummyBlackTex: THREE.DataTexture | null = null;
function getDummyBlackTexture(): THREE.DataTexture {
  if (!dummyBlackTex) {
    dummyBlackTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);
    dummyBlackTex.needsUpdate = true;
  }
  return dummyBlackTex;
}

/**
 * 60 FPS Deferred Multi-Pass Painterly Shader (2 triangles on GPU).
 *
 * Features:
 * - Physical Linear-space lighting with exact 44.8 deg N solar astronomy & 5-ray solar-disc soft cast shadows
 * - Real-time SHOM/IGN Litto3D bathymetric tidal water level (uTideHeightM vs encoded seabed z_ZH):
 *   genuinely floods & uncovers mudflats (vasieres), eelgrass (zosteres), golden sandbanks, and DDTM 33 oyster parks!
 * - Physically to-scale aerial Bassin d'Arcachon water: Lambert-Beer bathymetric absorption, multi-directional
 *   micro-capillary wave normal perturbation, Schlick Fresnel sky reflection, pinpoint sun glint & shoreline foam meniscus.
 * - Zero-seam PLAN & ISO multi-tile compositing.
 */
export function createMultipassPainterlyMaterial(
  albedoTex: THREE.Texture,
  normalTex: THREE.Texture,
  heightAoTex: THREE.Texture,
  texSizePx: number,
): { material: THREE.ShaderMaterial; uniforms: MultipassShaderUniforms } {
  const uniforms: MultipassShaderUniforms = {
    uAlbedoMap: { value: albedoTex },
    uNormalMap: { value: normalTex },
    uHeightAoMap: { value: heightAoTex },
    uTexelSize: { value: new THREE.Vector2(1 / Math.max(1, texSizePx), 1 / Math.max(1, texSizePx)) },
    uAlbedoTexelSize: { value: new THREE.Vector2(1 / Math.max(1, texSizePx), 1 / Math.max(1, texSizePx)) },
    uViewportAspect: { value: 1.6 },
    uPan: { value: new THREE.Vector2(0, 0) },
    uZoom: { value: 1.0 },
    uTileOffset: { value: new THREE.Vector2(0, 0) },
    uTileScale: { value: 1.0 },
    uTransparentBg: { value: 0.0 },
    uIsPlan: { value: 0.0 },
    uTime: { value: 0.0 },
    uTideLevel: { value: 0.55 },
    uTideHeightM: { value: 2.35 },
    uSunDir: { value: new THREE.Vector3(0.6, 0.55, 0.55).normalize() },
    uSunDir2D: { value: new THREE.Vector2(0.7, 0.45).normalize() },
    uSunColor: { value: new THREE.Color('#fff5dc') },
    uSkyColor: { value: new THREE.Color('#b6dcf8') },
    uShadowTint: { value: new THREE.Color('#5a7ba8') },
    uMistColor: { value: new THREE.Color('#dbeaf2') },
    uSunPower: { value: 1.05 },
    uAmbientPower: { value: 0.48 },
    uDaMode: { value: 0 },
    uScenarioMode: { value: 0 },
    uPainterlyStrength: { value: 1.0 },
    uOutlineStrength: { value: 0.85 },
    uMistDensity: { value: 0.25 },
    uShadowStrength: { value: 0.76 },
    uPackVersion: { value: 0.0 },
    uHeightRaySlope: { value: 8.5 },
    uBakedSunDir: { value: new THREE.Vector3(-0.683, 0.705, 0.184).normalize() },
    uBurnMask: { value: getDummyBlackTexture() },
    uHasBurnMask: { value: 0.0 },
    uOrientAz: { value: (45 * Math.PI) / 180 },
    uIsMiniworld: { value: 0.0 },
    uHasGbuffer: { value: 1.0 },
    uNightLightMap: { value: getDummyBlackTexture() },
    uNightLightHdMap: { value: getDummyBlackTexture() },
    uHasNightLights: { value: 0.0 },
    uNightFactor: { value: 0.0 },
    uLateNightDim: { value: 1.0 },
  };

  const material = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    depthTest: false,
    depthWrite: false,
    vertexShader: /* glsl */ `
      uniform float uViewportAspect;
      uniform vec2 uPan;
      uniform float uZoom;
      uniform vec2 uTileOffset;
      uniform float uTileScale;
      uniform float uTransparentBg;
      varying vec2 vScreenUv;
      void main() {
        if (uTransparentBg > 0.5) {
          vec2 padUv = (uv - 0.5) * 1.01 + 0.5;
          vec2 worldUv = (padUv - 0.5) * max(0.01, uTileScale) + uTileOffset;
          vec2 centered = (worldUv - uPan) * max(0.004, uZoom);
          vec2 screenOffset = centered;
          if (uViewportAspect >= 1.0) {
            screenOffset.x /= uViewportAspect;
          } else {
            screenOffset.y *= max(0.2, uViewportAspect);
          }
          vScreenUv = screenOffset + 0.5;
          gl_Position = vec4(screenOffset * 2.0, 0.0, 1.0);
        } else {
          vScreenUv = uv;
          gl_Position = vec4(position.xy, 0.0, 1.0);
        }
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform sampler2D uAlbedoMap;
      uniform sampler2D uNormalMap;
      uniform sampler2D uHeightAoMap;
      uniform vec2 uTexelSize;
      uniform vec2 uAlbedoTexelSize;
      uniform float uViewportAspect;
      uniform vec2 uPan;
      uniform float uZoom;
      uniform vec2 uTileOffset;
      uniform float uTileScale;
      uniform float uTransparentBg;
      uniform float uIsPlan;
      uniform float uTime;
      uniform float uTideLevel;
      uniform float uTideHeightM;
      uniform vec3 uSunDir;
      uniform vec2 uSunDir2D;
      uniform vec3 uSunColor;
      uniform vec3 uSkyColor;
      uniform vec3 uShadowTint;
      uniform vec3 uMistColor;
      uniform float uSunPower;
      uniform float uAmbientPower;
      uniform float uDaMode;
      uniform float uScenarioMode;
      uniform float uPainterlyStrength;
      uniform float uOutlineStrength;
      uniform float uMistDensity;
      uniform float uShadowStrength;
      uniform float uPackVersion;
      uniform float uHeightRaySlope;
      uniform vec3 uBakedSunDir;
      uniform sampler2D uBurnMask;
      uniform float uHasBurnMask;
      uniform float uOrientAz;
      uniform float uIsMiniworld;
      uniform float uHasGbuffer;
      uniform sampler2D uNightLightMap;
      uniform sampler2D uNightLightHdMap;
      uniform float uHasNightLights;
      uniform float uNightFactor;
      uniform float uLateNightDim;

      varying vec2 vScreenUv;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float noise2(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
          mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 4; i++) {
          v += a * noise2(p);
          p = p * 2.03 + vec2(17.3, 31.7);
          a *= 0.5;
        }
        return v;
      }

      float bayer4(vec2 pos) {
        vec2 p = mod(floor(pos), 4.0);
        int idx = int(p.x) + int(p.y) * 4;
        float m = 0.0;
        if (idx == 0) m = 0.0;  else if (idx == 1) m = 8.0;  else if (idx == 2) m = 2.0;  else if (idx == 3) m = 10.0;
        else if (idx == 4) m = 12.0; else if (idx == 5) m = 4.0;  else if (idx == 6) m = 14.0; else if (idx == 7) m = 6.0;
        else if (idx == 8) m = 3.0;  else if (idx == 9) m = 11.0; else if (idx == 10) m = 1.0; else if (idx == 11) m = 9.0;
        else if (idx == 12) m = 15.0; else if (idx == 13) m = 7.0; else if (idx == 14) m = 13.0; else m = 5.0;
        return (m + 0.5) / 16.0;
      }

      vec3 srgbToLinear(vec3 c) {
        return pow(max(c, vec3(0.0)), vec3(2.2));
      }

      vec3 linearToSrgb(vec3 c) {
        return pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
      }

      // Soft editorial filmic tone curve (preserves warm cream highlights & rich pastel midtones)
      vec3 toneMapEditorial(vec3 x) {
        vec3 num = x * (2.35 * x + 0.04);
        vec3 den = x * (2.20 * x + 0.52) + 0.12;
        return clamp(num / max(den, vec3(0.0001)), 0.0, 1.0);
      }

      bool needsSrgbDataUndo() {
        return (uPackVersion > 0.5 && uPackVersion < 1.5);
      }

      float decodeHeight(vec2 uv) {
        float h = texture2D(uHeightAoMap, uv).r;
        return needsSrgbDataUndo() ? pow(max(h, 0.0), 2.2) : h;
      }

      vec3 decodeNormal(vec2 uv) {
        vec3 raw = texture2D(uNormalMap, uv).rgb;
        vec3 lin = needsSrgbDataUndo() ? pow(max(raw, vec3(0.0)), vec3(2.2)) : raw;
        vec3 n = lin * 2.0 - 1.0;
        float len = length(n);
        return len > 0.05 ? (n / len) : vec3(0.0, 1.0, 0.0);
      }

      // Clean 4-texel-center bathymetry & inland water decoder for heightAo.b (eliminates land/wall/tree bilinear bleed!):
      // Encoding in ignMultipassSynthesizer.ts:
      //   8..14   : Inland non-tidal water (10 = lakes & clear rivers, 12 = silty Garonne/Dordogne/Estuaire) -> keeps exact painted pigment!
      //   20..78  : Open Atlantic Ocean & Bassin d'Arcachon (20 = +4.6m ZH high beach .. 78 = -3.4m ZH deep Atlantic)
      //   84..114 : Official DDTM 33 oyster parks (84 = +4.0m ZH .. 114 = -0.2m ZH)
      //   128 = building walls, 255 = trees, 0 = dry land/roofs
      // Returns vec4(tidalCoverage [0..1], zZhMeters, oysterCoverage [0..1], inlandWaterType [0 = none, 0.5 = lake/river, 1.0 = silty estuary])
      vec4 decodeBathyTexel(float bVal, float hVal, vec3 alb, bool nearWallOrTree) {
        // Real water (ocean, Bassin, Garonne, lakes) sits near ground elevation — never on rooftops or tree canopies!
        if (hVal > 0.16) {
          return vec4(0.0, 6.0, 0.0, 0.0);
        }
        float byteV = bVal * 255.0;
        if (byteV >= 6.5 && byteV <= 15.5) {
          // Reject 1-texel Canvas2D anti-aliasing fringes between dry ground (0) and building walls (128) or trees (255)
          if (nearWallOrTree) {
            return vec4(0.0, 6.0, 0.0, 0.0);
          }
          float isSilty = byteV >= 11.2 ? 1.0 : 0.5;
          return vec4(0.0, 6.0, 0.0, isSilty);
        }
        // Guard against HTML5 canvas anti-aliasing blending dry land (0) with building walls (128) or trees (255),
        // which otherwise creates intermediate bytes in [18..116] and paints blue water halos around buildings & trees!
        // Real coastal water/foreshore canvases always paint marine blue (r=42, b=192 -> b - r > 0.30 && b > 0.52).
        if (nearWallOrTree) {
          return vec4(0.0, 6.0, 0.0, 0.0);
        }
        bool isMarineAlbedo = (alb.b - alb.r) > 0.16 && alb.b > 0.42;
        if (!isMarineAlbedo) {
          return vec4(0.0, 6.0, 0.0, 0.0);
        }
        bool hasFineG = (alb.b > 0.68 && alb.r < 0.24);
        if (byteV >= 17.5 && byteV <= 81.0) {
          float zZh;
          if (hasFineG) {
            float gByte = alb.g * 255.0;
            zZh = gByte <= 200.0
              ? (4.6 - (gByte / 200.0) * 4.8)
              : (-0.2 - ((gByte - 200.0) / 55.0) * 5.5);
          } else {
            float tNorm = clamp((byteV - 20.0) / 58.0, 0.0, 1.0);
            zZh = 4.6 - tNorm * 8.0;
          }
          return vec4(1.0, zZh, 0.0, 0.0);
        }
        if (byteV > 81.0 && byteV <= 116.5) {
          float zZh;
          if (hasFineG) {
            float gByte = alb.g * 255.0;
            zZh = gByte <= 200.0
              ? (4.6 - (gByte / 200.0) * 4.8)
              : (-0.2 - ((gByte - 200.0) / 55.0) * 5.5);
          } else {
            float tNorm = clamp((byteV - 84.0) / 30.0, 0.0, 1.0);
            zZh = 4.0 - tNorm * 4.2;
          }
          return vec4(1.0, zZh, 1.0, 0.0);
        }
        return vec4(0.0, 6.0, 0.0, 0.0);
      }

      vec4 sampleCleanBathy(vec2 uv) {
        if (uPackVersion >= 0.5) return vec4(0.0, 6.0, 0.0, 0.0);
        vec2 texCoord = uv / max(uTexelSize, vec2(1e-5)) - 0.5;
        vec2 i0 = floor(texCoord);
        vec2 f = clamp(texCoord - i0, vec2(0.0), vec2(1.0));

        vec2 uv00 = clamp((i0 + vec2(0.5, 0.5)) * uTexelSize, vec2(0.001), vec2(0.999));
        vec2 uv10 = clamp((i0 + vec2(1.5, 0.5)) * uTexelSize, vec2(0.001), vec2(0.999));
        vec2 uv01 = clamp((i0 + vec2(0.5, 1.5)) * uTexelSize, vec2(0.001), vec2(0.999));
        vec2 uv11 = clamp((i0 + vec2(1.5, 1.5)) * uTexelSize, vec2(0.001), vec2(0.999));

        vec3 h00 = texture2D(uHeightAoMap, uv00).rgb;
        vec3 h10 = texture2D(uHeightAoMap, uv10).rgb;
        vec3 h01 = texture2D(uHeightAoMap, uv01).rgb;
        vec3 h11 = texture2D(uHeightAoMap, uv11).rgb;

        // If any corner in the 2x2 neighborhood is a building wall (128 -> 0.50) or tree (255 -> 1.0),
        // intermediate b values in [6..116] are Canvas2D anti-aliasing artifacts, not water!
        float maxB = max(max(h00.b, h10.b), max(h01.b, h11.b));
        bool nearWallOrTree = maxB > 0.46;

        vec4 d00 = decodeBathyTexel(h00.b, h00.r, texture2D(uAlbedoMap, uv00).rgb, nearWallOrTree);
        vec4 d10 = decodeBathyTexel(h10.b, h10.r, texture2D(uAlbedoMap, uv10).rgb, nearWallOrTree);
        vec4 d01 = decodeBathyTexel(h01.b, h01.r, texture2D(uAlbedoMap, uv01).rgb, nearWallOrTree);
        vec4 d11 = decodeBathyTexel(h11.b, h11.r, texture2D(uAlbedoMap, uv11).rgb, nearWallOrTree);

        float w00 = (1.0 - f.x) * (1.0 - f.y);
        float w10 = f.x * (1.0 - f.y);
        float w01 = (1.0 - f.x) * f.y;
        float w11 = f.x * f.y;

        float tidalCov = d00.x * w00 + d10.x * w10 + d01.x * w01 + d11.x * w11;
        float inlandCov =
          step(0.25, d00.w) * w00 +
          step(0.25, d10.w) * w10 +
          step(0.25, d01.w) * w01 +
          step(0.25, d11.w) * w11;
        float siltyCov =
          step(0.75, d00.w) * w00 +
          step(0.75, d10.w) * w10 +
          step(0.75, d01.w) * w01 +
          step(0.75, d11.w) * w11;
        // Require solid inland coverage (> 2 corners or clean water edge) to prevent isolated 1-texel specks
        float inlandHits = step(0.25, d00.w) + step(0.25, d10.w) + step(0.25, d01.w) + step(0.25, d11.w);
        if (inlandHits < 1.5) {
          inlandCov = 0.0;
          siltyCov = 0.0;
        }
        // Pack inlandCov (0..1) and silty flag cleanly: negative => silty estuary, positive => lake/river
        float inlandPacked = siltyCov > inlandCov * 0.5 ? -inlandCov : inlandCov;

        if (tidalCov < 0.02) return vec4(0.0, 6.0, 0.0, inlandPacked);

        float zZhSum =
          d00.y * d00.x * w00 +
          d10.y * d10.x * w10 +
          d01.y * d01.x * w01 +
          d11.y * d11.x * w11;
        float zZh = zZhSum / max(tidalCov, 0.0001);
        float oysterCov = (d00.z * w00 + d10.z * w10 + d01.z * w01 + d11.z * w11) / max(tidalCov, 0.0001);
        return vec4(tidalCov, zZh, clamp(oysterCov, 0.0, 1.0), inlandPacked);
      }

      // Rotated-octave multi-directional wind capillary height for physically to-scale aerial water normals
      float evalCapillaryWaveHeight(vec2 pWorld, float t) {
        // Fine wind-driven wavelets (~2..6 m wavelength in world space, zero regular plaid grid!)
        vec2 p1 = vec2(pWorld.x * 0.86 + pWorld.y * 0.51, -pWorld.x * 0.51 + pWorld.y * 0.86);
        vec2 p2 = vec2(pWorld.x * 0.34 - pWorld.y * 0.94,  pWorld.x * 0.94 + pWorld.y * 0.34);
        vec2 p3 = vec2(pWorld.x * 0.72 + pWorld.y * 0.69, -pWorld.x * 0.69 + pWorld.y * 0.72);

        float n1 = noise2(p1 * vec2(150.0, 310.0) + vec2(t * 0.55, -t * 0.32));
        float n2 = noise2(p2 * vec2(260.0, 490.0) + vec2(-t * 0.42, t * 0.64));
        float n3 = noise2(p3 * vec2(480.0, 760.0) + vec2(t * 0.78, t * 0.48));
        return n1 * 0.46 + n2 * 0.34 + n3 * 0.20;
      }

      // Single solar-disc cone ray across the heightfield (uniform stride per ray -> ZERO striping/noise!)
      // Returns vec2(occlusion [0..1], hitDistUv)
      vec2 traceConeRay(
        vec2 uv,
        vec2 rayDir,
        float baseH,
        float slope,
        float nearEnd,
        float maxUvDist,
        float extraBias,
        float penVertRatio,
        float staggerFrac,
        float minStepUv
      ) {
        float maxOcc = 0.0;
        float hitDist = maxUvDist;
        float prevDist = nearEnd;

        for (int k = 1; k <= 18; k++) {
          float t1 = float(k) / 18.0;
          float d1 = nearEnd + (maxUvDist - nearEnd) * (t1 * t1 * 0.44 + t1 * 0.56);
          float stepLen = max(minStepUv, d1 - prevDist);
          float distUv = max(nearEnd, prevDist + stepLen * (0.5 + staggerFrac));
          prevDist = d1;

          vec2 sUv = uv + rayDir * distUv;
          if (sUv.x < 0.002 || sUv.x > 0.998 || sUv.y < 0.002 || sUv.y > 0.998) break;

          vec3 sHao = texture2D(uHeightAoMap, sUv).rgb;
          if (uPackVersion < 0.5 && sHao.g < 0.50) break;

          float rayH = baseH + distUv * slope;
          if (rayH > 1.02) break;

          float sampleH = needsSrgbDataUndo() ? pow(max(sHao.r, 0.0), 2.2) : sHao.r;
          float bias = max(extraBias, stepLen * slope * 0.42);
          float diff = sampleH - rayH;
          if (diff > bias) {
            float penH = max(0.010, distUv * slope * penVertRatio);
            float occ = smoothstep(bias, bias + penH, diff);
            if (occ > maxOcc) {
              maxOcc = occ;
              hitDist = distUv;
            }
            if (maxOcc > 0.99) break;
          }
        }
        return vec2(maxOcc, hitDist);
      }

      // Matt DesLauriers Physical Solar-Disc Cone Soft Shadows (3-ray x 18-step GPU-optimized penumbra):
      // Returns vec2(shadowVisibility [0..1], normalizedHitDistance [0..1])
      vec2 computeSoftCastShadow(vec2 uv, float baseH, float surfMask, float isSubmergedWater, bool isLigneClaire) {
        if (uShadowStrength < 0.01) return vec2(1.0, 0.0);

        float slope = max(0.18, uHeightRaySlope);
        bool isWall = (uPackVersion < 0.5 && surfMask > 0.47 && surfMask < 0.72);
        bool isTree = (uPackVersion < 0.5 && surfMask >= 0.72);
        bool isWaterSurf = (uPackVersion < 0.5 && isSubmergedWater > 0.5);

        float grazingT = smoothstep(0.58, 0.08, uSunDir.y);
        float reachCap = uTransparentBg > 0.5 ? (isWaterSurf ? 0.088 : 0.044) : 0.45;
        float maxUvDist = clamp(1.0 / slope, 0.020, reachCap);

        float refTexel = uTransparentBg > 0.5 ? max(uTexelSize.x, 1.0 / 1536.0) : uTexelSize.x;

        float startTexels = isWall ? 3.8 : (isTree ? 2.6 : 1.15);
        float extraBias = isTree ? 0.056 : (isWall ? 0.032 : (isWaterSurf ? 0.012 : 0.007));
        float strengthMul = isTree ? 0.38 : (isWaterSurf ? 0.62 : 0.88);
        float effStrength = clamp(uShadowStrength * strengthMul, 0.0, 0.88);

        float contactStep = refTexel * 1.25;
        float nearStart = refTexel * startTexels;
        float nearEnd = min(maxUvDist, nearStart + contactStep * 8.0);
        float contactOcc = 0.0;
        float contactDist = nearEnd;

        for (int i = 0; i < 8; i++) {
          float distUv = nearStart + float(i) * contactStep;
          if (distUv > maxUvDist) break;
          vec2 sUv = uv + uSunDir2D * distUv;
          if (sUv.x < 0.002 || sUv.x > 0.998 || sUv.y < 0.002 || sUv.y > 0.998) break;
          vec3 sHao = texture2D(uHeightAoMap, sUv).rgb;
          if (uPackVersion < 0.5 && sHao.g < 0.50) break;
          float rayH = baseH + distUv * slope;
          if (rayH > 1.02) break;

          float sampleH = needsSrgbDataUndo() ? pow(max(sHao.r, 0.0), 2.2) : sHao.r;
          float bias = max(extraBias, contactStep * slope * 0.45);
          float diff = sampleH - rayH;
          if (diff > bias) {
            float penH = max(0.006, distUv * slope * 0.07);
            float occ = smoothstep(bias, bias + penH, diff);
            if (occ > contactOcc) {
              contactOcc = occ;
              contactDist = distUv;
            }
            if (contactOcc > 0.985) {
              return vec2(1.0 - contactOcc * effStrength, clamp(contactDist / max(0.02, maxUvDist), 0.0, 1.0));
            }
          }
        }

        vec2 perp2D = vec2(-uSunDir2D.y, uSunDir2D.x);
        float sunAng = isLigneClaire ? mix(0.012, 0.036, grazingT) : mix(0.018, 0.050, grazingT);
        float penVertRatio = isLigneClaire ? mix(0.08, 0.20, grazingT) : mix(0.11, 0.26, grazingT);
        float farFadeFloor = mix(0.84, 0.56, grazingT);
        float fadeEnd = max(0.06, maxUvDist * 0.95);

        vec2 r0 = traceConeRay(uv, normalize(uSunDir2D - perp2D * (sunAng * 0.72)), baseH, slope, nearEnd, maxUvDist, extraBias, penVertRatio, -0.22, contactStep);
        vec2 r1 = traceConeRay(uv, uSunDir2D, baseH, slope, nearEnd, maxUvDist, extraBias, penVertRatio, 0.0, contactStep);
        vec2 r2 = traceConeRay(uv, normalize(uSunDir2D + perp2D * (sunAng * 0.72)), baseH, slope, nearEnd, maxUvDist, extraBias, penVertRatio, 0.22, contactStep);

        float mFade0 = uTransparentBg > 0.5 ? smoothstep(maxUvDist, maxUvDist * 0.50, r0.y) : 1.0;
        float mFade1 = uTransparentBg > 0.5 ? smoothstep(maxUvDist, maxUvDist * 0.50, r1.y) : 1.0;
        float mFade2 = uTransparentBg > 0.5 ? smoothstep(maxUvDist, maxUvDist * 0.50, r2.y) : 1.0;

        float a0 = mix(1.0, farFadeFloor, smoothstep(0.012, fadeEnd, r0.y)) * mFade0;
        float a1 = mix(1.0, farFadeFloor, smoothstep(0.012, fadeEnd, r1.y)) * mFade1;
        float a2 = mix(1.0, farFadeFloor, smoothstep(0.012, fadeEnd, r2.y)) * mFade2;

        float farOcc =
          r0.x * a0 * 0.26 +
          r1.x * a1 * 0.48 +
          r2.x * a2 * 0.26;

        float wSum = r0.x * 0.26 + r1.x * 0.48 + r2.x * 0.26 + 0.0001;
        float avgDist = (r0.x * r0.y * 0.26 + r1.x * r1.y * 0.48 + r2.x * r2.y * 0.26) / wSum;

        float occ = max(contactOcc, farOcc);
        float finalDist = contactOcc >= farOcc ? contactDist : avgDist;
        return vec2(1.0 - occ * effStrength, clamp(finalDist / max(0.02, maxUvDist), 0.0, 1.0));
      }

      // Curated Matt DesLauriers coastal gouache pigment harmonization (used for Gouache/Aquarelle; bypassed in Ligne Claire!)
      vec3 harmonizeEditorialPigment(vec3 albSrgb, vec2 worldCoord, float isWater) {
        float luma = dot(albSrgb, vec3(0.299, 0.587, 0.114));
        float sat = max(max(albSrgb.r, albSrgb.g), albSrgb.b) - min(min(albSrgb.r, albSrgb.g), albSrgb.b);

        float macroWash = fbm(worldCoord * 18.0) - 0.5;
        float medBrush  = fbm(worldCoord * 68.0) - 0.5;

        float isGreen = smoothstep(0.02, 0.11, albSrgb.g - max(albSrgb.r * 0.92, albSrgb.b));
        float isMeadow = isGreen * smoothstep(0.54, 0.72, luma);
        float isForest = isGreen * (1.0 - isMeadow);
        float isRoofRed = smoothstep(0.12, 0.28, albSrgb.r - albSrgb.b) * smoothstep(0.06, 0.20, albSrgb.r - albSrgb.g);
        float isSandRoad = (1.0 - isGreen) * (1.0 - isRoofRed) * (1.0 - isWater) * smoothstep(0.68, 0.84, luma) * (1.0 - smoothstep(0.12, 0.28, sat));

        vec3 outCol = albSrgb;

        vec3 sageMeadow = mix(vec3(0.48, 0.56, 0.31), vec3(0.56, 0.63, 0.37), clamp(0.5 + macroWash * 1.1, 0.0, 1.0));
        outCol = mix(outCol, mix(outCol, sageMeadow, 0.48), isMeadow);

        // Authentic Bordeaux sunlit olive-emerald & deep pine forest matching Miniworld 4K maquette trees (zero neon lime!)
        vec3 deepPine = vec3(0.12, 0.21, 0.13);
        vec3 warmSage = vec3(0.35, 0.45, 0.20);
        vec3 forestPigment = mix(deepPine, warmSage, clamp(smoothstep(0.24, 0.58, luma) + macroWash * 0.42 + medBrush * 0.26, 0.0, 1.0));
        outCol = mix(outCol, mix(outCol, forestPigment, 0.56), isForest);

        vec3 warmTerra = mix(vec3(0.78, 0.46, 0.28), vec3(0.86, 0.54, 0.34), clamp(0.5 + medBrush * 1.3, 0.0, 1.0));
        outCol = mix(outCol, mix(outCol, warmTerra, 0.42), isRoofRed);

        vec3 warmLimestone = mix(vec3(0.91, 0.85, 0.73), vec3(0.95, 0.89, 0.78), clamp(0.5 + macroWash * 0.8, 0.0, 1.0));
        outCol = mix(outCol, mix(outCol, warmLimestone, 0.42), isSandRoad);

        return clamp(outCol, 0.0, 1.0);
      }

      vec2 computeWorldLambert93(vec2 mUv, float hVal) {
        float isPlanF = step(0.5, uIsPlan);
        float sinIsoB = mix(0.57735027, 1.0, isPlanF);
        float cosIsoB = mix(0.81649658, 0.0, isPlanF);
        float scalePerM = mix(0.95 / (512.0 * 1.41421356), 0.94 / 512.0, isPlanF);
        float panUB = mUv.x - 0.5;
        float panVB = (mUv.y - 0.5) - hVal * (68.0 * 1.35) * cosIsoB * scalePerM;
        float rDistB = panUB / scalePerM;
        float fDistB = panVB / (sinIsoB * scalePerM);
        float cAz = cos(uOrientAz);
        float sAz = sin(uOrientAz);
        float rxB = mix(cAz, 1.0, isPlanF);
        float rzB = mix(-sAz, 0.0, isPlanF);
        float fxB = mix(-sAz, 0.0, isPlanF);
        float fzB = mix(-cAz, -1.0, isPlanF);
        float wxB = rDistB * rxB + fDistB * fxB;
        float wzB = rDistB * rzB + fDistB * fzB;
        return vec2(393216.0 + wxB, 6430720.0 - wzB);
      }

      vec3 sampleDualNightLights(vec2 worldEN) {
        vec2 gUv = vec2((worldEN.x - 352256.0) / 81920.0, (worldEN.y - 6381568.0) / 98304.0);
        if (gUv.x < 0.0 || gUv.x > 1.0 || gUv.y < 0.0 || gUv.y > 1.0) return vec3(0.0);
        vec3 gCol = texture2D(uNightLightMap, gUv).rgb;
        // Crossfade smoothly into 4096x4096 HD Bordeaux Métropole lightmap (92 536 real lamps + IGN BD TOPO streets)
        vec2 mUv = vec2((worldEN.x - 400000.0) / 26000.0, (worldEN.y - 6410000.0) / 26000.0);
        if (mUv.x > 0.0 && mUv.x < 1.0 && mUv.y > 0.0 && mUv.y < 1.0) {
          float edgeX = smoothstep(0.0, 0.025, mUv.x) * (1.0 - smoothstep(0.975, 1.0, mUv.x));
          float edgeY = smoothstep(0.0, 0.025, mUv.y) * (1.0 - smoothstep(0.975, 1.0, mUv.y));
          float mBlend = edgeX * edgeY;
          vec3 mCol = texture2D(uNightLightHdMap, mUv).rgb;
          return mix(gCol, mCol, mBlend);
        }
        return gCol;
      }

      vec3 evalNightPublicLighting(
        vec2 mUv,
        vec2 tileUv,
        vec3 albSrgb,
        vec3 albLin,
        float hVal,
        float isWaterSurface,
        float isTreeSurface
      ) {
        if (uHasNightLights < 0.5 || uNightFactor < 0.004) return vec3(0.0);
        vec2 worldEN = computeWorldLambert93(mUv, hVal);
        vec3 nl = sampleDualNightLights(worldEN);

        // Silky shimmering warm golden waterfront & bridge reflections on Garonne & Bassin d'Arcachon water at night
        if (isWaterSurface > 0.5) {
          float nearDist = mix(105.0, 18.0, smoothstep(0.05, 0.60, uZoom));
          float farDist = nearDist * 2.1;
          vec3 shoreNear =
            (sampleDualNightLights(worldEN + vec2(nearDist, 0.0)) +
             sampleDualNightLights(worldEN + vec2(-nearDist, 0.0)) +
             sampleDualNightLights(worldEN + vec2(0.0, nearDist)) +
             sampleDualNightLights(worldEN + vec2(0.0, -nearDist))) * 0.25;
          vec3 shoreFar =
            (sampleDualNightLights(worldEN + vec2(farDist, 0.0)) +
             sampleDualNightLights(worldEN + vec2(-farDist, 0.0)) +
             sampleDualNightLights(worldEN + vec2(0.0, farDist)) +
             sampleDualNightLights(worldEN + vec2(0.0, -farDist))) * 0.25;
          vec3 shoreGlow = shoreNear * 0.72 + shoreFar * 0.28;
          float ripple = 0.68 + 0.32 * noise2(worldEN * 0.20 + vec2(uTime * 0.32, -uTime * 0.48));
          vec3 reflCol = vec3(1.00, 0.50, 0.16) * shoreGlow.r * 0.10 + vec3(1.00, 0.78, 0.42) * shoreGlow.g * 0.16;
          float isBridgeSpan = smoothstep(0.32, 0.62, nl.g);
          vec3 bridgeCol = (vec3(1.00, 0.60, 0.22) * nl.r * 0.32 + vec3(1.00, 0.84, 0.52) * nl.g * 0.60) * isBridgeSpan;
          return (reflCol * ripple + bridgeCol) * uNightFactor;
        }

        float closeZoomT = smoothstep(0.05, 0.65, uZoom);
        float winZoomT = smoothstep(0.28, 1.15, uZoom);

        // Smooth 5-tap blurred elevation (ZERO hard 1px silhouette contours or jagged wireframe lines around 4K roofs!)
        float hSoft = uHasGbuffer > 0.5 ? hVal : 0.12;
        if (uHasGbuffer > 0.5 && closeZoomT > 0.05) {
          vec2 bOff = uTexelSize * 4.5;
          float h1 = texture2D(uHeightAoMap, clamp(tileUv + vec2(bOff.x, 0.0), vec2(0.001), vec2(0.999))).r;
          float h2 = texture2D(uHeightAoMap, clamp(tileUv - vec2(bOff.x, 0.0), vec2(0.001), vec2(0.999))).r;
          float h3 = texture2D(uHeightAoMap, clamp(tileUv + vec2(0.0, bOff.y), vec2(0.001), vec2(0.999))).r;
          float h4 = texture2D(uHeightAoMap, clamp(tileUv - vec2(0.0, bOff.y), vec2(0.001), vec2(0.999))).r;
          hSoft = hVal * 0.36 + (h1 + h2 + h3 + h4) * 0.16;
        }

        // Pixel-exact albedo material cues (1:1 locked to the 4K facade/roof/meadow texture — zero offset outlines!)
        float pixLuma = dot(albSrgb, vec3(0.299, 0.587, 0.114));
        float maxC = max(albSrgb.r, max(albSrgb.g, albSrgb.b));
        float minC = min(albSrgb.r, min(albSrgb.g, albSrgb.b));
        float sat = maxC - minC;
        float isGreenFieldOrTree = max(
          isTreeSurface,
          smoothstep(0.015, 0.085, albSrgb.g - max(albSrgb.r * 0.93, albSrgb.b))
        );
        float isTerracottaRoof = smoothstep(0.08, 0.22, albSrgb.r - albSrgb.b)
                               * smoothstep(0.02, 0.11, albSrgb.r - albSrgb.g)
                               * smoothstep(0.015, 0.075, hSoft);

        // Smooth, natural height attenuation + strict protection of green meadows/fields & terracotta roofs
        // (eliminates searchlight blobs over fields outside Bordeaux AND keeps roofs softly dark with ZERO hard lines!)
        float smoothHeightAtten = mix(1.0, exp(-hSoft * 2.8), closeZoomT);
        float fieldGuard = 1.0 - isGreenFieldOrTree * mix(0.62, 0.92, closeZoomT);
        float roofGuard = 1.0 - isTerracottaRoof * mix(0.35, 0.78, closeZoomT);
        float streetSurfaceMask = smoothHeightAtten * fieldGuard * roofGuard;

        // 1. Delicate, fine warm-amber public street lighting (2850K — consistent fineness across ALL of Gironde & Bordeaux!)
        float streetDim = mix(0.76, 1.0, uLateNightDim);
        float rSoft = pow(nl.r, mix(1.22, 1.48, closeZoomT)) * streetSurfaceMask * streetDim;
        vec3 streetHue = vec3(1.00, 0.52, 0.17);
        vec3 streetBounce = albLin * streetHue * (rSoft * mix(1.05, 1.28, closeZoomT));
        vec3 streetCore = vec3(1.00, 0.64, 0.26) * (pow(nl.r, 2.35) * streetSurfaceMask * streetDim * mix(0.22, 0.12, closeZoomT));

        // 2. Refined architectural highlights & monuments (Bordeaux ILL: Place de la Bourse, Grand Théâtre, bridges)
        float gMask = fieldGuard * (1.0 - isTerracottaRoof * 0.45);
        float gSoft = pow(nl.g, 1.38) * gMask;
        vec3 monumentHue = vec3(1.00, 0.80, 0.48);
        vec3 monumentBase = mix(vec3(0.32), albLin, 0.50);
        vec3 monumentGlow = monumentBase * monumentHue * (gSoft * 1.05) + vec3(1.00, 0.86, 0.58) * (pow(nl.g, 2.05) * gMask * mix(0.24, 0.14, closeZoomT));

        // 3. Soft warm street-level uplight on pale limestone building facades facing lit streets
        float isPaleWall = smoothstep(0.26, 0.56, pixLuma) * (1.0 - isTerracottaRoof) * (1.0 - isGreenFieldOrTree) * smoothstep(0.015, 0.055, hSoft);
        vec3 facadeUplight = albLin * vec3(1.00, 0.66, 0.30) * (isPaleWall * pow(nl.r + nl.g * 0.8, 1.15) * 0.48 * closeZoomT * streetDim);

        // 4. REAL 4K PAINTED WINDOWS LIT FROM INSIDE ON BUILDING FACADES (zero wireframe outlines, 100% locked to real windows!)
        vec3 windowGlow = vec3(0.0);
        float urbanMask = smoothstep(0.04, 0.22, nl.b + nl.r * 0.55 + nl.g * 0.55);

        // Subtle warm inhabited glow in towns at regional zoom-out (never on green fields or trees!)
        float macroWarm = (1.0 - winZoomT) * nl.b * uLateNightDim * fieldGuard * 0.22;
        windowGlow += (albLin * 0.40 + vec3(0.07, 0.04, 0.015)) * vec3(1.00, 0.68, 0.28) * macroWarm;

        if (winZoomT > 0.02 && urbanMask > 0.02 && isGreenFieldOrTree < 0.35 && isTerracottaRoof < 0.40) {
          float isBldgZone = uHasGbuffer > 0.5 ? smoothstep(0.012, 0.048, hSoft) : 1.0;
          if (isBldgZone > 0.02) {
            if (uIsMiniworld > 0.5) {
              // Strict 2-ring uniform-stone window detector in 4K albedo:
              // 1) Inner core (±1.4 texels) must be uniformly dark -> rejects 100% of 1px roof ridges, gutters & tree cracks!
              // 2) Outer frame (±5.5 texels) must be brighter warm stone on ALL 4 sides AND all 4 sides must share
              //    the SAME wall color (wallUniformity) -> rejects 100% of tree-to-pavement & roof-to-wall boundaries!
              vec2 ci = uAlbedoTexelSize * 1.4;
              float cL = dot(texture2D(uAlbedoMap, clamp(tileUv - vec2(ci.x, 0.0), vec2(0.001), vec2(0.999))).rgb, vec3(0.299, 0.587, 0.114));
              float cR = dot(texture2D(uAlbedoMap, clamp(tileUv + vec2(ci.x, 0.0), vec2(0.001), vec2(0.999))).rgb, vec3(0.299, 0.587, 0.114));
              float cU = dot(texture2D(uAlbedoMap, clamp(tileUv + vec2(0.0, ci.y), vec2(0.001), vec2(0.999))).rgb, vec3(0.299, 0.587, 0.114));
              float cD = dot(texture2D(uAlbedoMap, clamp(tileUv - vec2(0.0, ci.y), vec2(0.001), vec2(0.999))).rgb, vec3(0.299, 0.587, 0.114));
              float coreMaxLuma = max(pixLuma, max(max(cL, cR), max(cU, cD)));

              vec2 fo = uAlbedoTexelSize * 5.8;
              vec3 wallR = texture2D(uAlbedoMap, clamp(tileUv + vec2(fo.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
              vec3 wallL = texture2D(uAlbedoMap, clamp(tileUv - vec2(fo.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
              vec3 wallU = texture2D(uAlbedoMap, clamp(tileUv + vec2(0.0, fo.y), vec2(0.001), vec2(0.999))).rgb;
              vec3 wallD = texture2D(uAlbedoMap, clamp(tileUv - vec2(0.0, fo.y), vec2(0.001), vec2(0.999))).rgb;
              float lR = dot(wallR, vec3(0.299, 0.587, 0.114));
              float lL = dot(wallL, vec3(0.299, 0.587, 0.114));
              float lU = dot(wallU, vec3(0.299, 0.587, 0.114));
              float lD = dot(wallD, vec3(0.299, 0.587, 0.114));

              float minHorizWall = min(lL, lR);
              float minVertWall = min(lU, lD);
              float minAllSides = min(minHorizWall, minVertWall);
              // All 4 surrounding masonry samples must belong to the SAME uniform stone facade (rejects edges!)
              float colorDiff = max(length(wallL - wallR), length(wallU - wallD));
              float wallUniform = 1.0 - smoothstep(0.09, 0.19, colorDiff);

              vec3 wallAvg = (wallR + wallL + wallU + wallD) * 0.25;
              float wallIsGreen = smoothstep(0.006, 0.045, wallAvg.g - max(wallAvg.r * 0.90, wallAvg.b));
              float wallIsRedRoof = smoothstep(0.08, 0.20, wallAvg.r - wallAvg.b) * smoothstep(0.025, 0.10, wallAvg.r - wallAvg.g);
              float wallIsWarmStone = smoothstep(0.005, 0.055, wallAvg.r - wallAvg.b);

              float isSolidDarkPane = (1.0 - smoothstep(0.22, 0.36, coreMaxLuma)) * (1.0 - smoothstep(0.10, 0.20, sat));
              float isEnclosedByStone = smoothstep(0.18, 0.34, minAllSides)
                                      * smoothstep(0.045, 0.13, minHorizWall - pixLuma)
                                      * smoothstep(0.035, 0.11, minVertWall - pixLuma)
                                      * wallUniform
                                      * wallIsWarmStone
                                      * (1.0 - wallIsGreen)
                                      * (1.0 - wallIsRedRoof);
              float realWin = isSolidDarkPane * isEnclosedByStone;

              if (realWin > 0.02) {
                float cAzW = cos(uOrientAz);
                float sAzW = sin(uOrientAz);
                float horizM = worldEN.x * cAzW + worldEN.y * sAzW;
                vec2 roomCell = floor(vec2(horizM / 3.0, (mUv.y * 512.0) / 2.8));
                float roomRand = hash21(roomCell);
                float occThresh = mix(0.80, 0.35, uLateNightDim);
                float isRoomLit = smoothstep(occThresh, occThresh + 0.05, roomRand);
                float bulbVar = hash21(roomCell + vec2(31.7, 13.4));
                vec3 winHue = mix(vec3(1.00, 0.64, 0.18), vec3(1.00, 0.88, 0.56), bulbVar);
                float bulbBright = 0.90 + 0.70 * hash21(roomCell + vec2(7.3, 41.9));
                windowGlow += winHue * (realWin * isRoomLit * isBldgZone * urbanMask * winZoomT * 3.10 * bulbBright);
              }
            } else {
              // Synth tiles outside Bordeaux: delicate crisp residential window dots strictly on non-roof raised buildings
              float cAzW = cos(uOrientAz);
              float sAzW = sin(uOrientAz);
              float horizM = worldEN.x * cAzW + worldEN.y * sAzW;
              vec2 winCell = vec2(horizM / 2.6, (mUv.y * 512.0) / 2.6);
              vec2 wf = fract(winCell);
              vec2 wi = floor(winCell);
              float pane = smoothstep(0.24, 0.34, wf.x) * (1.0 - smoothstep(0.66, 0.76, wf.x))
                         * smoothstep(0.22, 0.32, wf.y) * (1.0 - smoothstep(0.68, 0.78, wf.y));
              float roomRand = hash21(wi);
              float occThresh = mix(0.84, 0.54, uLateNightDim);
              float isRoomLit = smoothstep(occThresh, occThresh + 0.05, roomRand);
              float wallCue = smoothstep(0.32, 0.60, pixLuma) * (1.0 - isTerracottaRoof);
              vec3 winHue = mix(vec3(1.00, 0.64, 0.20), vec3(1.00, 0.86, 0.54), hash21(wi + 17.3));
              windowGlow += winHue * (pane * isRoomLit * wallCue * isBldgZone * urbanMask * winZoomT * 1.15);
            }
          }
        }

        return (streetBounce + streetCore + monumentGlow + facadeUplight + windowGlow) * uNightFactor;
      }

      void main() {
        // Aspect-preserving pan & zoom mapping into [0..1] G-Buffer UV
        vec2 centered = (vScreenUv - 0.5);
        if (uViewportAspect >= 1.0) {
          centered.x *= uViewportAspect;
        } else {
          centered.y /= max(0.2, uViewportAspect);
        }
        vec2 worldUv = centered / max(0.004, uZoom) + uPan;
        float tScale = max(0.01, uTileScale);
        vec2 mapUv = (worldUv - uTileOffset) / tScale + 0.5;

        // Clean warm archival paper margin outside the map bounds (or discard when compositing multi-tile quads)
        vec3 paperBg = mix(uMistColor * 0.96, vec3(0.93, 0.91, 0.87), 0.45);
        float quadMargin = uTransparentBg > 0.5 ? uTexelSize.x * 2.5 : 0.0;
        if (mapUv.x < quadMargin || mapUv.x > 1.0 - quadMargin || mapUv.y < quadMargin || mapUv.y > 1.0 - quadMargin) {
          if (uTransparentBg > 0.5) discard;
          float paperGrain = (noise2(gl_FragCoord.xy * 0.35) - 0.5) * 0.020;
          gl_FragColor = vec4(clamp(paperBg + paperGrain, 0.0, 1.0), 1.0);
          return;
        }

        // Exact axis-aligned tile seam clip in PLAN multi-tile mode:
        // Each tile spans [0.03..0.97] while synthesized passes pad to ~[0.023..0.977],
        // so clipping at [0.0296..0.9704] keeps 100% pure interior AO/height/albedo with ZERO dark seam lines!
        if (uIsPlan > 0.5 && uTransparentBg > 0.5 && uPackVersion < 0.5) {
          float planMin = 0.0296;
          float planMax = 0.9704;
          if (mapUv.x < planMin || mapUv.x > planMax || mapUv.y < planMin || mapUv.y > planMax) {
            discard;
          }
        }

        // World-continuous mosaic UV in canonical 512 m units (100% identical across 4096 m regional & 512 m HD layers!)
        vec2 mosaicUv = (mapUv - 0.5) * tScale + uTileOffset + 0.5;

        // =========================================================================
        // FAST PATH: Dedicated Miniworld Maquette Fragment Branch (~1-5 tex taps)
        // Uses exact 3D MNT diamond clip (mwHao.g) + seamless world-continuous
        // Garonne water unification (mwHao.b) while bypassing 100% of unused
        // IGN normals, outlines, painterly fBm, and 62-tap shadow raymarching!
        // =========================================================================
        if (uIsMiniworld > 0.5 && uDaMode < 2.5) {
          float mwHeight = 0.0;
          vec3 mwHao = vec3(0.0, 1.0, 0.0);
          if (uHasGbuffer > 0.5) {
            mwHao = texture2D(uHeightAoMap, mapUv).rgb;
            // Threshold 0.32 (< 0.50 bilinear midpoint!) seals the 1px transparent crack between adjacent diamonds
            // with a clean ~0.4-texel opaque overlap (Miniworld albedo is full-bleed with zero dark border).
            if (mwHao.g <= (uTransparentBg > 0.5 ? 0.32 : 0.14)) {
              if (uTransparentBg > 0.5) discard;
              gl_FragColor = vec4(paperBg, 1.0);
              return;
            }
            mwHeight = mwHao.r;
          } else if (uTransparentBg > 0.5) {
            vec2 d = abs(mapUv - 0.5);
            if (uIsPlan > 0.5) {
              if (d.x > 0.4718 || d.y > 0.4718) discard;
            } else {
              float rx = 0.4785;
              float ry = rx * 0.57735027;
              if (d.x / rx + d.y / ry > 1.0) discard;
            }
          }

          vec4 mwSample = texture2D(uAlbedoMap, mapUv);
          if (mwSample.a < 0.42) {
            if (uTransparentBg > 0.5) discard;
            gl_FragColor = vec4(paperBg, 1.0);
            return;
          }
          vec3 mwAlb = mwSample.rgb;
          float mwZoomT = smoothstep(1.25, 4.5, uZoom) * step(0.96, mwSample.a);
          if (mwZoomT > 0.02) {
            vec2 sOff = uAlbedoTexelSize * mix(0.80, 0.60, mwZoomT);
            vec3 a1 = texture2D(uAlbedoMap, clamp(mapUv + vec2(sOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
            vec3 a2 = texture2D(uAlbedoMap, clamp(mapUv - vec2(sOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
            vec3 a3 = texture2D(uAlbedoMap, clamp(mapUv + vec2(0.0, sOff.y), vec2(0.001), vec2(0.999))).rgb;
            vec3 a4 = texture2D(uAlbedoMap, clamp(mapUv - vec2(0.0, sOff.y), vec2(0.001), vec2(0.999))).rgb;
            vec3 detail = clamp(mwAlb - (a1 + a2 + a3 + a4) * 0.25, vec3(-0.08), vec3(0.08));
            mwAlb = clamp(mwAlb + detail * (0.28 * mwZoomT), 0.0, 1.0);
          }

          // World-continuous homogeneous Garonne/Estuaire water unification (0 extra taps on land/buildings!)
          // Eliminates 100% of tile squares, 1px diagonal hairlines, hallucinated AI piers in river, and cut AI water shadows
          // by using the exact IGN BD TOPO water mask (mwHao.b) + real 8-step LiDAR cast shadows (mwHao.r) from bridges & quays!
          float mwTrulyWater = 0.0;
          if (uHasGbuffer > 0.5 && mwHeight <= 0.16) {
            // Un-blend bilinear diamond border fade (where g in [0.32..0.96] mixes water b=12 with outside b=0) -> 0 hairlines!
            float bUnblended = mwHao.g < 0.96 ? (mwHao.b / max(0.32, mwHao.g)) : mwHao.b;
            float bByte = bUnblended * 255.0;
            bool nearDiamondEdge = false;

            // Recover the 1.8 m terrainMaskPadM outer diamond ribbon + Canvas2D AA edge (where b ramps 12->0 through
            // [6.5..11.1] or b/g rounds to [16..28], which otherwise falls through to raw mwAlb and draws a 1px X-line!).
            if (bByte <= 28.0 && mwHeight <= 0.12) {
              vec2 eOff = uTexelSize * 7.5;
              vec2 d0 = uIsPlan > 0.5 ? vec2( 1.0,  0.0) : vec2( 0.5,  0.866);
              vec2 d1 = uIsPlan > 0.5 ? vec2(-1.0,  0.0) : vec2(-0.5,  0.866);
              vec2 d2 = uIsPlan > 0.5 ? vec2( 0.0,  1.0) : vec2( 0.5, -0.866);
              vec2 d3 = uIsPlan > 0.5 ? vec2( 0.0, -1.0) : vec2(-0.5, -0.866);
              vec2 outVec = vec2(0.0);
              if (texture2D(uHeightAoMap, clamp(mapUv + d0 * eOff, vec2(0.001), vec2(0.999))).g <= 0.32) outVec += d0;
              if (texture2D(uHeightAoMap, clamp(mapUv + d1 * eOff, vec2(0.001), vec2(0.999))).g <= 0.32) outVec += d1;
              if (texture2D(uHeightAoMap, clamp(mapUv + d2 * eOff, vec2(0.001), vec2(0.999))).g <= 0.32) outVec += d2;
              if (texture2D(uHeightAoMap, clamp(mapUv + d3 * eOff, vec2(0.001), vec2(0.999))).g <= 0.32) outVec += d3;
              float outLen = length(outVec);
              if (outLen > 0.1) {
                nearDiamondEdge = true;
                if (bByte < 11.2 || bByte > 15.8) {
                  vec2 inDir = -(outVec / outLen);
                  vec3 inH = texture2D(uHeightAoMap, clamp(mapUv + inDir * (uTexelSize * 10.0), vec2(0.001), vec2(0.999))).rgb;
                  float inB = (inH.g > 0.50 ? (inH.g < 0.96 ? inH.b / inH.g : inH.b) : 0.0) * 255.0;
                  if (inH.r <= 0.12 && inB >= 11.2 && inB <= 15.8) {
                    bByte = inB;
                    bUnblended = inB / 255.0;
                  }
                }
              }
            }

            if (bByte >= 6.5 && bByte <= 15.8) {
              // 4-neighbor guard against 1-texel Canvas2D AA fringes next to quay walls (128) or trees (255).
              // Un-blend every in-diamond neighbor and treat outside-diamond neighbors (g <= 0.32) as valid water -> 0 seam lines!
              vec2 hOff = uTexelSize * 1.15;
              vec3 nR = texture2D(uHeightAoMap, clamp(mapUv + vec2(hOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
              vec3 nL = texture2D(uHeightAoMap, clamp(mapUv - vec2(hOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
              vec3 nU = texture2D(uHeightAoMap, clamp(mapUv + vec2(0.0, hOff.y), vec2(0.001), vec2(0.999))).rgb;
              vec3 nD = texture2D(uHeightAoMap, clamp(mapUv - vec2(0.0, hOff.y), vec2(0.001), vec2(0.999))).rgb;
              float bR = nR.g > 0.32 ? (nR.g < 0.96 ? nR.b / max(0.32, nR.g) : nR.b) : bUnblended;
              float bL = nL.g > 0.32 ? (nL.g < 0.96 ? nL.b / max(0.32, nL.g) : nL.b) : bUnblended;
              float bU = nU.g > 0.32 ? (nU.g < 0.96 ? nU.b / max(0.32, nU.g) : nU.b) : bUnblended;
              float bD = nD.g > 0.32 ? (nD.g < 0.96 ? nD.b / max(0.32, nD.g) : nD.b) : bUnblended;
              float maxNb = max(max(bR, bL), max(bU, bD));
              if (maxNb <= 0.46) {
                float wHits = nearDiamondEdge
                  ? 4.0
                  : (
                    step(6.5, bR * 255.0) * step(bR * 255.0, 15.8) +
                    step(6.5, bL * 255.0) * step(bL * 255.0, 15.8) +
                    step(6.5, bU * 255.0) * step(bU * 255.0, 15.8) +
                    step(6.5, bD * 255.0) * step(bD * 255.0, 15.8)
                  );
                if (wHits >= 2.0) {
                  mwTrulyWater = 1.0;
                  float riverFlow = noise2(mosaicUv * 18.0 + vec2(1.7, -2.3)) * 0.65 +
                                    noise2(mosaicUv * 42.0 + vec2(-3.1, 2.6)) * 0.35;
                  float siltFine = noise2(mosaicUv * 110.0) - 0.5;
                  if (bByte >= 11.2) {
                    // Unified golden-ochre Bordeaux Garonne sediment in world-continuous mosaicUv (ZERO tile seams!)
                    vec3 garonneCol = mix(vec3(0.58, 0.47, 0.33), vec3(0.65, 0.54, 0.38), riverFlow);
                    garonneCol += vec3(0.016, 0.013, 0.008) * siltFine;

                    // Fast 8-step physical LiDAR cast shadow on water (real Pont de Pierre & riverbank trees/quays ONLY!)
                    float wOcc = 0.0;
                    if (uShadowStrength > 0.05) {
                      float slopeW = max(0.35, uHeightRaySlope);
                      float maxDistW = min(0.045, 0.55 / slopeW);
                      float stepW = maxDistW / 8.0;
                      for (int k = 1; k <= 8; k++) {
                        float dUv = stepW * (float(k) + 0.25);
                        vec2 sUv = mapUv + uSunDir2D * dUv;
                        if (sUv.x < 0.002 || sUv.x > 0.998 || sUv.y < 0.002 || sUv.y > 0.998) break;
                        vec3 sH = texture2D(uHeightAoMap, sUv).rgb;
                        if (sH.g <= 0.66) break;
                        float rayH = mwHeight + dUv * slopeW;
                        float diff = sH.r - rayH;
                        if (diff > 0.012) {
                          float edgeFade = smoothstep(maxDistW, maxDistW * 0.45, dUv);
                          wOcc = max(wOcc, smoothstep(0.012, 0.045, diff) * edgeFade);
                          if (wOcc > 0.95) break;
                        }
                      }
                    }
                    vec3 shCol = garonneCol * vec3(0.46, 0.50, 0.58);
                    vec3 unifiedWater = mix(garonneCol, shCol, wOcc * clamp(uShadowStrength * 0.78, 0.0, 0.78));

                    // Keep ONLY pure bright-white riverboat hulls/wakes (never beige/grey hallucinated piers!)
                    float minC = min(mwAlb.r, min(mwAlb.g, mwAlb.b));
                    float maxC = max(mwAlb.r, max(mwAlb.g, mwAlb.b));
                    float isPureWhiteBoat = smoothstep(0.84, 0.93, minC) * (1.0 - smoothstep(0.04, 0.12, maxC - minC));

                    float edgeSoft = smoothstep(1.5, 3.5, wHits);
                    mwAlb = mix(mwAlb, unifiedWater, edgeSoft * (1.0 - isPureWhiteBoat * 0.85));
                  } else {
                    // Clear inland lake / pond: gentle continuous tonal flow
                    mwAlb *= 0.96 + 0.08 * riverFlow;
                  }
                }
              }
            } else if (bByte >= 19.5 && bByte <= 114.5) {
              // DYNAMIC SHOM LITTO3D TIDES & OFFICIAL DDTM 33 OYSTER PARKS ON MINIWORLD LOD 2 / LOD 3 TILES!
              // Preserves real 4K Miniworld sand/oyster beds at low tide (with wet-sand waterline sheen),
              // and physically submerges beaches, sandbars & oyster parks at rising/high tide with live animated
              // turquoise-to-Atlantic water, moving swash foam, and 8-step LiDAR cast shadows from piers & cabins!
              vec2 hOff = uTexelSize * 1.15;
              vec3 nR = texture2D(uHeightAoMap, clamp(mapUv + vec2(hOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
              vec3 nL = texture2D(uHeightAoMap, clamp(mapUv - vec2(hOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
              vec3 nU = texture2D(uHeightAoMap, clamp(mapUv + vec2(0.0, hOff.y), vec2(0.001), vec2(0.999))).rgb;
              vec3 nD = texture2D(uHeightAoMap, clamp(mapUv - vec2(0.0, hOff.y), vec2(0.001), vec2(0.999))).rgb;
              float bR = nR.g > 0.32 ? (nR.g < 0.96 ? nR.b / max(0.32, nR.g) : nR.b) : bUnblended;
              float bL = nL.g > 0.32 ? (nL.g < 0.96 ? nL.b / max(0.32, nL.g) : nL.b) : bUnblended;
              float bU = nU.g > 0.32 ? (nU.g < 0.96 ? nU.b / max(0.32, nU.g) : nU.b) : bUnblended;
              float bD = nD.g > 0.32 ? (nD.g < 0.96 ? nD.b / max(0.32, nD.g) : nD.b) : bUnblended;
              float maxNb = max(max(bR, bL), max(bU, bD));
              if (maxNb <= 0.46) {
                float tHits = nearDiamondEdge
                  ? 4.0
                  : (
                    step(19.5, bR * 255.0) * step(bR * 255.0, 114.5) +
                    step(19.5, bL * 255.0) * step(bL * 255.0, 114.5) +
                    step(19.5, bU * 255.0) * step(bU * 255.0, 114.5) +
                    step(19.5, bD * 255.0) * step(bD * 255.0, 114.5)
                  );
                if (tHits >= 2.0) {
                  mwTrulyWater = 1.0;
                  float isOyster = step(81.5, bByte);
                  float zZh = isOyster > 0.5
                    ? (4.0 - clamp((bByte - 84.0) / 30.0, 0.0, 1.0) * 4.2)
                    : (4.6 - clamp((bByte - 20.0) / 58.0, 0.0, 1.0) * 8.0);
                  float bedMacro = noise2(mosaicUv * 24.0 + vec2(2.3, -1.7));
                  float bedMeso  = noise2(mosaicUv * 92.0 + vec2(-3.4, 2.9));
                  float effDepth = (uTideHeightM - zZh) + (bedMeso - 0.5) * 0.04;
                  float dryHeight = max(0.0, -effDepth);
                  float dPos = max(0.0, effDepth);

                  // Wet-sand darkening & cool moisture sheen on uncovered 4K Miniworld foreshore near the waterline
                  float wetSand = smoothstep(0.58, 0.0, dryHeight);
                  vec3 foreshoreCol = mix(mwAlb, mwAlb * vec3(0.72, 0.75, 0.78), wetSand * 0.55);
                  if (isOyster > 0.5) {
                    vec2 oUv = vec2(mosaicUv.x * 0.94 + mosaicUv.y * 0.34, -mosaicUv.x * 0.34 + mosaicUv.y * 0.94);
                    float rackRow = smoothstep(-0.12, 0.32, sin(oUv.y * 1280.0));
                    foreshoreCol = mix(foreshoreCol, foreshoreCol * mix(0.86, 1.06, rackRow), smoothstep(0.20, 1.10, uZoom) * 0.42);
                  }

                  // Physical SHOM water gradient matching Synth 3D ocean & Bassin d'Arcachon 1:1
                  vec3 shallowWaterCol = vec3(0.40, 0.67, 0.67);
                  vec3 midWaterCol     = vec3(0.19, 0.49, 0.61);
                  vec3 deepWaterCol    = vec3(0.09, 0.25, 0.44);
                  vec3 waterBody = mix(shallowWaterCol, midWaterCol, smoothstep(0.18, 1.55, dPos));
                  waterBody = mix(waterBody, deepWaterCol, smoothstep(1.45, 3.85, dPos));
                  waterBody *= 0.96 + 0.08 * bedMacro;

                  // 8-step physical LiDAR cast shadow from piers, cabins & shoreline pines onto the tidal water
                  float wOcc = 0.0;
                  if (uShadowStrength > 0.05 && dPos > 0.01) {
                    float slopeW = max(0.35, uHeightRaySlope);
                    float maxDistW = min(0.045, 0.55 / slopeW);
                    float stepW = maxDistW / 8.0;
                    for (int k = 1; k <= 8; k++) {
                      float dUv = stepW * (float(k) + 0.25);
                      vec2 sUv = mapUv + uSunDir2D * dUv;
                      if (sUv.x < 0.002 || sUv.x > 0.998 || sUv.y < 0.002 || sUv.y > 0.998) break;
                      vec3 sH = texture2D(uHeightAoMap, sUv).rgb;
                      if (sH.g <= 0.66) break;
                      float rayH = mwHeight + dUv * slopeW;
                      float diff = sH.r - rayH;
                      if (diff > 0.012) {
                        float edgeFade = smoothstep(maxDistW, maxDistW * 0.45, dUv);
                        wOcc = max(wOcc, smoothstep(0.012, 0.045, diff) * edgeFade);
                        if (wOcc > 0.95) break;
                      }
                    }
                  }
                  waterBody = mix(waterBody, waterBody * vec3(0.46, 0.52, 0.62), wOcc * clamp(uShadowStrength * 0.75, 0.0, 0.75));

                  // Lambert-Beer translucent shallows + animated lacy swash foam hugging the moving waterline
                  float waterOpacity = 1.0 - exp(-dPos * 2.95);
                  vec3 submergedCol = mix(foreshoreCol * vec3(0.84, 0.96, 1.00), waterBody, clamp(waterOpacity * 0.94 + 0.06, 0.0, 1.0));
                  float detailVis = smoothstep(0.10, 0.85, uZoom);
                  float edgeBand = mix(0.12, 0.045, detailVis);
                  float subMask = smoothstep(-edgeBand * 0.6, edgeBand, effDepth);
                  vec3 tidalCol = mix(foreshoreCol, submergedCol, subMask);

                  float swashWave = sin(effDepth * 24.0 - uTime * 1.1 + bedMeso * 4.5) * 0.5 + 0.5;
                  float foamCell = noise2(mosaicUv * 360.0 + vec2(uTime * 0.14, -uTime * 0.09)) * 0.6 +
                                   noise2(mosaicUv * 820.0 + vec2(-uTime * 0.08, uTime * 0.11)) * 0.4;
                  float primaryEdge = smoothstep(-0.015, 0.025, effDepth) * (1.0 - smoothstep(0.03, mix(0.16, 0.09, detailVis), effDepth));
                  float secondSwash = smoothstep(0.06, 0.12, effDepth) * (1.0 - smoothstep(0.12, 0.24, effDepth)) *
                                      smoothstep(0.55, 0.92, swashWave) * 0.55;
                  float shoreFoam = clamp(primaryEdge + secondSwash, 0.0, 1.0) * smoothstep(0.32, 0.70, foamCell);
                  tidalCol = mix(tidalCol, vec3(0.95, 0.97, 0.97), shoreFoam * 0.56);

                  // Preserve crisp bright-white boat hulls & wakes on top of the water
                  float minC = min(mwAlb.r, min(mwAlb.g, mwAlb.b));
                  float maxC = max(mwAlb.r, max(mwAlb.g, mwAlb.b));
                  float isPureWhiteBoat = smoothstep(0.84, 0.93, minC) * (1.0 - smoothstep(0.04, 0.12, maxC - minC));

                  float edgeSoft = smoothstep(1.5, 3.5, tHits);
                  mwAlb = mix(mwAlb, tidalCol, edgeSoft * (1.0 - isPureWhiteBoat * 0.85));
                }
              }
            }
          }

          // True solar day/twilight/night factor (note: uSunDir.y is soft-floored at 4.2° for shadows, so uNightFactor drives true midnight darkening!)
          float miniDay = clamp(1.0 - uNightFactor, 0.0, 1.0);
          float goldenT = smoothstep(0.06, 0.52, miniDay) * (1.0 - smoothstep(0.52, 0.96, miniDay));
          vec3 miniGrade = mix(
            vec3(0.08, 0.13, 0.24),
            mix(vec3(1.00, 1.00, 1.00), vec3(1.12, 0.90, 0.72), goldenT * 0.58),
            miniDay
          );
          float miniExposure = mix(0.15, 1.04, miniDay);
          vec3 mwAlbLin = srgbToLinear(mwAlb);
          // Desaturate bright daytime green forests smoothly into cool moonlit slate-blue at deep night so Lot 2 forests blend seamlessly with Synth!
          float mwLumaLin = dot(mwAlbLin, vec3(0.299, 0.587, 0.114));
          vec3 mwBaseNightLin = mix(mwAlbLin, mix(mwAlbLin, vec3(mwLumaLin), 0.55), uNightFactor);
          vec3 mwLin = mwBaseNightLin * miniGrade * miniExposure;
          if (uHasNightLights > 0.5 && uNightFactor > 0.004) {
            float mwBUnb = (uHasGbuffer > 0.5)
              ? (mwHao.g < 0.96 ? (mwHao.b / max(0.32, mwHao.g)) : mwHao.b) * 255.0
              : 0.0;
            // Strictly use the 4-neighbor-guarded mwTrulyWater flag so bilinear b=0..128/255 edges around roofs & trees NEVER fire as water!
            float mwIsWater = mwTrulyWater;
            float mwIsTree = max(
              uHasGbuffer > 0.5 ? smoothstep(185.0, 240.0, mwBUnb) : 0.0,
              smoothstep(0.03, 0.12, mwAlb.g - max(mwAlb.r * 0.92, mwAlb.b))
            );
            mwLin += evalNightPublicLighting(mosaicUv, mapUv, mwAlb, mwAlbLin, mwHeight, mwIsWater, mwIsTree);
          }
          vec3 mwCol = linearToSrgb(toneMapEditorial(mwLin * 1.10));

          if (uMistDensity > 0.005) {
            float mistY = uTransparentBg > 0.5 ? vScreenUv.y : mapUv.y;
            float horizonT = smoothstep(0.60, 1.0, mistY);
            float valleyMist = (1.0 - smoothstep(0.02, 0.20, mwHeight)) * smoothstep(0.36, 0.88, mistY);
            float mistAmt = clamp((horizonT * 0.48 + valleyMist * 0.30) * uMistDensity * mix(1.0, 0.25, mwZoomT), 0.0, 0.36);
            mwCol = mix(mwCol, uMistColor, mistAmt);
          }

          gl_FragColor = vec4(clamp(mwCol, 0.0, 1.0), 1.0);
          return;
        }

        // Pixel Art Iso UV quantization
        vec2 sampleUv = mapUv;
        if (uDaMode > 2.5) {
          float pGrid = 440.0;
          sampleUv = (floor(mapUv * pGrid) + 0.5) / pGrid;
        }

        bool isLigneClaire = (uDaMode > 0.5 && uDaMode < 1.5);
        float zoomT = smoothstep(1.15, 4.8, uZoom);
        float regionalT = 1.0 - smoothstep(0.18, 0.82, uZoom);

        // 1. Decode G-Buffer cleanly
        vec3 haoRaw = texture2D(uHeightAoMap, sampleUv).rgb;
        bool undoGamma = needsSrgbDataUndo();
        float heightVal = undoGamma ? pow(max(haoRaw.r, 0.0), 2.2) : haoRaw.r;
        float rawAo     = undoGamma ? pow(max(haoRaw.g, 0.0), 2.2) : haoRaw.g;

        vec3 albSrgb = texture2D(uAlbedoMap, sampleUv).rgb;
        vec3 N = decodeNormal(sampleUv);

        // Detect transparent/empty background pixels outside tile diamond (exact AO=0 mask on IGN synth)
        // Threshold 0.42 (< 0.50 bilinear midpoint) seals 1px diagonal cracks while albedo/normal extend +4.5 m past clip!
        float emptyAoThresh = uTransparentBg > 0.5 ? 0.42 : 0.14;
        float isEmptyBg = (uPackVersion < 0.5)
          ? step(rawAo, emptyAoThresh)
          : step(length(albSrgb), 0.024) * step(heightVal, 0.005);
        if (isEmptyBg > 0.5) {
          if (uTransparentBg > 0.5) discard;
          float paperGrain = (noise2(gl_FragCoord.xy * 0.35) - 0.5) * 0.020;
          gl_FragColor = vec4(clamp(paperBg + paperGrain, 0.0, 1.0), 1.0);
          return;
        }

        // Seamless multi-tile compositing: suppress edge-ink & bilinear #000 AO dip near outer tile diamond border
        vec2 refTexelVec = uTransparentBg > 0.5 ? max(uTexelSize, vec2(1.0 / 1536.0)) : uTexelSize;
        float onTileOuterEdge = 0.0;
        if (uTransparentBg > 0.5 && uPackVersion < 0.5) {
          vec2 bOff = refTexelVec * 2.6;
          vec2 dOff = refTexelVec * 1.9;
          float eR  = step(texture2D(uHeightAoMap, clamp(sampleUv + vec2(bOff.x, 0.0), vec2(0.0), vec2(1.0))).g, 0.68);
          float eL  = step(texture2D(uHeightAoMap, clamp(sampleUv - vec2(bOff.x, 0.0), vec2(0.0), vec2(1.0))).g, 0.68);
          float eU  = step(texture2D(uHeightAoMap, clamp(sampleUv + vec2(0.0, bOff.y), vec2(0.0), vec2(1.0))).g, 0.68);
          float eD  = step(texture2D(uHeightAoMap, clamp(sampleUv - vec2(0.0, bOff.y), vec2(0.0), vec2(1.0))).g, 0.68);
          float eUR = step(texture2D(uHeightAoMap, clamp(sampleUv + vec2(dOff.x, dOff.y), vec2(0.0), vec2(1.0))).g, 0.68);
          float eUL = step(texture2D(uHeightAoMap, clamp(sampleUv + vec2(-dOff.x, dOff.y), vec2(0.0), vec2(1.0))).g, 0.68);
          float eDR = step(texture2D(uHeightAoMap, clamp(sampleUv + vec2(dOff.x, -dOff.y), vec2(0.0), vec2(1.0))).g, 0.68);
          float eDL = step(texture2D(uHeightAoMap, clamp(sampleUv + vec2(-dOff.x, -dOff.y), vec2(0.0), vec2(1.0))).g, 0.68);
          onTileOuterEdge = clamp(eR + eL + eU + eD + eUR + eUL + eDR + eDL, 0.0, 1.0);
          if (onTileOuterEdge > 0.5 && rawAo < 0.92) {
            rawAo = max(rawAo, 0.95);
          }
        }
        float aoFloor = uPackVersion >= 1.5 ? 0.54 : 0.74;
        float aoVal   = mix(aoFloor, 1.0, clamp(rawAo, 0.0, 1.0));

        // All-Zoom Crisp Edge-Aware Sharpening (subtle optical micro-clarity on 4K Miniworld; stronger detail recovery on IGN synth)
        if (uDaMode < 2.5) {
          if (uIsMiniworld > 0.5) {
            float miniSharpAmt = mix(0.22, 0.34, zoomT);
            vec2 sOff = uAlbedoTexelSize * mix(0.85, 0.65, zoomT);
            vec3 aN1 = texture2D(uAlbedoMap, clamp(sampleUv + vec2(sOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
            vec3 aN2 = texture2D(uAlbedoMap, clamp(sampleUv - vec2(sOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
            vec3 aN3 = texture2D(uAlbedoMap, clamp(sampleUv + vec2(0.0, sOff.y), vec2(0.001), vec2(0.999))).rgb;
            vec3 aN4 = texture2D(uAlbedoMap, clamp(sampleUv - vec2(0.0, sOff.y), vec2(0.001), vec2(0.999))).rgb;
            vec3 avgA = (aN1 + aN2 + aN3 + aN4) * 0.25;
            vec3 detail = clamp(albSrgb - avgA, vec3(-0.08), vec3(0.08));
            albSrgb = clamp(albSrgb + detail * miniSharpAmt, 0.0, 1.0);
          } else {
            float sharpAmt = mix(0.28, 0.46, max(zoomT, regionalT * 0.90));
            vec2 sOff = uTexelSize * mix(0.58, 0.38, zoomT);
            vec3 aN1 = texture2D(uAlbedoMap, clamp(sampleUv + vec2(sOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
            vec3 aN2 = texture2D(uAlbedoMap, clamp(sampleUv - vec2(sOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
            vec3 aN3 = texture2D(uAlbedoMap, clamp(sampleUv + vec2(0.0, sOff.y), vec2(0.001), vec2(0.999))).rgb;
            vec3 aN4 = texture2D(uAlbedoMap, clamp(sampleUv - vec2(0.0, sOff.y), vec2(0.001), vec2(0.999))).rgb;
            vec3 avgA = (aN1 + aN2 + aN3 + aN4) * 0.25;
            vec3 detail = clamp(albSrgb - avgA, vec3(-0.13), vec3(0.13));
            albSrgb = clamp(albSrgb + detail * sharpAmt, 0.0, 1.0);
          }
        }

        // 2. REAL SHOM / IGN LITTO3D BATHYMETRIC TIDAL WATER & HIGH-DETAIL FORESHORE UNCOVERING
        vec4 bathyInfo = sampleCleanBathy(sampleUv);
        float tidalCov = bathyInfo.x;
        float zZh = bathyInfo.y;
        float oysterCov = bathyInfo.z;
        float inlandCov = abs(bathyInfo.w);
        float isSiltyEstuary = bathyInfo.w < -0.05 ? 1.0 : 0.0;
        // Eliminate faint 1-px diagonal tile border hairline when tidal foreshore touches the outer diamond clip
        if (tidalCov > 0.08 && onTileOuterEdge > 0.5) {
          tidalCov = 1.0;
        }
        float waterDepth = uTideHeightM - zZh; // > 0 = submerged, <= 0 = uncovered at this exact date & hour!

        float isSubmergedTidal = 0.0;
        float isUncoveredWet = 0.0;
        float wetFactor = 0.0;
        float shoreFoam = 0.0;
        float puddleMask = 0.0;
        vec2 foreshoreSlopePerturb = vec2(0.0);

        if (tidalCov > 0.08) {
          // Zoom-adaptive micro-detail scale (1:1 world-continuous mosaicUv -> zero tile seams at any zoom!)
          float detailVis = smoothstep(0.14, 1.25, uZoom);
          float ultraVis  = smoothstep(0.55, 2.40, uZoom);

          // Sample subtle local zZh gradient so ripples, swash ridges & drainage rivulets follow real coastal topography
          vec2 bStep = uTexelSize * 2.5;
          vec4 bRx = sampleCleanBathy(clamp(sampleUv + vec2(bStep.x, 0.0), vec2(0.002), vec2(0.998)));
          vec4 bLx = sampleCleanBathy(clamp(sampleUv - vec2(bStep.x, 0.0), vec2(0.002), vec2(0.998)));
          vec4 bUy = sampleCleanBathy(clamp(sampleUv + vec2(0.0, bStep.y), vec2(0.002), vec2(0.998)));
          vec4 bDy = sampleCleanBathy(clamp(sampleUv - vec2(0.0, bStep.y), vec2(0.002), vec2(0.998)));
          float zSmooth = (
            zZh * 2.0 +
            mix(zZh, bRx.y, step(0.5, bRx.x)) +
            mix(zZh, bLx.y, step(0.5, bLx.x)) +
            mix(zZh, bUy.y, step(0.5, bUy.x)) +
            mix(zZh, bDy.y, step(0.5, bDy.x))
          ) / 6.0;
          float gzX = mix(zZh, bRx.y, step(0.5, bRx.x)) - mix(zZh, bLx.y, step(0.5, bLx.x));
          float gzY = mix(zZh, bUy.y, step(0.5, bUy.x)) - mix(zZh, bDy.y, step(0.5, bDy.x));
          float gradMag = length(vec2(gzX, gzY));
          vec2 shoreDir = gradMag > 0.004 ? normalize(vec2(gzX, gzY)) : vec2(0.7071, 0.7071);
          vec2 shoreTan = vec2(-shoreDir.y, shoreDir.x);

          // Multi-scale organic foreshore relief & grain (macro bars ~25 m, meso ripples ~3 m, fine sand/shell ~0.35 m)
          float bedMacro   = fbm(mosaicUv * 12.0);
          float bedMeso    = fbm(mosaicUv * 54.0 + vec2(3.1, -1.7));
          float bedFine    = noise2(mosaicUv * 210.0) * 0.58 + noise2(mosaicUv * 460.0) * 0.42;
          float microGrain = (noise2(mosaicUv * 1150.0) * 0.55 + noise2(mosaicUv * 2350.0) * 0.45) - 0.5;

          // Anisotropic wave-carved tidal sand ripples (rides de marée ~1.8..3.8 m spacing, warped gently along contours)
          vec2 rCoord = vec2(dot(mosaicUv, shoreDir), dot(mosaicUv, shoreTan));
          float rippleWarp = (bedMeso - 0.5) * 1.45 + (bedMacro - 0.5) * 0.9;
          float ripplePhase = rCoord.x * 220.0 + rippleWarp * 9.5 + zSmooth * 18.0;
          float sandRipple  = sin(ripplePhase) * 0.5 + 0.5;
          float rippleDeriv = cos(ripplePhase);
          float rippleFine  = sin(rCoord.x * 580.0 + bedFine * 5.0) * 0.5 + 0.5;

          // Organic shoreline micro-relief (+/- 5 cm) so waterline follows natural sand ripples & micro-hollows
          float shoreMicro = (bedMeso - 0.5) * 0.075 + (bedFine - 0.5) * 0.032 + (sandRipple - 0.5) * 0.022 * detailVis;
          float effDepth = (uTideHeightM - zSmooth) + shoreMicro;
          float dryHeight = max(0.0, -effDepth);

          // Smooth sand vs estuarine silt/mudflat transition (wide organic transition -> zero hard brown blocks!)
          float sandMask = smoothstep(1.55, 2.95, zSmooth + (bedMacro - 0.5) * 0.65 + (bedMeso - 0.5) * 0.24);

          // 2a. RICH AQUITAINE BEACH & SANDBANK PALETTE (matches crisp pale upper beach & deepens gracefully to wet foreshore)
          float upperWarmth = smoothstep(2.9, 4.25, zSmooth + (bedMacro - 0.5) * 0.35);
          vec3 paleBeachSand = mix(vec3(0.90, 0.85, 0.72), vec3(0.84, 0.77, 0.62), bedMeso);
          vec3 goldBankSand  = mix(vec3(0.84, 0.76, 0.59), vec3(0.77, 0.68, 0.51), bedMeso);
          vec3 drySand = mix(goldBankSand, paleBeachSand, upperWarmth);
          // Wind-blown sand undulations & fine quartz/shell micro-grain at close zoom
          drySand += vec3(0.032, 0.028, 0.020) * (bedFine - 0.5) * (0.55 + 0.45 * detailVis);
          drySand += vec3(0.048, 0.044, 0.036) * microGrain * ultraVis;
          // Sun-catching sand-ripple highlights & warm ochre troughs
          drySand *= 1.0 + (sandRipple - 0.5) * 0.065 * detailVis + (rippleFine - 0.5) * 0.028 * ultraVis;

          // Subtle organic high-tide wrack line (laisse de haute mer: dried zostera & shell strandline around +3.85..+4.18 m ZH)
          float wrackBand = smoothstep(3.75, 3.96, zSmooth + (bedMeso - 0.5) * 0.14) *
                            (1.0 - smoothstep(4.02, 4.26, zSmooth + (bedMeso - 0.5) * 0.14));
          float wrackTufts = smoothstep(0.54, 0.82, noise2(rCoord * vec2(190.0, 520.0) + bedFine * 2.5));
          drySand = mix(drySand, vec3(0.56, 0.50, 0.39), wrackBand * wrackTufts * (0.28 + 0.38 * detailVis));

          // Saturated wet-sand & damp mid-foreshore tones (rich amber-bronze -> satin ochre -> dry gold)
          vec3 satWetSand  = mix(vec3(0.54, 0.46, 0.34), vec3(0.47, 0.40, 0.30), bedMeso);
          vec3 dampMidSand = mix(vec3(0.71, 0.63, 0.48), vec3(0.64, 0.55, 0.41), bedFine);
          // Fine parallel tide-recession swash ridges along the damp slope
          float swashBands = smoothstep(0.72, 0.94, sin(dryHeight * 34.0 + bedMeso * 5.2) * 0.5 + 0.5) *
                             smoothstep(0.65, 0.08, dryHeight) * detailVis;
          vec3 wetSand = mix(dampMidSand, satWetSand, smoothstep(0.58, 0.04, dryHeight));
          wetSand = mix(wetSand, satWetSand * 0.88, swashBands * 0.35);
          wetSand += vec3(0.035, 0.030, 0.024) * microGrain * ultraVis;

          float wetBlend = smoothstep(0.85, 0.02, dryHeight);
          vec3 sandCol = mix(drySand, wetSand, wetBlend);

          // 2b. FINE ESTUARINE MUDFLATS (SLIKKE / VASIÈRES), DENDRITIC RUNNELS & FIBROUS EELGRASS (ZOSTÈRES)
          vec3 siltLight = mix(vec3(0.61, 0.56, 0.45), vec3(0.53, 0.50, 0.41), bedMeso);
          vec3 siltDark  = mix(vec3(0.42, 0.41, 0.34), vec3(0.35, 0.36, 0.31), bedFine);
          vec3 mudCol = mix(siltDark, siltLight, smoothstep(0.25, 0.85, bedMacro * 0.6 + bedMeso * 0.4));
          // Fine fibrous silt ripples & micro-texture
          mudCol *= 1.0 + (sandRipple - 0.5) * 0.045 * detailVis + microGrain * 0.045 * ultraVis;

          // Delicate wispy eelgrass beds (herbiers de zostères) - fine organic tufts instead of coarse blobs!
          float zosMacro = fbm(mosaicUv * 22.0 + vec2(4.2, -3.1));
          float zosFibers = noise2(mosaicUv * 185.0 + vec2(bedMeso * 3.0)) * 0.6 + noise2(mosaicUv * 430.0) * 0.4;
          float zostereMask = smoothstep(0.48, 0.72, zosMacro) * smoothstep(0.32, 0.74, zosFibers) *
                              (1.0 - sandMask * 0.88) * smoothstep(2.60, 1.05, zSmooth);
          vec3 zostereCol = mix(vec3(0.27, 0.36, 0.25), vec3(0.36, 0.44, 0.29), bedFine);
          mudCol = mix(mudCol, zostereCol, zostereMask * (0.48 + 0.24 * detailVis));

          // Fine branching tidal drainage veinlets / esteys trickling downhill across exposed mudflats
          float rillField1 = abs(fbm(mosaicUv * 42.0 + vec2(bedMacro * 1.4, -bedMacro * 1.1)) - 0.5) * 2.0;
          float rillField2 = abs(noise2(mosaicUv * 135.0 + vec2(bedMeso * 2.2)) - 0.5) * 2.0;
          float rillMask = (1.0 - smoothstep(0.0, 0.075, rillField1)) * 0.75 +
                           (1.0 - smoothstep(0.0, 0.095, rillField2)) * 0.45 * detailVis;
          rillMask = clamp(rillMask, 0.0, 1.0) * (1.0 - sandMask * 0.65) * smoothstep(1.35, 0.05, dryHeight);
          mudCol = mix(mudCol, vec3(0.29, 0.44, 0.46), rillMask * 0.58);

          vec3 foreshoreCol = mix(mudCol, sandCol, sandMask);

          // 2c. GLISTENING RESIDUAL TIDAL PUDDLES (FLAQUES D'ESTRAN) trapped in wet foreshore hollows
          float hollowNoise = fbm(mosaicUv * 68.0 + vec2(-2.4, 5.1));
          float hollowFine  = noise2(mosaicUv * 190.0);
          puddleMask = smoothstep(0.64, 0.76, hollowNoise * 0.75 + hollowFine * 0.25) *
                       smoothstep(0.55, 0.04, dryHeight) *
                       (1.0 - smoothstep(0.0, 0.06, effDepth)) *
                       (0.35 + 0.65 * detailVis);
          puddleMask = max(puddleMask, rillMask * 0.85);
          vec3 puddleCol = mix(foreshoreCol * vec3(0.76, 0.86, 0.90), vec3(0.36, 0.58, 0.62), 0.42);
          foreshoreCol = mix(foreshoreCol, puddleCol, puddleMask * 0.72);

          // Wet-sheen factor (strongest right along water's edge, inside puddles & drainage rills)
          wetFactor = clamp(max(smoothstep(0.62, 0.0, dryHeight) * 0.92, puddleMask), 0.0, 1.0) * tidalCov;

          // Subtle directional micro-normal tilt for sunlit sand ripples & drainage grooves
          float rippleReliefAmp = (0.09 * sandMask + 0.045 * (1.0 - sandMask)) * detailVis * (1.0 - puddleMask * 0.85);
          foreshoreSlopePerturb = shoreDir * (rippleDeriv * rippleReliefAmp) + shoreTan * ((bedFine - 0.5) * 0.035 * ultraVis);

          // 2d. OFFICIAL DDTM 33 OYSTER PARKS (parcs à huîtres): crisp to-scale iron tables, aisles & wooden pignots
          if (oysterCov > 0.10) {
            float rowVis = smoothstep(0.18, 1.15, uZoom);
            // Aligned with Bassin oyster concessions (~2.4 m parallel iron rack rows & access bays)
            vec2 oUv = vec2(mosaicUv.x * 0.94 + mosaicUv.y * 0.34, -mosaicUv.x * 0.34 + mosaicUv.y * 0.94);
            float rowWave = sin(oUv.y * 1280.0);
            float bayBreak = smoothstep(0.05, 0.13, abs(fract(oUv.x * 20.0) - 0.5));
            float tableRow = smoothstep(-0.12, 0.32, rowWave) * bayBreak;
            float bagDetail = noise2(oUv * vec2(1900.0, 680.0));

            vec3 oysterRack = mix(vec3(0.23, 0.25, 0.22), vec3(0.34, 0.32, 0.27), bagDetail);
            vec3 oysterAisle = mix(vec3(0.45, 0.48, 0.44), vec3(0.34, 0.44, 0.46), clamp(wetFactor + 0.2, 0.0, 1.0));
            vec3 parkMacro = mix(vec3(0.34, 0.36, 0.32), vec3(0.42, 0.44, 0.39), bedFine);
            vec3 parkDetail = mix(oysterAisle, oysterRack, tableRow);
            vec3 parkCol = mix(parkMacro, parkDetail, rowVis * 0.88);

            // Crisp wooden boundary stakes (pignots) along parcel fringes
            float pignot = smoothstep(0.24, 0.55, oysterCov) * (1.0 - smoothstep(0.55, 0.86, oysterCov));
            parkCol = mix(parkCol, vec3(0.38, 0.29, 0.20), pignot * 0.40);

            foreshoreCol = mix(foreshoreCol, parkCol, clamp(oysterCov * 0.92, 0.0, 1.0));
          }

          // 2e. PHYSICALLY GROUNDED WATER BODY & ANIMATED RISING/RECEDING SWASH SHORELINE
          // Gentle lapping swash motion along the very edge (0..22 cm depth)
          float swashWave = sin(effDepth * 24.0 - uTime * 1.1 + bedMeso * 4.5) * 0.5 + 0.5;
          float dPos = max(0.0, effDepth);

          // Translucent Bassin jade-turquoise shallows -> coastal cerulean-teal -> deep Atlantic marine blue
          vec3 shallowWaterCol = vec3(0.40, 0.67, 0.67);
          vec3 midWaterCol     = vec3(0.19, 0.49, 0.61);
          vec3 deepWaterCol    = vec3(0.09, 0.25, 0.44);
          vec3 waterBody = mix(shallowWaterCol, midWaterCol, smoothstep(0.18, 1.55, dPos));
          waterBody = mix(waterBody, deepWaterCol, smoothstep(1.45, 3.85, dPos));
          waterBody *= 0.96 + 0.08 * bedMacro;

          // Lambert-Beer crystal-clear shallow water: submerged sand ripples & channels remain legible down to ~0.75 m!
          float waterOpacity = 1.0 - exp(-dPos * 2.95);
          vec3 submergedCol = mix(foreshoreCol * vec3(0.84, 0.96, 1.00), waterBody, clamp(waterOpacity * 0.94 + 0.06, 0.0, 1.0));

          // Ultra-smooth glassy waterline transition (tight & crisp at close zoom, silky anti-aliased at regional zoom!)
          float edgeBand = mix(0.12, 0.045, detailVis);
          float subMask = smoothstep(-edgeBand * 0.6, edgeBand, effDepth);
          vec3 tidalSurfaceCol = mix(foreshoreCol, submergedCol, subMask);

          // Delicate double-laced foamy swash meniscus (fine, to-scale foam bubbles hugging the moving waterline!)
          float foamCell = noise2(mosaicUv * 360.0 + vec2(uTime * 0.14, -uTime * 0.09)) * 0.6 +
                           noise2(mosaicUv * 820.0 + vec2(-uTime * 0.08, uTime * 0.11)) * 0.4;
          float primaryEdge = smoothstep(-0.015, 0.025, effDepth) * (1.0 - smoothstep(0.03, mix(0.16, 0.09, detailVis), effDepth));
          float secondSwash = smoothstep(0.06, 0.12, effDepth) * (1.0 - smoothstep(0.12, 0.24, effDepth)) *
                              smoothstep(0.55, 0.92, swashWave) * 0.55;
          shoreFoam = clamp(primaryEdge + secondSwash, 0.0, 1.0) * smoothstep(0.32, 0.70, foamCell) * tidalCov;
          tidalSurfaceCol = mix(tidalSurfaceCol, vec3(0.95, 0.97, 0.97), shoreFoam * 0.56);

          // Blend cleanly into dry land albedo along the 1-texel shoreline mask WITHOUT bleeding raw encoding rgb(42, gEnc, 192)!
          vec3 cleanLandAlb = albSrgb;
          if (tidalCov < 0.98) {
            vec2 tc0 = floor(sampleUv / max(uTexelSize, vec2(1e-5)) - 0.5);
            vec2 u00 = clamp((tc0 + vec2(0.5, 0.5)) * uTexelSize, vec2(0.001), vec2(0.999));
            vec2 u10 = clamp((tc0 + vec2(1.5, 0.5)) * uTexelSize, vec2(0.001), vec2(0.999));
            vec2 u01 = clamp((tc0 + vec2(0.5, 1.5)) * uTexelSize, vec2(0.001), vec2(0.999));
            vec2 u11 = clamp((tc0 + vec2(1.5, 1.5)) * uTexelSize, vec2(0.001), vec2(0.999));
            vec3 a00 = texture2D(uAlbedoMap, u00).rgb;
            vec3 a10 = texture2D(uAlbedoMap, u10).rgb;
            vec3 a01 = texture2D(uAlbedoMap, u01).rgb;
            vec3 a11 = texture2D(uAlbedoMap, u11).rgb;
            vec3 h00c = texture2D(uHeightAoMap, u00).rgb;
            vec3 h10c = texture2D(uHeightAoMap, u10).rgb;
            vec3 h01c = texture2D(uHeightAoMap, u01).rgb;
            vec3 h11c = texture2D(uHeightAoMap, u11).rgb;
            bool nearW = max(max(h00c.b, h10c.b), max(h01c.b, h11c.b)) > 0.46;
            float l00 = 1.0 - decodeBathyTexel(h00c.b, h00c.r, a00, nearW).x;
            float l10 = 1.0 - decodeBathyTexel(h10c.b, h10c.r, a10, nearW).x;
            float l01 = 1.0 - decodeBathyTexel(h01c.b, h01c.r, a01, nearW).x;
            float l11 = 1.0 - decodeBathyTexel(h11c.b, h11c.r, a11, nearW).x;
            float lSum = l00 + l10 + l01 + l11;
            if (lSum > 0.5) {
              cleanLandAlb = (a00 * l00 + a10 * l10 + a01 * l01 + a11 * l11) / lSum;
            }
          }
          albSrgb = mix(cleanLandAlb, tidalSurfaceCol, smoothstep(0.08, 0.92, tidalCov));
          isSubmergedTidal = subMask * tidalCov;
          isUncoveredWet = (1.0 - subMask) * tidalCov;
        }

        // Unified world-continuous Garonne/Estuaire golden-silt water pigment (eliminates tile-to-tile water seams!)
        if (inlandCov > 0.15) {
          float riverFlow = fbm(mosaicUv * 18.0 + vec2(1.7, -2.3));
          float riverSwell = fbm(mosaicUv * 44.0 + vec2(-3.1, 2.6));
          float siltFine = noise2(mosaicUv * 95.0);
          if (isSiltyEstuary > 0.5) {
            vec3 garonneBase = mix(vec3(0.58, 0.47, 0.33), vec3(0.65, 0.54, 0.38), riverFlow * 0.65 + riverSwell * 0.35);
            garonneBase += vec3(0.018, 0.014, 0.009) * (siltFine - 0.5);
            // Preserve crisp bright boats, piers & wakes painted above the water on Miniworld tiles
            float albMaxC = max(albSrgb.r, max(albSrgb.g, albSrgb.b));
            float albMinC = min(albSrgb.r, min(albSrgb.g, albSrgb.b));
            float isBoatOrWake = uIsMiniworld * smoothstep(0.68, 0.84, albMaxC) * (1.0 - smoothstep(0.14, 0.28, albMaxC - albMinC));
            float unifyW = smoothstep(0.20, 0.68, inlandCov) * (1.0 - isBoatOrWake * 0.85);
            albSrgb = mix(albSrgb, garonneBase, unifyW);
          } else {
            // Gentle calm deep-freshwater tonal variation on lakes & rivers
            albSrgb *= 0.96 + 0.08 * riverFlow;
          }
        }

        // Fallback water only at ground elevation and never on Miniworld slate roofs
        float isFallbackWater = (1.0 - uIsMiniworld) * step(heightVal, 0.12) * (1.0 - tidalCov) * (1.0 - inlandCov) * smoothstep(0.08, 0.18, albSrgb.b - albSrgb.r) * smoothstep(0.36, 0.58, albSrgb.b);
        float isWater = clamp(max(max(isSubmergedTidal, inlandCov), isFallbackWater), 0.0, 1.0);
        float isAnyTidal = max(max(tidalCov, inlandCov), isFallbackWater);
        float isGreen = (1.0 - isAnyTidal) * smoothstep(0.02, 0.10, albSrgb.g - max(albSrgb.r * 0.94, albSrgb.b));
        float isRoofRed = (1.0 - isAnyTidal) * smoothstep(0.12, 0.26, albSrgb.r - albSrgb.b) * smoothstep(0.06, 0.18, albSrgb.r - albSrgb.g);
        float albLuma = dot(albSrgb, vec3(0.299, 0.587, 0.114));
        float albSat = max(max(albSrgb.r, albSrgb.g), albSrgb.b) - min(min(albSrgb.r, albSrgb.g), albSrgb.b);
        float isAsphalt = (1.0 - isAnyTidal) * (1.0 - isGreen) * (1.0 - isRoofRed) * (1.0 - smoothstep(0.04, 0.10, albSat)) * smoothstep(0.32, 0.46, albLuma) * (1.0 - smoothstep(0.62, 0.74, albLuma));

        // Crisp Villes Vivantes Architectural & Canopy Silhouette Ink
        float tapScale = mix(uPackVersion >= 1.5 ? 0.65 : 0.72, 0.42, zoomT);
        vec2 dx = vec2(uTexelSize.x * tapScale, 0.0);
        vec2 dy = vec2(0.0, uTexelSize.y * tapScale);
        vec3 nR = decodeNormal(clamp(sampleUv + dx, vec2(0.001), vec2(0.999)));
        vec3 nL = decodeNormal(clamp(sampleUv - dx, vec2(0.001), vec2(0.999)));
        vec3 nU = decodeNormal(clamp(sampleUv + dy, vec2(0.001), vec2(0.999)));
        vec3 nD = decodeNormal(clamp(sampleUv - dy, vec2(0.001), vec2(0.999)));
        float nEdge = smoothstep(mix(0.42, 0.34, zoomT), mix(0.96, 0.78, zoomT), length(nR - nL) + length(nU - nD));

        float hR = decodeHeight(clamp(sampleUv + dx, vec2(0.001), vec2(0.999)));
        float hL = decodeHeight(clamp(sampleUv - dx, vec2(0.001), vec2(0.999)));
        float hU = decodeHeight(clamp(sampleUv + dy, vec2(0.001), vec2(0.999)));
        float hD = decodeHeight(clamp(sampleUv - dy, vec2(0.001), vec2(0.999)));
        float surfR = texture2D(uHeightAoMap, clamp(sampleUv + dx, vec2(0.001), vec2(0.999))).b;
        float surfL = texture2D(uHeightAoMap, clamp(sampleUv - dx, vec2(0.001), vec2(0.999))).b;
        float surfU = texture2D(uHeightAoMap, clamp(sampleUv + dy, vec2(0.001), vec2(0.999))).b;
        float surfD = texture2D(uHeightAoMap, clamp(sampleUv - dy, vec2(0.001), vec2(0.999))).b;

        float treeSilhouette = (uPackVersion < 0.5)
          ? smoothstep(0.42, 0.90, abs(surfR - surfL) + abs(surfU - surfD)) * step(0.65, max(max(surfR, surfL), max(surfU, surfD))) * (1.0 - onTileOuterEdge)
          : 0.0;
        float hEdge = smoothstep(mix(0.048, 0.036, zoomT), mix(0.140, 0.105, zoomT), abs(hR - hL) + abs(hU - hD));
        float isRoofPlane = smoothstep(0.55, 0.78, N.y) * smoothstep(0.025, 0.075, heightVal) * (1.0 - isGreen);
        float roofInternalMask = isRoofPlane * (1.0 - smoothstep(0.03, 0.12, hEdge));
        float archNEdge = nEdge * (1.0 - roofInternalMask * 0.95);
        float crispEdge = clamp(max(archNEdge * 0.72, hEdge * (1.0 - isGreen * 0.72) * 0.76), 0.0, 1.0) * (1.0 - onTileOuterEdge);

        // Preserve pure curated pigments on water/foreshore, Miniworld 2K tiles & Ligne Claire; apply DesLauriers wash on land in Gouache/Aquarelle
        vec3 harmonized = harmonizeEditorialPigment(albSrgb, mosaicUv, isAnyTidal);
        float harmWeight = (isLigneClaire || uIsMiniworld > 0.5)
          ? (uIsMiniworld > 0.5 ? 0.0 : (uPackVersion >= 1.5 ? 0.10 : 0.0))
          : ((uPackVersion >= 1.5 ? 0.22 : 0.65) * mix(1.0, 0.45, zoomT) * (1.0 - isAnyTidal));
        vec3 baseSrgb = mix(albSrgb, harmonized, harmWeight);

        // Zoom-Adaptive Crisp Miniature-Scale Micro-Detail Synthesis (skip on Miniworld 2K tiles which already carry true architectural detail)
        float groundDetailT = smoothstep(0.75, 3.4, uZoom) * (1.0 - uIsMiniworld);
        if (groundDetailT > 0.02 && uDaMode < 2.5) {
          float isGround = (1.0 - smoothstep(0.045, 0.11, heightVal)) * (1.0 - step(0.46, haoRaw.b)) * (1.0 - isWater);
          vec2 isoUv = vec2(mosaicUv.x * 0.7071 + mosaicUv.y * 0.7071, -mosaicUv.x * 0.7071 + mosaicUv.y * 0.7071);

          float grassFlow = noise2(vec2(isoUv.x * 420.0, isoUv.y * 1950.0)) - 0.5;
          float grassTuft = (noise2(mosaicUv * 2400.0) * 0.60 + noise2(mosaicUv * 4600.0) * 0.40) - 0.5;
          vec3 grassMicro = (vec3(0.75, 1.15, 0.52) * grassFlow * 0.075 + vec3(0.80, 1.10, 0.60) * grassTuft * 0.065) * isGround * isGreen * groundDetailT;

          float earthStroke = noise2(vec2(isoUv.x * 340.0, isoUv.y * 1550.0)) - 0.5;
          float gravelGrain = (noise2(mosaicUv * 2300.0) * 0.58 + noise2(mosaicUv * 4500.0) * 0.42) - 0.5;
          float isGroundMineral = isGround * (1.0 - isGreen) * (1.0 - isAsphalt);
          vec3 mineralMicro = (vec3(1.04, 0.96, 0.84) * earthStroke * 0.055 + vec3(1.00, 0.98, 0.94) * gravelGrain * 0.075) * isGroundMineral * groundDetailT;

          float roadGrain = (noise2(mosaicUv * 2800.0) * 0.65 + noise2(mosaicUv * 5200.0) * 0.35 - 0.5) * 0.055 * isAsphalt * groundDetailT;

          float tileWave = sin((mosaicUv.x * 1650.0 + mosaicUv.y * 920.0)) * 0.5 + 0.5;
          float roofMicro = (tileWave - 0.5) * 0.040 * isRoofRed * zoomT;
          float treeStipple = (noise2(mosaicUv * 1650.0) * 0.60 + noise2(mosaicUv * 3200.0) * 0.40 - 0.5) * 0.075 * isGreen * (1.0 - isGround) * zoomT;

          baseSrgb = clamp(baseSrgb + grassMicro + mineralMicro + vec3(roadGrain + roofMicro + treeStipple), 0.0, 1.0);
        }

        // Live Georeferenced Scenario: Official Copernicus EFFIS 2026 Gironde Burnt Areas (EPSG:2154 Lambert-93)
        float burnMaskFinal = 0.0;
        float burnCoreFinal = 0.0;
        float burnRimFinal = 0.0;
        float burnEdgeLine = 0.0;
        if (uScenarioMode > 0.5 && uScenarioMode < 1.5 && uHasBurnMask > 0.5) {
          // Exact inverse of worldOffsetToPanUv + ISO height parallax removal -> ground Lambert-93 (E, N)
          vec2 worldBurnEN = computeWorldLambert93(mosaicUv, heightVal);
          vec2 burnUv = vec2((worldBurnEN.x - 352256.0) / 81920.0, (worldBurnEN.y - 6381568.0) / 98304.0);

          if (burnUv.x >= 0.0 && burnUv.x <= 1.0 && burnUv.y >= 0.0 && burnUv.y <= 1.0) {
            vec2 bSamp = texture2D(uBurnMask, burnUv).rg;
            float bPerim = smoothstep(0.14, 0.58, bSamp.r);
            // Delicate editorial terracotta hairline along the exact EFFIS perimeter & unburnt enclaves
            burnEdgeLine = smoothstep(0.16, 0.46, bSamp.r) * (1.0 - smoothstep(0.54, 0.84, bSamp.r)) * (1.0 - isWater);
            if (bPerim > 0.005) {
              float bCore = smoothstep(0.14, 0.72, bSamp.g);
              float isProtected = clamp(isWater + isAnyTidal + isRoofRed * 0.95 + isAsphalt * 0.82, 0.0, 1.0);
              float isTreePix = step(0.58, haoRaw.b);
              float isVegPix = max(isTreePix, smoothstep(0.005, 0.075, baseSrgb.g - baseSrgb.r * 0.88));

              // Preserve 100% of real ortho/LiDAR terrain luminance (tracks, firebreaks, dunes, canopy crowns)
              // and remap into a luminous silver-ash / smoked-slate palette (never crushed black!)
              float srcLuma = dot(baseSrgb, vec3(0.299, 0.587, 0.114));
              // Expand mid-tone separation on dark Landes pines so every forest track & tree crown stays crisp
              float reliefLuma = clamp(pow(max(srcLuma, 0.001), 0.82) * 1.18, 0.14, 0.88);
              float ashGrain = (fbm(mosaicUv * 22.0) - 0.5) * 0.07 + (noise2(mosaicUv * 210.0) - 0.5) * 0.04;
              float lAsh = clamp(reliefLuma + ashGrain, 0.14, 0.86);

              // Cool silver-ash charcoal core (unmistakable vs green pines, yet every shadow & relief reads clearly)
              vec3 ashDark  = vec3(0.21, 0.20, 0.21);
              vec3 ashMid   = vec3(0.42, 0.39, 0.37);
              vec3 ashLight = vec3(0.68, 0.63, 0.58);
              vec3 ashCoreCol = lAsh < 0.45
                ? mix(ashDark, ashMid, smoothstep(0.14, 0.45, lAsh))
                : mix(ashMid, ashLight, smoothstep(0.45, 0.86, lAsh));

              // Warm translucent russet-ochre scorched pine transition belt ("pins roussis") preserving full texture
              vec3 singedCol = clamp(vec3(lAsh * 1.18 + 0.06, lAsh * 0.84 + 0.02, lAsh * 0.62), 0.16, 0.82);

              vec3 burnMapped = mix(singedCol, ashCoreCol, bCore);
              // Keep open sandy soils lightly ash-tinted; fully desaturate & ash-map vegetation/forest canopy
              float surfaceWeight = mix(0.62, 0.92, isVegPix) * (1.0 - isProtected);
              float effBurn = bPerim * surfaceWeight;
              baseSrgb = mix(baseSrgb, burnMapped, effBurn);
              burnMaskFinal = effBurn;
              burnCoreFinal = effBurn * bCore;
              burnRimFinal = effBurn * (1.0 - bCore);
            }
          }
        }

        // 3. Physical Linear-Space Lighting (Exact 44.8 deg N Solar Astronomy + Crisp Cast Shadows)
        // Harmonized to Miniworld 4K 15:30 golden-afternoon exposure so synth forests/suburbs blend seamlessly with LOD 2/3!
        vec3 albLin = srgbToLinear(baseSrgb);
        vec3 sunDirN = normalize(uSunDir);
        float dayElev = smoothstep(-0.04, 0.32, sunDirN.y);
        float goldenT = smoothstep(0.02, 0.18, sunDirN.y) * (1.0 - smoothstep(0.20, 0.48, sunDirN.y));
        // Keep true physical low-angle sun for long cast shadows, but lift daytime winter sun elevation floor
        // for diffuse N.L so flat terrain, vineyards & hills stay radiant like Miniworld 15:30 instead of crushing dark!
        vec3 litSunDirN = normalize(vec3(sunDirN.x, mix(sunDirN.y, max(sunDirN.y, 0.56), dayElev), sunDirN.z));
        // Sculpt micro-normal relief on exposed sand ripples & foreshore bars so raking sun catches every sand wave!
        vec3 Nlit = isUncoveredWet > 0.04
          ? normalize(N + vec3(foreshoreSlopePerturb.x, 0.0, foreshoreSlopePerturb.y) * isUncoveredWet)
          : N;
        float ndlRaw = dot(Nlit, litSunDirN);
        float ndlCrisp = clamp(ndlRaw, 0.0, 1.0);
        float ndlWrap  = clamp((ndlRaw + 0.34) / 1.34, 0.0, 1.0);

        float effMiniLand = uIsMiniworld * (1.0 - isWater);
        float castShadow = 1.0;
        float shadowDistNorm = 0.0;
        if (effMiniLand < 0.99) {
          if (uPackVersion >= 1.5) {
            vec3 cyclesSunDir = normalize(uBakedSunDir);
            float cyclesNdl = max(0.0, dot(Nlit, cyclesSunDir));
            float cyclesVis = cyclesNdl > 0.08 ? clamp(haoRaw.b / cyclesNdl, 0.0, 1.0) : 1.0;
            float cyclesCastShadow = mix(1.0, cyclesVis, clamp(uShadowStrength * 0.94, 0.0, 0.94));
            float sunAlign = smoothstep(0.82, 0.985, dot(sunDirN, cyclesSunDir));
            vec2 liveRes = sunAlign < 0.99 ? computeSoftCastShadow(sampleUv, heightVal, 0.0, isWater, isLigneClaire) : vec2(cyclesCastShadow, 0.15);
            castShadow = mix(liveRes.x, cyclesCastShadow, sunAlign);
            shadowDistNorm = mix(liveRes.y, 0.15, sunAlign);
          } else {
            vec2 shadowRes = computeSoftCastShadow(sampleUv, heightVal, haoRaw.b, isWater, isLigneClaire);
            castShadow = shadowRes.x;
            shadowDistNorm = shadowRes.y;
          }
        }

        float grazingSun = smoothstep(0.55, 0.10, sunDirN.y);
        float isTreeCanopy = (uPackVersion < 0.5) ? step(0.70, haoRaw.b) : 0.0;
        float isFoliage = clamp(max(isTreeCanopy, isGreen * (1.0 - isWater)), 0.0, 1.0);
        // Softer wrap on 3D tree crowns so sunlit upper-left canopy glows warm emerald while underside keeps lush depth
        float directLit = mix(ndlWrap, ndlCrisp, isTreeCanopy > 0.5 ? 0.36 : (isLigneClaire ? 0.68 : 0.50)) * castShadow;

        vec3 sunLin    = srgbToLinear(uSunColor);
        vec3 skyLin    = srgbToLinear(uSkyColor);
        vec3 shadowLin = srgbToLinear(uShadowTint);

        float hemiUp = clamp(Nlit.y * 0.5 + 0.5, 0.0, 1.0);
        vec3 warmAmbBounce = mix(shadowLin * 0.96, vec3(0.46, 0.44, 0.38), 0.24 * dayElev);
        vec3 hemiAmb = mix(warmAmbBounce, skyLin * 1.04, hemiUp) * (uAmbientPower * 0.92 * aoVal);
        vec3 sunContrib = sunLin * (directLit * uSunPower * (isLigneClaire ? 1.56 : 1.66));

        vec3 stdLitLin = albLin * (hemiAmb + sunContrib);

        // Miniworld-matched golden-afternoon foliage sculpture on 3D tree crowns & forests (0 EUR!)
        // Matches the exact rich olive-emerald sunlit tops & deep dark forest shadow pockets of LOD 3 Bordeaux trees!
        if (isFoliage > 0.05 && uIsMiniworld < 0.5 && burnMaskFinal < 0.15) {
          float crownSun = smoothstep(0.24, 0.86, directLit) * dayElev;
          float crownTuft = noise2(mosaicUv * 420.0) * 0.55 + noise2(mosaicUv * 1050.0) * 0.45;
          // Deepen underside/mid-crown into velvety dark Bordeaux foliage while keeping warm sunlit olive crests
          float crownDepth = mix(0.56, 0.90, crownSun) * (0.90 + 0.20 * crownTuft);
          vec3 shapedTree = stdLitLin * vec3(0.96, 0.88, 0.82) * crownDepth;
          // Subtle warm 15:30 sunlit olive-gold catchlight on top-left tips (never fluorescent yellow-green!)
          shapedTree += albLin * vec3(0.10, 0.11, 0.03) * pow(crownSun, 1.45) * (0.75 + 0.45 * crownTuft);
          // Calm over-saturated green peaks toward natural photographic olive-emerald
          float tLuma = dot(shapedTree, vec3(0.299, 0.587, 0.114));
          shapedTree = mix(vec3(tLuma), shapedTree, 0.82);
          float treeWeight = mix(0.42, 0.92, isTreeCanopy) * isFoliage;
          stdLitLin = mix(stdLitLin, shapedTree, treeWeight);
        }

        // Balanced Atmospheric Shadow Chromatics (prevents dark charcoal blotches on Floirac/Cenon hills!)
        float shadowFactor = 1.0 - smoothstep(isLigneClaire ? 0.14 : 0.10, isLigneClaire ? 0.54 : 0.62, directLit);
        vec3 nearShadowHue = isLigneClaire ? vec3(0.28, 0.33, 0.43) : vec3(0.24, 0.33, 0.44);
        vec3 farSkyBounce  = mix(vec3(0.36, 0.44, 0.54), shadowLin * 1.15, 0.50);
        vec3 shadowHue = mix(nearShadowHue, farSkyBounce, smoothstep(0.05, 0.75, shadowDistNorm));
        vec3 coolBounce = albLin * shadowHue * (mix(0.34, 0.50, shadowDistNorm) * aoVal);
        vec3 nearMult = isLigneClaire ? vec3(0.74, 0.79, 0.88) : vec3(0.82, 0.88, 0.98);
        vec3 farMult  = isLigneClaire ? vec3(0.82, 0.88, 0.96) : vec3(0.89, 0.94, 1.04);
        vec3 shadowMult = mix(nearMult, farMult, smoothstep(0.08, 0.80, shadowDistNorm));
        stdLitLin = mix(stdLitLin, stdLitLin * shadowMult + coolBounce * 0.28, shadowFactor * mix(0.56, 0.42, grazingSun * shadowDistNorm));

        // Option A Miniworld 4K Maquette Lighting:
        // Preserves 100% of Gemini's jewel-like sculpted architectural shadows & golden craft with ZERO misaligned ray-marched shadows,
        // while responding smoothly to real-time solar hour (bright afternoon daylight -> golden sunset -> cool twilight/night)!
        vec3 miniNoonGrade   = vec3(1.00, 1.00, 1.00);
        vec3 miniGoldenGrade = vec3(1.12, 0.92, 0.76);
        vec3 miniNightGrade  = vec3(0.18, 0.24, 0.38);
        vec3 miniGrade = mix(miniNightGrade, mix(miniNoonGrade, miniGoldenGrade, goldenT * 0.65), dayElev);
        // Gentle macro terrain slope shading only (keeps hills readable without cutting across facades)
        float miniExposure = mix(0.36, 1.04, dayElev);
        vec3 miniLitLin = albLin * miniGrade * miniExposure;

        vec3 litLin = mix(stdLitLin, miniLitLin, effMiniLand);

        // Subtle sunlit warm cream catchlight on sun-facing roof ridges
        float sunRidge = nEdge * smoothstep(0.42, 0.88, directLit) * (1.0 - isAnyTidal) * (1.0 - isGreen) * (1.0 - uIsMiniworld);
        litLin += sunLin * (sunRidge * mix(0.09, 0.05, zoomT));

        // 4. PHYSICALLY TO-SCALE AERIAL WATER OPTICS (Micro-Capillary Wave Normals + Schlick Fresnel + Pinpoint Glint)
        vec3 viewDir = normalize(mix(vec3(0.0, 0.72, 0.69), vec3(0.0, 0.99, 0.14), uIsPlan));
        if (isWater > 0.04) {
          // Zoom-filtered micro-capillary normal perturbation (silky calm at regional zoom, delicate natural wind-ripples up close!)
          float rippleAmp = mix(0.018, 0.085, smoothstep(0.35, 2.2, uZoom));
          float epsW = mix(0.0014, 0.00055, zoomT);
          float hC = evalCapillaryWaveHeight(mosaicUv, uTime);
          float hX = evalCapillaryWaveHeight(mosaicUv + vec2(epsW, 0.0), uTime);
          float hY = evalCapillaryWaveHeight(mosaicUv + vec2(0.0, epsW), uTime);
          vec2 gradW = vec2(hX - hC, hY - hC) / max(epsW, 1e-4);
          vec3 Nw = normalize(vec3(-gradW.x * rippleAmp * 0.014, 1.0, -gradW.y * rippleAmp * 0.014));

          // Schlick Fresnel sky reflection (gentle aerial water mirror)
          float ndv = clamp(dot(Nw, viewDir), 0.0, 1.0);
          float fresnel = clamp(0.03 + 0.32 * pow(1.0 - ndv, 4.2), 0.0, 0.38);

          // Crisp sunlit wavelet shading + tight pinpoint Blinn-Phong sun glint
          vec3 H = normalize(sunDirN + viewDir);
          float ndh = clamp(dot(Nw, H), 0.0, 1.0);
          float specPow = mix(95.0, 180.0, zoomT);
          float glint = pow(ndh, specPow) * smoothstep(0.10, 0.52, sunDirN.y) * mix(0.18, 0.52, smoothstep(0.35, 2.0, uZoom));
          float waveLight = (dot(Nw, sunDirN) - dot(vec3(0.0, 1.0, 0.0), sunDirN)) * 0.45;

          vec3 skyRefl = mix(skyLin * 0.78, mix(skyLin, sunLin, 0.25), smoothstep(0.15, 0.75, sunDirN.y));
          // Silty Garonne/Estuaire reflects sky more softly so its rich golden-ochre sediment stays unmistakably warm & readable!
          float reflMul = mix(1.0, 0.42, isSiltyEstuary);
          float glintMul = mix(1.0, 0.58, isSiltyEstuary);
          vec3 waterOptics = mix(litLin * (1.0 + waveLight * 0.28), skyRefl * (0.68 + 0.32 * castShadow), fresnel * reflMul * (1.0 - shoreFoam * 0.8));
          waterOptics += sunLin * (glint * glintMul * castShadow * (1.0 - shoreFoam));
          litLin = mix(litLin, waterOptics, isWater);
        }

        // Glistening mirror-wet foreshore sheen & sky reflections inside trapped tidal puddles and drainage rills
        if (isUncoveredWet > 0.04 && wetFactor > 0.04) {
          vec3 Hwet = normalize(sunDirN + viewDir);
          float specTight = mix(38.0, 110.0, puddleMask);
          float wetSpec = pow(clamp(dot(Nlit, Hwet), 0.0, 1.0), specTight) * smoothstep(0.10, 0.55, sunDirN.y) * mix(0.16, 0.34, puddleMask);
          float wetFresnel = mix(0.10, 0.28, puddleMask) * pow(1.0 - clamp(dot(Nlit, viewDir), 0.0, 1.0), 2.8);
          vec3 wetSkyRefl = mix(skyLin * 0.82, mix(skyLin, sunLin, 0.22), smoothstep(0.15, 0.75, sunDirN.y));
          litLin = mix(litLin, mix(litLin, wetSkyRefl, wetFresnel), wetFactor * isUncoveredWet * (0.55 + 0.45 * puddleMask));
          litLin += sunLin * wetSpec * castShadow * wetFactor * isUncoveredWet;
        }

        // Real-time public street lighting & warm urban night glow (Bordeaux Métropole Open Data + IGN BD TOPO Gironde)
        if (uHasNightLights > 0.5 && uNightFactor > 0.004) {
          // Deepen moonlit unlit ground/forests cleanly into rich midnight blue so glowing streets & towns pop cinematically!
          float synthLuma = dot(litLin, vec3(0.299, 0.587, 0.114));
          vec3 moonSynth = mix(litLin, vec3(synthLuma) * vec3(0.55, 0.72, 1.10), uNightFactor * 0.45);
          litLin = mix(litLin, moonSynth * 0.42, uNightFactor * (1.0 - uIsMiniworld));
          litLin += evalNightPublicLighting(mosaicUv, sampleUv, baseSrgb, albLin, heightVal, isWater, isFoliage);
        }

        // Balanced editorial tone-mapping back to sRGB
        vec3 finalCol = linearToSrgb(toneMapEditorial(litLin * (isLigneClaire ? 1.10 : 1.20)));

        // 5. Zoom-Adaptive Cartographic & Painterly Styling (bypassed on Miniworld 2K tiles to keep photographic maquette sharpness)
        if (uIsMiniworld < 0.5) {
          float screenPaper = fbm(gl_FragCoord.xy * 0.16) * 0.55 + noise2(gl_FragCoord.xy * 0.52) * 0.45;
          float brushStroke = fbm(vec2(gl_FragCoord.xy.x * 0.06, gl_FragCoord.xy.y * 0.24) + mosaicUv * 24.0);
          vec3 inkCol = vec3(0.20, 0.17, 0.15);

          float effOutline = uOutlineStrength * mix(1.0, 0.18, regionalT) * (1.0 - isAnyTidal);

          if (regionalT > 0.02) {
            float regLuma = dot(finalCol, vec3(0.299, 0.587, 0.114));
            finalCol = mix(vec3(regLuma), finalCol, 1.0 + regionalT * 0.10);
            finalCol = mix(finalCol, pow(max(finalCol, vec3(0.0)), vec3(0.94)), regionalT * 0.45);
          }

          if (uDaMode < 0.5) {
            float grainAmp = mix(0.055, 0.028, zoomT) * mix(1.0, 0.65, regionalT) * uPainterlyStrength;
            finalCol *= 1.0 + (screenPaper - 0.5) * grainAmp + (brushStroke - 0.5) * (mix(0.036, 0.018, zoomT) * uPainterlyStrength);
            float gouacheEdgeWeight = mix(uPackVersion >= 1.5 ? 0.16 : 0.11, 0.12, zoomT);
            finalCol = mix(finalCol, inkCol, crispEdge * gouacheEdgeWeight * effOutline);
          } else if (uDaMode < 1.5) {
            float cl = dot(finalCol, vec3(0.299, 0.587, 0.114));
            finalCol = mix(vec3(cl), finalCol, 1.06);
            finalCol *= 1.0 + (screenPaper - 0.5) * mix(0.018, 0.009, zoomT);
            float baseInkW = uPackVersion >= 1.5 ? mix(0.42, 0.46, zoomT) : mix(0.18, 0.22, zoomT);
            float silInkW = mix(0.28, 0.16, zoomT);
            vec3 treeInk = vec3(0.11, 0.22, 0.12);
            float archInk = smoothstep(0.36, 0.80, crispEdge) * baseInkW * effOutline;
            float vegInk = treeSilhouette * silInkW * effOutline;
            finalCol = mix(finalCol, inkCol, clamp(archInk, 0.0, 0.65));
            finalCol = mix(finalCol, treeInk, clamp(vegInk, 0.0, 0.38));
          } else {
            finalCol *= 1.0 + (screenPaper - 0.5) * mix(0.11, 0.05, zoomT) * uPainterlyStrength;
            vec2 pOff = uTexelSize * mix(1.3, 0.55, zoomT);
            vec3 aR = texture2D(uAlbedoMap, clamp(sampleUv + vec2(pOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
            vec3 aL = texture2D(uAlbedoMap, clamp(sampleUv - vec2(pOff.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
            vec3 aU = texture2D(uAlbedoMap, clamp(sampleUv + vec2(0.0, pOff.y), vec2(0.001), vec2(0.999))).rgb;
            vec3 aD = texture2D(uAlbedoMap, clamp(sampleUv - vec2(0.0, pOff.y), vec2(0.001), vec2(0.999))).rgb;
            float pool = smoothstep(0.06, 0.26, length(aR - aL) + length(aU - aD));
            finalCol = mix(finalCol, finalCol * vec3(0.76, 0.80, 0.90), pool * mix(0.42, 0.24, zoomT));
            finalCol = mix(finalCol, vec3(0.96, 0.94, 0.88), mix(0.12, 0.05, zoomT));
            finalCol = mix(finalCol, inkCol, crispEdge * 0.20 * effOutline);
          }
        }

        // Post-lighting editorial ash-desaturation & relief-enhancing grade (keeps 100% of dunes, tracks & shadows legible!)
        if (burnMaskFinal > 0.005 || burnEdgeLine > 0.005) {
          float bLuma = dot(finalCol, vec3(0.299, 0.587, 0.114));
          // Gently expand local relief S-curve around mid-grey instead of crushing shadows to black
          float reliefContrast = clamp((bLuma - 0.34) * 1.24 + 0.31, 0.08, 0.88);
          vec3 smokedSlate = vec3(reliefContrast * 0.98, reliefContrast * 0.94, reliefContrast * 0.93);
          // Desaturate strongly into smoked ash-grey in the core while preserving full lit relief
          finalCol = mix(finalCol, mix(smokedSlate, finalCol * 0.88, 0.16), burnCoreFinal * 0.82);
          // Warm desaturated sepia-ochre veil on the scorched pine border (never opaque paint)
          vec3 scorchedTint = vec3(reliefContrast * 1.15 + 0.03, reliefContrast * 0.86, reliefContrast * 0.64);
          finalCol = mix(finalCol, mix(scorchedTint, finalCol, 0.22), burnRimFinal * 0.65);
          // Crisp, refined editorial terracotta hairline along the exact EFFIS boundary & unburnt enclaves
          finalCol = mix(finalCol, vec3(0.72, 0.32, 0.16), burnEdgeLine * 0.44);
        }

        // 6. Clean Atmospheric Aerial Perspective
        float mistY = uTransparentBg > 0.5 ? vScreenUv.y : mapUv.y;
        float horizonT = smoothstep(0.60, 1.0, mistY);
        float valleyMist = (1.0 - smoothstep(0.02, 0.20, heightVal)) * smoothstep(0.36, 0.88, mistY);
        float mistNoise = 0.85 + 0.30 * fbm((uTransparentBg > 0.5 ? vScreenUv : mapUv) * 7.0);
        float mistAmt = clamp((horizonT * 0.48 + valleyMist * 0.30) * uMistDensity * mistNoise * mix(1.0, 0.25, zoomT), 0.0, 0.36);
        // Slightly reduce mist wash-out over the burnt scar so it stays vivid at overview altitude
        finalCol = mix(finalCol, uMistColor, mistAmt * (1.0 - burnMaskFinal * 0.45));

        gl_FragColor = vec4(clamp(finalCol, 0.0, 1.0), 1.0);
      }
    `,
  });

  return { material, uniforms };
}
