import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  bumpClinicalStateOnce,
  makeBundleRegistryKey,
  maxClinicalState,
  reduceClinicalState,
  type ClinicalEvent,
} from '../src/engine/clinical';
import { CLINICAL_STATE_ORDER, type ClinicalState, type PadObs } from '../src/engine/types';

const STATES: ClinicalState[] = ['BLUE', 'AMBER', 'RED', 'DARK_RED'];

function nurse(state: ClinicalState, n: number): ClinicalEvent {
  return { type: 'NURSE_CLASSIFY', eventId: `N${n}`, timestampMs: n, state };
}

function vitals(heartRateBpm: number, systolicBpMmHg: number, n: number): ClinicalEvent {
  return { type: 'VITALS', eventId: `V${n}`, timestampMs: n, heartRateBpm, systolicBpMmHg };
}

function padObs(overrides: Partial<PadObs>): PadObs {
  return {
    padId: 'PAD_1',
    archetypeId: 'maternity_cotton_v1',
    penetrationClass: 'PARTIAL',
    fStratum: 'HIGH',
    areaCm2: 55,
    sigmaLogArea: 0.045,
    nurseSaturated: false,
    opticsSaturated: false,
    ...overrides,
  };
}

function padEvent(obs: PadObs, n: number): ClinicalEvent {
  return {
    type: 'PAD_ASSESSED',
    eventId: `P${n}`,
    timestampMs: n,
    padObs: obs,
    bundleId: 'bundle-a',
    bundleSha256: 'a'.repeat(64),
    // Garbage engine output: with cameraLive=false it must be ignored.
    precomputedEngineOutput: { stickyState: 'DARK_RED', nonsense: true },
  };
}

describe('maxClinicalState / bumpClinicalStateOnce', () => {
  it('max picks the more severe state, commutatively and idempotently', () => {
    for (const a of STATES) {
      for (const b of STATES) {
        const expected = CLINICAL_STATE_ORDER[a] >= CLINICAL_STATE_ORDER[b] ? a : b;
        assert.equal(maxClinicalState(a, b), expected);
        assert.equal(maxClinicalState(b, a), expected);
      }
      assert.equal(maxClinicalState(a, a), a);
    }
  });

  it('bump moves exactly one rung and saturates at DARK_RED', () => {
    assert.equal(bumpClinicalStateOnce('BLUE'), 'AMBER');
    assert.equal(bumpClinicalStateOnce('AMBER'), 'RED');
    assert.equal(bumpClinicalStateOnce('RED'), 'DARK_RED');
    assert.equal(bumpClinicalStateOnce('DARK_RED'), 'DARK_RED');
  });
});

describe('reduceClinicalState sticky escalation', () => {
  it('empty log stays BLUE with no triggers', () => {
    const snap = reduceClinicalState([], { cameraLive: false });
    assert.equal(snap.stickyState, 'BLUE');
    assert.equal(snap.nurseState, 'BLUE');
    assert.equal(snap.cameraCandidate, 'BLUE');
    assert.equal(snap.shockIndexTriggered, false);
    assert.equal(snap.emergencyBypassActive, false);
    assert.equal(snap.greyPadCount, 0);
    assert.deepEqual(snap.bundlesUsedInReplay, []);
    assert.equal(snap.shadowEvaluation, null);
  });

  it('nurse escalation never de-escalates', () => {
    const snap = reduceClinicalState([nurse('RED', 1), nurse('BLUE', 2), nurse('AMBER', 3)], {
      cameraLive: false,
    });
    assert.equal(snap.stickyState, 'RED');
    assert.equal(snap.nurseState, 'RED');
  });

  it('every prefix final state is <= the extended final state (sticky)', () => {
    const events: ClinicalEvent[] = [
      nurse('AMBER', 1),
      vitals(120, 100, 2), // shock index 1.2 -> bump AMBER to RED
      nurse('BLUE', 3),
      padEvent(padObs({ areaCm2: 500 }), 4),
      nurse('BLUE', 5),
    ];
    let previous = -1;
    for (let i = 0; i <= events.length; i++) {
      const snap = reduceClinicalState(events.slice(0, i), { cameraLive: false });
      const order = CLINICAL_STATE_ORDER[snap.stickyState];
      assert.ok(order >= previous, `prefix ${i} de-escalated to ${snap.stickyState}`);
      previous = order;
    }
    assert.equal(reduceClinicalState(events, { cameraLive: false }).stickyState, 'RED');
  });

  it('emergency bypass reaches its target and stays sticky', () => {
    const snap = reduceClinicalState(
      [
        {
          type: 'EMERGENCY_BYPASS',
          eventId: 'E1',
          timestampMs: 1,
          targetState: 'DARK_RED',
          reason: 'test',
        },
        nurse('BLUE', 2),
      ],
      { cameraLive: false },
    );
    assert.equal(snap.stickyState, 'DARK_RED');
    assert.equal(snap.emergencyBypassActive, true);
  });

  it('shock index >= 0.9 bumps once from the base, boundary inclusive', () => {
    // 90/100 = 0.9 exactly triggers; BLUE bumps to AMBER.
    const boundary = reduceClinicalState([vitals(90, 100, 1)], { cameraLive: false });
    assert.equal(boundary.shockIndexTriggered, true);
    assert.equal(boundary.stickyState, 'AMBER');
    // Just below threshold does not trigger.
    const below = reduceClinicalState([vitals(89, 100, 1)], { cameraLive: false });
    assert.equal(below.shockIndexTriggered, false);
    assert.equal(below.stickyState, 'BLUE');
    // Bump applies on top of nurse state.
    const onAmber = reduceClinicalState([nurse('AMBER', 1), vitals(100, 100, 2)], {
      cameraLive: false,
    });
    assert.equal(onAmber.stickyState, 'RED');
    // Saturates at DARK_RED.
    const saturated = reduceClinicalState([nurse('DARK_RED', 1), vitals(150, 80, 2)], {
      cameraLive: false,
    });
    assert.equal(saturated.stickyState, 'DARK_RED');
  });

  it('shock bump is once, not cumulative across repeated vitals events', () => {
    const snap = reduceClinicalState(
      [vitals(120, 100, 1), vitals(130, 100, 2), nurse('BLUE', 3)],
      { cameraLive: false },
    );
    assert.equal(snap.stickyState, 'AMBER');
  });

  it('invalid vitals never trigger the shock bump', () => {
    for (const [hr, sbp] of [
      [120, 0],
      [120, -80],
      [Number.NaN, 100],
      [120, Number.NaN],
      [Number.POSITIVE_INFINITY, 100],
    ] as const) {
      const snap = reduceClinicalState([vitals(hr, sbp, 1)], { cameraLive: false });
      assert.equal(snap.shockIndexTriggered, false, `hr=${hr} sbp=${sbp}`);
      assert.equal(snap.stickyState, 'BLUE');
    }
  });

  it('cameraLive=false: pad events and garbage engine output cannot raise state', () => {
    const snap = reduceClinicalState(
      [padEvent(padObs({ areaCm2: 1000, nurseSaturated: true, opticsSaturated: true }), 1)],
      { cameraLive: false },
    );
    assert.equal(snap.stickyState, 'BLUE');
    assert.equal(snap.cameraCandidate, 'BLUE');
    assert.deepEqual(snap.bundlesUsedInReplay, [
      { bundleId: 'bundle-a', bundleSha256: 'a'.repeat(64) },
    ]);
  });

  it('superseding a pad never lowers a sticky state', () => {
    const snap = reduceClinicalState(
      [
        nurse('RED', 1),
        padEvent(padObs({ areaCm2: 200 }), 2),
        // Same padId superseded with a much smaller area.
        padEvent(padObs({ areaCm2: 5 }), 3),
        nurse('BLUE', 4),
      ],
      { cameraLive: false },
    );
    assert.equal(snap.stickyState, 'RED');
    assert.equal(snap.bundlesUsedInReplay.length, 2);
  });

  it('snapshot and replay bundle list are frozen', () => {
    const snap = reduceClinicalState([nurse('AMBER', 1)], { cameraLive: false });
    assert.ok(Object.isFrozen(snap));
    assert.ok(Object.isFrozen(snap.bundlesUsedInReplay));
  });

  it('bundle registry key joins id and hash', () => {
    assert.equal(makeBundleRegistryKey('bundle-a', 'abc123'), 'bundle-a::abc123');
  });

  it('corrupt replayed events never leak off-ladder states or crash replay', () => {
    // Events restored from JSON lose their types: 'GREEN' used to land in
    // nurseState verbatim, and a null padObs crashed the whole replay.
    const corrupt = [
      { type: 'NURSE_CLASSIFY', eventId: 'X1', timestampMs: 1, state: 'GREEN' },
      { type: 'EMERGENCY_BYPASS', eventId: 'X2', timestampMs: 2, targetState: 'GREEN', reason: '' },
      { type: 'PAD_ASSESSED', eventId: 'X3', timestampMs: 3, padObs: null, bundleId: 'b', bundleSha256: 'a'.repeat(64) },
      { type: 'VITALS', eventId: 'X4', timestampMs: 4, heartRateBpm: -120, systolicBpMmHg: 100 },
      nurse('AMBER', 5),
    ] as unknown as ClinicalEvent[];
    const snap = reduceClinicalState(corrupt, { cameraLive: false });
    assert.equal(snap.nurseState, 'AMBER');
    assert.equal(snap.stickyState, 'AMBER');
    assert.equal(snap.emergencyBypassActive, false);
    assert.equal(snap.shockIndexTriggered, false);
    assert.deepEqual(snap.bundlesUsedInReplay, []);
    assert.throws(() => maxClinicalState('GREEN' as ClinicalState, 'BLUE'));
    assert.throws(() => bumpClinicalStateOnce('GREEN' as ClinicalState));
  });
});
