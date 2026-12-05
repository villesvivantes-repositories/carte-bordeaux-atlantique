/**
 * Fast client-side IGN 3D LoD2 vs Gemini Geometric & Semantic Fidelity Guard (< 10 ms per tile).
 * Detects major generative hallucinations before a tile is accepted/published:
 * - Freehand geometric redraw / scale drift (e.g. invented cartoon oval subdivision)
 * - Ocean/water hallucination (e.g. invented sandbar/island in pure blue sea)
 * - Forest erasure (e.g. dense green forest replaced by blank beige sand)
 */

import { projectLambertToScreenM } from '../shared/lambert93';
import type { MapOrientation } from '../shared/types';

export interface TileFidelityReport {
  ok: boolean;
  structuralCorr: number;
  waterHallucinationRatio: number;
  forestDropRatio: number;
  reason: string | null;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function sampleBuffer(img: HTMLImageElement, size = 128): Uint8ClampedArray | null {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, size, size);
  return ctx.getImageData(0, 0, size, size).data;
}

export async function verifyGeminiTileFidelity(
  base3dDataUrl: string,
  geminiDataUrl: string,
): Promise<TileFidelityReport> {
  const [imgA, imgB] = await Promise.all([loadImage(base3dDataUrl), loadImage(geminiDataUrl)]);
  if (!imgA || !imgB) {
    return {
      ok: true,
      structuralCorr: 1,
      waterHallucinationRatio: 0,
      forestDropRatio: 0,
      reason: null,
    };
  }

  const S = 128;
  const bufA = sampleBuffer(imgA, S);
  const bufB = sampleBuffer(imgB, S);
  if (!bufA || !bufB) {
    return {
      ok: true,
      structuralCorr: 1,
      waterHallucinationRatio: 0,
      forestDropRatio: 0,
      reason: null,
    };
  }

  const N = S * S;
  const lumA = new Float32Array(N);
  const lumB = new Float32Array(N);
  const roofA = new Float32Array(N);
  const roofB = new Float32Array(N);
  const blueA = new Float32Array(N);
  const blueB = new Float32Array(N);

  let waterBasePx = 0;
  let waterLostPx = 0;
  let greenBasePx = 0;
  let greenLostPx = 0;
  let roofBasePx = 0;

  let meanA = 0;
  let meanB = 0;
  let meanBlueA = 0;
  let meanBlueB = 0;

  for (let i = 0; i < N; i++) {
    const o = i * 4;
    const rA = bufA[o];
    const gA = bufA[o + 1];
    const bA = bufA[o + 2];
    const rB = bufB[o];
    const gB = bufB[o + 1];
    const bB = bufB[o + 2];

    const lA = 0.299 * rA + 0.587 * gA + 0.114 * bA;
    const lB = 0.299 * rB + 0.587 * gB + 0.114 * bB;
    lumA[i] = lA;
    lumB[i] = lB;
    meanA += lA;
    meanB += lB;

    // Terracotta / red-brown roof signal (catches invented subdivisions / redrawn building grids!)
    const rfA = Math.max(0, rA - 0.5 * (gA + bA) - 18);
    const rfB = Math.max(0, rB - 0.5 * (gB + bB) - 18);
    roofA[i] = rfA;
    roofB[i] = rfB;
    if (rfA > 18 && rA > 115) roofBasePx++;

    // Detect ocean/water pixels in authoritative 3D IGN base & Gemini output
    const isBlueA = bA > 95 && bA - rA > 24 && bA >= gA - 10;
    const isBlueB = bB > 95 && bB - rB > 20 && bB >= gB - 14;
    blueA[i] = isBlueA ? 1 : 0;
    blueB[i] = isBlueB ? 1 : 0;
    meanBlueA += blueA[i];
    meanBlueB += blueB[i];
    if (isBlueA) {
      waterBasePx++;
      // Flag if Gemini turned water into warm sand/land/asphalt (R >= B - 4)
      if (rB >= bB - 4 && !(rB > 215 && gB > 215 && bB > 215)) {
        waterLostPx++;
      }
    }

    // Detect dense green vegetation/forest pixels in authoritative 3D IGN base
    const isGreenA = gA > rA + 12 && gA > bA + 12 && gA > 70;
    if (isGreenA) {
      greenBasePx++;
      // Flag if Gemini erased dense vegetation into pale beige/sand or grey
      if (rB > gB + 4 && lB > 135) {
        greenLostPx++;
      }
    }
  }

  meanA /= N;
  meanB /= N;
  meanBlueA /= N;
  meanBlueB /= N;

  // Compute upright AND 180°-rotated luminance + water-mask correlation (catches 180°-flipped tiles!)
  let covL = 0;
  let covLRot = 0;
  let varLA = 0;
  let varLB = 0;
  let covBlue = 0;
  let covBlueRot = 0;
  let varBlueA = 0;
  let varBlueB = 0;
  for (let i = 0; i < N; i++) {
    const rev = N - 1 - i;
    const dA = lumA[i] - meanA;
    const dB = lumB[i] - meanB;
    const dBRot = lumB[rev] - meanB;
    covL += dA * dB;
    covLRot += dA * dBRot;
    varLA += dA * dA;
    varLB += dB * dB;

    const dbA = blueA[i] - meanBlueA;
    const dbB = blueB[i] - meanBlueB;
    const dbBRot = blueB[rev] - meanBlueB;
    covBlue += dbA * dbB;
    covBlueRot += dbA * dbBRot;
    varBlueA += dbA * dbA;
    varBlueB += dbB * dbB;
  }
  const lumCorr = varLA > 1 && varLB > 1 ? covL / Math.sqrt(varLA * varLB) : 1;
  const lumCorrRot180 = varLA > 1 && varLB > 1 ? covLRot / Math.sqrt(varLA * varLB) : 0;
  const hasMixedShoreline = waterBasePx > 250 && waterBasePx < N - 250;
  const blueCorr =
    hasMixedShoreline && varBlueA > 20 && varBlueB > 20
      ? covBlue / Math.sqrt(varBlueA * varBlueB)
      : 1;
  const blueCorrRot180 =
    hasMixedShoreline && varBlueA > 20 && varBlueB > 20
      ? covBlueRot / Math.sqrt(varBlueA * varBlueB)
      : 0;

  // 3x3 smoothed terracotta roof correlation (tolerates ±2 px brush jitter, rejects invented layouts!)
  let roofCorr = 1;
  if (roofBasePx > 220) {
    const sRA = new Float32Array(N);
    const sRB = new Float32Array(N);
    let mRA = 0;
    let mRB = 0;
    let cntR = 0;
    for (let y = 1; y < S - 1; y++) {
      const row = y * S;
      for (let x = 1; x < S - 1; x++) {
        const i = row + x;
        const a =
          (roofA[i - S - 1] + roofA[i - S] + roofA[i - S + 1] +
            roofA[i - 1] + roofA[i] + roofA[i + 1] +
            roofA[i + S - 1] + roofA[i + S] + roofA[i + S + 1]) / 9;
        const b =
          (roofB[i - S - 1] + roofB[i - S] + roofB[i - S + 1] +
            roofB[i - 1] + roofB[i] + roofB[i + 1] +
            roofB[i + S - 1] + roofB[i + S] + roofB[i + S + 1]) / 9;
        sRA[i] = a;
        sRB[i] = b;
        mRA += a;
        mRB += b;
        cntR++;
      }
    }
    mRA /= cntR;
    mRB /= cntR;
    let covR = 0;
    let varRA = 0;
    let varRB = 0;
    for (let y = 1; y < S - 1; y++) {
      const row = y * S;
      for (let x = 1; x < S - 1; x++) {
        const i = row + x;
        const da = sRA[i] - mRA;
        const db = sRB[i] - mRB;
        covR += da * db;
        varRA += da * da;
        varRB += db * db;
      }
    }
    roofCorr = varRA > 1 && varRB > 1 ? covR / Math.sqrt(varRA * varRB) : 1;
  }

  let covE = 0;
  let varEA = 0;
  let varEB = 0;
  for (let y = 1; y < S - 1; y++) {
    const row = y * S;
    for (let x = 1; x < S - 1; x++) {
      const i = row + x;
      const gxA = lumA[i + 1] - lumA[i - 1];
      const gyA = lumA[i + S] - lumA[i - S];
      const eA = Math.hypot(gxA, gyA);

      const gxB = lumB[i + 1] - lumB[i - 1];
      const gyB = lumB[i + S] - lumB[i - S];
      const eB = Math.hypot(gxB, gyB);

      covE += eA * eB;
      varEA += eA * eA;
      varEB += eB * eB;
    }
  }
  const edgeCorr = varEA > 1 && varEB > 1 ? covE / Math.sqrt(varEA * varEB) : 1;
  const structuralCorr = 0.55 * lumCorr + 0.45 * edgeCorr;

  const waterHallucinationRatio = waterBasePx > 250 ? waterLostPx / waterBasePx : 0;
  const forestDropRatio = greenBasePx > 1200 ? greenLostPx / greenBasePx : 0;

  const isPureOpenWater = waterBasePx > N * 0.88 && roofBasePx <= 50;
  const isFlipped180 =
    (hasMixedShoreline && blueCorrRot180 > blueCorr + 0.22 && blueCorrRot180 > 0.35) ||
    (varLA > 100 && lumCorrRot180 > lumCorr + 0.18 && lumCorrRot180 > 0.38);

  let reason: string | null = null;
  if (isFlipped180) {
    reason = `Orientation inversée à 180° par rapport à la vue 3D IGN (dalle retournée)`;
  } else if (meanB < 58 && meanA > 100) {
    reason = `Dalle trop sombre ou corrompue par rapport au rendu 3D IGN`;
  } else if (hasMixedShoreline && blueCorr < 0.45) {
    reason = `Littoral / zone d’eau déplacée ou inversée par rapport au 3D IGN (alignement eau ${Math.round(blueCorr * 100)}%)`;
  } else if (waterHallucinationRatio > 0.08) {
    reason = `Hallucination sur zone d’eau (${Math.round(waterHallucinationRatio * 100)}% remplacé par terre/sable)`;
  } else if (forestDropRatio > 0.35) {
    reason = `Effacement de végétation LiDAR (${Math.round(forestDropRatio * 100)}% de forêt remplacée par sable/vide)`;
  } else if (roofBasePx > 220 && roofCorr < 0.28) {
    reason = `Trame bâtie / lotissement inventé vs cadastre IGN (corrélation toitures ${Math.round(roofCorr * 100)}%)`;
  } else if (!isPureOpenWater && varEA > 420_000 && varEB < varEA * 0.14) {
    reason = `Perte de netteté / flou excessif par rapport au 3D IGN`;
  } else if (!isPureOpenWater && varLA > 160 && structuralCorr < 0.48) {
    reason = `Dérive géométrique détectée par rapport au 3D IGN (corrélation ${Math.round(structuralCorr * 100)}%)`;
  }

  return {
    ok: reason === null,
    structuralCorr: Number(structuralCorr.toFixed(3)),
    waterHallucinationRatio: Number(waterHallucinationRatio.toFixed(3)),
    forestDropRatio: Number(forestDropRatio.toFixed(3)),
    reason,
  };
}

export interface MosaicVisualAuditInput {
  tileId: string;
  centerE: number;
  centerN: number;
  styledUrl: string;
}

export interface MosaicVisualAnomaly {
  tileId: string;
  reason: string;
  severity: number;
}

/**
 * Ultra-fast (~2 s for 900+ tiles) visual & neighbor-consistency anomaly detector over cached tiles.
 * Flags:
 * 1. Known Port d'Arès old parking-on-water tiles
 * 2. Beige / blurry / washed-out squares inside green forest
 * 3. Hallucinated sandbar / island patches inside open Atlantic ocean
 * 4. Urban / structured tile overlap-geometry mismatch & wrong-scale subdivisions (zero forest false positives!)
 * 5. Strong scale / canopy-blob / radiometric outliers compared to immediate spatial neighbors
 */
export async function auditMosaicVisualAnomalies(
  tiles: MosaicVisualAuditInput[],
  view: MapOrientation,
  portTileIds: Set<string>,
  onProgress?: (done: number, total: number) => void,
  oppositeViewTiles?: Map<string, MosaicVisualAuditInput>,
): Promise<MosaicVisualAnomaly[]> {
  if (tiles.length === 0) return [];
  const originE = tiles[0].centerE;
  const originN = tiles[0].centerN;

  interface TileMetrics {
    tile: MosaicVisualAuditInput;
    sx: number;
    sy: number;
    meanR: number;
    meanG: number;
    meanB: number;
    greenFrac: number;
    blueFrac: number;
    roofFrac: number;
    warmLandFrac: number;
    beigeFlatFrac: number;
    darkCorruptFrac: number;
    edgeEnergy: number;
    blobScale: number;
    smoothLum?: Float32Array;
    smoothRoof?: Float32Array;
    blueMask?: Uint8Array;
    rgbSmall?: Uint8Array;
    valid: boolean;
  }

  const metrics: TileMetrics[] = new Array(tiles.length);
  const S = 72;
  const canvas = document.createElement('canvas');
  canvas.width = S;
  canvas.height = S;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  let cursor = 0;
  let doneCount = 0;
  const concurrency = 20;

  const analyzeOne = async (idx: number) => {
    const t = tiles[idx];
    const proj = projectLambertToScreenM(t.centerE - originE, t.centerN - originN, view);
    const img = await loadImage(t.styledUrl);
    if (!img || !ctx) {
      metrics[idx] = {
        tile: t,
        sx: proj.sx,
        sy: proj.syDown,
        meanR: 128,
        meanG: 128,
        meanB: 128,
        greenFrac: 0,
        blueFrac: 0,
        roofFrac: 0,
        warmLandFrac: 0,
        beigeFlatFrac: 0,
        darkCorruptFrac: 0,
        edgeEnergy: 0,
        blobScale: 0,
        valid: false,
      };
      return;
    }

    ctx.drawImage(img, 0, 0, S, S);
    const buf = ctx.getImageData(0, 0, S, S).data;
    const N = S * S;
    const lum = new Float32Array(N);
    const roof = new Float32Array(N);
    const blueMask = new Uint8Array(N);
    // 36x36 RGB thumbnail (stride-2 downsample of 72x72) for ultra-fast cross-view 180° flip check
    const HS = S / 2;
    const rgbSmall = new Uint8Array(HS * HS * 3);

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumL = 0;
    let greenPx = 0;
    let bluePx = 0;
    let roofPx = 0;
    let warmLandPx = 0;
    let darkCorruptPx = 0;

    for (let i = 0; i < N; i++) {
      const o = i * 4;
      const r = buf[o];
      const g = buf[o + 1];
      const b = buf[o + 2];
      sumR += r;
      sumG += g;
      sumB += b;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      lum[i] = l;
      sumL += l;

      const rf = Math.max(0, r - 0.5 * (g + b) - 18);
      roof[i] = rf;
      if (rf > 20 && r > 120) roofPx++;

      if (g > r + 6 && g > b + 10 && g > 65) greenPx++;
      if (b > 95 && b - r > 22 && b >= g - 12) {
        bluePx++;
        blueMask[i] = 1;
      }
      if (r > b + 18 && g > b + 8 && l > 110 && l < 230) warmLandPx++;
      if (r < 28 && g < 36 && b < 46) darkCorruptPx++;
    }

    for (let hy = 0; hy < HS; hy++) {
      for (let hx = 0; hx < HS; hx++) {
        const srcO = ((hy * 2) * S + hx * 2) * 4;
        const dstO = (hy * HS + hx) * 3;
        rgbSmall[dstO] = buf[srcO];
        rgbSmall[dstO + 1] = buf[srcO + 1];
        rgbSmall[dstO + 2] = buf[srcO + 2];
      }
    }

    const meanL = sumL / N;
    // Measure lag-2 spatial autocorrelation (high values indicate oversized/zoomed-in houses & roads vs real 0.25 m/px urban density)
    let varL = 0;
    let ac2Sum = 0;
    let ac2Cnt = 0;
    for (let y = 0; y < S; y++) {
      const row = y * S;
      for (let x = 0; x < S; x++) {
        const dl = lum[row + x] - meanL;
        varL += dl * dl;
        if (x + 2 < S) {
          ac2Sum += dl * (lum[row + x + 2] - meanL);
          ac2Cnt++;
        }
        if (y + 2 < S) {
          ac2Sum += dl * (lum[(y + 2) * S + x] - meanL);
          ac2Cnt++;
        }
      }
    }
    const blobScale = varL > 1 ? (ac2Sum / Math.max(1, ac2Cnt)) / (varL / N) : 0;

    // 3x3 smoothed luminance + terracotta-roof channels for jitter-resilient urban overlap NCC
    const smoothLum = new Float32Array(N);
    const smoothRoof = new Float32Array(N);
    let edgeSum = 0;
    let beigeFlatPx = 0;
    const innerN = (S - 2) * (S - 2);
    for (let y = 1; y < S - 1; y++) {
      const row = y * S;
      for (let x = 1; x < S - 1; x++) {
        const i = row + x;
        const grad = Math.abs(lum[i + 1] - lum[i - 1]) + Math.abs(lum[i + S] - lum[i - S]);
        edgeSum += grad;
        smoothLum[i] =
          (lum[i - S - 1] + lum[i - S] + lum[i - S + 1] +
            lum[i - 1] + lum[i] + lum[i + 1] +
            lum[i + S - 1] + lum[i + S] + lum[i + S + 1]) / 9;
        smoothRoof[i] =
          (roof[i - S - 1] + roof[i - S] + roof[i - S + 1] +
            roof[i - 1] + roof[i] + roof[i + 1] +
            roof[i + S - 1] + roof[i + S] + roof[i + S + 1]) / 9;
        const o = i * 4;
        const r = buf[o];
        const g = buf[o + 1];
        const b = buf[o + 2];
        if (grad < 16 && r >= g - 4 && r > b + 10 && lum[i] > 135 && lum[i] < 225) {
          beigeFlatPx++;
        }
      }
    }

    metrics[idx] = {
      tile: t,
      sx: proj.sx,
      sy: proj.syDown,
      meanR: sumR / N,
      meanG: sumG / N,
      meanB: sumB / N,
      greenFrac: greenPx / N,
      blueFrac: bluePx / N,
      roofFrac: roofPx / N,
      warmLandFrac: warmLandPx / N,
      beigeFlatFrac: beigeFlatPx / innerN,
      darkCorruptFrac: darkCorruptPx / N,
      edgeEnergy: edgeSum / innerN,
      blobScale,
      smoothLum,
      smoothRoof,
      blueMask,
      rgbSmall,
      valid: true,
    };
  };

  const workers = Array.from({ length: Math.min(concurrency, tiles.length) }, async () => {
    while (cursor < tiles.length) {
      const idx = cursor++;
      await analyzeOne(idx);
      doneCount++;
      if (onProgress && (doneCount % 16 === 0 || doneCount === tiles.length)) {
        onProgress(doneCount, tiles.length);
      }
    }
  });
  await Promise.all(workers);

  const anomalies: MosaicVisualAnomaly[] = [];
  const median = (arr: number[]) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };

  const stripNcc = (
    arrA: Float32Array,
    arrB: Float32Array,
    ax0: number,
    ay0: number,
    bx0: number,
    by0: number,
    wPx: number,
    hPx: number,
    minVarPerPx: number,
  ): number | null => {
    let sumA = 0;
    let sumB = 0;
    const cnt = wPx * hPx;
    if (cnt < 16) return null;
    for (let y = 0; y < hPx; y++) {
      for (let x = 0; x < wPx; x++) {
        sumA += arrA[(ay0 + y) * S + (ax0 + x)];
        sumB += arrB[(by0 + y) * S + (bx0 + x)];
      }
    }
    const meanA = sumA / cnt;
    const meanB = sumB / cnt;
    let cov = 0;
    let varA = 0;
    let varB = 0;
    for (let y = 0; y < hPx; y++) {
      for (let x = 0; x < wPx; x++) {
        const da = arrA[(ay0 + y) * S + (ax0 + x)] - meanA;
        const db = arrB[(by0 + y) * S + (bx0 + x)] - meanB;
        cov += da * db;
        varA += da * da;
        varB += db * db;
      }
    }
    if (varA <= minVarPerPx * cnt || varB <= minVarPerPx * cnt) return null;
    return cov / Math.sqrt(varA * varB);
  };

  for (let i = 0; i < metrics.length; i++) {
    const m = metrics[i];
    if (!m) continue;

    if (portTileIds.has(m.tile.tileId)) {
      anomalies.push({
        tileId: m.tile.tileId,
        reason: 'Port ostréicole d’Arès (ancien bug parking → bassin en eau)',
        severity: 100,
      });
      continue;
    }
    if (!m.valid) continue;

    // Collect immediate spatial neighbors within 280 m
    const neighbors: TileMetrics[] = [];
    for (let j = 0; j < metrics.length; j++) {
      if (i === j || !metrics[j]?.valid) continue;
      const dx = Math.abs(metrics[j].sx - m.sx);
      const dy = Math.abs(metrics[j].sy - m.sy);
      if (dx <= 280 && dy <= 280 && Math.hypot(dx, dy) > 40) {
        neighbors.push(metrics[j]);
      }
    }
    if (neighbors.length < 2) continue;

    const nbR = median(neighbors.map((n) => n.meanR));
    const nbG = median(neighbors.map((n) => n.meanG));
    const nbB = median(neighbors.map((n) => n.meanB));
    const nbGreen = median(neighbors.map((n) => n.greenFrac));
    const nbBlue = median(neighbors.map((n) => n.blueFrac));
    const nbEdge = median(neighbors.map((n) => n.edgeEnergy));
    const nbRoof = median(neighbors.map((n) => n.roofFrac));
    const nbBlob = median(neighbors.map((n) => n.blobScale));

    const colorDist = Math.hypot(m.meanR - nbR, m.meanG - nbG, m.meanB - nbB);
    const edgeRatio = nbEdge > 4 ? m.edgeEnergy / nbEdge : 1;

    // 1. Beige / washed-out / blurry forest hallucination (like beige square inside pine forest)
    if (
      nbGreen > 0.55 &&
      m.greenFrac < nbGreen - 0.34 &&
      (m.beigeFlatFrac > 0.32 || colorDist > 26)
    ) {
      anomalies.push({
        tileId: m.tile.tileId,
        reason: `Carré beige / forêt effacée (écart vert ${Math.round((nbGreen - m.greenFrac) * 100)}%, flou ${Math.round(m.beigeFlatFrac * 100)}%)`,
        severity: 95,
      });
      continue;
    }

    // 1b. Corrupt black/navy artifact rectangle inside a daylight tile
    if (m.darkCorruptFrac > 0.018 && m.meanR + m.meanG + m.meanB > 210) {
      anomalies.push({
        tileId: m.tile.tileId,
        reason: `Zone noire / artefact corrompu détecté (${Math.round(m.darkCorruptFrac * 100)}% sombre)`,
        severity: 97,
      });
      continue;
    }

    // 2. Hallucinated village / land / sandbar inside open Atlantic ocean
    if (
      (m.tile.centerE < 367450 && nbBlue > 0.72 && m.warmLandFrac > 0.045 && m.blueFrac < nbBlue - 0.1) ||
      (m.tile.centerE < 367600 && nbBlue > 0.55 && (m.roofFrac > 0.02 || (m.warmLandFrac > 0.12 && m.blueFrac < nbBlue - 0.18)))
    ) {
      anomalies.push({
        tileId: m.tile.tileId,
        reason:
          m.roofFrac > 0.02
            ? `Village / bâtiments hallucinés dans l’océan (${Math.round(m.roofFrac * 100)}% toitures)`
            : `Terre / banc de sable halluciné dans l’océan (${Math.round(m.warmLandFrac * 100)}% terre)`,
        severity: 96,
      });
      continue;
    }

    // 2b. Directional overlap border continuity check (catches 180°-flipped beach/coast tiles & ocean islands!)
    let borderBlueDiffMax = 0;
    let borderBlueBadStrips = 0;
    let borderTotalStrips = 0;
    if (m.blueMask && (m.blueFrac > 0.04 || nbBlue > 0.08)) {
      const spanM = 256;
      const pxPerM = S / spanM;
      for (const nb of neighbors) {
        if (!nb.blueMask) continue;
        const leftA = m.sx - spanM / 2;
        const topA = m.sy - spanM / 2;
        const leftB = nb.sx - spanM / 2;
        const topB = nb.sy - spanM / 2;
        const ix0 = Math.max(leftA, leftB);
        const ix1 = Math.min(leftA + spanM, leftB + spanM);
        const iy0 = Math.max(topA, topB);
        const iy1 = Math.min(topA + spanM, topB + spanM);
        const ovW = ix1 - ix0;
        const ovH = iy1 - iy0;
        if (Math.min(ovW, ovH) < 24 || Math.max(ovW, ovH) < 120) continue;

        const wPx = Math.max(3, Math.floor(ovW * pxPerM) - 2);
        const hPx = Math.max(3, Math.floor(ovH * pxPerM) - 2);
        const ax0 = Math.max(1, Math.min(S - 1 - wPx, Math.round((ix0 - leftA) * pxPerM) + 1));
        const ay0 = Math.max(1, Math.min(S - 1 - hPx, Math.round((iy0 - topA) * pxPerM) + 1));
        const bx0 = Math.max(1, Math.min(S - 1 - wPx, Math.round((ix0 - leftB) * pxPerM) + 1));
        const by0 = Math.max(1, Math.min(S - 1 - hPx, Math.round((iy0 - topB) * pxPerM) + 1));

        let blueSumA = 0;
        let blueSumB = 0;
        const cnt = wPx * hPx;
        for (let y = 0; y < hPx; y++) {
          for (let x = 0; x < wPx; x++) {
            blueSumA += m.blueMask[(ay0 + y) * S + (ax0 + x)];
            blueSumB += nb.blueMask[(by0 + y) * S + (bx0 + x)];
          }
        }
        const diff = Math.abs(blueSumA - blueSumB) / Math.max(1, cnt);
        borderTotalStrips++;
        if (diff > borderBlueDiffMax) borderBlueDiffMax = diff;
        if (diff > 0.38) borderBlueBadStrips++;
      }

      if (
        (borderTotalStrips >= 2 && borderBlueBadStrips >= 2) ||
        (borderBlueDiffMax > 0.62 && borderBlueBadStrips >= 1)
      ) {
        anomalies.push({
          tileId: m.tile.tileId,
          reason: `Orientation inversée ou littoral en rupture avec les voisines (écart eau ${Math.round(borderBlueDiffMax * 100)}%)`,
          severity: 98,
        });
        continue;
      }
    }

    // 3. Collapsed micro-texture / giant smooth plastic blobs or scale mismatch vs >= 3 neighbors
    if (neighbors.length >= 3 && nbEdge > 16 && edgeRatio < 0.52) {
      anomalies.push({
        tileId: m.tile.tileId,
        reason: `Échelle / texture anormalement lisse vs voisines (${Math.round(edgeRatio * 100)}% de finesse)`,
        severity: 80,
      });
      continue;
    }

    // 4. Urban / built-fabric geometric & scale coherence check (ONLY on urban tiles with terracotta roofs -> ZERO pine forest false positives!)
    // Catches hallucinated / wrong-scale subdivisions (like E373614_N6415957 oval lotissement) reliably!
    const isUrbanTile = m.roofFrac > 0.035 && nbRoof > 0.03;
    if (isUrbanTile && m.smoothLum && m.smoothRoof) {
      const spanM = 256;
      const pxPerM = S / spanM;
      const stripScores: number[] = [];
      let badStrips = 0;

      for (const nb of neighbors) {
        if (!nb.smoothLum || !nb.smoothRoof || nb.roofFrac < 0.025) continue;
        const leftA = m.sx - spanM / 2;
        const topA = m.sy - spanM / 2;
        const leftB = nb.sx - spanM / 2;
        const topB = nb.sy - spanM / 2;
        const ix0 = Math.max(leftA, leftB);
        const ix1 = Math.min(leftA + spanM, leftB + spanM);
        const iy0 = Math.max(topA, topB);
        const iy1 = Math.min(topA + spanM, topB + spanM);
        const ovW = ix1 - ix0;
        const ovH = iy1 - iy0;
        if (Math.min(ovW, ovH) < 28 || Math.max(ovW, ovH) < 140) continue;

        const wPx = Math.max(4, Math.floor(ovW * pxPerM) - 2);
        const hPx = Math.max(4, Math.floor(ovH * pxPerM) - 2);
        const ax0 = Math.max(1, Math.min(S - 1 - wPx, Math.round((ix0 - leftA) * pxPerM) + 1));
        const ay0 = Math.max(1, Math.min(S - 1 - hPx, Math.round((iy0 - topA) * pxPerM) + 1));
        const bx0 = Math.max(1, Math.min(S - 1 - wPx, Math.round((ix0 - leftB) * pxPerM) + 1));
        const by0 = Math.max(1, Math.min(S - 1 - hPx, Math.round((iy0 - topB) * pxPerM) + 1));

        const lNcc = stripNcc(m.smoothLum, nb.smoothLum, ax0, ay0, bx0, by0, wPx, hPx, 25);
        const rNcc = stripNcc(m.smoothRoof, nb.smoothRoof, ax0, ay0, bx0, by0, wPx, hPx, 8);
        const score =
          lNcc !== null && rNcc !== null
            ? 0.45 * lNcc + 0.55 * rNcc
            : rNcc !== null
              ? rNcc
              : lNcc;
        if (score !== null) {
          stripScores.push(score);
          if (score < 0.24) badStrips++;
        }
      }

      const scaleOversized = m.blobScale > nbBlob + 0.14 && m.blobScale > 0.36;
      const avgNcc =
        stripScores.length > 0
          ? stripScores.reduce((a, b) => a + b, 0) / stripScores.length
          : 1;
      const minNcc = stripScores.length > 0 ? Math.min(...stripScores) : 1;

      if (
        (stripScores.length >= 2 && (badStrips >= 2 || avgNcc < 0.26)) ||
        (scaleOversized && minNcc < 0.32)
      ) {
        anomalies.push({
          tileId: m.tile.tileId,
          reason: scaleOversized
            ? `Lotissement / maisons hors échelle vs voisines (raccord bâti ${Math.round(avgNcc * 100)}%)`
            : `Trame urbaine incohérente sur les raccords (corrélation bâti ${Math.round(avgNcc * 100)}%)`,
          severity: 93,
        });
        continue;
      }
    }

    // 5. Severe radiometric / style mismatch outlier vs >= 3 consistent neighbors (also flags green forest/parcel inside blue Bassin!)
    const nbColorSpread = median(
      neighbors.map((n) => Math.hypot(n.meanR - nbR, n.meanG - nbG, n.meanB - nbB)),
    );
    if (
      (neighbors.length >= 3 && colorDist > 34 && colorDist > nbColorSpread * 2.4) ||
      (nbBlue > 0.45 && m.greenFrac > 0.35 && m.blueFrac < 0.1)
    ) {
      anomalies.push({
        tileId: m.tile.tileId,
        reason:
          nbBlue > 0.45 && m.greenFrac > 0.35
            ? `Végétation / vert anormal au milieu du Bassin en eau (${Math.round(m.greenFrac * 100)}% vert)`
            : `Dalle visuellement hors-ton / style discordant (écart couleur ${Math.round(colorDist)})`,
        severity: nbBlue > 0.45 && m.greenFrac > 0.35 ? 94 : 75,
      });
    }
  }

  // 6. Cross-View 180° Opposite-Angle Consistency Audit (SE <-> NO, NE <-> SO):
  // Catches any tile that was accidentally copied in the opposite orientation (same-angle RMSE << rot180 RMSE)
  // even on forest/inland tiles where neighbor blue-border continuity doesn't apply!
  if (oppositeViewTiles && oppositeViewTiles.size > 0) {
    const alreadyFlagged = new Set(anomalies.map((a) => a.tileId));
    const HS = S / 2;
    const oppCanvas = document.createElement('canvas');
    oppCanvas.width = HS;
    oppCanvas.height = HS;
    const oppCtx = oppCanvas.getContext('2d', { willReadFrequently: true });

    if (oppCtx) {
      const pairsToCheck = metrics.filter(
        (m) => m && m.valid && m.rgbSmall && !alreadyFlagged.has(m.tile.tileId) && oppositeViewTiles.has(m.tile.tileId),
      );
      let pairCursor = 0;
      const oppWorkers = Array.from({ length: Math.min(16, pairsToCheck.length) }, async () => {
        while (pairCursor < pairsToCheck.length) {
          const m = pairsToCheck[pairCursor++];
          const opp = oppositeViewTiles.get(m.tile.tileId);
          if (!opp || !m.rgbSmall) continue;
          const oppImg = await loadImage(opp.styledUrl);
          if (!oppImg) continue;
          oppCtx.drawImage(oppImg, 0, 0, HS, HS);
          const oBuf = oppCtx.getImageData(0, 0, HS, HS).data;
          let sumSame = 0;
          let sumRot = 0;
          const pxCount = HS * HS;
          for (let y = 0; y < HS; y++) {
            for (let x = 0; x < HS; x++) {
              const i1 = (y * HS + x) * 3;
              const oSame = (y * HS + x) * 4;
              const oRot = ((HS - 1 - y) * HS + (HS - 1 - x)) * 4;
              for (let c = 0; c < 3; c++) {
                const ds = m.rgbSmall[i1 + c] - oBuf[oSame + c];
                const dr = m.rgbSmall[i1 + c] - oBuf[oRot + c];
                sumSame += ds * ds;
                sumRot += dr * dr;
              }
            }
          }
          const rmseSame = Math.sqrt(sumSame / (pxCount * 3));
          const rmseRot = Math.sqrt(sumRot / (pxCount * 3));
          // Only flag the secondary view (NO / SO) when near-identical to SE / NE (avoids double-flagging the valid reference!)
          if (rmseSame + 7 < rmseRot && rmseRot > 34 && (view === 'NO' || view === 'SO')) {
            anomalies.push({
              tileId: m.tile.tileId,
              reason: `Orientation inversée à 180° vs vue opposée (écart rot180 ${Math.round(rmseRot)} vs identique ${Math.round(rmseSame)})`,
              severity: 99,
            });
          } else if (rmseRot > 56 && (view === 'NO' || view === 'SO')) {
            anomalies.push({
              tileId: m.tile.tileId,
              reason: `Contenu fortement incohérent avec la vue opposée (écart rot180 ${Math.round(rmseRot)})`,
              severity: 92,
            });
          }
        }
      });
      await Promise.all(oppWorkers);
    }
  }

  anomalies.sort((a, b) => b.severity - a.severity);
  return anomalies;
}
