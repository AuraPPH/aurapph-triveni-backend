/**
 * Immutable, unit-explicit types for the Shadow-Only Resonance Mass DSP module (Part VII §7).
 */

import type { MassObs } from '../engine/types';

export interface AccelSample3D {
  /** Monotonic hardware timestamp in nanoseconds (never assumed uniform). */
  readonly timestampNs: number;
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
}

export interface AccelSample1D {
  /** Monotonic hardware timestamp in nanoseconds (never assumed uniform). */
  readonly timestampNs: number;
  readonly value: number;
}

export type AccelSample = AccelSample3D | AccelSample1D;

export interface DryMassRecord {
  readonly dryMassGrams: number;
  readonly sigmaDryGrams: number;
}

export interface ResonanceRigConfig {
  /** Stored pre-run empty-rig fundamental frequency f0 (Hz). */
  readonly emptyRigFreqHz: number;
  /** Maximum fractional deviation of pre-run empty-rig f0 (default 0.005 = 0.5%). */
  readonly emptyRigToleranceFrac: number;
  /** Mass map intercept a in 1/f^2 = a + b * m (s^2). */
  readonly massMapA: number;
  /** Mass map slope b in 1/f^2 = a + b * m (s^2 / g). */
  readonly massMapB: number;
  /** Fluid density rho in g/mL (default 1.05). */
  readonly fluidDensityGPerMl: number;
  /** Bench replicate repeatability floor sigma_{f,floor} in Hz. */
  readonly sigmaFFloorHz: number;
  /** Max allowed disagreement |f1 - f2| between split halves in Hz. */
  readonly maxSplitHalfDisagreementHz: number;
  /** Max allowed relative frequency drift |f1 - f2| / f between split halves. */
  readonly maxSplitHalfRelDrift: number;
  /** Minimum full oscillation cycles inside the trimmed fit window (default 15). */
  readonly minCycles: number;
  /** Minimum mean sampling rate in Hz (default 100). */
  readonly minSampleRateHz: number;
  /** Maximum inter-sample interval jitter CV = sd(dt)/mean(dt) (default 0.10). */
  readonly maxJitterCv: number;
  /** Minimum PCA dominant axis variance fraction (default 0.90). */
  readonly minAxisDominance: number;
  /** Minimum Levenberg-Marquardt R^2 (default 0.92). */
  readonly minR2: number;
  /** Minimum fit SNR in dB (default 15). */
  readonly minSnrDb: number;
  /** Allowed frequency band [fMinHz, fMaxHz] for the rig (default [3, 25]). */
  readonly freqBandHz: readonly [number, number];
  /** Allowed damping ratio band [zetaMin, zetaMax] (default [0.001, 0.25]). */
  readonly zetaBand: readonly [number, number];
  /** Initial transient dropped before fitting, in seconds (default 0.5). */
  readonly transientDropSec: number;
  /** Dry pad mass table keyed by `${archetypeId}|${lotId}`. */
  readonly dryMassTable: Readonly<Record<string, DryMassRecord>>;
}

export interface ResonanceGateChecks {
  readonly sampleRateOk: boolean;
  readonly jitterCvOk: boolean;
  readonly axisDominanceOk: boolean;
  readonly cyclesOk: boolean;
  readonly freqBandOk: boolean;
  readonly zetaBandOk: boolean;
  readonly r2Ok: boolean;
  readonly snrOk: boolean;
  readonly splitHalfAgreementOk: boolean;
  readonly emptyRigClampOk: boolean;
  readonly positiveFluidMassOk: boolean;
}

export interface ResonanceDspDiagnostics {
  readonly sampleCountRaw: number;
  readonly sampleCountTrimmed: number;
  readonly meanSampleRateHz: number;
  readonly jitterCv: number;
  readonly axisDominance: number;
  readonly pcaEigenvector: readonly [number, number, number];
  readonly fftInitialFreqHz: number;
  readonly fittedFreqHz: number;
  readonly fittedZeta: number;
  readonly fittedAmplitude: number;
  readonly fittedPhaseRad: number;
  readonly fittedOffset: number;
  readonly r2: number;
  readonly snrDb: number;
  readonly cyclesObserved: number;
  readonly residualLag1Autocorr: number;
  readonly sigmaFLmRawHz: number;
  readonly sigmaFLmInflatedHz: number;
  readonly fFirstHalfHz: number;
  readonly fSecondHalfHz: number;
  readonly sigmaFSplitHalfHz: number;
  readonly sigmaFFloorHz: number;
  readonly sigmaFFinalHz: number;
  readonly emptyRigRelDeviation: number;
  readonly totalPadMassGrams: number | null;
  readonly deltaMassGrams: number | null;
  readonly sigmaDeltaMassGrams: number | null;
  readonly gates: ResonanceGateChecks;
  readonly failedGates: readonly string[];
}

export interface ResonanceDspResult {
  /** Gate-passed MassObs, or null if ANY gate failed (no partial credit). */
  readonly massObs: MassObs | null;
  readonly diagnostics: ResonanceDspDiagnostics;
}

export const DEFAULT_RESONANCE_RIG_CONFIG: ResonanceRigConfig = Object.freeze({
  emptyRigFreqHz: 14.0,
  emptyRigToleranceFrac: 0.005,
  massMapA: 1 / (14.0 * 14.0),
  massMapB: 0.00018, // 1/f^2 = a + b * m_g => 100 g shifts f from 14.0 Hz to ~6.57 Hz
  fluidDensityGPerMl: 1.05,
  sigmaFFloorHz: 0.015,
  maxSplitHalfDisagreementHz: 0.15,
  maxSplitHalfRelDrift: 0.015,
  minCycles: 15,
  minSampleRateHz: 100,
  maxJitterCv: 0.10,
  minAxisDominance: 0.90,
  minR2: 0.92,
  minSnrDb: 15,
  freqBandHz: [3, 25] as const,
  zetaBand: [0.001, 0.25] as const,
  transientDropSec: 0.5,
  dryMassTable: Object.freeze({
    'maternity_cotton_v1|LOT_A': { dryMassGrams: 18.0, sigmaDryGrams: 0.8 },
    'maternity_cotton_v1|LOT_B': { dryMassGrams: 18.4, sigmaDryGrams: 0.8 },
    'maternity_cotton_v1|LOT_C': { dryMassGrams: 17.8, sigmaDryGrams: 0.9 },
  }),
});
