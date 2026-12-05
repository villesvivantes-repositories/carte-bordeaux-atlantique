import * as THREE from 'three';

export type PainterlyDaMode = 'gouache' | 'ligne-claire' | 'aquarelle' | 'pixel';
export type LabScenarioMode = 'actuel' | 'post-incendie' | 'projet-parc';

export const PAINTERLY_DA_INDEX: Record<PainterlyDaMode, number> = {
  gouache: 0,
  'ligne-claire': 1,
  aquarelle: 2,
  pixel: 3,
};

export const LAB_SCENARIO_INDEX: Record<LabScenarioMode, number> = {
  actuel: 0,
  'post-incendie': 1,
  'projet-parc': 2,
};

export interface SharedStyleUniforms {
  uDaMode: { value: number };
  uScenarioMode: { value: number };
  uPainterlyStrength: { value: number };
  uOutlineStrength: { value: number };
  uMistDensity: { value: number };
  uMistColor: { value: THREE.Color };
  uShadowTint: { value: THREE.Color };
  uSpanM: { value: number };
  uCamForward: { value: THREE.Vector3 };
  uCamTarget: { value: THREE.Vector3 };
}

export interface TerrainPainterlyUniforms extends SharedStyleUniforms {
  uOrthoTexelSize: { value: THREE.Vector2 };
  uPlanMap: { value: THREE.Texture };
  uHasPlanMap: { value: number };
}

export function createSharedStyleUniforms(initial: {
  spanM: number;
  daMode: PainterlyDaMode;
  scenario: LabScenarioMode;
  painterlyStrength: number;
  outlineStrength: number;
  mistDensity: number;
  mistColor: THREE.Color;
  shadowTint: THREE.Color;
}): SharedStyleUniforms {
  return {
    uDaMode: { value: PAINTERLY_DA_INDEX[initial.daMode] },
    uScenarioMode: { value: LAB_SCENARIO_INDEX[initial.scenario] },
    uPainterlyStrength: { value: initial.painterlyStrength },
    uOutlineStrength: { value: initial.outlineStrength },
    uMistDensity: { value: initial.mistDensity },
    uMistColor: { value: initial.mistColor.clone() },
    uShadowTint: { value: initial.shadowTint.clone() },
    uSpanM: { value: initial.spanM },
    uCamForward: { value: new THREE.Vector3(-0.7, 0, -0.7).normalize() },
    uCamTarget: { value: new THREE.Vector3(0, 0, 0) },
  };
}

/**
 * Shared GLSL noise, Bayer dithering & atmospheric horizon helpers used across terrain, foliage & buildings
 * so every element belongs to ONE unified Matt DesLauriers / Franco-Belgian illustrated world.
 */
const COMMON_PAINTERLY_GLSL = /* glsl */ `
float labHash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float labNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(labHash(i), labHash(i + vec2(1.0, 0.0)), f.x),
    mix(labHash(i + vec2(0.0, 1.0)), labHash(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

float labFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * labNoise(p);
    p = p * 2.02 + vec2(11.3, 27.9);
    a *= 0.5;
  }
  return v;
}

float labBayer4(vec2 pos) {
  vec2 p = mod(floor(pos), 4.0);
  int idx = int(p.x) + int(p.y) * 4;
  float m = 0.0;
  if (idx == 0) m = 0.0;  else if (idx == 1) m = 8.0;  else if (idx == 2) m = 2.0;  else if (idx == 3) m = 10.0;
  else if (idx == 4) m = 12.0; else if (idx == 5) m = 4.0;  else if (idx == 6) m = 14.0; else if (idx == 7) m = 6.0;
  else if (idx == 8) m = 3.0;  else if (idx == 9) m = 11.0; else if (idx == 10) m = 1.0; else if (idx == 11) m = 9.0;
  else if (idx == 12) m = 15.0; else if (idx == 13) m = 7.0; else if (idx == 14) m = 13.0; else m = 5.0;
  return (m + 0.5) / 16.0;
}
`;

/**
 * Luminous hybrid PLAN IGN v2 + BD ORTHO painterly terrain shader:
 * - Erases muddy dark satellite pine shadows & blown-out white gravel pits by re-paletting clean vector landcover
 *   (Ocean cerulean, Bassin turquoise + sandbanks, golden dunes, sunlit chartreuse meadows, crisp roads & forest carpet)
 *   modulated with edge-preserving Kuwahara BD ORTHO brushwork.
 * - Receives real 4096x4096 PCFSoftShadowMap sun shadows with cool atmospheric blue shadow lift (never black!).
 */
export function createPainterlyTerrainMaterial(
  orthoTexture: THREE.Texture,
  planTexture: THREE.Texture | null,
  shared: SharedStyleUniforms,
  orthoDims: { width: number; height: number },
): { material: THREE.MeshLambertMaterial; uniforms: TerrainPainterlyUniforms } {
  const fallbackTex = planTexture ?? orthoTexture;
  const uniforms: TerrainPainterlyUniforms = {
    ...shared,
    uOrthoTexelSize: {
      value: new THREE.Vector2(1 / Math.max(1, orthoDims.width), 1 / Math.max(1, orthoDims.height)),
    },
    uPlanMap: { value: fallbackTex },
    uHasPlanMap: { value: planTexture ? 1.0 : 0.0 },
  };

  const material = new THREE.MeshLambertMaterial({
    map: orthoTexture,
  });

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vLabWorldPos;
        varying vec3 vLabWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vLabWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vLabWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform vec2 uOrthoTexelSize;
        uniform sampler2D uPlanMap;
        uniform float uHasPlanMap;
        uniform float uDaMode;
        uniform float uScenarioMode;
        uniform float uPainterlyStrength;
        uniform float uOutlineStrength;
        uniform float uMistDensity;
        uniform vec3 uMistColor;
        uniform vec3 uShadowTint;
        uniform float uSpanM;
        uniform vec3 uCamForward;
        uniform vec3 uCamTarget;
        varying vec3 vLabWorldPos;
        varying vec3 vLabWorldNormal;

        ${COMMON_PAINTERLY_GLSL}

        float labBurnMask(vec2 uv) {
          vec2 d = uv - vec2(0.54, 0.48);
          float n = labNoise(uv * 7.0) * 0.13 + labNoise(uv * 15.0) * 0.05;
          float r = length(d * vec2(1.1, 0.9)) - n;
          return 1.0 - smoothstep(0.16, 0.27, r);
        }

        float labParkMask(vec2 uv) {
          vec2 d = abs(uv - vec2(0.49, 0.51));
          float box = max(d.x / 0.09, d.y / 0.075);
          return 1.0 - smoothstep(0.86, 1.0, box);
        }

        // Fast 4-quadrant edge-preserving Kuwahara painterly filter (in sRGB perceptual space)
        vec3 kuwaharaSrgb(sampler2D tex, vec2 uv, float radiusPx) {
          if (radiusPx < 0.35) {
            return pow(max(texture2D(tex, uv).rgb, vec3(0.0001)), vec3(1.0 / 2.2));
          }
          vec2 stepUv = uOrthoTexelSize * radiusPx;
          vec3 mean[4];
          vec3 sq[4];
          for (int k = 0; k < 4; k++) {
            mean[k] = vec3(0.0);
            sq[k] = vec3(0.0);
          }
          vec2 qOff[4];
          qOff[0] = vec2(-1.0, -1.0);
          qOff[1] = vec2( 1.0, -1.0);
          qOff[2] = vec2(-1.0,  1.0);
          qOff[3] = vec2( 1.0,  1.0);
          vec2 sub[4];
          sub[0] = vec2(0.30, 0.30);
          sub[1] = vec2(0.95, 0.30);
          sub[2] = vec2(0.30, 0.95);
          sub[3] = vec2(0.95, 0.95);
          for (int k = 0; k < 4; k++) {
            for (int s = 0; s < 4; s++) {
              vec3 linC = texture2D(tex, clamp(uv + qOff[k] * sub[s] * stepUv, vec2(0.001), vec2(0.999))).rgb;
              vec3 c = pow(max(linC, vec3(0.0001)), vec3(1.0 / 2.2));
              mean[k] += c;
              sq[k] += c * c;
            }
            mean[k] *= 0.25;
            sq[k] = max(vec3(0.0), sq[k] * 0.25 - mean[k] * mean[k]);
          }
          float minVar = 1e9;
          vec3 best = mean[0];
          for (int k = 0; k < 4; k++) {
            float v = dot(sq[k], vec3(0.299, 0.587, 0.114));
            if (v < minVar) {
              minVar = v;
              best = mean[k];
            }
          }
          return best;
        }

        // Sample PLAN IGN v2 cleanly while suppressing dark raster map text labels via bright-neighbor fallback
        vec3 sampleCleanPlanSrgb(vec2 uv) {
          vec3 c0 = pow(max(texture2D(uPlanMap, uv).rgb, vec3(0.0001)), vec3(1.0 / 2.2));
          float l0 = dot(c0, vec3(0.299, 0.587, 0.114));
          // PLAN IGN land/water fills are bright (> 0.58); text labels & dark symbols are dark (< 0.52)
          if (l0 < 0.56) {
            vec2 off = uOrthoTexelSize * 3.5;
            vec3 c1 = pow(max(texture2D(uPlanMap, clamp(uv + vec2(off.x, 0.0), vec2(0.001), vec2(0.999))).rgb, vec3(0.0001)), vec3(1.0 / 2.2));
            vec3 c2 = pow(max(texture2D(uPlanMap, clamp(uv - vec2(off.x, 0.0), vec2(0.001), vec2(0.999))).rgb, vec3(0.0001)), vec3(1.0 / 2.2));
            vec3 c3 = pow(max(texture2D(uPlanMap, clamp(uv + vec2(0.0, off.y), vec2(0.001), vec2(0.999))).rgb, vec3(0.0001)), vec3(1.0 / 2.2));
            vec3 c4 = pow(max(texture2D(uPlanMap, clamp(uv - vec2(0.0, off.y), vec2(0.001), vec2(0.999))).rgb, vec3(0.0001)), vec3(1.0 / 2.2));
            vec3 best = c1;
            if (dot(c2, vec3(0.333)) > dot(best, vec3(0.333))) best = c2;
            if (dot(c3, vec3(0.333)) > dot(best, vec3(0.333))) best = c3;
            if (dot(c4, vec3(0.333)) > dot(best, vec3(0.333))) best = c4;
            c0 = mix(c0, best, 0.85);
          }
          return c0;
        }

        // Convert raw IGN PLAN + BD ORTHO into a luminous, sunlit Matt DesLauriers / Aquitaine gouache palette!
        vec3 buildEditorialGroundLinear(vec2 uv, vec3 orthoSrgb, out float outWaterMask) {
          float brush = labFbm(uv * 110.0) * 0.6 + labNoise(uv * 320.0) * 0.4;
          float wavePattern = sin(uv.x * 260.0 + labFbm(uv * 48.0) * 6.0) * 0.5 + 0.5;
          float oLuma = dot(orthoSrgb, vec3(0.299, 0.587, 0.114));

          // Tame dark satellite shadows & harsh blown-out quarry white from BD ORTHO
          vec3 softOrtho = orthoSrgb;
          softOrtho = mix(vec3(0.45, 0.54, 0.34), softOrtho, 0.72);
          float isHarshWhite = smoothstep(0.76, 0.93, oLuma) * (1.0 - smoothstep(0.06, 0.18, abs(orthoSrgb.r - orthoSrgb.b)));
          softOrtho = mix(softOrtho, vec3(0.84, 0.77, 0.62), isHarshWhite * 0.78);

          vec3 finalSrgb = softOrtho;
          outWaterMask = 0.0;

          if (uHasPlanMap > 0.5) {
            vec3 plan = sampleCleanPlanSrgb(uv);
            float pLuma = dot(plan, vec3(0.299, 0.587, 0.114));

            // 1. WATER (Atlantic Ocean, Bassin d'Arcachon, rivers & lakes): crisp cyan-blue in PLAN IGN v2
            float waterScore = smoothstep(0.045, 0.125, plan.b - plan.r) * smoothstep(0.42, 0.62, plan.b);
            // Also detect ortho open ocean on extreme edges
            float orthoBlue = smoothstep(0.07, 0.16, orthoSrgb.b - orthoSrgb.r) * smoothstep(0.0, 0.35, 1.0 - oLuma);
            float isWater = clamp(max(waterScore, orthoBlue * 0.85), 0.0, 1.0);
            outWaterMask = isWater;

            // Detect shoreline foam (neighboring land next to water!)
            vec2 foamStep = uOrthoTexelSize * 5.0;
            vec3 pE = sampleCleanPlanSrgb(clamp(uv + vec2(foamStep.x, 0.0), vec2(0.001), vec2(0.999)));
            vec3 pW = sampleCleanPlanSrgb(clamp(uv - vec2(foamStep.x, 0.0), vec2(0.001), vec2(0.999)));
            vec3 pN = sampleCleanPlanSrgb(clamp(uv + vec2(0.0, foamStep.y), vec2(0.001), vec2(0.999)));
            vec3 pS = sampleCleanPlanSrgb(clamp(uv - vec2(0.0, foamStep.y), vec2(0.001), vec2(0.999)));
            float nWater = 0.25 * (
              smoothstep(0.045, 0.125, pE.b - pE.r) +
              smoothstep(0.045, 0.125, pW.b - pW.r) +
              smoothstep(0.045, 0.125, pN.b - pN.r) +
              smoothstep(0.045, 0.125, pS.b - pS.r)
            );
            float shoreFoam = isWater * smoothstep(0.95, 0.30, nWater);

            // Atlantic cerulean (west / deeper) vs Bassin d'Arcachon glowing turquoise & sandbanks (east / shallow)
            float shallowT = smoothstep(0.16, 0.58, oLuma);
            vec3 deepOcean = vec3(0.21, 0.51, 0.70);
            vec3 midCoastal = vec3(0.31, 0.64, 0.77);
            vec3 bassinTurquoise = vec3(0.45, 0.74, 0.76);
            vec3 tidalSandbank = vec3(0.84, 0.77, 0.58);
            vec3 waterCol = mix(deepOcean, midCoastal, smoothstep(0.08, 0.45, uv.x));
            waterCol = mix(waterCol, bassinTurquoise, smoothstep(0.42, 0.78, uv.x) * 0.75 + shallowT * 0.25);
            // Real ortho sandbars & oyster flats inside the Bassin
            float sandbarMask = smoothstep(0.42, 0.68, oLuma) * smoothstep(0.32, 0.60, uv.x);
            waterCol = mix(waterCol, tidalSandbank, sandbarMask * 0.58);
            // Gentle painted wave shimmer + white Atlantic surf line
            waterCol += vec3(0.04, 0.05, 0.06) * (wavePattern - 0.5);
            waterCol = mix(waterCol, vec3(0.94, 0.96, 0.95), shoreFoam * (0.62 + 0.35 * wavePattern));

            // 2. FOREST FLOOR (PLAN IGN pale green): warm sunlit moss/heather/meadow carpet so 3D pines POP!
            float isForest = smoothstep(0.02, 0.075, plan.g - plan.r) * smoothstep(0.02, 0.085, plan.g - plan.b) * (1.0 - isWater);
            vec3 forestFloor = mix(vec3(0.46, 0.63, 0.33), vec3(0.62, 0.73, 0.40), brush);
            // Preserve natural clearings & sandy forest tracks from BD ORTHO without black mud
            float sandyTrack = smoothstep(0.50, 0.76, oLuma);
            forestFloor = mix(forestFloor, vec3(0.82, 0.74, 0.55), sandyTrack * 0.52);

            // 3. BEACHES & COASTAL DUNES (warm pale sand in PLAN IGN or bright coastal ortho)
            float planYellow = smoothstep(0.03, 0.12, plan.r - plan.b) * smoothstep(0.76, 0.90, plan.r) * smoothstep(0.72, 0.88, plan.g);
            float nearCoast = smoothstep(0.55, 0.15, uv.x);
            float orthoSand = smoothstep(0.56, 0.78, oLuma) * smoothstep(0.02, 0.14, orthoSrgb.r - orthoSrgb.b);
            float isBeach = clamp(max(planYellow * 0.9, orthoSand * nearCoast), 0.0, 1.0) * (1.0 - isWater);
            vec3 duneSand = mix(vec3(0.91, 0.84, 0.66), vec3(0.96, 0.91, 0.75), brush);

            // 4. ROADS & HIGHWAYS (clean bright lines or warm amber D-roads in PLAN IGN v2)
            float isOrangeRoad = smoothstep(0.18, 0.34, plan.r - plan.b) * smoothstep(0.62, 0.85, plan.r) * (1.0 - isWater);
            float isWhiteRoad = smoothstep(0.92, 0.985, pLuma) * (1.0 - isWater) * (1.0 - isBeach);
            vec3 roadCol = mix(vec3(0.92, 0.88, 0.79), vec3(0.90, 0.74, 0.45), isOrangeRoad);

            // 5. PASTORAL MEADOWS, FIELDS & VILLAGE GROUND (Matt DesLauriers warm chartreuse / golden ochre)
            float fieldHue = labFbm(uv * 22.0);
            vec3 meadowA = vec3(0.63, 0.77, 0.41); // bright sunlit chartreuse-green
            vec3 meadowB = vec3(0.79, 0.78, 0.49); // warm golden hay pasture
            vec3 meadowC = vec3(0.55, 0.71, 0.40); // lush sage pasture
            vec3 urbanLimestone = vec3(0.86, 0.83, 0.74); // clean Aquitaine village ground
            vec3 openLand = mix(meadowA, meadowB, smoothstep(0.32, 0.72, oLuma));
            openLand = mix(openLand, meadowC, smoothstep(0.35, 0.68, fieldHue) * 0.42);
            // Gently detect built-up grey/warm blocks in PLAN IGN (neutral warm beige)
            float isUrbanBlock = smoothstep(0.04, 0.008, abs(plan.r - plan.g) + abs(plan.g - plan.b)) * smoothstep(0.72, 0.88, pLuma) * (1.0 - isWater);
            openLand = mix(openLand, urbanLimestone, isUrbanBlock * 0.65);
            // Keep subtle organic parcel variety from smoothed BD ORTHO (never dark!)
            vec3 orthoTint = clamp(softOrtho * 1.15 + vec3(0.08, 0.09, 0.05), vec3(0.35), vec3(0.95));
            openLand = mix(openLand, openLand * (0.72 + 0.42 * orthoTint), 0.48);

            // Composite cleanly in semantic priority order
            finalSrgb = openLand;
            finalSrgb = mix(finalSrgb, forestFloor, isForest * 0.90);
            finalSrgb = mix(finalSrgb, duneSand, isBeach * 0.92);
            finalSrgb = mix(finalSrgb, roadCol, clamp(isOrangeRoad * 0.92 + isWhiteRoad * 0.72, 0.0, 0.95));
            finalSrgb = mix(finalSrgb, waterCol, isWater);
          } else {
            // Fallback without PLAN IGN: bright sunlit grading of BD ORTHO
            vec3 meadow = mix(vec3(0.48, 0.66, 0.34), vec3(0.76, 0.80, 0.47), smoothstep(0.15, 0.68, oLuma));
            finalSrgb = mix(softOrtho, meadow, 0.55);
          }

          // Subtle dry-brush gouache tooth on land
          finalSrgb *= mix(0.96, 1.04, brush);
          return pow(clamp(finalSrgb, vec3(0.02), vec3(0.99)), vec3(2.2));
        }`,
      )
      .replace(
        '#include <map_fragment>',
        `#ifdef USE_MAP
          vec2 labUv = vMapUv;
          if (uDaMode > 2.5) {
            float pGrid = 440.0;
            labUv = (floor(vMapUv * pGrid) + 0.5) / pGrid;
          }
          float kRad = uPainterlyStrength * 2.1;
          if (uDaMode > 0.5 && uDaMode < 1.5) kRad = uPainterlyStrength * 1.6;
          if (uDaMode > 1.5 && uDaMode < 2.5) kRad = uPainterlyStrength * 3.0;
          if (uDaMode > 2.5) kRad = uPainterlyStrength * 0.8;

          vec3 orthoSrgb = kuwaharaSrgb(map, labUv, kRad);
          float labWaterMask = 0.0;
          vec3 graded = buildEditorialGroundLinear(labUv, orthoSrgb, labWaterMask);

          // Scenario 1 (Post-Incendie): realistic charred woodland clearing
          if (uScenarioMode > 0.5 && uScenarioMode < 1.5) {
            float bMask = labBurnMask(labUv) * (1.0 - labWaterMask);
            float g = labFbm(labUv * 42.0);
            vec3 charred = pow(mix(vec3(0.32, 0.27, 0.23), vec3(0.56, 0.46, 0.35), g), vec3(2.2));
            graded = mix(graded, charred, bMask * 0.88);
          }

          // Scenario 2 (Projet Éco-Parc): crisp planted park + terracotta pavilions
          if (uScenarioMode > 1.5) {
            float pMask = labParkMask(labUv) * (1.0 - labWaterMask);
            if (pMask > 0.01) {
              vec2 loc = fract(labUv * 32.0);
              float path = clamp(step(abs(loc.x - 0.5), 0.08) + step(abs(loc.y - 0.5), 0.08), 0.0, 1.0);
              float roof = step(0.18, loc.x) * step(loc.x, 0.42) * step(0.18, loc.y) * step(loc.y, 0.42);
              vec3 parkCol = mix(vec3(0.56, 0.78, 0.42), vec3(0.92, 0.87, 0.76), path);
              parkCol = mix(parkCol, vec3(0.84, 0.41, 0.26), roof);
              graded = mix(graded, pow(parkCol, vec3(2.2)), pMask * 0.9);
            }
          }

          diffuseColor *= vec4(graded, 1.0);
        #endif`,
      )
      .replace(
        'vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;',
        `
        // Luminous Matt DesLauriers lighting: crisp warm sunlit highlights + cool periwinkle-blue shadows (NEVER black!)
        float directLuma = dot(reflectedLight.directDiffuse, vec3(0.299, 0.587, 0.114));
        float inShadow = 1.0 - smoothstep(0.05, 0.34, directLuma);
        vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;
        // Cool atmospheric shadow lift so shadows stay crisp, transparent & painterly
        vec3 shadowLift = diffuseColor.rgb * pow(max(uShadowTint, vec3(0.05)), vec3(2.2)) * 0.55;
        outgoingLight = mix(outgoingLight, max(outgoingLight, shadowLift), inShadow * 0.72);

        #ifdef USE_MAP
        if (uDaMode < 0.5) {
          // MODE 0: GOUACHE (Matt DesLauriers — luminous tactile matte gouache)
          float tooth = (labNoise(vMapUv * 460.0) - 0.5) * 0.03;
          outgoingLight *= (1.0 + tooth);
        } else if (uDaMode < 1.5) {
          // MODE 1: LIGNE CLAIRE (bright flat-shaded Franco-Belgian bands + crisp ink coastline/road contours)
          float l = dot(outgoingLight, vec3(0.299, 0.587, 0.114));
          float cel = l < 0.18 ? 0.18 : (l < 0.45 ? 0.42 : (l < 0.74 ? 0.70 : 0.96));
          outgoingLight = mix(outgoingLight, outgoingLight * (cel / max(0.04, l)), 0.38);

          vec2 eStep = uOrthoTexelSize * 1.5;
          vec3 pR = texture2D(uPlanMap, clamp(vMapUv + vec2(eStep.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
          vec3 pL = texture2D(uPlanMap, clamp(vMapUv - vec2(eStep.x, 0.0), vec2(0.001), vec2(0.999))).rgb;
          vec3 pU = texture2D(uPlanMap, clamp(vMapUv + vec2(0.0, eStep.y), vec2(0.001), vec2(0.999))).rgb;
          vec3 pD = texture2D(uPlanMap, clamp(vMapUv - vec2(0.0, eStep.y), vec2(0.001), vec2(0.999))).rgb;
          float edge = smoothstep(0.14, 0.34, length(pR - pL) + length(pU - pD));
          outgoingLight = mix(outgoingLight, vec3(0.06, 0.08, 0.11), edge * 0.65 * uOutlineStrength);
        } else if (uDaMode < 2.5) {
          // MODE 2: AQUARELLE (warm cold-press cotton paper + soft wet-edge pigment pooling)
          float paper = labFbm(vMapUv * 160.0) * 0.65 + labNoise(vMapUv * 480.0) * 0.35;
          outgoingLight *= mix(0.90, 1.12, paper);
          vec2 pStep = uOrthoTexelSize * 2.4;
          vec3 pNow = texture2D(uPlanMap, vMapUv).rgb;
          vec3 pAvg = 0.25 * (
            texture2D(uPlanMap, clamp(vMapUv + vec2(pStep.x, 0.0), vec2(0.001), vec2(0.999))).rgb +
            texture2D(uPlanMap, clamp(vMapUv - vec2(pStep.x, 0.0), vec2(0.001), vec2(0.999))).rgb +
            texture2D(uPlanMap, clamp(vMapUv + vec2(0.0, pStep.y), vec2(0.001), vec2(0.999))).rgb +
            texture2D(uPlanMap, clamp(vMapUv - vec2(0.0, pStep.y), vec2(0.001), vec2(0.999))).rgb
          );
          float pool = smoothstep(0.04, 0.18, length(pNow - pAvg));
          outgoingLight = mix(outgoingLight, outgoingLight * vec3(0.74, 0.78, 0.88), pool * 0.55);
          outgoingLight = mix(outgoingLight, vec3(0.96, 0.93, 0.86), 0.10);
        } else {
          // MODE 3: PIXEL ART ISO (quantized retro palette + Bayer dithering)
          float dith = labBayer4(gl_FragCoord.xy * 0.5) - 0.5;
          vec3 s = pow(max(outgoingLight, vec3(0.0001)), vec3(1.0 / 2.2));
          s = floor(s * 10.0 + 0.5 + dith * 0.42) / 10.0;
          outgoingLight = pow(clamp(s, 0.0, 1.0), vec3(2.2));
        }
        #endif

        // Gentle far-horizon atmospheric perspective ONLY in the far back (0% over foreground/center!)
        float depthAlongView = dot(vLabWorldPos - uCamTarget, uCamForward);
        float farT = smoothstep(uSpanM * 0.18, uSpanM * 0.72, depthAlongView);
        float mistNoise = 0.88 + 0.24 * labFbm(vLabWorldPos.xz * 0.002);
        float mistAmt = clamp(farT * uMistDensity * 0.44 * mistNoise, 0.0, 0.50);
        vec3 mistLin = pow(max(uMistColor, vec3(0.001)), vec3(2.2));
        outgoingLight = mix(outgoingLight, mistLin, mistAmt);
        `,
      );
  };

  material.customProgramCacheKey = () => 'lidar-painterly-terrain-v3';
  return { material, uniforms };
}

/**
 * Unified painterly Lambert material for 3D Pin maritime, Feuillus & pitched-roof buildings.
 * Guarantees crisp warm sunlit highlights, cool atmospheric shadow fill (never pitch-black blobs!),
 * full DA synchronization (Gouache / Ligne Claire / Aquarelle / Pixel Iso) & matching far-horizon mist.
 */
export function createStylizedObjectMaterial(
  options: {
    color: string;
    vertexColors?: boolean;
    foliageRim?: boolean;
  },
  shared: SharedStyleUniforms,
): THREE.MeshLambertMaterial {
  const mat = new THREE.MeshLambertMaterial({
    color: options.color,
    vertexColors: Boolean(options.vertexColors),
  });

  const isFoliage = options.foliageRim ? 1.0 : 0.0;

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, shared, {
      uIsFoliage: { value: isFoliage },
    });

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vObjWorldPos;
        varying vec3 vObjWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vec4 objWp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
          objWp = instanceMatrix * objWp;
        #endif
        objWp = modelMatrix * objWp;
        vObjWorldPos = objWp.xyz;
        vec3 objN = objectNormal;
        #ifdef USE_INSTANCING
          objN = mat3(instanceMatrix) * objN;
        #endif
        vObjWorldNormal = normalize(mat3(modelMatrix) * objN);`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uDaMode;
        uniform float uMistDensity;
        uniform vec3 uMistColor;
        uniform vec3 uShadowTint;
        uniform float uSpanM;
        uniform vec3 uCamForward;
        uniform vec3 uCamTarget;
        uniform float uIsFoliage;
        varying vec3 vObjWorldPos;
        varying vec3 vObjWorldNormal;
        ${COMMON_PAINTERLY_GLSL}`,
      )
      .replace(
        'vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;',
        `
        vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;

        // Luminous top-sun foliage bloom + cool atmospheric shadow lift (no black tree blobs!)
        float directLuma = dot(reflectedLight.directDiffuse, vec3(0.299, 0.587, 0.114));
        float inShadow = 1.0 - smoothstep(0.04, 0.30, directLuma);
        vec3 coolShadowFloor = diffuseColor.rgb * pow(max(uShadowTint, vec3(0.08)), vec3(2.2)) * 0.65;
        outgoingLight = mix(outgoingLight, max(outgoingLight, coolShadowFloor), inShadow * 0.78);

        if (uIsFoliage > 0.5) {
          float upFacing = clamp(vObjWorldNormal.y * 0.5 + 0.5, 0.0, 1.0);
          // Warm dappled painterly brushwork on tree canopies
          float leafBrush = labNoise(vObjWorldPos.xz * 0.22 + vObjWorldPos.y * 0.15);
          outgoingLight *= mix(0.88, 1.18, smoothstep(0.25, 0.92, upFacing));
          outgoingLight *= mix(0.93, 1.08, leafBrush);
        }

        if (uDaMode > 0.5 && uDaMode < 1.5) {
          // Ligne Claire clean cel bands on 3D trees & roofs
          float l = dot(outgoingLight, vec3(0.299, 0.587, 0.114));
          float cel = l < 0.20 ? 0.20 : (l < 0.52 ? 0.48 : 0.92);
          outgoingLight = mix(outgoingLight, outgoingLight * (cel / max(0.04, l)), 0.45);
        } else if (uDaMode > 1.5 && uDaMode < 2.5) {
          // Aquarelle gentle wash
          float wash = labNoise(vObjWorldPos.xz * 0.12);
          outgoingLight *= mix(0.92, 1.10, wash);
          outgoingLight = mix(outgoingLight, vec3(0.95, 0.92, 0.85), 0.08);
        } else if (uDaMode > 2.5) {
          // Pixel Iso quantized palette
          float dith = labBayer4(gl_FragCoord.xy * 0.5) - 0.5;
          vec3 s = pow(max(outgoingLight, vec3(0.0001)), vec3(1.0 / 2.2));
          s = floor(s * 10.0 + 0.5 + dith * 0.42) / 10.0;
          outgoingLight = pow(clamp(s, 0.0, 1.0), vec3(2.2));
        }

        // Match terrain far-horizon atmospheric mist seamlessly
        float depthAlongView = dot(vObjWorldPos - uCamTarget, uCamForward);
        float farT = smoothstep(uSpanM * 0.18, uSpanM * 0.72, depthAlongView);
        float mistAmt = clamp(farT * uMistDensity * 0.44, 0.0, 0.50);
        vec3 mistLin = pow(max(uMistColor, vec3(0.001)), vec3(2.2));
        outgoingLight = mix(outgoingLight, mistLin, mistAmt);
        `,
      );
  };

  mat.customProgramCacheKey = () =>
    `lidar-stylized-obj-v3-${options.vertexColors ? 'vc' : 'flat'}-${options.foliageRim ? 'fol' : 'bldg'}`;
  return mat;
}
