import sharp from 'sharp';
import { TILE_NATIVE_PX } from '../shared/lambert93.js';

export interface ServerTileFidelityReport {
  ok: boolean;
  structuralCorr: number;
  waterHallucinationRatio: number;
  forestDropRatio: number;
  reason: string | null;
}

/**
 * Exact server-side port of verifyGeminiTileFidelity (128x128 raw RGB sampling via Sharp).
 * Guarantees identical IGN 3D geometric/semantic quality lock on unattended server & Colab runs.
 */
export async function verifyGeminiTileFidelityBuffer(
  base3dBuf: Buffer,
  geminiBuf: Buffer,
): Promise<ServerTileFidelityReport> {
  const S = 128;
  const [rawA, rawB] = await Promise.all([
    sharp(base3dBuf).resize(S, S, { fit: 'fill' }).removeAlpha().raw().toBuffer(),
    sharp(geminiBuf).resize(S, S, { fit: 'fill' }).removeAlpha().raw().toBuffer(),
  ]);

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
    const o = i * 3;
    const rA = rawA[o];
    const gA = rawA[o + 1];
    const bA = rawA[o + 2];
    const rB = rawB[o];
    const gB = rawB[o + 1];
    const bB = rawB[o + 2];

    const lA = 0.299 * rA + 0.587 * gA + 0.114 * bA;
    const lB = 0.299 * rB + 0.587 * gB + 0.114 * bB;
    lumA[i] = lA;
    lumB[i] = lB;
    meanA += lA;
    meanB += lB;

    const rfA = Math.max(0, rA - 0.5 * (gA + bA) - 18);
    const rfB = Math.max(0, rB - 0.5 * (gB + bB) - 18);
    roofA[i] = rfA;
    roofB[i] = rfB;
    if (rfA > 18 && rA > 115) roofBasePx++;

    const isBlueA = bA > 95 && bA - rA > 24 && bA >= gA - 10;
    const isBlueB = bB > 95 && bB - rB > 20 && bB >= gB - 14;
    blueA[i] = isBlueA ? 1 : 0;
    blueB[i] = isBlueB ? 1 : 0;
    meanBlueA += blueA[i];
    meanBlueB += blueB[i];
    if (isBlueA) {
      waterBasePx++;
      if (rB >= bB - 4 && !(rB > 215 && gB > 215 && bB > 215)) {
        waterLostPx++;
      }
    }

    const isGreenA = gA > rA + 12 && gA > bA + 12 && gA > 70;
    if (isGreenA) {
      greenBasePx++;
      if (rB > gB + 4 && lB > 135) {
        greenLostPx++;
      }
    }
  }

  meanA /= N;
  meanB /= N;
  meanBlueA /= N;
  meanBlueB /= N;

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
      const eA = Math.hypot(lumA[i + 1] - lumA[i - 1], lumA[i + S] - lumA[i - S]);
      const eB = Math.hypot(lumB[i + 1] - lumB[i - 1], lumB[i + S] - lumB[i - S]);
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
    reason = 'Orientation inversée à 180° par rapport à la vue 3D IGN';
  } else if (meanB < 58 && meanA > 100) {
    reason = 'Dalle trop sombre ou corrompue par rapport au rendu 3D IGN';
  } else if (hasMixedShoreline && blueCorr < 0.45) {
    reason = `Littoral / zone d’eau déplacée (${Math.round(blueCorr * 100)}%)`;
  } else if (waterHallucinationRatio > 0.08) {
    reason = `Hallucination sur zone d’eau (${Math.round(waterHallucinationRatio * 100)}%)`;
  } else if (forestDropRatio > 0.35) {
    reason = `Effacement de végétation LiDAR (${Math.round(forestDropRatio * 100)}%)`;
  } else if (roofBasePx > 220 && roofCorr < 0.28) {
    reason = `Trame bâtie incohérente vs cadastre IGN (${Math.round(roofCorr * 100)}%)`;
  } else if (!isPureOpenWater && varEA > 420_000 && varEB < varEA * 0.14) {
    reason = 'Perte de netteté / flou excessif par rapport au 3D IGN';
  } else if (!isPureOpenWater && varLA > 160 && structuralCorr < 0.48) {
    reason = `Dérive géométrique détectée (${Math.round(structuralCorr * 100)}%)`;
  }

  return {
    ok: reason === null,
    structuralCorr: Number(structuralCorr.toFixed(3)),
    waterHallucinationRatio: Number(waterHallucinationRatio.toFixed(3)),
    forestDropRatio: Number(forestDropRatio.toFixed(3)),
    reason,
  };
}

/**
 * Slices a native 2K (2048x2048) Mega-Tile into exact 1024x1024 JPEG quadrants.
 */
export async function sliceMega2kQuadrant(
  megaBuf: Buffer,
  gridX: 0 | 1,
  gridY: 0 | 1,
): Promise<{ jpegBuf: Buffer; nativeWidth: number; nativeHeight: number }> {
  const meta = await sharp(megaBuf).metadata();
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (w < 1800 || h < 1800) {
    throw new Error(`Résolution 2K insuffisante (${w}×${h} px au lieu de 2048×2048 px)`);
  }
  const halfW = Math.floor(w / 2);
  const halfH = Math.floor(h / 2);
  const left = gridX === 0 ? 0 : halfW;
  const top = gridY === 0 ? 0 : halfH;
  const width = gridX === 0 ? halfW : w - halfW;
  const height = gridY === 0 ? halfH : h - halfH;

  const jpegBuf = await sharp(megaBuf)
    .extract({ left, top, width, height })
    .resize(TILE_NATIVE_PX, TILE_NATIVE_PX, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .jpeg({ quality: 95, chromaSubsampling: '4:4:4' })
    .toBuffer();

  return { jpegBuf, nativeWidth: w, nativeHeight: h };
}
