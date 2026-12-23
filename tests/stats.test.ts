import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  chiSquareCdf,
  chiSquareQuantile,
  clopperPearsonLowerBound,
  clopperPearsonUpperBound,
  inverseRegularizedIncompleteBeta,
  logBeta,
  logGamma,
  regularizedIncompleteBeta,
  regularizedLowerGamma,
  mean,
  median,
  percentile,
  studentTCdf,
  studentTQuantile,
} from '../src/engine/stats';

function close(actual: number, expected: number, tol: number, label: string) {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ${expected} ± ${tol}, got ${actual}`,
  );
}

describe('logGamma', () => {
  it('matches known values', () => {
    close(logGamma(1), 0, 1e-12, 'logGamma(1) = log(0!)');
    close(logGamma(0.5), 0.5 * Math.log(Math.PI), 1e-12, 'logGamma(1/2) = log(sqrt(pi))');
    close(logGamma(5), Math.log(24), 1e-12, 'logGamma(5) = log(4!)');
    close(logGamma(10), Math.log(362880), 1e-11, 'logGamma(10) = log(9!)');
  });

  it('satisfies Gamma(z + 1) = z * Gamma(z)', () => {
    for (const z of [0.3, 1.7, 4.2, 12.5]) {
      close(logGamma(z + 1) - logGamma(z), Math.log(z), 1e-11, `recurrence at z=${z}`);
    }
  });
});

describe('studentTQuantile / studentTCdf', () => {
  it('matches published table values', () => {
    // Standard t-table values (cross-checked against scipy.stats.t.ppf).
    close(studentTQuantile(0.975, 10), 2.2281388519649385, 1e-8, 't(0.975, 10)');
    close(studentTQuantile(0.95, 5), 2.015048372669157, 1e-8, 't(0.95, 5)');
    close(studentTQuantile(0.025, 10), -2.2281388519649385, 1e-8, 't(0.025, 10) symmetry');
  });

  it('round-trips through the CDF', () => {
    for (const df of [1, 3, 10, 30]) {
      for (const p of [0.05, 0.25, 0.5, 0.9, 0.995]) {
        close(studentTCdf(studentTQuantile(p, df), df), p, 1e-9, `cdf(quantile(${p}, ${df}))`);
      }
    }
  });

  it('CDF is 0.5 at 0 and saturates at infinities', () => {
    assert.equal(studentTCdf(0, 7), 0.5);
    assert.equal(studentTCdf(Infinity, 7), 1);
    assert.equal(studentTCdf(-Infinity, 7), 0);
  });

  it('rejects out-of-range p and df', () => {
    assert.throws(() => studentTQuantile(0, 10));
    assert.throws(() => studentTQuantile(1, 10));
    assert.throws(() => studentTQuantile(0.95, 0));
  });
});

describe('chiSquareQuantile / chiSquareCdf', () => {
  it('matches published table values', () => {
    // Standard chi-square table values (cross-checked against scipy.stats.chi2.ppf).
    close(chiSquareQuantile(0.95, 1), 3.841458820694124, 1e-8, 'chi2(0.95, 1)');
    close(chiSquareQuantile(0.95, 10), 18.307038053275146, 1e-7, 'chi2(0.95, 10)');
    close(chiSquareCdf(3.841458820694124, 1), 0.95, 1e-9, 'chi2 cdf at 95th pct, df=1');
  });

  it('round-trips through the CDF and is 0 at/below 0', () => {
    for (const df of [1, 4, 20]) {
      for (const p of [0.05, 0.5, 0.99]) {
        close(chiSquareCdf(chiSquareQuantile(p, df), df), p, 1e-9, `cdf(quantile(${p}, ${df}))`);
      }
    }
    assert.equal(chiSquareCdf(0, 5), 0);
    assert.equal(chiSquareCdf(-1, 5), 0);
  });
});

describe('Clopper-Pearson one-sided bounds', () => {
  it('k = 0: lower is 0, upper is 1 - alpha^(1/n)', () => {
    assert.equal(clopperPearsonLowerBound(0, 60), 0);
    close(clopperPearsonUpperBound(0, 60), 1 - Math.pow(0.05, 1 / 60), 1e-12, 'upper(0, 60)');
    // The unlock gate in DECISIONS.md §7: 0 events in 60 => upper bound <= 5%.
    assert.ok(clopperPearsonUpperBound(0, 60) <= 0.05);
  });

  it('k = n: upper is 1, lower is alpha^(1/n)', () => {
    assert.equal(clopperPearsonUpperBound(60, 60), 1);
    close(clopperPearsonLowerBound(60, 60), Math.pow(0.05, 1 / 60), 1e-12, 'lower(60, 60)');
  });

  it('matches exact beta-quantile values mid-range and brackets k/n', () => {
    // Cross-checked against scipy.stats.beta.ppf.
    close(clopperPearsonLowerBound(50, 100), 0.41362171463091163, 1e-9, 'lower(50, 100)');
    close(clopperPearsonUpperBound(50, 100), 0.5863782853690884, 1e-9, 'upper(50, 100)');
    assert.ok(clopperPearsonLowerBound(50, 100) < 0.5);
    assert.ok(clopperPearsonUpperBound(50, 100) > 0.5);
  });
});

describe('percentile / median / mean', () => {
  it('Type-7 linear interpolation, order-independent, input not mutated', () => {
    const values = [4, 1, 3, 2];
    close(percentile(values, 0.25), 1.75, 1e-12, 'p25 of 1..4');
    close(median(values), 2.5, 1e-12, 'median of 1..4');
    assert.deepEqual(values, [4, 1, 3, 2]);
    assert.equal(percentile(values, 0), 1);
    assert.equal(percentile(values, 1), 4);
    assert.equal(median([5]), 5);
  });

  it('mean, including the empty case', () => {
    close(mean([1, 2, 3, 4]), 2.5, 1e-12, 'mean of 1..4');
    assert.ok(Number.isNaN(mean([])));
    // Large finite inputs must not overflow through the intermediate sum.
    assert.equal(mean([1e308, 1e308]), 1e308);
    assert.equal(mean([1e308, -1e308]), 0);
    assert.throws(() => mean([1, Number.POSITIVE_INFINITY]));
    assert.throws(() => mean([Number.NaN]));
  });

  it('logGamma handles infinite arguments by their limits', () => {
    assert.equal(logGamma(Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
    assert.throws(() => logGamma(Number.NEGATIVE_INFINITY));
  });

  it('percentile of empty array throws', () => {
    assert.throws(() => percentile([], 0.5));
  });
});

describe('domain validation (fail loud, never silently wrong)', () => {
  it('logGamma rejects poles and NaN; logBeta rejects non-positive shapes', () => {
    assert.throws(() => logGamma(0));
    assert.throws(() => logGamma(-2));
    assert.throws(() => logGamma(NaN));
    assert.throws(() => logBeta(0, 1));
    assert.throws(() => logBeta(1, NaN));
    close(logBeta(1, 1), 0, 1e-12, 'logBeta(1, 1)');
  });

  it('incomplete beta/gamma reject invalid shapes and NaN arguments', () => {
    assert.throws(() => regularizedIncompleteBeta(0.5, 0, 1));
    assert.throws(() => regularizedIncompleteBeta(NaN, 1, 1));
    assert.throws(() => inverseRegularizedIncompleteBeta(NaN, 1, 1));
    assert.throws(() => inverseRegularizedIncompleteBeta(0.5, -1, 1));
    assert.throws(() => regularizedLowerGamma(0, 1));
    assert.throws(() => regularizedLowerGamma(1, NaN));
    assert.equal(regularizedLowerGamma(2, Infinity), 1);
    close(inverseRegularizedIncompleteBeta(regularizedIncompleteBeta(0.3, 2, 5), 2, 5), 0.3, 1e-9, 'beta round-trip');
  });

  it('CDFs reject invalid df and NaN instead of returning a plausible number', () => {
    assert.throws(() => studentTCdf(1, 0));
    assert.throws(() => studentTCdf(NaN, 5));
    assert.throws(() => chiSquareCdf(1, -1));
    assert.throws(() => chiSquareCdf(NaN, 5));
    assert.throws(() => studentTQuantile(0.95, Infinity));
    assert.throws(() => chiSquareQuantile(0.95, Infinity));
  });

  it('Clopper-Pearson rejects impossible counts and alpha outside (0, 1)', () => {
    assert.throws(() => clopperPearsonUpperBound(61, 60));
    assert.throws(() => clopperPearsonLowerBound(-1, 60));
    assert.throws(() => clopperPearsonUpperBound(0, 60, 0));
    assert.throws(() => clopperPearsonUpperBound(0, 60, 1));
    // Regression: alpha = 2 used to produce a negative "bound".
    assert.throws(() => clopperPearsonUpperBound(0, 60, 2));
    assert.throws(() => clopperPearsonLowerBound(1.5, 60));
    // n = 0 keeps the no-information sentinel (lower 0 / upper 1).
    assert.equal(clopperPearsonLowerBound(0, 0), 0);
    assert.equal(clopperPearsonUpperBound(0, 0), 1);
  });

  it('percentile rejects NaN p and non-finite values', () => {
    assert.throws(() => percentile([1, 2, 3], NaN));
    assert.throws(() => percentile([1, NaN, 3], 0.5));
    assert.throws(() => median([1, Infinity]));
  });
});
