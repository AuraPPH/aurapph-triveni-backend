/**
 * Resonance Mass DSP Pipeline — Shadow Only (Part VII §7).
 *
 * Exact stages:
 * 1. Validate raw hardware timestamps (NEVER assume uniform sampling): rate >= 100 Hz, jitter CV < 10%.
 * 2. Drop first 0.5 s transient.
 * 3. Dominant axis via exact 3x3 symmetric PCA (Jacobi eigenvalues); single-axis input acceptable.
 *    Gate: axis dominance > 0.90.
 * 4. Hann-windowed zero-padded radix-2 FFT peak search (uniform resampling permitted ONLY here).
 * 5. Levenberg-Marquardt damped-sinusoid fit of y(t) = A * exp(-zeta * 2*pi*f * t) * cos(2*pi*f*t + phi) + c
 *    directly on the TRUE raw timestamps.
 * 6. sigma_f = max of three terms:
 *    (i)   LM Jacobian covariance (J^T J)^-1 * sigma_r^2 inflated by sqrt((1 + rho_1) / (1 - rho_1))
 *    (ii)  Split-half disagreement |f_1 - f_2| / sqrt(2) — reject reading if disagreement exceeds bundle limit
 *    (iii) Bundle repeatability floor sigma_{f,floor}
 * 7. Pre-run empty-rig clamp check: |f0_pre - f0_stored| / f0_stored <= 0.5%.
 * 8. Mass map 1/f^2 = a + b*m; delta_m = m_pad - m_dry(type, lot);
 *    sigma_delta_m^2 = (2 * sigma_f / (b * f^3))^2 + sigma_dry^2.
 * 9. Any gate failure => massObs = null (no partial credit).
 */

import type { MassObs } from '../engine/types';
import {
  DEFAULT_RESONANCE_RIG_CONFIG,
  type AccelSample,
  type AccelSample3D,
  type ResonanceDspDiagnostics,
  type ResonanceDspResult,
  type ResonanceGateChecks,
  type ResonanceRigConfig,
} from './types';

function is3D(s: AccelSample): s is AccelSample3D {
  return 'ax' in s;
}

/** Exact 3x3 symmetric Jacobi eigendecomposition returning eigenvalues & eigenvectors. */
function eigenSymmetric3x3(mat: readonly [number, number, number, number, number, number]): {
  eigenvalues: [number, number, number];
  eigenvectors: [[number, number, number], [number, number, number], [number, number, number]];
} {
  // mat = [a00, a01, a02, a11, a12, a22]
  const a = [
    [mat[0], mat[1], mat[2]],
    [mat[1], mat[3], mat[4]],
    [mat[2], mat[4], mat[5]],
  ];
  const v: [[number, number, number], [number, number, number], [number, number, number]] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  for (let iter = 0; iter < 50; iter++) {
    let p = 0;
    let q = 1;
    let maxOff = Math.abs(a[0][1]);
    if (Math.abs(a[0][2]) > maxOff) {
      maxOff = Math.abs(a[0][2]);
      p = 0;
      q = 2;
    }
    if (Math.abs(a[1][2]) > maxOff) {
      maxOff = Math.abs(a[1][2]);
      p = 1;
      q = 2;
    }
    if (maxOff < 1e-14) break;

    const app = a[p][p];
    const aqq = a[q][q];
    const apq = a[p][q];
    const tau = (aqq - app) / (2 * apq);
    const t =
      tau >= 0
        ? 1 / (tau + Math.sqrt(1 + tau * tau))
        : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    a[p][p] = app - t * apq;
    a[q][q] = aqq + t * apq;
    a[p][q] = 0;
    a[q][p] = 0;

    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = a[r][p];
        const arq = a[r][q];
        a[r][p] = c * arp - s * arq;
        a[p][r] = a[r][p];
        a[r][q] = s * arp + c * arq;
        a[q][r] = a[r][q];
      }
      const vrp = v[r][p];
      const vrq = v[r][q];
      v[r][p] = c * vrp - s * vrq;
      v[r][q] = s * vrp + c * vrq;
    }
  }

  return {
    eigenvalues: [a[0][0], a[1][1], a[2][2]],
    eigenvectors: [
      [v[0][0], v[1][0], v[2][0]],
      [v[0][1], v[1][1], v[2][1]],
      [v[0][2], v[1][2], v[2][2]],
    ],
  };
}

/** Iterative Cooley-Tukey radix-2 FFT (power-of-two length). */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const uRe = re[i + k];
        const uIm = im[i + k];
        const vRe = re[i + k + half] * wRe - im[i + k + half] * wIm;
        const vIm = re[i + k + half] * wIm + im[i + k + half] * wRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + half] = uRe - vRe;
        im[i + k + half] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }
}

/**
 * Initial frequency search via Hann-windowed zero-padded FFT.
 * Linear resampling onto a uniform grid is permitted ONLY for this initial peak finder.
 */
function estimateInitialFreqFft(
  t: readonly number[],
  y: readonly number[],
  freqBand: readonly [number, number],
): number {
  const n = t.length;
  if (n < 16) return 0.5 * (freqBand[0] + freqBand[1]);
  const t0 = t[0];
  const duration = t[n - 1] - t0;
  if (duration <= 0) return 0.5 * (freqBand[0] + freqBand[1]);

  const dt = duration / (n - 1);
  const fs = 1 / dt;

  // Linearly resample to uniform grid (strictly for FFT peak search only)
  const uniform = new Float64Array(n);
  let meanY = 0;
  let cursor = 0;
  for (let i = 0; i < n; i++) {
    const targetT = t0 + i * dt;
    while (cursor < n - 2 && t[cursor + 1] < targetT) {
      cursor++;
    }
    const tA = t[cursor];
    const tB = t[cursor + 1];
    const frac = tB > tA ? (targetT - tA) / (tB - tA) : 0;
    const val = y[cursor] + frac * (y[cursor + 1] - y[cursor]);
    uniform[i] = val;
    meanY += val;
  }
  meanY /= n;

  // Zero-pad to at least 4x next power of 2 (min 4096)
  let fftLen = 4096;
  while (fftLen < n * 4) fftLen <<= 1;

  const re = new Float64Array(fftLen);
  const im = new Float64Array(fftLen);
  for (let i = 0; i < n; i++) {
    const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
    re[i] = (uniform[i] - meanY) * hann;
  }

  fftRadix2(re, im);

  const minBin = Math.max(1, Math.floor((freqBand[0] * fftLen) / fs));
  const maxBin = Math.min(fftLen / 2 - 2, Math.ceil((freqBand[1] * fftLen) / fs));

  let bestBin = minBin;
  let bestMag = -1;
  for (let k = minBin; k <= maxBin; k++) {
    const mag = re[k] * re[k] + im[k] * im[k];
    if (mag > bestMag) {
      bestMag = mag;
      bestBin = k;
    }
  }

  // Parabolic interpolation around peak log-magnitude
  let delta = 0;
  if (bestBin > minBin && bestBin < maxBin) {
    const mL = Math.log(re[bestBin - 1] ** 2 + im[bestBin - 1] ** 2 + 1e-30);
    const mC = Math.log(re[bestBin] ** 2 + im[bestBin] ** 2 + 1e-30);
    const mR = Math.log(re[bestBin + 1] ** 2 + im[bestBin + 1] ** 2 + 1e-30);
    const denom = mL - 2 * mC + mR;
    if (Math.abs(denom) > 1e-12) {
      delta = Math.max(-0.5, Math.min(0.5, (0.5 * (mL - mR)) / denom));
    }
  }

  return ((bestBin + delta) * fs) / fftLen;
}

/** Solve k x k linear system A x = b via Gaussian elimination with partial pivoting. */
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > maxVal) {
        maxVal = Math.abs(M[r][col]);
        pivotRow = r;
      }
    }
    if (maxVal < 1e-18) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }
  return M.map((row) => row[n]);
}

/** Invert a k x k matrix via Gauss-Jordan elimination. */
function invertMatrix(A: number[][]): number[][] | null {
  const n = A.length;
  const M = A.map((row, i) => [
    ...row,
    ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  ]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > maxVal) {
        maxVal = Math.abs(M[r][col]);
        pivotRow = r;
      }
    }
    if (maxVal < 1e-18) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let c = 0; c < 2 * n; c++) M[col][c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = 0; c < 2 * n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }
  return M.map((row) => row.slice(n));
}

interface LmFitResult {
  readonly A: number;
  readonly zeta: number;
  readonly f: number;
  readonly phi: number;
  readonly c: number;
  readonly sse: number;
  readonly r2: number;
  readonly snrDb: number;
  readonly residuals: readonly number[];
  readonly sigmaFLmRawHz: number;
  readonly lag1Autocorr: number;
  readonly sigmaFLmInflatedHz: number;
  readonly converged: boolean;
}

/**
 * Levenberg-Marquardt fit of damped sinusoid directly on RAW timestamps t_i:
 *   y(t) = A * exp(-zeta * 2*pi*f * t) * cos(2*pi*f * t + phi) + c
 * Parameters vector theta = [A, zeta, f, phi, c].
 */
function fitDampedSinusoidLm(
  tRaw: readonly number[],
  yRaw: readonly number[],
  fInit: number,
): LmFitResult {
  const n = tRaw.length;
  const t0 = tRaw[0];
  const t = new Float64Array(n);
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    t[i] = tRaw[i] - t0;
    meanY += yRaw[i];
  }
  meanY /= n;

  // Initial linear least squares for [B_cos, B_sin, c] at fInit, zetaInit = 0.02
  const zetaInit = 0.02;
  const omegaInit = 2 * Math.PI * fInit;
  let s00 = 0,
    s01 = 0,
    s02 = 0,
    s11 = 0,
    s12 = 0,
    s22 = n;
  let b0 = 0,
    b1 = 0,
    b2 = 0;
  for (let i = 0; i < n; i++) {
    const env = Math.exp(-zetaInit * omegaInit * t[i]);
    const c0 = env * Math.cos(omegaInit * t[i]);
    const c1 = env * Math.sin(omegaInit * t[i]);
    s00 += c0 * c0;
    s01 += c0 * c1;
    s02 += c0;
    s11 += c1 * c1;
    s12 += c1;
    b0 += c0 * yRaw[i];
    b1 += c1 * yRaw[i];
    b2 += yRaw[i];
  }
  const linInit = solveLinearSystem(
    [
      [s00 + 1e-9, s01, s02],
      [s01, s11 + 1e-9, s12],
      [s02, s12, s22 + 1e-9],
    ],
    [b0, b1, b2],
  );

  let A = linInit ? Math.hypot(linInit[0], linInit[1]) : 1.0;
  let phi = linInit ? Math.atan2(-linInit[1], linInit[0]) : 0;
  let c = linInit ? linInit[2] : meanY;
  let zeta = zetaInit;
  let f = fInit;

  const evalSse = (pA: number, pZeta: number, pF: number, pPhi: number, pC: number): number => {
    const w = 2 * Math.PI * pF;
    let sse = 0;
    for (let i = 0; i < n; i++) {
      const ti = t[i];
      const pred = pA * Math.exp(-pZeta * w * ti) * Math.cos(w * ti + pPhi) + pC;
      const r = yRaw[i] - pred;
      sse += r * r;
    }
    return sse;
  };

  let currentSse = evalSse(A, zeta, f, phi, c);
  let lambda = 1e-3;
  let converged = false;

  for (let iter = 0; iter < 80; iter++) {
    const jtj = Array.from({ length: 5 }, () => [0, 0, 0, 0, 0]);
    const jtr = [0, 0, 0, 0, 0];
    const w = 2 * Math.PI * f;
    const twoPi = 2 * Math.PI;

    for (let i = 0; i < n; i++) {
      const ti = t[i];
      const env = Math.exp(-zeta * w * ti);
      const angle = w * ti + phi;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      const pred = A * env * cosA + c;
      const r = yRaw[i] - pred;

      // Analytic partial derivatives of pred w.r.t [A, zeta, f, phi, c]
      const j0 = env * cosA;
      const j1 = -A * w * ti * env * cosA;
      const j2 = -A * twoPi * ti * env * (zeta * cosA + sinA);
      const j3 = -A * env * sinA;
      const j4 = 1;
      const row = [j0, j1, j2, j3, j4];

      for (let a = 0; a < 5; a++) {
        jtr[a] += row[a] * r;
        for (let b = a; b < 5; b++) {
          jtj[a][b] += row[a] * row[b];
        }
      }
    }
    for (let a = 0; a < 5; a++) {
      for (let b = 0; b < a; b++) {
        jtj[a][b] = jtj[b][a];
      }
    }

    const damped = jtj.map((row, idx) =>
      row.map((val, jdx) => (idx === jdx ? val + lambda * Math.max(val, 1e-6) : val)),
    );
    const delta = solveLinearSystem(damped, jtr);
    if (!delta) {
      lambda *= 10;
      continue;
    }

    const nA = A + delta[0];
    const nZeta = Math.max(1e-5, Math.min(0.95, zeta + delta[1]));
    const nF = Math.max(0.5, f + delta[2]);
    const nPhi = phi + delta[3];
    const nC = c + delta[4];
    const nextSse = evalSse(nA, nZeta, nF, nPhi, nC);

    if (nextSse < currentSse) {
      const relImprove = (currentSse - nextSse) / Math.max(currentSse, 1e-18);
      A = nA;
      zeta = nZeta;
      f = nF;
      phi = nPhi;
      c = nC;
      currentSse = nextSse;
      lambda = Math.max(1e-9, lambda * 0.3);
      if (relImprove < 1e-12 && Math.abs(delta[2]) < 1e-10) {
        converged = true;
        break;
      }
    } else {
      lambda = Math.min(1e9, lambda * 5);
    }
  }

  // Canonicalize A >= 0
  if (A < 0) {
    A = -A;
    phi += Math.PI;
  }

  // Final residuals, R^2, SNR, Jacobian covariance, and lag-1 autocorrelation
  const residuals: number[] = new Array(n);
  let sst = 0;
  let predMean = 0;
  const preds = new Float64Array(n);
  const wFinal = 2 * Math.PI * f;
  const twoPi = 2 * Math.PI;
  const jtjFinal = Array.from({ length: 5 }, () => [0, 0, 0, 0, 0]);

  for (let i = 0; i < n; i++) {
    const ti = t[i];
    const env = Math.exp(-zeta * wFinal * ti);
    const angle = wFinal * ti + phi;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const pred = A * env * cosA + c;
    preds[i] = pred;
    predMean += pred;
    const r = yRaw[i] - pred;
    residuals[i] = r;
    const dy = yRaw[i] - meanY;
    sst += dy * dy;

    const row = [
      env * cosA,
      -A * wFinal * ti * env * cosA,
      -A * twoPi * ti * env * (zeta * cosA + sinA),
      -A * env * sinA,
      1,
    ];
    for (let a = 0; a < 5; a++) {
      for (let b = a; b < 5; b++) {
        jtjFinal[a][b] += row[a] * row[b];
      }
    }
  }
  for (let a = 0; a < 5; a++) {
    for (let b = 0; b < a; b++) jtjFinal[a][b] = jtjFinal[b][a];
  }
  predMean /= n;
  let signalVarSum = 0;
  for (let i = 0; i < n; i++) {
    const dp = preds[i] - predMean;
    signalVarSum += dp * dp;
  }

  const r2 = sst > 1e-18 ? 1 - currentSse / sst : 0;
  const snrDb = currentSse > 1e-18 ? 10 * Math.log10(signalVarSum / currentSse) : 100;

  const sigmaResidSq = n > 5 ? currentSse / (n - 5) : Infinity;
  const invJtj = invertMatrix(jtjFinal);
  const covFF = invJtj && Number.isFinite(invJtj[2][2]) && invJtj[2][2] > 0 ? invJtj[2][2] : Infinity;
  const sigmaFLmRawHz = Math.sqrt(sigmaResidSq * covFF);

  // Lag-1 residual autocorrelation rho_1
  let numRho = 0;
  let denRho = 0;
  for (let i = 1; i < n; i++) {
    numRho += residuals[i] * residuals[i - 1];
    denRho += residuals[i] * residuals[i];
  }
  denRho += residuals[0] * residuals[0];
  const rawRho1 = denRho > 1e-18 ? numRho / denRho : 0;
  // Conservative clamp: do not deflate sigma_f for negative rho_1 (see DECISIONS.md §7)
  const rho1Clamped = Math.max(0, Math.min(0.98, rawRho1));
  const inflation = Math.sqrt((1 + rho1Clamped) / (1 - rho1Clamped));
  const sigmaFLmInflatedHz = sigmaFLmRawHz * inflation;

  return {
    A,
    zeta,
    f,
    phi,
    c,
    sse: currentSse,
    r2,
    snrDb,
    residuals,
    sigmaFLmRawHz,
    lag1Autocorr: rawRho1,
    sigmaFLmInflatedHz,
    converged,
  };
}

/**
 * Run the complete Resonance Mass DSP pipeline on a timestamped accelerometer trace.
 * Returns { massObs: null, diagnostics } if ANY quality gate fails (no partial credit).
 */
export function processResonanceTrace(params: {
  readonly samples: readonly AccelSample[];
  readonly archetypeId: string;
  readonly lotId: string;
  readonly preRunEmptyRigFreqHz: number;
  readonly config?: ResonanceRigConfig;
}): ResonanceDspResult {
  const cfg = params.config ?? DEFAULT_RESONANCE_RIG_CONFIG;
  const raw = params.samples;

  const failEmpty = (failedGates: string[]): ResonanceDspResult => ({
    massObs: null,
    diagnostics: {
      sampleCountRaw: raw.length,
      sampleCountTrimmed: 0,
      meanSampleRateHz: 0,
      jitterCv: Infinity,
      axisDominance: 0,
      pcaEigenvector: [1, 0, 0],
      fftInitialFreqHz: 0,
      fittedFreqHz: 0,
      fittedZeta: 0,
      fittedAmplitude: 0,
      fittedPhaseRad: 0,
      fittedOffset: 0,
      r2: 0,
      snrDb: -Infinity,
      cyclesObserved: 0,
      residualLag1Autocorr: 0,
      sigmaFLmRawHz: Infinity,
      sigmaFLmInflatedHz: Infinity,
      fFirstHalfHz: 0,
      fSecondHalfHz: 0,
      sigmaFSplitHalfHz: Infinity,
      sigmaFFloorHz: cfg.sigmaFFloorHz,
      sigmaFFinalHz: Infinity,
      emptyRigRelDeviation: Infinity,
      totalPadMassGrams: null,
      deltaMassGrams: null,
      sigmaDeltaMassGrams: null,
      gates: {
        sampleRateOk: false,
        jitterCvOk: false,
        axisDominanceOk: false,
        cyclesOk: false,
        freqBandOk: false,
        zetaBandOk: false,
        r2Ok: false,
        snrOk: false,
        splitHalfAgreementOk: false,
        emptyRigClampOk: false,
        positiveFluidMassOk: false,
      },
      failedGates,
    },
  });

  if (raw.length < 40) {
    return failEmpty(['INSUFFICIENT_SAMPLES']);
  }

  // Sort by true hardware timestamp and check strictly increasing intervals
  const sorted = [...raw].sort((a, b) => a.timestampNs - b.timestampNs);
  const t0Ns = sorted[0].timestampNs;
  const tAllSec: number[] = new Array(sorted.length);
  const dts: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    tAllSec[i] = (sorted[i].timestampNs - t0Ns) * 1e-9;
    if (i > 0) {
      const dt = tAllSec[i] - tAllSec[i - 1];
      if (!(dt > 0)) {
        return failEmpty(['NON_MONOTONIC_TIMESTAMPS']);
      }
      dts.push(dt);
    }
  }

  let meanDt = 0;
  for (let i = 0; i < dts.length; i++) meanDt += dts[i];
  meanDt /= dts.length;
  let varDt = 0;
  for (let i = 0; i < dts.length; i++) {
    const d = dts[i] - meanDt;
    varDt += d * d;
  }
  const sdDt = Math.sqrt(varDt / Math.max(1, dts.length - 1));
  const meanSampleRateHz = 1 / meanDt;
  const jitterCv = sdDt / meanDt;

  // Drop first 0.5 s transient
  const trimmedIdx: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (tAllSec[i] >= cfg.transientDropSec) {
      trimmedIdx.push(i);
    }
  }
  if (trimmedIdx.length < 30) {
    return failEmpty(['INSUFFICIENT_POST_TRANSIENT_SAMPLES']);
  }

  const m = trimmedIdx.length;
  const tTrim: number[] = new Array(m);
  const xs = new Float64Array(m);
  const ys = new Float64Array(m);
  const zs = new Float64Array(m);
  let mx = 0,
    my = 0,
    mz = 0;

  for (let i = 0; i < m; i++) {
    const s = sorted[trimmedIdx[i]];
    tTrim[i] = tAllSec[trimmedIdx[i]];
    if (is3D(s)) {
      xs[i] = s.ax;
      ys[i] = s.ay;
      zs[i] = s.az;
    } else {
      xs[i] = s.value;
      ys[i] = 0;
      zs[i] = 0;
    }
    mx += xs[i];
    my += ys[i];
    mz += zs[i];
  }
  mx /= m;
  my /= m;
  mz /= m;

  let cxx = 0,
    cxy = 0,
    cxz = 0,
    cyy = 0,
    cyz = 0,
    czz = 0;
  for (let i = 0; i < m; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    const dz = zs[i] - mz;
    cxx += dx * dx;
    cxy += dx * dy;
    cxz += dx * dz;
    cyy += dy * dy;
    cyz += dy * dz;
    czz += dz * dz;
  }
  const denomCov = Math.max(1, m - 1);
  const eig = eigenSymmetric3x3([
    cxx / denomCov,
    cxy / denomCov,
    cxz / denomCov,
    cyy / denomCov,
    cyz / denomCov,
    czz / denomCov,
  ]);
  const totalVar = Math.max(1e-18, eig.eigenvalues[0] + eig.eigenvalues[1] + eig.eigenvalues[2]);
  let domIdx = 0;
  if (eig.eigenvalues[1] > eig.eigenvalues[domIdx]) domIdx = 1;
  if (eig.eigenvalues[2] > eig.eigenvalues[domIdx]) domIdx = 2;
  const axisDominance = eig.eigenvalues[domIdx] / totalVar;
  const pcaVec = eig.eigenvectors[domIdx];

  // Project onto dominant PCA axis
  const yProj: number[] = new Array(m);
  for (let i = 0; i < m; i++) {
    yProj[i] =
      (xs[i] - mx) * pcaVec[0] + (ys[i] - my) * pcaVec[1] + (zs[i] - mz) * pcaVec[2];
  }

  // FFT initial peak search (uniform resample permitted ONLY here)
  const fftInitialFreqHz = estimateInitialFreqFft(tTrim, yProj, cfg.freqBandHz);

  // LM damped-sinusoid fit directly on raw timestamps
  const fullFit = fitDampedSinusoidLm(tTrim, yProj, fftInitialFreqHz);

  // Split-half independent LM fits on raw timestamps
  const mid = Math.floor(m / 2);
  const firstHalfFit = fitDampedSinusoidLm(
    tTrim.slice(0, mid),
    yProj.slice(0, mid),
    fullFit.f,
  );
  const secondHalfFit = fitDampedSinusoidLm(
    tTrim.slice(mid),
    yProj.slice(mid),
    fullFit.f,
  );

  const splitDiffHz = Math.abs(firstHalfFit.f - secondHalfFit.f);
  const sigmaFSplitHalfHz = splitDiffHz / Math.SQRT2;
  const splitRelDrift = fullFit.f > 0 ? splitDiffHz / fullFit.f : Infinity;

  // sigma_f = MAX of three terms: AR(1)-inflated LM Jacobian, split-half, bundle floor
  const sigmaFFinalHz = Math.max(
    fullFit.sigmaFLmInflatedHz,
    sigmaFSplitHalfHz,
    cfg.sigmaFFloorHz,
  );

  const windowDurationSec = tTrim[m - 1] - tTrim[0];
  const cyclesObserved = fullFit.f * windowDurationSec;

  const emptyRigRelDeviation =
    cfg.emptyRigFreqHz > 0
      ? Math.abs(params.preRunEmptyRigFreqHz - cfg.emptyRigFreqHz) / cfg.emptyRigFreqHz
      : Infinity;

  // Mass map: 1/f^2 = a + b * m => m_pad = (1/f^2 - a) / b
  const dryKey = `${params.archetypeId}|${params.lotId}`;
  const dryRec = cfg.dryMassTable[dryKey] ?? null;
  let totalPadMassGrams: number | null = null;
  let deltaMassGrams: number | null = null;
  let sigmaDeltaMassGrams: number | null = null;

  if (dryRec && fullFit.f > 0 && cfg.massMapB > 0) {
    totalPadMassGrams = (1 / (fullFit.f * fullFit.f) - cfg.massMapA) / cfg.massMapB;
    deltaMassGrams = totalPadMassGrams - dryRec.dryMassGrams;
    const freqTerm = (2 * sigmaFFinalHz) / (cfg.massMapB * fullFit.f * fullFit.f * fullFit.f);
    sigmaDeltaMassGrams = Math.sqrt(freqTerm * freqTerm + dryRec.sigmaDryGrams * dryRec.sigmaDryGrams);
  }

  const gates: ResonanceGateChecks = {
    sampleRateOk: meanSampleRateHz >= cfg.minSampleRateHz,
    jitterCvOk: jitterCv < cfg.maxJitterCv,
    axisDominanceOk: axisDominance > cfg.minAxisDominance,
    cyclesOk: cyclesObserved >= cfg.minCycles,
    freqBandOk: fullFit.f >= cfg.freqBandHz[0] && fullFit.f <= cfg.freqBandHz[1],
    zetaBandOk: fullFit.zeta >= cfg.zetaBand[0] && fullFit.zeta <= cfg.zetaBand[1],
    r2Ok: fullFit.r2 >= cfg.minR2,
    snrOk: fullFit.snrDb >= cfg.minSnrDb,
    splitHalfAgreementOk:
      splitDiffHz <= cfg.maxSplitHalfDisagreementHz && splitRelDrift <= cfg.maxSplitHalfRelDrift,
    emptyRigClampOk: emptyRigRelDeviation <= cfg.emptyRigToleranceFrac,
    positiveFluidMassOk:
      dryRec !== null &&
      deltaMassGrams !== null &&
      deltaMassGrams > 0 &&
      sigmaDeltaMassGrams !== null &&
      Number.isFinite(sigmaDeltaMassGrams) &&
      sigmaDeltaMassGrams > 0,
  };

  const failedGates: string[] = [];
  if (!gates.sampleRateOk) failedGates.push('SAMPLE_RATE_LOW');
  if (!gates.jitterCvOk) failedGates.push('JITTER_CV_HIGH');
  if (!gates.axisDominanceOk) failedGates.push('AXIS_DOMINANCE_LOW');
  if (!gates.cyclesOk) failedGates.push('INSUFFICIENT_CYCLES');
  if (!gates.freqBandOk) failedGates.push('FREQ_OUT_OF_BAND');
  if (!gates.zetaBandOk) failedGates.push('ZETA_OUT_OF_BAND');
  if (!gates.r2Ok) failedGates.push('R2_BELOW_THRESHOLD');
  if (!gates.snrOk) failedGates.push('SNR_BELOW_THRESHOLD');
  if (!gates.splitHalfAgreementOk) failedGates.push('SPLIT_HALF_DISAGREEMENT');
  if (!gates.emptyRigClampOk) failedGates.push('EMPTY_RIG_CLAMP_DRIFT');
  if (!gates.positiveFluidMassOk) failedGates.push('INVALID_OR_NONPOSITIVE_MASS');

  const allPassed = failedGates.length === 0;
  let massObs: MassObs | null = null;
  if (allPassed && deltaMassGrams !== null && sigmaDeltaMassGrams !== null) {
    massObs = Object.freeze({
      ellM: Math.log(deltaMassGrams / cfg.fluidDensityGPerMl),
      sM: sigmaDeltaMassGrams / deltaMassGrams,
      deltaMassGrams,
      sigmaDeltaMassGrams,
      frequencyHz: fullFit.f,
      sigmaFrequencyHz: sigmaFFinalHz,
      emptyRigCheckPassed: true,
    });
  }

  const diagnostics: ResonanceDspDiagnostics = {
    sampleCountRaw: raw.length,
    sampleCountTrimmed: m,
    meanSampleRateHz,
    jitterCv,
    axisDominance,
    pcaEigenvector: [pcaVec[0], pcaVec[1], pcaVec[2]],
    fftInitialFreqHz,
    fittedFreqHz: fullFit.f,
    fittedZeta: fullFit.zeta,
    fittedAmplitude: fullFit.A,
    fittedPhaseRad: fullFit.phi,
    fittedOffset: fullFit.c,
    r2: fullFit.r2,
    snrDb: fullFit.snrDb,
    cyclesObserved,
    residualLag1Autocorr: fullFit.lag1Autocorr,
    sigmaFLmRawHz: fullFit.sigmaFLmRawHz,
    sigmaFLmInflatedHz: fullFit.sigmaFLmInflatedHz,
    fFirstHalfHz: firstHalfFit.f,
    fSecondHalfHz: secondHalfFit.f,
    sigmaFSplitHalfHz,
    sigmaFFloorHz: cfg.sigmaFFloorHz,
    sigmaFFinalHz,
    emptyRigRelDeviation,
    totalPadMassGrams,
    deltaMassGrams,
    sigmaDeltaMassGrams,
    gates,
    failedGates,
  };

  return { massObs, diagnostics };
}
