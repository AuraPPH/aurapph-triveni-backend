/**
 * Exact quantile rule and mechanical guarantee-flag derivation (Part VII §3).
 *
 * One rule, applied mechanically; guarantee flags are derived ONLY from cluster count L
 * and requested tail level alpha', NEVER set by hand:
 * - L < 3 => UNSUPPORTED (q = null, guarantee = false)
 * - Empirical conformal branch iff ceil((1 - alpha') * (L + 1)) <= L
 *   on cluster-level standardized residuals (the ONLY branch with guarantee = true)
 * - Otherwise PARAMETRIC for L >= 3:
 *   m = t_{1 - alpha'/2, L - 1} * sqrt(1 + 1/L) applied to cluster-level standardized residuals,
 *   labelled PARAMETRIC, guarantee = false.
 */

import { studentTQuantile } from './stats';
import type { QuantileTier, TierLabel } from './types';

export interface QuantileComputation {
  readonly tier: QuantileTier;
  readonly label: TierLabel;
  readonly guarantee: boolean;
  readonly q: number | null;
  readonly branch: 'EMPIRICAL_CONFORMAL' | 'PARAMETRIC_STUDENT_T' | 'UNSUPPORTED';
  readonly rankIndex1Based: number | null;
  readonly studentTMultiplier: number | null;
  readonly clusterResidualScale: number | null;
}

function unsupported(): QuantileComputation {
  return {
    tier: 'UNSUPPORTED',
    label: 'UNSUPPORTED_STRATUM',
    guarantee: false,
    q: null,
    branch: 'UNSUPPORTED',
    rankIndex1Based: null,
    studentTMultiplier: null,
    clusterResidualScale: null,
  };
}

/**
 * Compute quantile q from cluster count L and sorted cluster-level standardized residuals.
 */
export function computeClusterQuantile(
  alphaPrime: number,
  clusterCountL: number,
  sortedClusterScores: readonly number[],
): QuantileComputation {
  if (
    !Number.isInteger(clusterCountL) ||
    clusterCountL < 3 ||
    sortedClusterScores.length < clusterCountL ||
    !(alphaPrime > 0 && alphaPrime < 1)
  ) {
    return unsupported();
  }

  // Fail closed on the scores actually used (first L): the conformal rank is
  // only an order statistic if they are finite, non-negative and sorted
  // ascending. Unsorted input would otherwise claim GUARANTEED with a q below
  // the true rank score (silent under-coverage). Scores beyond L are ignored.
  for (let i = 0; i < clusterCountL; i++) {
    const z = sortedClusterScores[i];
    if (!Number.isFinite(z) || z < 0 || (i > 0 && z < sortedClusterScores[i - 1])) {
      return unsupported();
    }
  }

  // Exact conformal rank: ceil((1 - alpha') * (L + 1)), with 1e-12 IEEE-754 boundary safeguard
  // At alpha' = 0.10: L = 8 => ceil(8.1) = 9 > 8 (PARAMETRIC); L = 9 => ceil(9.0) = 9 <= 9 (EMPIRICAL).
  const rawRank = (1 - alphaPrime) * (clusterCountL + 1);
  const rank1Based = Math.ceil(rawRank - 1e-12);

  if (rank1Based <= clusterCountL && rank1Based >= 1) {
    const qEmpirical = sortedClusterScores[rank1Based - 1];
    if (qEmpirical <= 0) {
      return unsupported();
    }
    return {
      tier: 'GUARANTEED',
      label: 'GUARANTEED',
      guarantee: true,
      q: qEmpirical,
      branch: 'EMPIRICAL_CONFORMAL',
      rankIndex1Based: rank1Based,
      studentTMultiplier: null,
      clusterResidualScale: null,
    };
  }

  // Otherwise PARAMETRIC for L >= 3:
  // m = t_{1 - alpha'/2, L - 1} * sqrt(1 + 1/L) applied to cluster-level standardized residuals
  const df = clusterCountL - 1;
  // For alpha' below ~2^-52, 1 - alpha'/2 rounds to exactly 1 and the t
  // quantile is undefined; fail closed instead of throwing into callers
  // that expect an UNSUPPORTED result (loader sanity, amount engine).
  const pCrit = 1 - alphaPrime / 2;
  if (!(pCrit > 0 && pCrit < 1)) {
    return unsupported();
  }
  const tCrit = studentTQuantile(pCrit, df);
  const multiplier = tCrit * Math.sqrt(1 + 1 / clusterCountL);

  let sumSq = 0;
  for (let i = 0; i < clusterCountL; i++) {
    const z = sortedClusterScores[i];
    sumSq += z * z;
  }

  // Conservative cluster-level residual scale (see DECISIONS.md §1)
  const rmsCluster = Math.sqrt(sumSq / df);
  const scale = Math.max(1.0, rmsCluster);
  const qParametric = multiplier * scale;

  // Huge-but-finite scores can overflow sumSq to Infinity; never hand back a
  // non-finite q/multiplier/scale as a usable PARAMETRIC result.
  if (
    !Number.isFinite(multiplier) ||
    !Number.isFinite(scale) ||
    !Number.isFinite(qParametric) ||
    qParametric <= 0
  ) {
    return unsupported();
  }

  return {
    tier: 'PARAMETRIC',
    label: 'PARAMETRIC',
    guarantee: false,
    q: qParametric,
    branch: 'PARAMETRIC_STUDENT_T',
    rankIndex1Based: null,
    studentTMultiplier: multiplier,
    clusterResidualScale: scale,
  };
}
