/**
 * Shadow-Only Resonance Mass Bound & Fused Mode Evaluators + Unlock Evidence Validator
 * (Part VII §7).
 *
 * In v1, mass outputs are shadow-logged ONLY (`unlocked: false` by default).
 * Neither bound mode nor fused mode can become active without a valid MassUnlockEvidence object
 * passing every pre-registered gate:
 * - Bound mode: >= 60 bench pads with 0 UB violations (one-sided 95% Clopper-Pearson <= 5%)
 *   AND held-out cluster coverage validation (>= 3 held-out clusters, coverage >= 0.90).
 * - Fused mode: per fuse_ok stratum, dilution bench data at f = 0.6 / 0.8 / 1.0 demonstrating
 *   fused coverage >= 0.90 in that stratum.
 */

import { clopperPearsonUpperBound } from '../engine/stats';
import type {
  MassModePolicy,
  MassObs,
  MassUnlockEvidence,
  ShadowMassLog,
  ShadowMassModeResult,
} from '../engine/types';

export const DEFAULT_RHO_AM = 0.5;

export interface UnlockValidationResult {
  readonly boundUnlocked: boolean;
  readonly fusedUnlockedStrata: ReadonlySet<string>;
  readonly reasons: readonly string[];
}

export function validateMassUnlockEvidence(
  policy?: MassModePolicy | null,
): UnlockValidationResult {
  if (!policy || !policy.unlocked || policy.requestedMode === 'SHADOW_ONLY') {
    return {
      boundUnlocked: false,
      fusedUnlockedStrata: new Set(),
      reasons: ['Shadow-only lock active (v1 default: unlocked = false)'],
    };
  }

  const ev: MassUnlockEvidence | null | undefined = policy.unlockEvidence;
  if (!ev) {
    return {
      boundUnlocked: false,
      fusedUnlockedStrata: new Set(),
      reasons: ['Refused unlock: MassUnlockEvidence object is missing'],
    };
  }

  const reasons: string[] = [];
  if (!ev.clinicianSignOffId || ev.clinicianSignOffId.trim().length === 0) {
    reasons.push('Missing clinicianSignOffId');
  }
  if (!Number.isInteger(ev.boundModeBenchPads) || ev.boundModeBenchPads < 60) {
    reasons.push(`Bound mode requires >= 60 bench pads, got ${ev.boundModeBenchPads}`);
  }
  if (!Number.isInteger(ev.boundModeUbViolations) || ev.boundModeUbViolations !== 0) {
    reasons.push(`Bound mode requires 0 UB violations, got ${ev.boundModeUbViolations}`);
  }
  const cpInputsValid =
    Number.isInteger(ev.boundModeBenchPads) &&
    ev.boundModeBenchPads >= 1 &&
    Number.isInteger(ev.boundModeUbViolations) &&
    ev.boundModeUbViolations >= 0 &&
    ev.boundModeUbViolations <= ev.boundModeBenchPads;
  const cpUpper = cpInputsValid
    ? clopperPearsonUpperBound(ev.boundModeUbViolations, ev.boundModeBenchPads, 0.05)
    : 1;
  if (cpUpper > 0.05) {
    reasons.push(
      `One-sided 95% Clopper-Pearson violation upper bound (${(cpUpper * 100).toFixed(2)}%) exceeds 5.0%`,
    );
  }
  if (
    !ev.heldOutClusterValidated ||
    !Number.isInteger(ev.heldOutClusterCount) ||
    ev.heldOutClusterCount < 3 ||
    !Number.isFinite(ev.heldOutClusterCoverage) ||
    ev.heldOutClusterCoverage < 0.9 ||
    ev.heldOutClusterCoverage > 1
  ) {
    reasons.push(
      'Held-out cluster validation gate failed (requires validated=true, clusters>=3, coverage>=0.90)',
    );
  }

  const boundUnlocked = reasons.length === 0;
  const fusedUnlockedStrata = new Set<string>();

  if (boundUnlocked && policy.requestedMode === 'FUSED' && ev.dilutionValidationByStratum) {
    for (const [key, dil] of Object.entries(ev.dilutionValidationByStratum)) {
      const coverages = [dil.coverageAtF06, dil.coverageAtF08, dil.coverageAtF10];
      if (
        dil.stratumKey === key &&
        Number.isInteger(dil.padsPerDilutionLevel) &&
        dil.padsPerDilutionLevel >= 15 &&
        coverages.every((c) => Number.isFinite(c) && c >= 0.9 && c <= 1)
      ) {
        fusedUnlockedStrata.add(key);
      }
    }
    if (fusedUnlockedStrata.size === 0) {
      reasons.push(
        'No stratum passed dilution validation at f=0.6/0.8/1.0 (coverage >= 0.90, >= 15 pads/level)',
      );
    }
  }

  return { boundUnlocked, fusedUnlockedStrata, reasons };
}

/**
 * Bound mode (Part VII §7):
 * Mass caps UB ONLY (`UB = min(UB_area, UB_mass)`), NEVER touches LB.
 * Requires `massObs.emptyRigCheckPassed === true`.
 */
export function computeMassBoundMode(params: {
  readonly muA: number;
  readonly sA: number;
  readonly qArea: number;
  readonly loAreaMl: number;
  readonly hiAreaMl: number;
  readonly massObs: MassObs;
  readonly qMass?: number;
}): ShadowMassModeResult {
  const { muA, sA, qArea, loAreaMl, hiAreaMl, massObs } = params;
  if (!massObs.emptyRigCheckPassed) {
    return {
      mode: 'BOUND',
      applicable: false,
      rejectionReason: 'Pre-run empty-rig clamp check failed; bound mode inapplicable',
      ellHat: muA,
      s: sA,
      loMl: loAreaMl,
      hiMl: hiAreaMl,
    };
  }
  if (!Number.isFinite(massObs.ellM) || !Number.isFinite(massObs.sM) || massObs.sM <= 0) {
    return {
      mode: 'BOUND',
      applicable: false,
      rejectionReason: 'Invalid MassObs parameters',
      ellHat: muA,
      s: sA,
      loMl: loAreaMl,
      hiMl: hiAreaMl,
    };
  }

  const qM = params.qMass ?? qArea;
  if (
    !Number.isFinite(muA) ||
    !Number.isFinite(sA) ||
    sA <= 0 ||
    !Number.isFinite(qM) ||
    qM < 0 ||
    !Number.isFinite(loAreaMl) ||
    !Number.isFinite(hiAreaMl) ||
    loAreaMl <= 0 ||
    hiAreaMl < loAreaMl
  ) {
    return {
      mode: 'BOUND',
      applicable: false,
      rejectionReason: 'Invalid area-side parameters for bound mode',
      ellHat: Number.isFinite(muA) ? muA : null,
      s: Number.isFinite(sA) && sA > 0 ? sA : null,
      loMl: Number.isFinite(loAreaMl) ? loAreaMl : null,
      hiMl: Number.isFinite(hiAreaMl) ? hiAreaMl : null,
    };
  }
  const ubMassMl = Math.exp(massObs.ellM + qM * massObs.sM);
  const boundDisagreement = ubMassMl < loAreaMl;
  // Cap UB only; clamp at loAreaMl to preserve lo <= hi invariant (see DECISIONS.md §4)
  const hiMl = Math.max(loAreaMl, Math.min(hiAreaMl, ubMassMl));

  return {
    mode: 'BOUND',
    applicable: true,
    rejectionReason: null,
    ellHat: muA,
    s: sA,
    loMl: loAreaMl,
    hiMl,
    boundDisagreement,
  };
}

/**
 * Fused mode (Part VII §7):
 * Non-negative constrained GLS fusion with shared-bias correlation rho_AM (default 0.5).
 * Diagonal fusion is removed. Preserves s_fused <= min(s_A, s_M) and area monotonicity.
 */
export function computeMassFusedGls(params: {
  readonly muA: number;
  readonly sA: number;
  readonly massObs: MassObs;
  readonly qFused: number;
  readonly rhoAM: number | null;
  readonly fuseOk: boolean;
}): ShadowMassModeResult {
  const { muA, sA, massObs, qFused, fuseOk } = params;
  if (!massObs.emptyRigCheckPassed) {
    return {
      mode: 'FUSED',
      applicable: false,
      rejectionReason: 'Pre-run empty-rig clamp check failed',
      ellHat: null,
      s: null,
      loMl: null,
      hiMl: null,
    };
  }
  if (!Number.isFinite(massObs.ellM) || !Number.isFinite(massObs.sM) || massObs.sM <= 0) {
    return {
      mode: 'FUSED',
      applicable: false,
      rejectionReason: 'Invalid MassObs parameters',
      ellHat: null,
      s: null,
      loMl: null,
      hiMl: null,
    };
  }

  if (
    !Number.isFinite(muA) ||
    !Number.isFinite(sA) ||
    sA <= 0 ||
    !Number.isFinite(qFused) ||
    qFused < 0
  ) {
    return {
      mode: 'FUSED',
      applicable: false,
      rejectionReason: 'Invalid area-side parameters for fused mode',
      ellHat: null,
      s: null,
      loMl: null,
      hiMl: null,
    };
  }

  const rawRho = params.rhoAM === null || !Number.isFinite(params.rhoAM) ? DEFAULT_RHO_AM : params.rhoAM;
  const rho = Math.max(-0.99, Math.min(0.99, rawRho));
  const sM = massObs.sM;
  const varA = sA * sA;
  const varM = sM * sM;
  const covAM = rho * sA * sM;
  const denom = varA + varM - 2 * covAM;

  let wA: number;
  if (denom <= 1e-18) {
    wA = varA <= varM ? 1 : 0;
  } else {
    const wUnconstrained = (varM - covAM) / denom;
    // Non-negative convex GLS weights (see DECISIONS.md §3)
    wA = Math.max(0, Math.min(1, wUnconstrained));
  }
  const wM = 1 - wA;

  const ellHat = wA * muA + wM * massObs.ellM;
  const varFused = Math.max(
    1e-18,
    wA * wA * varA + wM * wM * varM + 2 * wA * wM * covAM,
  );
  const sFused = Math.sqrt(varFused);
  const loMl = Math.exp(ellHat - qFused * sFused);
  const hiMl = Math.exp(ellHat + qFused * sFused);

  return {
    mode: 'FUSED',
    applicable: fuseOk,
    rejectionReason: fuseOk ? null : 'Stratum is not in bundle fuse_ok set (logged shadow-only)',
    ellHat,
    s: sFused,
    loMl,
    hiMl,
    rhoAMUsed: rho,
  };
}

export function evaluateShadowMass(params: {
  readonly stratumKey: string;
  readonly muA: number;
  readonly sA: number;
  readonly qArea: number;
  readonly loAreaMl: number;
  readonly hiAreaMl: number;
  readonly massObs: MassObs;
  readonly rhoAM: number | null;
  readonly fuseOk: boolean;
  readonly massPolicy?: MassModePolicy | null;
}): ShadowMassLog {
  const boundMode = computeMassBoundMode({
    muA: params.muA,
    sA: params.sA,
    qArea: params.qArea,
    loAreaMl: params.loAreaMl,
    hiAreaMl: params.hiAreaMl,
    massObs: params.massObs,
  });

  const fusedMode = computeMassFusedGls({
    muA: params.muA,
    sA: params.sA,
    massObs: params.massObs,
    qFused: params.qArea,
    rhoAM: params.rhoAM,
    fuseOk: params.fuseOk,
  });

  const validation = validateMassUnlockEvidence(params.massPolicy);
  let appliedMode: 'SHADOW_ONLY' | 'BOUND' | 'FUSED' = 'SHADOW_ONLY';

  if (
    params.massPolicy?.unlocked &&
    params.massPolicy.requestedMode === 'FUSED' &&
    params.fuseOk &&
    validation.fusedUnlockedStrata.has(params.stratumKey) &&
    fusedMode.applicable &&
    fusedMode.ellHat !== null &&
    fusedMode.s !== null
  ) {
    appliedMode = 'FUSED';
  } else if (
    params.massPolicy?.unlocked &&
    (params.massPolicy.requestedMode === 'BOUND' || params.massPolicy.requestedMode === 'FUSED') &&
    validation.boundUnlocked &&
    boundMode.applicable
  ) {
    appliedMode = 'BOUND';
  }

  return {
    massObs: params.massObs,
    boundMode,
    fusedMode,
    appliedMode,
  };
}
