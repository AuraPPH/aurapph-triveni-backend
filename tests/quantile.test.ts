import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { computeClusterQuantile } from '../src/engine/quantile';
import { studentTQuantile } from '../src/engine/stats';

function scores(n: number, step = 0.1): number[] {
  return Array.from({ length: n }, (_, i) => (i + 1) * step);
}

function assertUnsupported(result: ReturnType<typeof computeClusterQuantile>): void {
  assert.equal(result.tier, 'UNSUPPORTED');
  assert.equal(result.label, 'UNSUPPORTED_STRATUM');
  assert.equal(result.guarantee, false);
  assert.equal(result.q, null);
  assert.equal(result.branch, 'UNSUPPORTED');
  assert.equal(result.rankIndex1Based, null);
  assert.equal(result.studentTMultiplier, null);
  assert.equal(result.clusterResidualScale, null);
}

describe('computeClusterQuantile unsupported inputs', () => {
  it('L < 3 is unsupported (empty and small n)', () => {
    assertUnsupported(computeClusterQuantile(0.1, 0, []));
    assertUnsupported(computeClusterQuantile(0.1, 1, [0.5]));
    assertUnsupported(computeClusterQuantile(0.1, 2, [0.4, 0.5]));
  });

  it('non-integer or negative L is unsupported', () => {
    assertUnsupported(computeClusterQuantile(0.1, 3.5, scores(4)));
    assertUnsupported(computeClusterQuantile(0.1, -3, scores(3)));
    assertUnsupported(computeClusterQuantile(0.1, Number.NaN, scores(3)));
  });

  it('fewer scores than L is unsupported', () => {
    assertUnsupported(computeClusterQuantile(0.1, 9, scores(8)));
  });

  it("alpha' outside (0, 1) is unsupported", () => {
    for (const alpha of [0, 1, -0.1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assertUnsupported(computeClusterQuantile(alpha, 9, scores(9)));
    }
  });
});

describe('computeClusterQuantile empirical conformal branch', () => {
  it("alpha'=0.10, L=9: rank 9, q is the largest score, guarantee true", () => {
    // ceil(0.9 * 10) = 9 <= 9 (the documented boundary case).
    const result = computeClusterQuantile(0.1, 9, scores(9));
    assert.equal(result.tier, 'GUARANTEED');
    assert.equal(result.label, 'GUARANTEED');
    assert.equal(result.guarantee, true);
    assert.equal(result.branch, 'EMPIRICAL_CONFORMAL');
    assert.equal(result.rankIndex1Based, 9);
    assert.ok(Math.abs((result.q ?? 0) - 0.9) < 1e-12);
    assert.equal(result.studentTMultiplier, null);
    assert.equal(result.clusterResidualScale, null);
  });

  it('rank selects the exact order statistic', () => {
    // alpha'=0.5, L=3: ceil(0.5 * 4) = 2 -> second smallest.
    const result = computeClusterQuantile(0.5, 3, [0.2, 0.7, 1.3]);
    assert.equal(result.branch, 'EMPIRICAL_CONFORMAL');
    assert.equal(result.rankIndex1Based, 2);
    assert.equal(result.q, 0.7);
    // alpha'=0.1, L=19: ceil(0.9 * 20) = 18 -> 18th of 19, not the max.
    const larger = computeClusterQuantile(0.1, 19, scores(19));
    assert.equal(larger.rankIndex1Based, 18);
    assert.ok(Math.abs((larger.q ?? 0) - 1.8) < 1e-12);
  });

  it('non-positive or non-finite score at the rank is unsupported', () => {
    // All-zero scores: q at rank would be 0, never a usable quantile.
    assertUnsupported(computeClusterQuantile(0.1, 9, new Array(9).fill(0)));
    const withNaN = scores(9);
    withNaN[8] = Number.NaN;
    assertUnsupported(computeClusterQuantile(0.1, 9, withNaN));
    const withInf = scores(9);
    withInf[8] = Number.POSITIVE_INFINITY;
    assertUnsupported(computeClusterQuantile(0.1, 9, withInf));
  });

  it('unsorted scores within L are unsupported, never guaranteed', () => {
    // Descending input: rank 9 would pick 0.1 while the true 9th order
    // statistic is 0.9 — claiming GUARANTEED there is silent under-coverage.
    assertUnsupported(
      computeClusterQuantile(0.1, 9, [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1]),
    );
    // A single out-of-order pair anywhere within L also fails closed.
    assertUnsupported(computeClusterQuantile(0.5, 3, [0.2, 1.3, 0.7]));
  });

  it('non-finite or negative scores within L are unsupported even off-rank', () => {
    const nanOffRank = scores(9);
    nanOffRank[0] = Number.NaN;
    assertUnsupported(computeClusterQuantile(0.1, 9, nanOffRank));
    const infOffRank = scores(9);
    infOffRank[0] = Number.POSITIVE_INFINITY;
    assertUnsupported(computeClusterQuantile(0.1, 9, infOffRank));
    assertUnsupported(computeClusterQuantile(0.5, 3, [-5, 0.7, 1.3]));
  });

  it('scores beyond L are ignored', () => {
    const result = computeClusterQuantile(0.1, 9, [...scores(9), Number.NaN]);
    assert.equal(result.branch, 'EMPIRICAL_CONFORMAL');
    assert.ok(Math.abs((result.q ?? 0) - 0.9) < 1e-12);
  });
});

describe('computeClusterQuantile parametric branch', () => {
  it("alpha'=0.10, L=8 falls back to parametric, guarantee false", () => {
    // ceil(0.9 * 9) = 9 > 8, so no empirical rank exists.
    const result = computeClusterQuantile(0.1, 8, scores(8));
    assert.equal(result.tier, 'PARAMETRIC');
    assert.equal(result.label, 'PARAMETRIC');
    assert.equal(result.guarantee, false);
    assert.equal(result.branch, 'PARAMETRIC_STUDENT_T');
    assert.equal(result.rankIndex1Based, null);
    assert.ok(result.q !== null && result.q > 0);
  });

  it('multiplier is t_{1-alpha/2, L-1} * sqrt(1 + 1/L), scale floored at 1', () => {
    const small = scores(8); // rms << 1, so scale = max(1, rms) = 1
    const result = computeClusterQuantile(0.1, 8, small);
    const expectedMultiplier = studentTQuantile(0.95, 7) * Math.sqrt(1 + 1 / 8);
    assert.ok(Math.abs((result.studentTMultiplier ?? 0) - expectedMultiplier) < 1e-12);
    assert.equal(result.clusterResidualScale, 1);
    assert.ok(Math.abs((result.q ?? 0) - expectedMultiplier) < 1e-12);
  });

  it('large residuals scale q by rms over L-1 degrees of freedom', () => {
    const result = computeClusterQuantile(0.1, 8, new Array(8).fill(2));
    const expectedScale = Math.sqrt((8 * 4) / 7);
    assert.ok(Math.abs((result.clusterResidualScale ?? 0) - expectedScale) < 1e-12);
    assert.ok(
      Math.abs((result.q ?? 0) - (result.studentTMultiplier ?? 0) * expectedScale) < 1e-12,
    );
  });

  it('zero scores are allowed parametrically (scale floor keeps q > 0)', () => {
    const result = computeClusterQuantile(0.1, 8, new Array(8).fill(0));
    assert.equal(result.branch, 'PARAMETRIC_STUDENT_T');
    assert.equal(result.clusterResidualScale, 1);
    assert.ok(result.q !== null && result.q > 0);
  });

  it('negative or non-finite scores within L are unsupported', () => {
    const negative = scores(8);
    negative[3] = -0.1;
    assertUnsupported(computeClusterQuantile(0.1, 8, negative));
    const nan = scores(8);
    nan[0] = Number.NaN;
    assertUnsupported(computeClusterQuantile(0.1, 8, nan));
  });

  it('very small alpha with small L is parametric, never guaranteed', () => {
    const result = computeClusterQuantile(0.01, 3, [0.5, 0.6, 0.7]);
    assert.equal(result.branch, 'PARAMETRIC_STUDENT_T');
    assert.equal(result.guarantee, false);
    assert.ok(result.q !== null && result.q > 0);
  });

  it('huge finite scores that overflow the RMS are unsupported, not q=Infinity', () => {
    assertUnsupported(computeClusterQuantile(0.1, 8, new Array(8).fill(1e200)));
  });

  it('alpha so small that 1 - alpha/2 rounds to 1 is unsupported, not a throw', () => {
    assertUnsupported(computeClusterQuantile(1e-17, 3, [0.5, 0.6, 0.7]));
  });
});
