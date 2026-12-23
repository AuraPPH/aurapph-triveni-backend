import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { VerifiedCalibrationBundle } from '../src/bundle/types';
import { AmountEngine } from '../src/engine/amountEngine';
import { makeStratumKey, type PadObs } from '../src/engine/types';

function bundleWith(alphaG: number): VerifiedCalibrationBundle {
  return {
    __verifiedBrand: 'TRIVENI_VERIFIED_BUNDLE_V2',
    payload: {
      schema_version: 2,
      bundle_id: 'test-bundle',
      bundle_serial: 1,
      min_app: '1.0.0',
      validation_status: 'SYNTHETIC_PLUMBING',
      data_provenance: 'SYNTHETIC',
      alpha_nominal: 0.1,
      content_sha256: 'a'.repeat(64),
      strata: {
        [makeStratumKey('arch_A', 'PARTIAL', 'HIGH')]: {
          archetypeId: 'arch_A',
          penetrationClass: 'PARTIAL',
          fStratum: 'HIGH',
          alphaG,
          betaG: 0.9,
          deltaF: 0,
          sTab: 0.2,
          sParam: 0.05,
          floorMl: 140,
          clusterCount: 9,
          padCount: 90,
          clusterScores: [0.25, 0.5, 0.75, 0.95, 1.1, 1.25, 1.4, 1.55, 1.72],
          rhoAM: null,
          fuseOk: false,
        },
      },
      archetypes: {},
      cluster_inventory: [],
    },
    canonicalPayloadJson: '{}',
    contentSha256: 'a'.repeat(64),
    keyId: 'test-key',
    verifiedAtIso: '2026-12-23T00:00:00.000Z',
  };
}

function padObs(overrides: Partial<PadObs>): PadObs {
  return {
    padId: 'PAD_1',
    archetypeId: 'arch_A',
    penetrationClass: 'PARTIAL',
    fStratum: 'HIGH',
    areaCm2: 55,
    sigmaLogArea: 0.045,
    nurseSaturated: false,
    opticsSaturated: false,
    ...overrides,
  };
}

describe('AmountEngine fail-closed inputs', () => {
  it('assesses a normal pad with a finite ordered interval', () => {
    const result = new AmountEngine(bundleWith(0.8)).estimatePad(padObs({}));
    assert.equal(result.status, 'ASSESSED');
    assert.ok(result.loMl !== null && result.hiMl !== null);
    assert.ok(result.loMl > 0 && result.hiMl > result.loMl);
  });

  it('invalid alpha is GREY even for a saturated pad', () => {
    // The saturated branch used to return a FLOOR with an UNSUPPORTED
    // quantile tier when alpha' was NaN / outside (0, 1).
    const engine = new AmountEngine(bundleWith(0.8));
    for (const badAlpha of [Number.NaN, 0, 1, -0.1, 1.5]) {
      const saturated = engine.estimatePad(padObs({ opticsSaturated: 'AMBIGUOUS' }), badAlpha);
      assert.equal(saturated.status, 'GREY', `alpha ${badAlpha} must be GREY`);
      assert.equal(saturated.loMl, null);
      const normal = engine.estimatePad(padObs({}), badAlpha);
      assert.equal(normal.status, 'GREY', `alpha ${badAlpha} must be GREY`);
    }
    // A corrupt constructor alpha behaves the same way.
    const corrupt = new AmountEngine(bundleWith(0.8), { alpha: Number.NaN });
    assert.equal(corrupt.estimatePad(padObs({ opticsSaturated: true })).status, 'GREY');
  });

  it('overflowed intervals are GREY, never ASSESSED with infinite bounds', () => {
    // Huge intercept: exp(mu) overflows to Infinity.
    const huge = new AmountEngine(bundleWith(1e6)).estimatePad(padObs({}));
    assert.equal(huge.status, 'GREY');
    assert.equal(huge.greyReason, 'INVALID_BUNDLE_PARAMS');
    assert.equal(huge.loMl, null);
    assert.equal(huge.hiMl, null);
    // Huge sigma: s^2 overflows, bounds collapse to 0 / Infinity.
    const wide = new AmountEngine(bundleWith(0.8)).estimatePad(
      padObs({ sigmaLogArea: 1e200 }),
    );
    assert.equal(wide.status, 'GREY');
    assert.equal(wide.loMl, null);
  });
});
