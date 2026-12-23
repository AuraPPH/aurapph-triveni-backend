/**
 * Pure append-only Clinical State Machine & Replay Reducer (Part VI §2, Part VII §4 & §8).
 *
 * Hard honesty rules:
 * - Strictly NO GREEN state: BLUE < AMBER < RED < DARK_RED.
 * - GREY is an orthogonal CoverageStatus, never a rung on the severity ladder.
 * - When cameraLive === false (v1 default), cameraCandidate is HARDCODED to 'BLUE' and
 *   engine outputs are provably ignored (replacing engine output with arbitrary garbage
 *   cannot change ClinicalState).
 * - Sticky escalation: any prefix's final state <= its extension's final state.
 * - Superseding a pad can NEVER lower a sticky state.
 * - Replay always resolves each PAD_ASSESSED event against that event's stored bundleId + bundleSha256.
 */

import type { VerifiedCalibrationBundle } from '../bundle/types';
import { AmountEngine } from './amountEngine';
import {
  CLINICAL_STATE_ORDER,
  type ClinicalState,
  type CoverageStatus,
  type PadObs,
  type SessionEvaluation,
} from './types';

export type ClinicalEvent =
  | {
      readonly type: 'NURSE_CLASSIFY';
      readonly eventId: string;
      readonly timestampMs: number;
      readonly state: ClinicalState;
    }
  | {
      readonly type: 'VITALS';
      readonly eventId: string;
      readonly timestampMs: number;
      readonly heartRateBpm: number;
      readonly systolicBpMmHg: number;
    }
  | {
      readonly type: 'EMERGENCY_BYPASS';
      readonly eventId: string;
      readonly timestampMs: number;
      readonly targetState: 'RED' | 'DARK_RED';
      readonly reason: string;
    }
  | {
      readonly type: 'PAD_ASSESSED';
      readonly eventId: string;
      readonly timestampMs: number;
      readonly padObs: PadObs;
      readonly bundleId: string;
      readonly bundleSha256: string;
      /**
       * Optional precomputed engine output (e.g., for testing garbage injection when cameraLive=false).
       */
      readonly precomputedEngineOutput?: unknown;
    };

export interface ClinicalStateSnapshot {
  readonly stickyState: ClinicalState;
  readonly nurseState: ClinicalState;
  readonly cameraCandidate: ClinicalState;
  readonly shockIndexTriggered: boolean;
  readonly emergencyBypassActive: boolean;
  readonly coverage: CoverageStatus;
  readonly greyPadCount: number;
  readonly cameraLive: boolean;
  readonly bundlesUsedInReplay: readonly { readonly bundleId: string; readonly bundleSha256: string }[];
  readonly shadowEvaluation: SessionEvaluation | null;
}

/**
 * Runtime guard for events replayed from storage: TypeScript types do not
 * survive JSON, and an unrecognised state (e.g. 'GREEN') must never enter
 * the snapshot — the ladder has exactly four states, never green.
 */
function isClinicalState(value: unknown): value is ClinicalState {
  return (
    value === 'BLUE' || value === 'AMBER' || value === 'RED' || value === 'DARK_RED'
  );
}

export function maxClinicalState(a: ClinicalState, b: ClinicalState): ClinicalState {
  if (!isClinicalState(a) || !isClinicalState(b)) {
    throw new Error(`maxClinicalState requires valid states, got ${String(a)}, ${String(b)}`);
  }
  return CLINICAL_STATE_ORDER[a] >= CLINICAL_STATE_ORDER[b] ? a : b;
}

export function bumpClinicalStateOnce(state: ClinicalState): ClinicalState {
  if (!isClinicalState(state)) {
    throw new Error(`bumpClinicalStateOnce requires a valid state, got ${String(state)}`);
  }
  switch (state) {
    case 'BLUE':
      return 'AMBER';
    case 'AMBER':
      return 'RED';
    case 'RED':
      return 'DARK_RED';
    case 'DARK_RED':
      return 'DARK_RED';
  }
}

/**
 * Evaluate camera candidate state strictly under Part VI §2 trigger table + Part VII §4 guards.
 * Called ONLY when cameraLive === true.
 */
function evaluateCameraCandidateUnlocked(evalResult: SessionEvaluation | null): ClinicalState {
  if (!evalResult || !evalResult.canRaiseCameraCandidateFromSubsetLb) {
    return 'BLUE';
  }
  const lb = evalResult.subsetLbMl ?? 0;
  const finiteUbAllowed = evalResult.displayFiniteUbAllowed;
  const ub =
    finiteUbAllowed && evalResult.sessionInterval ? evalResult.sessionInterval.ubMl : null;
  const sat = evalResult.floorPadCount;

  // Part VI §2 provisional trigger table (action triggers only, never WHO claims):
  // DARK_RED if LB >= 850 or (sat >= 1 and LB >= 650)
  if (lb >= 850 || (sat >= 1 && lb >= 650)) {
    return 'DARK_RED';
  }
  // RED if LB >= 350 or (finite UB >= 500) or sat >= 4
  if (lb >= 350 || (ub !== null && ub >= 500) || sat >= 4) {
    return 'RED';
  }
  // AMBER if (finite UB >= 300) or LB >= 200 or sat >= 2
  if ((ub !== null && ub >= 300) || lb >= 200 || sat >= 2) {
    return 'AMBER';
  }
  return 'BLUE';
}

export interface ReduceClinicalOptions {
  /** Must be false in v1 (shadow mode). When false, engine output is provably ignored. */
  readonly cameraLive: boolean;
  /** Registry of historical verified bundles keyed by `${bundleId}::${bundleSha256}` for replay. */
  readonly bundleRegistry?: ReadonlyMap<string, VerifiedCalibrationBundle>;
}

export function makeBundleRegistryKey(bundleId: string, bundleSha256: string): string {
  return `${bundleId}::${bundleSha256}`;
}

/**
 * Pure deterministic event-log reducer. Replays from the beginning; zero mutable state.
 */
export function reduceClinicalState(
  events: readonly ClinicalEvent[],
  options: ReduceClinicalOptions,
): ClinicalStateSnapshot {
  let nurseState: ClinicalState = 'BLUE';
  let shockIndexTriggered = false;
  let emergencyBypassActive = false;
  let stickyState: ClinicalState = 'BLUE';
  let cameraCandidate: ClinicalState = 'BLUE';

  // Maintain pads partitioned by each event's stored bundle key for faithful replay
  const activePadsById = new Map<
    string,
    { readonly padObs: PadObs; readonly bundleId: string; readonly bundleSha256: string }
  >();
  const bundlesUsed: { readonly bundleId: string; readonly bundleSha256: string }[] = [];
  let latestEvaluation: SessionEvaluation | null = null;
  let coverage: CoverageStatus = 'COMPLETE';
  let greyPadCount = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];

    if (ev.type === 'EMERGENCY_BYPASS') {
      // A corrupt targetState must not activate the bypass or leak an
      // off-ladder state into the snapshot; skip the event entirely.
      if (ev.targetState === 'RED' || ev.targetState === 'DARK_RED') {
        emergencyBypassActive = true;
        nurseState = maxClinicalState(nurseState, ev.targetState);
      }
    } else if (ev.type === 'NURSE_CLASSIFY') {
      if (isClinicalState(ev.state)) {
        nurseState = maxClinicalState(nurseState, ev.state);
      }
    } else if (ev.type === 'VITALS') {
      if (
        Number.isFinite(ev.heartRateBpm) &&
        Number.isFinite(ev.systolicBpMmHg) &&
        ev.heartRateBpm > 0 &&
        ev.systolicBpMmHg > 0 &&
        ev.heartRateBpm / ev.systolicBpMmHg >= 0.9
      ) {
        shockIndexTriggered = true;
      }
    } else if (
      ev.type === 'PAD_ASSESSED' &&
      ev.padObs &&
      typeof ev.padObs === 'object' &&
      typeof ev.padObs.padId === 'string' &&
      ev.padObs.padId.length > 0
    ) {
      // Supersede pad by padId (sticky state will never decrease!)
      activePadsById.set(ev.padObs.padId, {
        padObs: ev.padObs,
        bundleId: ev.bundleId,
        bundleSha256: ev.bundleSha256,
      });
      bundlesUsed.push({ bundleId: ev.bundleId, bundleSha256: ev.bundleSha256 });

      // Look up this event's stored bundle (replay uses each event's stored bundle)
      const regKey = makeBundleRegistryKey(ev.bundleId, ev.bundleSha256);
      const storedBundle = options.bundleRegistry?.get(regKey) ?? null;

      // Evaluate session in shadow (or live if unlocked) using the stored bundle for this event
      const engine = new AmountEngine(storedBundle, { cameraLive: options.cameraLive });
      const padsForBundle = Array.from(activePadsById.values())
        .filter((entry) => entry.bundleId === ev.bundleId && entry.bundleSha256 === ev.bundleSha256)
        .map((entry) => entry.padObs);

      latestEvaluation = engine.aggregateSession(padsForBundle);
      coverage = latestEvaluation.coverage;
      greyPadCount = latestEvaluation.greyPadCount;

      // HARD HONESTY BOUNDARY:
      // When cameraLive === false, cameraCandidate is ALWAYS 'BLUE' regardless of engineOutput or garbage.
      if (options.cameraLive) {
        cameraCandidate = evaluateCameraCandidateUnlocked(latestEvaluation);
      } else {
        cameraCandidate = 'BLUE';
      }
    }

    const effectiveCamera: ClinicalState = options.cameraLive ? cameraCandidate : 'BLUE';
    const base = maxClinicalState(nurseState, effectiveCamera);
    const afterShock = shockIndexTriggered ? bumpClinicalStateOnce(base) : base;
    stickyState = maxClinicalState(stickyState, afterShock);
  }

  return Object.freeze({
    stickyState,
    nurseState,
    cameraCandidate: options.cameraLive ? cameraCandidate : 'BLUE',
    shockIndexTriggered,
    emergencyBypassActive,
    coverage,
    greyPadCount,
    cameraLive: options.cameraLive,
    bundlesUsedInReplay: Object.freeze(bundlesUsed),
    shadowEvaluation: latestEvaluation,
  });
}
