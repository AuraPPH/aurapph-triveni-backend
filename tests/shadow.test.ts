import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { MassModePolicy, MassObs, MassUnlockEvidence } from '../src/engine/types';
import {
  computeMassBoundMode,
  computeMassFusedGls,
  evaluateShadowMass,
  validateMassUnlockEvidence,
} from '../src/resonance/shadow';

const massObs: MassObs = {
  ellM: Math.log(80),
  sM: 0.2,
  deltaMassGrams: 80,
  sigmaDeltaMassGrams: 16,
  frequencyHz: 120,
  sigmaFrequencyHz: 1,
  emptyRigCheckPassed: true,
};

function evidence(overrides: Partial<MassUnlockEvidence> = {}): MassUnlockEvidence {
  return {
    boundModeBenchPads: 60,
    boundModeUbViolations: 0,
    heldOutClusterCount: 3,
    heldOutClusterCoverage: 0.92,
    heldOutClusterValidated: true,
    clinicianSignOffId: 'signoff-1',
    ...overrides,
  };
}

function policy(ev: MassUnlockEvidence, mode: MassModePolicy['requestedMode'] = 'BOUND'): MassModePolicy {
  return { unlocked: true, requestedMode: mode, unlockEvidence: ev };
}

describe('validateMassUnlockEvidence', () => {
  it('stays locked by default and unlocks only on complete valid evidence', () => {
    assert.equal(validateMassUnlockEvidence(null).boundUnlocked, false);
    assert.equal(
      validateMassUnlockEvidence({ unlocked: false, requestedMode: 'BOUND', unlockEvidence: evidence() })
        .boundUnlocked,
      false,
    );
    assert.equal(validateMassUnlockEvidence(policy(evidence())).boundUnlocked, true);
  });

  it('fails closed on NaN / infinite / impossible held-out evidence', () => {
    // Regression: NaN comparisons are false, so NaN coverage used to pass.
    for (const bad of [
      evidence({ heldOutClusterCoverage: NaN }),
      evidence({ heldOutClusterCoverage: Infinity }),
      evidence({ heldOutClusterCoverage: 1.5 }),
      evidence({ heldOutClusterCount: NaN }),
      evidence({ heldOutClusterCount: 2.5 }),
      evidence({ boundModeBenchPads: NaN }),
      evidence({ boundModeUbViolations: NaN }),
      evidence({ boundModeUbViolations: 61 }),
    ]) {
      const result = validateMassUnlockEvidence(policy(bad));
      assert.equal(result.boundUnlocked, false);
      assert.ok(result.reasons.length > 0);
    }
  });

  it('fused strata require finite in-range dilution coverage and integer pads', () => {
    const key = 'archetype|PARTIAL|HIGH';
    const good = evidence({
      dilutionValidationByStratum: {
        [key]: { stratumKey: key, coverageAtF06: 0.9, coverageAtF08: 0.95, coverageAtF10: 1, padsPerDilutionLevel: 15 },
      },
    });
    assert.ok(validateMassUnlockEvidence(policy(good, 'FUSED')).fusedUnlockedStrata.has(key));

    const nanCoverage = evidence({
      dilutionValidationByStratum: {
        [key]: { stratumKey: key, coverageAtF06: NaN, coverageAtF08: 0.95, coverageAtF10: 1, padsPerDilutionLevel: 15 },
      },
    });
    assert.equal(validateMassUnlockEvidence(policy(nanCoverage, 'FUSED')).fusedUnlockedStrata.size, 0);
  });
});

describe('computeMassBoundMode / computeMassFusedGls validation', () => {
  const boundParams = { muA: Math.log(60), sA: 0.25, qArea: 1.64, loAreaMl: 30, hiAreaMl: 200, massObs };

  it('bound mode caps UB only and never touches LB', () => {
    const result = computeMassBoundMode(boundParams);
    assert.equal(result.applicable, true);
    assert.equal(result.loMl, 30);
    assert.ok(result.hiMl !== null && result.hiMl < 200 && result.hiMl >= 30);
  });

  it('bound mode rejects NaN qMass / inverted area interval instead of emitting NaN hiMl', () => {
    for (const bad of [
      { ...boundParams, qMass: NaN },
      { ...boundParams, qMass: -1 },
      { ...boundParams, loAreaMl: 200, hiAreaMl: 30 },
      { ...boundParams, sA: 0 },
      { ...boundParams, muA: NaN },
    ]) {
      const result = computeMassBoundMode(bad);
      assert.equal(result.applicable, false);
      assert.ok(result.hiMl === null || Number.isFinite(result.hiMl));
    }
  });

  it('fused mode rejects negative q (would invert lo/hi) and non-positive sA', () => {
    const fusedParams = { muA: Math.log(60), sA: 0.25, massObs, qFused: 1.64, rhoAM: 0.5, fuseOk: true };
    const ok = computeMassFusedGls(fusedParams);
    assert.equal(ok.applicable, true);
    assert.ok(ok.loMl !== null && ok.hiMl !== null && ok.loMl < ok.hiMl);
    for (const bad of [
      { ...fusedParams, qFused: -1 },
      { ...fusedParams, qFused: NaN },
      { ...fusedParams, sA: -0.25 },
      { ...fusedParams, muA: Infinity },
    ]) {
      const result = computeMassFusedGls(bad);
      assert.equal(result.applicable, false);
      assert.equal(result.loMl, null);
      assert.equal(result.hiMl, null);
    }
  });

  it('evaluateShadowMass stays SHADOW_ONLY without valid unlock evidence', () => {
    const log = evaluateShadowMass({
      stratumKey: 'archetype|PARTIAL|HIGH',
      muA: Math.log(60),
      sA: 0.25,
      qArea: 1.64,
      loAreaMl: 30,
      hiAreaMl: 200,
      massObs,
      rhoAM: null,
      fuseOk: true,
      massPolicy: policy(evidence({ heldOutClusterCoverage: NaN })),
    });
    assert.equal(log.appliedMode, 'SHADOW_ONLY');
  });
});
