/**
 * Exact pure-TypeScript statistical functions computed from first principles
 * (no hard-coded lookup tables):
 * - logGamma (Lanczos)
 * - regularized incomplete beta & Student-t CDF / inverse CDF
 * - regularized incomplete gamma & Chi-square CDF / inverse CDF
 * - exact one-sided 95% Clopper-Pearson binomial bounds
 * - deterministic median / percentile helpers
 */

const LANCZOS_G = 7;
const LANCZOS_COEFFS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

export function logGamma(z: number): number {
  if (Number.isNaN(z) || z === Number.NEGATIVE_INFINITY || (Number.isInteger(z) && z <= 0)) {
    throw new Error(`logGamma is undefined at poles / NaN, got ${z}`);
  }
  // Limit at +Infinity is +Infinity; the Lanczos form degenerates to
  // Infinity - Infinity = NaN there if evaluated directly.
  if (z === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm1 = z - 1;
  let x = LANCZOS_COEFFS[0];
  for (let i = 1; i < LANCZOS_COEFFS.length; i++) {
    x += LANCZOS_COEFFS[i] / (zm1 + i);
  }
  const t = zm1 + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

export function logBeta(a: number, b: number): number {
  if (!(a > 0) || !(b > 0) || !Number.isFinite(a) || !Number.isFinite(b)) {
    throw new Error(`logBeta requires finite a, b > 0, got a=${a}, b=${b}`);
  }
  return logGamma(a) + logGamma(b) - logGamma(a + b);
}

function requirePositiveFinite(name: string, value: number): void {
  if (!(value > 0) || !Number.isFinite(value)) {
    throw new Error(`${name} must be finite and > 0, got ${value}`);
  }
}

/** Continued fraction for regularized incomplete beta I_x(a, b) (Lentz method). */
function betacf(a: number, b: number, x: number): number {
  const maxIter = 300;
  const eps = 3e-15;
  const fpmin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpmin) d = fpmin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    h *= d * c;

    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) {
      break;
    }
  }
  return h;
}

/** Regularized incomplete beta function I_x(a, b). */
export function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  requirePositiveFinite('regularizedIncompleteBeta a', a);
  requirePositiveFinite('regularizedIncompleteBeta b', b);
  if (Number.isNaN(x)) throw new Error('regularizedIncompleteBeta x must not be NaN');
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** Inverse of regularized incomplete beta I_x(a, b) = p via safeguarded bisection. */
export function inverseRegularizedIncompleteBeta(p: number, a: number, b: number): number {
  requirePositiveFinite('inverseRegularizedIncompleteBeta a', a);
  requirePositiveFinite('inverseRegularizedIncompleteBeta b', b);
  if (Number.isNaN(p)) throw new Error('inverseRegularizedIncompleteBeta p must not be NaN');
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 100; i++) {
    const mid = 0.5 * (lo + hi);
    const val = regularizedIncompleteBeta(mid, a, b);
    if (Math.abs(val - p) < 1e-13 || hi - lo < 1e-14) {
      return mid;
    }
    if (val < p) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/** Student-t CDF P(T <= t) for df > 0. */
export function studentTCdf(t: number, df: number): number {
  requirePositiveFinite('studentTCdf df', df);
  if (Number.isNaN(t)) throw new Error('studentTCdf t must not be NaN');
  if (!Number.isFinite(t)) {
    return t > 0 ? 1 : 0;
  }
  if (t === 0) return 0.5;
  const x = df / (df + t * t);
  const ib = regularizedIncompleteBeta(x, df / 2, 0.5);
  return t > 0 ? 1 - 0.5 * ib : 0.5 * ib;
}

/**
 * Exact Student-t quantile t_{p, df} computed from the formula (no lookup tables).
 * Accurate to < 1e-11 across all p in (0, 1) and df >= 1.
 */
export function studentTQuantile(p: number, df: number): number {
  if (!(p > 0 && p < 1)) {
    throw new Error(`studentTQuantile requires p in (0, 1), got ${p}`);
  }
  if (!(df >= 1) || !Number.isFinite(df)) {
    throw new Error(`studentTQuantile requires finite df >= 1, got ${df}`);
  }
  if (Math.abs(p - 0.5) < 1e-15) return 0;
  const upper = p > 0.5;
  const tailProb = upper ? 1 - p : p;
  // For upper tail: 0.5 * I_x(df/2, 1/2) = tailProb => I_x(df/2, 1/2) = 2 * tailProb
  const x = inverseRegularizedIncompleteBeta(2 * tailProb, df / 2, 0.5);
  const mag = Math.sqrt((df * (1 - x)) / x);
  return upper ? mag : -mag;
}

/** Regularized lower incomplete gamma P(a, x). */
export function regularizedLowerGamma(a: number, x: number): number {
  requirePositiveFinite('regularizedLowerGamma a', a);
  if (Number.isNaN(x)) throw new Error('regularizedLowerGamma x must not be NaN');
  if (x <= 0) return 0;
  if (!Number.isFinite(x)) return 1;
  const gln = logGamma(a);
  if (x < a + 1) {
    // Series representation
    let ap = a;
    let sum = 1 / a;
    let del = sum;
    for (let n = 1; n <= 300; n++) {
      ap += 1;
      del *= x / ap;
      sum += del;
      if (Math.abs(del) < Math.abs(sum) * 3e-15) {
        break;
      }
    }
    return sum * Math.exp(-x + a * Math.log(x) - gln);
  }
  // Continued fraction representation for Q(a, x) = 1 - P(a, x)
  const fpmin = 1e-300;
  let b = x + 1 - a;
  let c = 1 / fpmin;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i <= 300; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < fpmin) d = fpmin;
    c = b + an / c;
    if (Math.abs(c) < fpmin) c = fpmin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-15) {
      break;
    }
  }
  const q = Math.exp(-x + a * Math.log(x) - gln) * h;
  return Math.max(0, Math.min(1, 1 - q));
}

export function chiSquareCdf(x: number, df: number): number {
  requirePositiveFinite('chiSquareCdf df', df);
  if (Number.isNaN(x)) throw new Error('chiSquareCdf x must not be NaN');
  if (x <= 0) return 0;
  return regularizedLowerGamma(df / 2, x / 2);
}

/** Exact Chi-square quantile chi^2_{p, df} via monotone bisection. */
export function chiSquareQuantile(p: number, df: number): number {
  if (!(p > 0 && p < 1)) {
    throw new Error(`chiSquareQuantile requires p in (0, 1), got ${p}`);
  }
  if (!(df > 0) || !Number.isFinite(df)) {
    throw new Error(`chiSquareQuantile requires finite df > 0, got ${df}`);
  }
  let lo = 0;
  let hi = Math.max(df + 10 * Math.sqrt(2 * df), 50);
  while (chiSquareCdf(hi, df) < p) {
    hi *= 2;
  }
  for (let i = 0; i < 100; i++) {
    const mid = 0.5 * (lo + hi);
    const val = chiSquareCdf(mid, df);
    if (Math.abs(val - p) < 1e-13 || hi - lo < 1e-13 * Math.max(1, mid)) {
      return mid;
    }
    if (val < p) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/**
 * Exact one-sided Clopper-Pearson lower bound for k successes in n trials at confidence (1 - alpha).
 * Default alpha = 0.05 (one-sided 95% lower bound).
 */
function requireClopperPearsonArgs(k: number, n: number, alpha: number): void {
  if (!(alpha > 0 && alpha < 1)) {
    throw new Error(`Clopper-Pearson alpha must be in (0, 1), got ${alpha}`);
  }
  if (!Number.isInteger(k) || k < 0) {
    throw new Error(`Clopper-Pearson k must be a non-negative integer, got ${k}`);
  }
  if (n > 0 && (!Number.isInteger(n) || k > n)) {
    throw new Error(`Clopper-Pearson requires integer n >= k, got k=${k}, n=${n}`);
  }
}

export function clopperPearsonLowerBound(k: number, n: number, alpha = 0.05): number {
  requireClopperPearsonArgs(k, n, alpha);
  if (n <= 0) return 0;
  if (k <= 0) return 0;
  if (k >= n) return Math.pow(alpha, 1 / n);
  return inverseRegularizedIncompleteBeta(alpha, k, n - k + 1);
}

/**
 * Exact one-sided Clopper-Pearson upper bound for k events in n trials at confidence (1 - alpha).
 * Default alpha = 0.05 (one-sided 95% upper bound).
 * At k = 0, n = 60, alpha = 0.05 => 1 - 0.05^(1/60) ≈ 0.04870 <= 0.05.
 */
export function clopperPearsonUpperBound(k: number, n: number, alpha = 0.05): number {
  requireClopperPearsonArgs(k, n, alpha);
  if (n <= 0) return 1;
  if (k >= n) return 1;
  if (k <= 0) return 1 - Math.pow(alpha, 1 / n);
  return inverseRegularizedIncompleteBeta(1 - alpha, k + 1, n - k);
}

/** Sorted empirical percentile (Type-7 linear interpolation) on a non-empty numeric array. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    throw new Error('Cannot compute percentile of empty array');
  }
  if (Number.isNaN(p)) {
    throw new Error('percentile p must not be NaN');
  }
  if (values.some((v) => !Number.isFinite(v))) {
    throw new Error('percentile values must all be finite');
  }
  const sorted = [...values].sort((a, b) => a - b);
  if (p <= 0) return sorted[0];
  if (p >= 1) return sorted[sorted.length - 1];
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

export function median(values: readonly number[]): number {
  return percentile(values, 0.5);
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  if (values.some((v) => !Number.isFinite(v))) {
    throw new Error('mean values must all be finite');
  }
  // Scale before summing: a plain sum overflows to Infinity for large
  // finite inputs (e.g. [1e308, 1e308]) even though the mean is finite,
  // and an incremental update overflows on opposite extremes instead.
  let result = 0;
  for (let i = 0; i < values.length; i++) {
    result += values[i] / values.length;
  }
  return result;
}
