/**
 * Deterministic seeded PRNG (Mulberry32 + Box-Muller + Gamma/Chi2/Student-t samplers).
 * Pure TypeScript, zero global state, zero Math.random usage.
 */
export class SeededRng {
  private state: number;
  private spareNormal: number | null = null;

  constructor(seed: number) {
    if (!Number.isFinite(seed)) {
      throw new Error(`SeededRng seed must be finite, got ${seed}`);
    }
    // Mix seed to avoid degenerate 0 state
    this.state = (seed >>> 0) || 0x9e3779b9;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform float in (0, 1) strictly bounded away from 0 and 1. */
  nextOpen(): number {
    const u = this.next();
    return u <= 1e-12 ? 1e-12 : u >= 1 - 1e-12 ? 1 - 1e-12 : u;
  }

  /** Uniform float in [min, max). */
  uniform(min: number, max: number): number {
    if (!Number.isFinite(min) || !Number.isFinite(max) || max < min) {
      throw new Error(`uniform requires finite min <= max, got [${min}, ${max})`);
    }
    // Convex combination, not min + (max - min) * u: the width overflows
    // to Infinity for opposite extremes (e.g. [-1e308, 1e308)), which
    // returned Infinity/NaN from a finite range.
    const u = this.next();
    return min * (1 - u) + max * u;
  }

  /** Uniform integer in [minInclusive, maxInclusive]. */
  int(minInclusive: number, maxInclusive: number): number {
    if (
      !Number.isInteger(minInclusive) ||
      !Number.isInteger(maxInclusive) ||
      maxInclusive < minInclusive
    ) {
      throw new Error(
        `int requires integer min <= max, got [${minInclusive}, ${maxInclusive}]`,
      );
    }
    // next() carries 32 bits of granularity, so a wider range would leave
    // most integers unreachable while looking uniform. Fail loud instead.
    if (maxInclusive - minInclusive + 1 > 4294967296) {
      throw new Error(
        `int range width must be <= 2^32, got [${minInclusive}, ${maxInclusive}]`,
      );
    }
    return minInclusive + Math.floor(this.next() * (maxInclusive - minInclusive + 1));
  }

  /** Standard normal N(0, 1) via Box-Muller transform. */
  normal(mean = 0, sd = 1): number {
    if (!Number.isFinite(mean) || !Number.isFinite(sd) || sd < 0) {
      throw new Error(`normal requires finite mean and sd >= 0, got mean=${mean}, sd=${sd}`);
    }
    if (this.spareNormal !== null) {
      const z = this.spareNormal;
      this.spareNormal = null;
      return mean + sd * z;
    }
    const u1 = this.nextOpen();
    const u2 = this.next();
    const r = Math.sqrt(-2 * Math.log(u1));
    const theta = 2 * Math.PI * u2;
    this.spareNormal = r * Math.sin(theta);
    return mean + sd * (r * Math.cos(theta));
  }

  /** Gamma(shape, scale=1) via Marsaglia & Tsang method. */
  gamma(shape: number): number {
    if (!(shape > 0) || !Number.isFinite(shape)) {
      throw new Error(`Gamma shape must be finite and positive, got ${shape}`);
    }
    if (shape < 1) {
      const g = this.gamma(shape + 1);
      return g * Math.pow(this.nextOpen(), 1 / shape);
    }
    const d = shape - 1 / 3;
    const c = 1 / Math.sqrt(9 * d);
    for (;;) {
      let x = 0;
      let v = 0;
      do {
        x = this.normal();
        v = 1 + c * x;
      } while (v <= 0);
      v = v * v * v;
      const u = this.nextOpen();
      if (u < 1 - 0.0331 * (x * x) * (x * x)) {
        return d * v;
      }
      if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) {
        return d * v;
      }
    }
  }

  /** Chi-square with df degrees of freedom. */
  chiSquare(df: number): number {
    if (!(df > 0) || !Number.isFinite(df)) {
      throw new Error(`chiSquare df must be finite and positive, got ${df}`);
    }
    return 2 * this.gamma(df / 2);
  }

  /** Student-t with df degrees of freedom. */
  studentT(df: number): number {
    if (!(df > 0) || !Number.isFinite(df)) {
      throw new Error(`studentT df must be finite and positive, got ${df}`);
    }
    const z = this.normal();
    const chi2 = this.chiSquare(df);
    return z / Math.sqrt(chi2 / df);
  }

  /** Fisher-Yates shuffle returning a new array. */
  shuffle<T>(items: readonly T[]): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  /** Pick a random element from a non-empty array. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error('Cannot pick from empty array');
    }
    return items[this.int(0, items.length - 1)];
  }
}
