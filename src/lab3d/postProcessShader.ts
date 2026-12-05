import * as THREE from 'three';

export interface CloudCompositeUniforms {
  tScene: { value: THREE.Texture | null };
  uViewportAspect: { value: number };
  uPan: { value: THREE.Vector2 };
  uZoom: { value: number };
  uTime: { value: number };
  uCloudAmount: { value: number };
  uCloudSeed: { value: number };
  uCloudAltitude: { value: number };
  /** Continuous wind-accumulated drift offset in cloud noise-cell space (zero jump when changing speed/direction) */
  uCloudOffset: { value: THREE.Vector2 };
  /** Half-extent of the active loaded map in world-mosaic UV (clouds stay strictly over the map, never on empty paper!) */
  uMapHalfUv: { value: THREE.Vector2 };
  /** Active orientation diamond/square mask: 1.0 = PLAN (axis-aligned square), 0.0 = Isometric diamond */
  uIsPlan: { value: number };
  uSunDir: { value: THREE.Vector3 };
  uSunDir2D: { value: THREE.Vector2 };
  uSunColor: { value: THREE.Color };
  uSkyColor: { value: THREE.Color };
  uShadowTint: { value: THREE.Color };
}

export interface TiltShiftUniforms {
  tInput: { value: THREE.Texture | null };
  uResolution: { value: THREE.Vector2 };
  uTiltShift: { value: number };
  uFocusY: { value: number };
  uFocusBand: { value: number };
}

/**
 * Pass 1: Sean Conway-inspired Photorealistic Volumetric Cumulus Clouds + Soft Cast Ground Shadows.
 * - Uses 100% seamless, infinite, non-repeating analytical 3D rotated-octave fBm & billowing cauliflower noise:
 *   ZERO 2D-atlas slicing, ZERO straight horizontal/vertical wrap cuts, and razor-crisp cotton-wool detail at ANY zoom!
 * - Sculpted 3D volumetric raymarch in BOTH Isometric AND PLAN views:
 *   warm sunlit alabaster crests, luminous cool powder-blue shaded leeward flanks & crevices, feathery vapor edges,
 *   and cleanly offset soft Gaussian ground shadows cast strictly over the map footprint.
 */
export function createCloudCompositeMaterial(): {
  material: THREE.ShaderMaterial;
  uniforms: CloudCompositeUniforms;
} {
  const uniforms: CloudCompositeUniforms = {
    tScene: { value: null },
    uViewportAspect: { value: 1.6 },
    uPan: { value: new THREE.Vector2(0, 0) },
    uZoom: { value: 1.0 },
    uTime: { value: 0.0 },
    uCloudAmount: { value: 0.0 },
    uCloudSeed: { value: 1.37 },
    uCloudAltitude: { value: 0.52 },
    uCloudOffset: { value: new THREE.Vector2(0, 0) },
    uMapHalfUv: { value: new THREE.Vector2(0.47, 0.47) },
    uIsPlan: { value: 0.0 },
    uSunDir: { value: new THREE.Vector3(0.6, 0.55, 0.55).normalize() },
    uSunDir2D: { value: new THREE.Vector2(0.7, 0.45).normalize() },
    uSunColor: { value: new THREE.Color('#fff5de') },
    uSkyColor: { value: new THREE.Color('#c8ddf2') },
    uShadowTint: { value: new THREE.Color('#5a627c') },
  };

  const material = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    depthTest: false,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform sampler2D tScene;
      uniform float uViewportAspect;
      uniform vec2 uPan;
      uniform float uZoom;
      uniform float uTime;
      uniform float uCloudAmount;
      uniform float uCloudSeed;
      uniform float uCloudAltitude;
      uniform vec2 uCloudOffset;
      uniform vec2 uMapHalfUv;
      uniform float uIsPlan;
      uniform vec3 uSunDir;
      uniform vec2 uSunDir2D;
      uniform vec3 uSunColor;
      uniform vec3 uSkyColor;
      uniform vec3 uShadowTint;

      varying vec2 vUv;

      // Infinite seamless 3D hash & quintic value noise (ZERO periodic atlas wrap seams!)
      float hash31(vec3 p) {
        p = fract(p * vec3(0.1031, 0.1030, 0.0973));
        p += dot(p, p.yxz + 33.33);
        return fract((p.x + p.y) * p.z);
      }

      float noise3(vec3 p) {
        vec3 i = floor(p);
        vec3 f = fract(p);
        // C2 quintic Hermite curve -> silky smooth gradients with zero grid creases
        vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);

        float n000 = hash31(i + vec3(0.0, 0.0, 0.0));
        float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
        float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
        float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
        float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
        float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
        float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
        float n111 = hash31(i + vec3(1.0, 1.0, 1.0));

        float nx00 = mix(n000, n100, u.x);
        float nx10 = mix(n010, n110, u.x);
        float nx01 = mix(n001, n101, u.x);
        float nx11 = mix(n011, n111, u.x);
        float nxy0 = mix(nx00, nx10, u.y);
        float nxy1 = mix(nx01, nx11, u.y);
        return mix(nxy0, nxy1, u.z);
      }

      // Orthonormal 3D rotation matrix between octaves -> eliminates all axis-aligned streaks!
      const mat3 OCT_ROT = mat3(
         0.00,  0.80,  0.60,
        -0.80,  0.36, -0.48,
        -0.60, -0.48,  0.64
      );

      // Smooth 3-octave 3D fBm for organic domain warp & macro cloud envelopes
      float fbm3Low(vec3 p) {
        float v = 0.0;
        float a = 0.54;
        v += a * noise3(p); p = OCT_ROT * p * 2.02 + vec3(11.3, 7.1, 5.7); a *= 0.50;
        v += a * noise3(p); p = OCT_ROT * p * 2.04 + vec3(3.9, 13.7, 9.2); a *= 0.50;
        v += a * noise3(p);
        return v;
      }

      // Billowy 4-octave cauliflower / cotton-wool puff turbulence (rounded convex cumulus lobes!)
      float billowCumulus3(vec3 p) {
        float v = 0.0;
        float a = 0.50;
        for (int i = 0; i < 4; i++) {
          float n = noise3(p);
          // Convex rounded puff profile (bright rounded domes with tucked valleys)
          float puff = 1.0 - abs(n * 2.0 - 1.0);
          puff = puff * puff * (3.0 - 2.0 * puff);
          v += a * puff;
          p = OCT_ROT * p * 2.07 + vec3(5.3, 12.1, 8.7);
          a *= 0.48;
        }
        return clamp(v * 1.04, 0.0, 1.0);
      }

      // Soft normalized map-footprint mask (1.0 inside loaded map, 0.0 on empty archival paper margin!)
      float mapFootprintMask(vec2 worldUv) {
        vec2 rel = (worldUv - 0.5) / max(uMapHalfUv, vec2(0.20));
        float isoDist = abs(rel.x) + abs(rel.y);
        float planDist = max(abs(rel.x), abs(rel.y));
        float d = mix(isoDist, planDist, uIsPlan);
        return 1.0 - smoothstep(0.86, 1.03, d);
      }

      // Continuous, non-repeating organic macro cumulus coverage & dome top-height field strictly over the map
      // Returns vec2(macroDensityAtH, rawCoverage)
      vec2 evalMacroCloudField(vec2 mapRel, float h) {
        if (h <= 0.0 || h >= 1.0) return vec2(0.0);

        // Soft map boundary containment (clouds naturally dissolve near outer map rim, zero hard box cuts!)
        float isoDist = abs(mapRel.x) + abs(mapRel.y);
        float planDist = max(abs(mapRel.x), abs(mapRel.y));
        float edgeDist = mix(isoDist, planDist, uIsPlan);
        float insideMap = 1.0 - smoothstep(0.64, 1.02, edgeDist);
        if (insideMap <= 0.001) return vec2(0.0);

        float mapSize = max(uMapHalfUv.x, uMapHalfUv.y) * 2.0;
        float freqScale = clamp(mapSize * 0.24, 1.05, 18.0);
        vec2 seedOff = vec2(uCloudSeed * 3.71, uCloudSeed * 2.19);

        // Smooth rotated domain warp -> 100% organic, asymmetric fair-weather cumulus clouds
        // Subtract uCloudOffset so positive wind direction visibly moves clouds along that exact compass heading!
        vec2 p = mapRel * freqScale - uCloudOffset + seedOff;
        float wx = fbm3Low(vec3(p * 0.58, 1.7 + uCloudSeed * 0.31 + uTime * 0.014)) - 0.5;
        float wy = fbm3Low(vec3(p * 0.58 + vec2(4.3, -2.9), 3.4 + uCloudSeed * 0.19 + uTime * 0.012)) - 0.5;
        vec2 q = p + vec2(wx, wy) * 1.15;

        // Primary organic cloud masses + secondary smaller trailing puffs
        float baseA = fbm3Low(vec3(q * 0.72, h * 0.38 + 0.6));
        float baseB = fbm3Low(vec3(q * 1.48 + vec2(6.2, 3.1), h * 0.55 + 2.4));
        float baseField = baseA * 0.68 + baseB * 0.32;

        // Gentle focal hero bias only on small maps
        float heroBias = exp(-dot(mapRel, mapRel) * 1.25) * mix(0.14, 0.02, clamp(uCloudAmount, 0.0, 1.0)) * (1.0 - smoothstep(8.0, 24.0, mapSize));

        float thresh = mix(0.68, 0.34, clamp(uCloudAmount, 0.0, 1.0));
        float rawCov = smoothstep(thresh, thresh + 0.26, (baseField + heroBias) * insideMap);
        if (rawCov <= 0.001) return vec2(0.0);

        // Realistic vertical cumulus profile: flat condensation base, billowing dome turrets rising proportional to core size
        float domeTop = clamp(0.26 + pow(rawCov, 0.85) * 0.72, 0.20, 0.98);
        float bottomFade = smoothstep(0.0, 0.16, h);
        float topFade = 1.0 - smoothstep(domeTop * 0.44, domeTop, h);
        return vec2(rawCov * bottomFade * topFade, rawCov);
      }

      // Full high-resolution cotton-wool volumetric density at (mapRel, h)
      float sampleCloudDensity(vec2 mapRel, float h) {
        vec2 m = evalMacroCloudField(mapRel, h);
        float macro = m.x;
        if (macro < 0.004) return 0.0;

        float mapSize = max(uMapHalfUv.x, uMapHalfUv.y) * 2.0;
        float freqScale = clamp(mapSize * 0.24, 1.05, 18.0);
        float detailScale = clamp(mapSize * 0.72, 2.6, 52.0);
        vec2 detailDrift = uCloudOffset * (detailScale / max(0.01, freqScale));
        vec2 seedOff = vec2(uCloudSeed * 3.71, uCloudSeed * 2.19);
        vec3 vPos = vec3(mapRel * detailScale - detailDrift + seedOff, h * 2.8 + uTime * 0.018);

        // Rounded 3D cauliflower turrets + fine feathery vapor tufts
        float cauli = billowCumulus3(vPos);
        float wisp = noise3(OCT_ROT * vPos * 2.35 + vec3(2.1, 7.4, 4.8));

        // Feathery outer vapor erosion, dense tactile cotton batting in cumulus interiors
        float edgeMask = 1.0 - smoothstep(0.08, 0.68, macro);
        float erosion = (1.0 - cauli) * mix(0.22, 0.56, edgeMask) + (1.0 - wisp) * mix(0.07, 0.24, edgeMask);
        float d = max(0.0, macro - erosion);
        return clamp(pow(d * 1.92, 1.15), 0.0, 1.0);
      }

      void main() {
        vec3 mapCol = texture2D(tScene, vUv).rgb;

        if (uCloudAmount < 0.01) {
          gl_FragColor = vec4(mapCol, 1.0);
          return;
        }

        // Exact world-continuous mosaic coordinates matching multipassShaders.ts
        vec2 centered = vUv - 0.5;
        if (uViewportAspect >= 1.0) {
          centered.x *= uViewportAspect;
        } else {
          centered.y /= max(0.2, uViewportAspect);
        }
        vec2 worldUv = centered / max(0.004, uZoom) + 0.5 + uPan;
        vec2 invHalf = 1.0 / max(uMapHalfUv, vec2(0.20));

        float mapSpan = max(uMapHalfUv.x, uMapHalfUv.y);
        float mapSize = mapSpan * 2.0;
        float freqScale = clamp(mapSize * 0.24, 1.05, 18.0);
        // True world-UV width of one cumulus cloud cell so shadows & altitude scale naturally at every map size!
        float cloudUnitUv = mapSpan / freqScale;
        float cloudSpan = min(mapSpan, 5.5);
        float relRatio = cloudSpan / max(mapSpan, 0.25);
        float liftUv = (1.0 - uIsPlan) * cloudUnitUv * (0.28 + uCloudAltitude * 0.50);

        // 1. Physically grounded directional cloud cast shadows STRICTLY on the map (crisp & legible at wide zoom-out!)
        float onMap = mapFootprintMask(worldUv);
        if (onMap > 0.01) {
          float sunElev = max(0.22, uSunDir.y);
          // Offset shadow away from live sun proportionally to cloud altitude & solar elevation (~0.55x..1.55x cloud width!)
          float shDistUv = cloudUnitUv * (0.52 + uCloudAltitude * 0.98) / mix(0.55, 1.45, sunElev);
          // Ground shadow sits ON THE GROUND (no sky liftUv!), so clouds physically float above their cast shadows!
          vec2 shadowRel = (worldUv + uSunDir2D * shDistUv - 0.5) * invHalf;

          // Match real cumulus silhouette with a crisp core + feathered 5-tap Gaussian penumbra
          float penR = (0.13 + uCloudAltitude * 0.06) / freqScale;
          float coreMacro = evalMacroCloudField(shadowRel, 0.36).y;
          float softPen =
            coreMacro * 0.34 +
            evalMacroCloudField(shadowRel + vec2(penR, 0.0), 0.36).y * 0.165 +
            evalMacroCloudField(shadowRel - vec2(penR, 0.0), 0.36).y * 0.165 +
            evalMacroCloudField(shadowRel + vec2(0.0, penR), 0.36).y * 0.165 +
            evalMacroCloudField(shadowRel - vec2(0.0, penR), 0.36).y * 0.165;
          float silhouette = coreMacro > 0.01 ? sampleCloudDensity(shadowRel, 0.34) : 0.0;
          float sh = mix(softPen, max(softPen * 0.65, silhouette), 0.58);

          // Stronger, unmistakable ground shadow contrast at wide regional zoom-out; softer & airier up close
          float wideZoomT = 1.0 - smoothstep(0.05, 0.42, uZoom);
          float shadowAmt = smoothstep(0.04, 0.62, sh) * onMap * smoothstep(0.04, 0.22, uSunDir.y);
          vec3 coolSh = mix(vec3(0.44, 0.51, 0.64), uShadowTint * 1.15, 0.36);
          float shadowOp = mix(0.46, 0.68, wideZoomT);
          mapCol = mix(mapCol, mapCol * coolSh, shadowAmt * shadowOp);
        }

        // 2. Sculpted 28-Step Volumetric Cumulus Raymarch (both ISO & PLAN views with ZERO cut artifacts!)
        vec2 cloudBaseRel = (worldUv - vec2(0.0, liftUv) - 0.5) * invHalf;
        // Isometric tilts vertically along -Y; PLAN adds tiny subtle perspective parallax so cloud crowns still read 3D!
        float shearRelY = mix(0.14 + uCloudAltitude * 0.06, 0.022, uIsPlan) * relRatio;

        // Generous low-threshold bounding test across bottom, mid & top of slab -> never clips thin wispy halos
        float quickMacro =
          evalMacroCloudField(cloudBaseRel - vec2(0.0, shearRelY * 0.18), 0.20).x +
          evalMacroCloudField(cloudBaseRel - vec2(0.0, shearRelY * 0.52), 0.48).x +
          evalMacroCloudField(cloudBaseRel - vec2(0.0, shearRelY * 0.82), 0.76).x;

        if (quickMacro > 0.002) {
          float transmittance = 1.0;
          vec3 accumLight = vec3(0.0);

          // Exact astronomical sun march vector in cloud-local (mapRel.x, mapRel.y, h)
          // Slightly wider lateral light-march in PLAN mode so sunlit vs shaded cumulus flanks sculpt crisply from overhead!
          float latSunMul = mix(0.055, 0.072, uIsPlan);
          vec2 sunStepRel = (uSunDir2D * (cloudSpan * latSunMul)) * invHalf;
          float sunStepH = max(0.055, uSunDir.y * mix(0.18, 0.14, uIsPlan));

          vec3 sunTint = mix(vec3(1.0, 0.992, 0.976), uSunColor * 1.05, 0.42);
          vec3 skyAmbient = mix(vec3(0.81, 0.86, 0.92), mix(uSkyColor, vec3(0.85, 0.90, 0.95), 0.55), 0.60);
          vec3 creviceBlue = mix(vec3(0.67, 0.74, 0.84), mix(uShadowTint * 1.32, uSkyColor * 0.85, 0.55), 0.52);
          float dayFactor = smoothstep(0.02, 0.25, uSunDir.y);

          // Interleaved gradient noise jitter -> silky smooth vapor with zero slice banding
          float jitter = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));

          const int STEPS = 28;
          float dt = 1.0 / float(STEPS);

          for (int i = 0; i < STEPS; i++) {
            float t = (float(i) + jitter) * dt;
            float h = 1.0 - t;
            vec2 sampleRel = cloudBaseRel - vec2(0.0, shearRelY * h);
            float dens = sampleCloudDensity(sampleRel, h);

            if (dens > 0.006) {
              // 4-step exponential light march toward live sun (captures crisp cumulus turret self-shadowing!)
              float optDepth = 0.0;
              float stepMul = 0.62;
              for (int j = 1; j <= 4; j++) {
                float fj = float(j);
                float lh = h + sunStepH * fj * stepMul;
                if (lh >= 1.0) break;
                optDepth += sampleCloudDensity(sampleRel + sunStepRel * fj * stepMul, lh) * (0.42 + fj * 0.16);
                stepMul *= 1.24;
              }

              // Multi-octave multiple scattering (bright airy water-droplet scatter, never muddy grey)
              float multiScatter =
                exp(-optDepth * 0.30) * 0.50 +
                exp(-optDepth * 1.15) * 0.34 +
                exp(-optDepth * 3.10) * 0.16;

              float powder = 1.0 - 0.32 * exp(-dens * 3.6);
              float heightGrad = smoothstep(0.08, 0.86, h);

              vec3 ambCol = mix(creviceBlue, skyAmbient, clamp(heightGrad * 0.72 + multiScatter * 0.34, 0.0, 1.0));
              vec3 directCol = sunTint * (0.94 + 0.14 * powder) * dayFactor;
              vec3 scatterCol = mix(
                ambCol * (0.76 + 0.24 * dayFactor),
                directCol,
                clamp(multiScatter * 0.88 + heightGrad * 0.10, 0.0, 1.0)
              );

              // Slightly airier optical density in PLAN view so coastal geometry peeks organically around wispy cloud edges
              float extGain = mix(11.0, 9.2, uIsPlan);
              float stepAlpha = 1.0 - exp(-dens * dt * extGain);
              accumLight += transmittance * scatterCol * stepAlpha;
              transmittance *= (1.0 - stepAlpha);
              if (transmittance < 0.018) break;
            }
          }

          float cloudAlpha = clamp(1.0 - transmittance, 0.0, 0.94);
          mapCol = mapCol * (1.0 - cloudAlpha) + accumLight;
        }

        gl_FragColor = vec4(clamp(mapCol, 0.0, 1.0), 1.0);
      }
    `,
  });

  return { material, uniforms };
}

/**
 * Pass 2: Optical Tilt-Shift Miniature Lens Bokeh Pass.
 * Uses a 24-tap golden-angle Vogel-disc bokeh kernel with subtle specular highlight weighting
 * so the focal band stays razor-sharp while top & bottom regions melt into creamy macro blur.
 */
export function createTiltShiftMaterial(): {
  material: THREE.ShaderMaterial;
  uniforms: TiltShiftUniforms;
} {
  const uniforms: TiltShiftUniforms = {
    tInput: { value: null },
    uResolution: { value: new THREE.Vector2(1280, 720) },
    uTiltShift: { value: 0.0 },
    uFocusY: { value: 0.5 },
    uFocusBand: { value: 0.16 },
  };

  const material = new THREE.ShaderMaterial({
    uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
    depthTest: false,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;

      uniform sampler2D tInput;
      uniform vec2 uResolution;
      uniform float uTiltShift;
      uniform float uFocusY;
      uniform float uFocusBand;

      varying vec2 vUv;

      void main() {
        vec3 centerCol = texture2D(tInput, vUv).rgb;
        if (uTiltShift < 0.005) {
          gl_FragColor = vec4(centerCol, 1.0);
          return;
        }

        // Smooth optical circle-of-confusion profile (sharp focal strip, progressive macro blur toward top & bottom)
        float distFromPlane = abs(vUv.y - uFocusY);
        float coc = smoothstep(uFocusBand * 0.5, uFocusBand * 0.5 + 0.34, distFromPlane);
        coc = pow(coc, 1.25) * uTiltShift;

        if (coc < 0.004) {
          gl_FragColor = vec4(centerCol, 1.0);
          return;
        }

        // Maximum optical blur radius (~15 px at 100% on 1080p, proportional to viewport height)
        float maxRadiusPx = mix(5.0, 18.5, clamp(uTiltShift, 0.0, 1.0)) * clamp(uResolution.y / 900.0, 0.65, 1.65);
        vec2 pxScale = (coc * maxRadiusPx) / max(uResolution, vec2(1.0));

        // 24-tap Golden-Angle Vogel spiral optical bokeh disc (zero square box artifacts!)
        const float GOLDEN_ANGLE = 2.39996323;
        vec3 accum = centerCol * 0.85;
        float wSum = 0.85;

        for (int i = 1; i <= 24; i++) {
          float fi = float(i);
          float r = sqrt(fi / 24.0);
          float theta = fi * GOLDEN_ANGLE;
          vec2 off = vec2(cos(theta), sin(theta)) * r * pxScale;
          vec3 s = texture2D(tInput, clamp(vUv + off, vec2(0.001), vec2(0.999))).rgb;
          // Subtle optical bokeh highlight bloom weighting
          float luma = dot(s, vec3(0.299, 0.587, 0.114));
          float w = 1.0 + smoothstep(0.68, 1.0, luma) * 0.35 * coc;
          accum += s * w;
          wSum += w;
        }

        vec3 bokehCol = accum / wSum;

        // Subtle miniature diorama lens finish: gentle warmth/saturation pop in focal zone & airy soft edge vignette
        float vig = 1.0 - smoothstep(0.42, 0.92, length((vUv - 0.5) * vec2(1.1, 1.25))) * (0.06 * uTiltShift);
        float lumaOut = dot(bokehCol, vec3(0.299, 0.587, 0.114));
        bokehCol = mix(vec3(lumaOut), bokehCol, 1.0 + 0.06 * uTiltShift) * vig;

        gl_FragColor = vec4(clamp(bokehCol, 0.0, 1.0), 1.0);
      }
    `,
  });

  return { material, uniforms };
}
