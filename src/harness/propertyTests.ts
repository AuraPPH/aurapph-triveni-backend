/**
 * Randomized Seeded Property-Based Tests (Part VII §8).
 * Tests every required algebraic, statistical, clinical-safety, and replay invariant.
 */

import { signCalibrationBundle } from '../bundle/crypto';
import { BundleLoader } from '../bundle/loader';
import { AmountEngine } from '../engine/amountEngine';
import {
  makeBundleRegistryKey,
  reduceClinicalState,
  type ClinicalEvent,
} from '../engine/clinical';
import { SeededRng } from '../engine/rng';
import {
  CLINICAL_STATE_ORDER,
  makeStratumKey,
  type ClinicalState,
  type MassObs,
  type PadObs,
} from '../engine/types';
import { computeMassFusedGls } from '../resonance/shadow';
import { createReferenceSignedBundle } from './goldenVectors';

export interface PropertyTestResult {
  readonly id: string;
  readonly name: string;
  readonly trials: number;
  readonly passed: boolean;
  readonly failureDetail: string | null;
}

export async function runPropertyTests(trialsPerProperty = 200): Promise<readonly PropertyTestResult[]> {
  const { verified, keyPair, content } = await createReferenceSignedBundle();
  const engine = new AmountEngine(verified, { cameraLive: false });
  const rng = new SeededRng(90210);
  const results: PropertyTestResult[] = [];

  const supportedSpecs: readonly {
    arch: string;
    pen: 'SHALLOW' | 'PARTIAL' | 'THROUGH';
    f: 'LOW' | 'MID' | 'HIGH';
  }[] = [
    { arch: 'arch_A', pen: 'PARTIAL', f: 'HIGH' },
    { arch: 'arch_B', pen: 'PARTIAL', f: 'MID' },
    { arch: 'arch_BONF', pen: 'SHALLOW', f: 'HIGH' },
  ];

  const makeRandomSupportedPad = (padId: string, allowFloor = false): PadObs => {
    const sp = rng.pick(supportedSpecs);
    const sat = allowFloor && rng.next() < 0.2;
    return {
      padId,
      archetypeId: sp.arch,
      penetrationClass: sp.pen,
      fStratum: sp.f,
      areaCm2: rng.uniform(10, 140),
      sigmaLogArea: rng.uniform(0.02, 0.12),
      nurseSaturated: sat,
      opticsSaturated: false,
    };
  };

  // P1: Larger area never lowers lo or hi
  {
    let fail: string | null = null;
    for (let t = 0; t < trialsPerProperty; t++) {
      const base = makeRandomSupportedPad(`A_${t}`, false);
      const a1 = rng.uniform(5, 80);
      const a2 = a1 + rng.uniform(0.01, 80);
      const r1 = engine.estimatePad({ ...base, areaCm2: a1 });
      const r2 = engine.estimatePad({ ...base, areaCm2: a2 });
      if (
        r1.loMl === null ||
        r2.loMl === null ||
        r1.hiMl === null ||
        r2.hiMl === null ||
        r2.loMl < r1.loMl - 1e-12 ||
        r2.hiMl < r1.hiMl - 1e-12
      ) {
        fail = `Trial ${t}: area ${a1}->${a2} lowered [${r1.loMl},${r1.hiMl}] -> [${r2.loMl},${r2.hiMl}]`;
        break;
      }
    }
    results.push({
      id: 'P1',
      name: 'Larger area never lowers lo or hi',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P2: Adding an assessed pad never lowers LB or UB
  {
    let fail: string | null = null;
    const vcSpecs = supportedSpecs.slice(0, 2); // arch_A (L=9) + arch_B (L=5, VC-eligible)
    const highLSpecs = [supportedSpecs[0], supportedSpecs[2]]; // arch_A (L=9) + arch_BONF (L=6)
    const makePadFrom = (
      padId: string,
      pool: readonly (typeof supportedSpecs)[number][],
    ): PadObs => {
      const sp = rng.pick(pool);
      return {
        padId,
        archetypeId: sp.arch,
        penetrationClass: sp.pen,
        fStratum: sp.f,
        areaCm2: rng.uniform(10, 140),
        sigmaLogArea: rng.uniform(0.02, 0.12),
        nurseSaturated: false,
        opticsSaturated: false,
      };
    };

    for (let t = 0; t < trialsPerProperty; t++) {
      const mode = t % 3;
      if (mode === 2) {
        // Low-cluster L=3..5 regime: sessionInterval is intentionally null; LB-only display must never decrease
        const k = rng.int(1, 4);
        const pads: PadObs[] = [];
        for (let i = 0; i < k; i++) {
          pads.push({
            padId: `PL_${t}_${i}`,
            archetypeId: 'arch_LOW4',
            penetrationClass: 'PARTIAL',
            fStratum: 'HIGH',
            areaCm2: rng.uniform(10, 140),
            sigmaLogArea: rng.uniform(0.02, 0.12),
            nurseSaturated: false,
            opticsSaturated: false,
          });
        }
        const sBefore = engine.aggregateSession(pads);
        const sAfter = engine.aggregateSession([
          ...pads,
          {
            padId: `PL_${t}_EXTRA`,
            archetypeId: 'arch_LOW4',
            penetrationClass: 'PARTIAL',
            fStratum: 'HIGH',
            areaCm2: rng.uniform(10, 140),
            sigmaLogArea: rng.uniform(0.02, 0.12),
            nurseSaturated: false,
            opticsSaturated: false,
          },
        ]);
        const lb1 = sBefore.subsetLbMl ?? -1;
        const lb2 = sAfter.subsetLbMl ?? -1;
        if (
          sBefore.sessionInterval !== null ||
          sAfter.sessionInterval !== null ||
          sBefore.lowClusterDisplay === null ||
          sAfter.lowClusterDisplay === null ||
          lb1 < 0 ||
          lb2 < lb1 - 1e-12
        ) {
          fail = `Trial ${t} (L=4 low-cluster): adding pad lowered LB-only ${lb1.toFixed(4)} -> ${lb2.toFixed(4)}`;
          break;
        }
      } else {
        const pool = mode === 0 ? vcSpecs : highLSpecs;
        const k = rng.int(mode === 0 ? 2 : 1, 5);
        const pads: PadObs[] = [];
        for (let i = 0; i < k; i++) {
          pads.push(makePadFrom(`P_${t}_${i}`, pool));
        }
        const sBefore = engine.aggregateSession(pads);
        const extraPad = makePadFrom(`P_${t}_EXTRA`, pool);
        const sAfter = engine.aggregateSession([...pads, extraPad]);
        if (!sBefore.sessionInterval || !sAfter.sessionInterval) {
          fail = `Trial ${t}: unexpected null sessionInterval for supported pool (mode=${mode})`;
          break;
        }
        const lb1 = sBefore.sessionInterval.lbMl;
        const ub1 = sBefore.sessionInterval.ubMl;
        const lb2 = sAfter.sessionInterval.lbMl;
        const ub2 = sAfter.sessionInterval.ubMl;
        if (lb2 < lb1 - 1e-12 || ub2 < ub1 - 1e-12) {
          fail = `Trial ${t}: adding pad lowered [${lb1.toFixed(4)}, ${ub1.toFixed(4)}] -> [${lb2.toFixed(4)}, ${ub2.toFixed(4)}]`;
          break;
        }
      }
    }
    results.push({
      id: 'P2',
      name: 'Adding an assessed pad never lowers LB or UB',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P3: Adding a GREY pad changes NO sums and sets coverage = INCOMPLETE
  {
    let fail: string | null = null;
    for (let t = 0; t < trialsPerProperty; t++) {
      const k = rng.int(1, 4);
      const pads: PadObs[] = [];
      for (let i = 0; i < k; i++) pads.push(makeRandomSupportedPad(`G_${t}_${i}`, true));
      const base = engine.aggregateSession(pads);
      const greyPad: PadObs =
        t % 3 === 0
          ? {
              padId: `GREY_${t}`,
              archetypeId: 'unknown_archetype',
              penetrationClass: 'PARTIAL',
              fStratum: 'HIGH',
              areaCm2: 60,
              sigmaLogArea: 0.05,
              nurseSaturated: false,
              opticsSaturated: false,
            }
          : t % 3 === 1
            ? {
                padId: `GREY_${t}`,
                archetypeId: 'arch_A',
                penetrationClass: 'PARTIAL',
                fStratum: 'HIGH',
                areaCm2: 60,
                sigmaLogArea: null, // failed area gate
                nurseSaturated: false,
                opticsSaturated: false,
              }
            : {
                padId: `GREY_${t}`,
                archetypeId: 'arch_UNSUP2',
                penetrationClass: 'PARTIAL',
                fStratum: 'HIGH',
                areaCm2: 60,
                sigmaLogArea: 0.05,
                nurseSaturated: false,
                opticsSaturated: false,
              };

      const withGrey = engine.aggregateSession([...pads, greyPad]);
      const sameLb = (base.sessionInterval?.lbMl ?? null) === (withGrey.sessionInterval?.lbMl ?? null);
      const sameUb = (base.sessionInterval?.ubMl ?? null) === (withGrey.sessionInterval?.ubMl ?? null);
      const sameVhat =
        (base.sessionInterval?.vHatMl ?? null) === (withGrey.sessionInterval?.vHatMl ?? null);
      if (!sameLb || !sameUb || !sameVhat || withGrey.coverage !== 'INCOMPLETE') {
        fail = `Trial ${t}: GREY altered sums or coverage=${withGrey.coverage}`;
        break;
      }
    }
    results.push({
      id: 'P3',
      name: 'A GREY pad changes no sums and sets coverage = INCOMPLETE',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P4: A floor (saturated or ambiguous) pad makes UB = Infinity permanently
  {
    let fail: string | null = null;
    for (let t = 0; t < trialsPerProperty; t++) {
      const floorPad: PadObs = {
        ...makeRandomSupportedPad(`FL_${t}`, false),
        nurseSaturated: t % 2 === 0 ? true : false,
        opticsSaturated: t % 2 === 0 ? false : 'AMBIGUOUS',
      };
      const extraPads: PadObs[] = [];
      const nExtra = rng.int(0, 4);
      for (let i = 0; i < nExtra; i++) extraPads.push(makeRandomSupportedPad(`FL_E_${t}_${i}`, false));
      const res = engine.aggregateSession([floorPad, ...extraPads]);
      if (
        !res.sessionInterval ||
        res.sessionInterval.ubMl !== Number.POSITIVE_INFINITY ||
        res.displayFiniteUbAllowed !== false
      ) {
        fail = `Trial ${t}: UB=${res.sessionInterval?.ubMl}, displayFiniteUbAllowed=${res.displayFiniteUbAllowed}`;
        break;
      }
    }
    results.push({
      id: 'P4',
      name: 'A floor (saturated/ambiguous) pad makes UB = +Infinity permanently',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P5: 0 <= lo <= hi everywhere
  {
    let fail: string | null = null;
    for (let t = 0; t < trialsPerProperty; t++) {
      const k = rng.int(1, 5);
      const pads: PadObs[] = [];
      for (let i = 0; i < k; i++) pads.push(makeRandomSupportedPad(`LH_${t}_${i}`, true));
      const res = engine.aggregateSession(pads);
      for (const pi of res.padIntervals) {
        if (pi.loMl !== null && pi.hiMl !== null) {
          if (pi.loMl < 0 || pi.loMl > pi.hiMl) {
            fail = `Trial ${t}: pad ${pi.padId} violated 0 <= lo <= hi: [${pi.loMl}, ${pi.hiMl}]`;
            break;
          }
        }
      }
      if (fail) break;
      if (res.sessionInterval) {
        if (
          res.sessionInterval.lbMl < 0 ||
          res.sessionInterval.lbMl > res.sessionInterval.ubMl
        ) {
          fail = `Trial ${t}: session violated 0 <= LB <= UB`;
          break;
        }
      }
    }
    results.push({
      id: 'P5',
      name: '0 <= lo <= hi for every pad and session interval',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P6: Permutation invariance across distinct pads
  {
    let fail: string | null = null;
    for (let t = 0; t < trialsPerProperty; t++) {
      const k = rng.int(2, 6);
      const pads: PadObs[] = [];
      for (let i = 0; i < k; i++) pads.push(makeRandomSupportedPad(`PERM_${t}_${i}`, true));
      const shuffled = rng.shuffle(pads);
      const r1 = engine.aggregateSession(pads);
      const r2 = engine.aggregateSession(shuffled);
      const lbDiff = Math.abs((r1.sessionInterval?.lbMl ?? 0) - (r2.sessionInterval?.lbMl ?? 0));
      const ubEqual =
        r1.sessionInterval?.ubMl === r2.sessionInterval?.ubMl ||
        Math.abs((r1.sessionInterval?.ubMl ?? 0) - (r2.sessionInterval?.ubMl ?? 0)) <= 1e-12;
      if (lbDiff > 1e-12 || !ubEqual || r1.regime !== r2.regime || r1.coverage !== r2.coverage) {
        fail = `Trial ${t}: permutation mismatch lbDiff=${lbDiff}`;
        break;
      }
    }
    results.push({
      id: 'P6',
      name: 'Permutation invariance across distinct pads',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P7: padId idempotency (duplicating an existing padId does not double-count)
  {
    let fail: string | null = null;
    for (let t = 0; t < trialsPerProperty; t++) {
      const k = rng.int(1, 4);
      const pads: PadObs[] = [];
      for (let i = 0; i < k; i++) pads.push(makeRandomSupportedPad(`IDEM_${t}_${i}`, true));
      const dup = pads[rng.int(0, pads.length - 1)];
      const r1 = engine.aggregateSession(pads);
      const r2 = engine.aggregateSession([...pads, dup]);
      if (
        r1.sessionInterval?.lbMl !== r2.sessionInterval?.lbMl ||
        r1.sessionInterval?.ubMl !== r2.sessionInterval?.ubMl ||
        r1.supportedPadCount !== r2.supportedPadCount
      ) {
        fail = `Trial ${t}: duplicating padId ${dup.padId} altered session result`;
        break;
      }
    }
    results.push({
      id: 'P7',
      name: 'padId idempotency (no double-counting)',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P8: Fused GLS s <= min(s_A, s_M)
  {
    let fail: string | null = null;
    for (let t = 0; t < trialsPerProperty; t++) {
      const sA = rng.uniform(0.05, 0.60);
      const sM = rng.uniform(0.05, 0.60);
      const rho = rng.uniform(-0.8, 0.95);
      const massObs: MassObs = {
        ellM: rng.uniform(2, 6),
        sM,
        deltaMassGrams: 100,
        sigmaDeltaMassGrams: 100 * sM,
        frequencyHz: 7.0,
        sigmaFrequencyHz: 0.02,
        emptyRigCheckPassed: true,
      };
      const f = computeMassFusedGls({
        muA: rng.uniform(2, 6),
        sA,
        massObs,
        qFused: 1.65,
        rhoAM: rho,
        fuseOk: true,
      });
      if (f.s === null || f.s > Math.min(sA, sM) + 1e-12) {
        fail = `Trial ${t}: s_fused=${f.s} > min(${sA}, ${sM}) at rho=${rho}`;
        break;
      }
    }
    results.push({
      id: 'P8',
      name: 'Fused GLS s <= min(s_A, s_M) across random (s_A, s_M, rho_AM)',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P9: camera_live = false -> replacing engine output with random garbage leaves clinical states unchanged
  {
    let fail: string | null = null;
    const states: ClinicalState[] = ['BLUE', 'AMBER', 'RED', 'DARK_RED'];
    const reg = new Map([[makeBundleRegistryKey(verified.payload.bundle_id, verified.contentSha256), verified]]);
    for (let t = 0; t < trialsPerProperty; t++) {
      const baseEvents: ClinicalEvent[] = [
        { type: 'NURSE_CLASSIFY', eventId: `E1_${t}`, timestampMs: 1000, state: rng.pick(states) },
        {
          type: 'VITALS',
          eventId: `E2_${t}`,
          timestampMs: 2000,
          heartRateBpm: rng.uniform(70, 130),
          systolicBpMmHg: rng.uniform(85, 130),
        },
        {
          type: 'PAD_ASSESSED',
          eventId: `E3_${t}`,
          timestampMs: 3000,
          padObs: { ...makeRandomSupportedPad(`CL_${t}`, true), areaCm2: 120 },
          bundleId: verified.payload.bundle_id,
          bundleSha256: verified.contentSha256,
        },
      ];
      const garbageEvents: ClinicalEvent[] = baseEvents.map((ev) =>
        ev.type === 'PAD_ASSESSED'
          ? {
              ...ev,
              padObs: { ...ev.padObs, areaCm2: rng.uniform(1, 99999), nurseSaturated: true },
              precomputedEngineOutput: {
                lbMl: 999999,
                ubMl: Infinity,
                garbage: rng.next(),
              },
            }
          : ev,
      );
      const rClean = reduceClinicalState(baseEvents, { cameraLive: false, bundleRegistry: reg });
      const rGarbage = reduceClinicalState(garbageEvents, { cameraLive: false, bundleRegistry: reg });
      if (
        rClean.stickyState !== rGarbage.stickyState ||
        rClean.cameraCandidate !== 'BLUE' ||
        rGarbage.cameraCandidate !== 'BLUE'
      ) {
        fail = `Trial ${t}: camera_live=false state changed (${rClean.stickyState} vs ${rGarbage.stickyState})`;
        break;
      }
    }
    results.push({
      id: 'P9',
      name: 'camera_live=false: replacing engine output with random garbage leaves clinical state unchanged',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P10: Any event-log prefix's final state <= its extension's final state
  {
    let fail: string | null = null;
    const states: ClinicalState[] = ['BLUE', 'AMBER', 'RED', 'DARK_RED'];
    const reg = new Map([[makeBundleRegistryKey(verified.payload.bundle_id, verified.contentSha256), verified]]);
    for (let t = 0; t < trialsPerProperty; t++) {
      const len = rng.int(3, 8);
      const log: ClinicalEvent[] = [];
      for (let i = 0; i < len; i++) {
        const kind = rng.int(0, 3);
        if (kind === 0) {
          log.push({ type: 'NURSE_CLASSIFY', eventId: `M_${t}_${i}`, timestampMs: i * 1000, state: rng.pick(states) });
        } else if (kind === 1) {
          log.push({
            type: 'VITALS',
            eventId: `M_${t}_${i}`,
            timestampMs: i * 1000,
            heartRateBpm: rng.uniform(65, 135),
            systolicBpMmHg: rng.uniform(80, 130),
          });
        } else if (kind === 2) {
          log.push({
            type: 'PAD_ASSESSED',
            eventId: `M_${t}_${i}`,
            timestampMs: i * 1000,
            padObs: makeRandomSupportedPad(`MP_${t}_${i}`, true),
            bundleId: verified.payload.bundle_id,
            bundleSha256: verified.contentSha256,
          });
        } else {
          log.push({
            type: 'EMERGENCY_BYPASS',
            eventId: `M_${t}_${i}`,
            timestampMs: i * 1000,
            targetState: rng.next() < 0.5 ? 'RED' : 'DARK_RED',
            reason: 'TEST_BYPASS',
          });
        }
      }
      const cameraLive = t % 2 === 1;
      let prevRank = -1;
      for (let p = 1; p <= log.length; p++) {
        const st = reduceClinicalState(log.slice(0, p), { cameraLive, bundleRegistry: reg }).stickyState;
        const rank = CLINICAL_STATE_ORDER[st];
        if (rank < prevRank) {
          fail = `Trial ${t} prefix ${p}: state regressed from rank ${prevRank} to ${rank}`;
          break;
        }
        prevRank = rank;
      }
      if (fail) break;
    }
    results.push({
      id: 'P10',
      name: 'Any event-log prefix final state <= its extension final state',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P11: Superseding a pad never lowers a sticky state
  {
    let fail: string | null = null;
    const reg = new Map([[makeBundleRegistryKey(verified.payload.bundle_id, verified.contentSha256), verified]]);
    for (let t = 0; t < trialsPerProperty; t++) {
      const highPad: PadObs = {
        padId: 'PAD_SUPER',
        archetypeId: 'arch_A',
        penetrationClass: 'PARTIAL',
        fStratum: 'HIGH',
        areaCm2: rng.uniform(90, 150),
        sigmaLogArea: 0.04,
        nurseSaturated: true,
        opticsSaturated: false,
      };
      const lowReplacement: PadObs = {
        ...highPad,
        areaCm2: rng.uniform(5, 15),
        nurseSaturated: false,
        opticsSaturated: false,
      };
      const ev1: ClinicalEvent[] = [
        { type: 'NURSE_CLASSIFY', eventId: 'N1', timestampMs: 1000, state: 'BLUE' },
        {
          type: 'PAD_ASSESSED',
          eventId: 'P1',
          timestampMs: 2000,
          padObs: highPad,
          bundleId: verified.payload.bundle_id,
          bundleSha256: verified.contentSha256,
        },
        {
          type: 'PAD_ASSESSED',
          eventId: 'P2',
          timestampMs: 2500,
          padObs: { ...highPad, padId: 'PAD_2', areaCm2: 120, nurseSaturated: false },
          bundleId: verified.payload.bundle_id,
          bundleSha256: verified.contentSha256,
        },
      ];
      const ev2: ClinicalEvent[] = [
        ...ev1,
        {
          type: 'PAD_ASSESSED',
          eventId: 'P3',
          timestampMs: 3000,
          padObs: lowReplacement,
          bundleId: verified.payload.bundle_id,
          bundleSha256: verified.contentSha256,
        },
      ];
      const r1 = reduceClinicalState(ev1, { cameraLive: true, bundleRegistry: reg });
      const r2 = reduceClinicalState(ev2, { cameraLive: true, bundleRegistry: reg });
      if (CLINICAL_STATE_ORDER[r2.stickyState] < CLINICAL_STATE_ORDER[r1.stickyState]) {
        fail = `Trial ${t}: superseding lowered sticky state ${r1.stickyState} -> ${r2.stickyState}`;
        break;
      }
    }
    results.push({
      id: 'P11',
      name: 'Superseding a pad never lowers a sticky clinical state',
      trials: trialsPerProperty,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  // P12: Replay always uses each event's stored (bundleId, bundleSha256)
  {
    const contentV2 = {
      ...content,
      bundle_id: 'triveni-golden-ref-v3-alt',
      bundle_serial: 3,
      strata: {
        ...content.strata,
        [makeStratumKey('arch_A', 'PARTIAL', 'HIGH')]: {
          ...content.strata[makeStratumKey('arch_A', 'PARTIAL', 'HIGH')],
          alphaG: 1.40, // shifted mean to distinguish bundles cleanly
        },
      },
    };
    const signedV2 = await signCalibrationBundle(contentV2, keyPair.keyId, keyPair.privateKeyJwk);
    const loader2 = new BundleLoader({
      currentAppVersion: '1.0.0',
      trustedKeys: [{ keyId: keyPair.keyId, publicKeyJwk: keyPair.publicKeyJwk }],
    });
    const resV2 = await loader2.verifyAndLoad(signedV2);
    let fail: string | null = null;
    if (!resV2.ok) {
      fail = `Failed loading second bundle: ${resV2.reason}`;
    } else {
      const reg = new Map([
        [makeBundleRegistryKey(verified.payload.bundle_id, verified.contentSha256), verified],
        [makeBundleRegistryKey(resV2.bundle.payload.bundle_id, resV2.bundle.contentSha256), resV2.bundle],
      ]);
      const padA: PadObs = {
        padId: 'RP1',
        archetypeId: 'arch_A',
        penetrationClass: 'PARTIAL',
        fStratum: 'HIGH',
        areaCm2: 50,
        sigmaLogArea: 0.05,
        nurseSaturated: false,
        opticsSaturated: false,
      };
      const events: ClinicalEvent[] = [
        {
          type: 'PAD_ASSESSED',
          eventId: 'E1',
          timestampMs: 1000,
          padObs: padA,
          bundleId: verified.payload.bundle_id,
          bundleSha256: verified.contentSha256,
        },
        {
          type: 'PAD_ASSESSED',
          eventId: 'E2',
          timestampMs: 2000,
          padObs: { ...padA, padId: 'RP2' },
          bundleId: resV2.bundle.payload.bundle_id,
          bundleSha256: resV2.bundle.contentSha256,
        },
      ];
      const snap1 = reduceClinicalState([events[0]], { cameraLive: false, bundleRegistry: reg });
      const snap2 = reduceClinicalState(events, { cameraLive: false, bundleRegistry: reg });
      const b1Ok =
        snap1.shadowEvaluation?.bundleId === verified.payload.bundle_id &&
        snap1.shadowEvaluation?.bundleSha256 === verified.contentSha256;
      const b2Ok =
        snap2.shadowEvaluation?.bundleId === resV2.bundle.payload.bundle_id &&
        snap2.shadowEvaluation?.bundleSha256 === resV2.bundle.contentSha256 &&
        snap2.bundlesUsedInReplay.length === 2 &&
        snap2.bundlesUsedInReplay[0].bundleId === verified.payload.bundle_id &&
        snap2.bundlesUsedInReplay[1].bundleId === resV2.bundle.payload.bundle_id;
      if (!b1Ok || !b2Ok) {
        fail = 'Replay did not resolve each event against its stored bundleId + SHA-256';
      }
    }
    results.push({
      id: 'P12',
      name: 'Event-log replay uses each event stored (bundleId, bundleSha256)',
      trials: 1,
      passed: fail === null,
      failureDetail: fail,
    });
  }

  return results;
}
