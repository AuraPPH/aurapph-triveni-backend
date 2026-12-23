/**
 * TRIVENI Amount Engine (Part VII §1, §3, §4).
 *
 * Pure, deterministic, immutable, UI-independent TypeScript with zero network calls and zero global state.
 * Constructed once from a VerifiedCalibrationBundle (or null on bundle failure => every pad GREY).
 */

import type { StratumParams, VerifiedCalibrationBundle } from '../bundle/types';
import { evaluateShadowMass } from '../resonance/shadow';
import { computeClusterQuantile } from './quantile';
import {
  makeStratumKey,
  type CoverageStatus,
  type GreyReason,
  type LowClusterDisplay,
  type MassModePolicy,
  type PadArm,
  type PadInterval,
  type PadObs,
  type SessionEvaluation,
  type SessionInterval,
  type SessionRegime,
  type TierLabel,
} from './types';

export interface AmountEngineOptions {
  /** Defaults to false (v1 shadow mode). */
  readonly cameraLive?: boolean;
  /** Defaults to shadow-only (unlocked: false). Cannot unlock without valid MassUnlockEvidence. */
  readonly massPolicy?: MassModePolicy;
  /** Nominal miscoverage alpha (defaults to bundle.payload.alpha_nominal or 0.10). */
  readonly alpha?: number;
}

export interface SessionAggregationOptions {
  /**
   * Optional override used strictly in offline Monte Carlo harness scenarios (e.g., S4)
   * to force Bonferroni evaluation even when VC parameters exist or L <= 5.
   * Defaults to false (production Part VII §4 regime selection).
   */
  readonly forceBonferroniForHarness?: boolean;
  /**
   * Optional override used strictly in offline Monte Carlo harness (e.g., S2)
   * to compare naive tau_hat vs tau_UB. NEVER enabled in production.
   */
  readonly useNaiveTauHatForHarnessOnly?: boolean;
  /**
   * Optional override used in golden vectors / harness to disable subset-monotone closure
   * for inspecting raw formula outputs.
   */
  readonly disableMonotoneClosureForRawCheck?: boolean;
}

function isSaturatedOrAmbiguous(obs: PadObs): boolean {
  return (
    obs.nurseSaturated === true ||
    obs.nurseSaturated === 'AMBIGUOUS' ||
    obs.opticsSaturated === true ||
    obs.opticsSaturated === 'AMBIGUOUS'
  );
}

function dedupeAndSortPads(pads: readonly PadObs[]): PadObs[] {
  // Latest event per padId wins (padId-idempotent); sorted canonically by padId for strict permutation invariance
  const byId = new Map<string, PadObs>();
  for (let i = 0; i < pads.length; i++) {
    byId.set(pads[i].padId, pads[i]);
  }
  return Array.from(byId.values()).sort((a, b) =>
    a.padId < b.padId ? -1 : a.padId > b.padId ? 1 : 0,
  );
}

function uniqueLabels(labels: readonly TierLabel[]): readonly TierLabel[] {
  return Object.freeze(Array.from(new Set(labels)));
}

export class AmountEngine {
  private readonly bundle: VerifiedCalibrationBundle | null;
  private readonly cameraLive: boolean;
  private readonly massPolicy: MassModePolicy;
  private readonly alpha: number;

  constructor(bundle: VerifiedCalibrationBundle | null, options?: AmountEngineOptions) {
    // Reject anything lacking the verified brand token
    if (bundle !== null && bundle.__verifiedBrand !== 'TRIVENI_VERIFIED_BUNDLE_V2') {
      this.bundle = null;
    } else {
      this.bundle = bundle;
    }
    this.cameraLive = options?.cameraLive ?? false;
    this.massPolicy = options?.massPolicy ?? { unlocked: false, requestedMode: 'SHADOW_ONLY' };
    this.alpha = options?.alpha ?? this.bundle?.payload.alpha_nominal ?? 0.10;
  }

  getBundleId(): string | null {
    return this.bundle ? this.bundle.payload.bundle_id : null;
  }

  getBundleSha256(): string | null {
    return this.bundle ? this.bundle.contentSha256 : null;
  }

  isCameraLive(): boolean {
    return this.cameraLive;
  }

  private makeGreyPad(obs: PadObs, reason: GreyReason): PadInterval {
    const labels: TierLabel[] = ['GREY'];
    if (reason === 'UNSUPPORTED_STRATUM' || reason === 'UNKNOWN_STRATUM') {
      labels.push('UNSUPPORTED_STRATUM');
    }
    return Object.freeze({
      padId: obs.padId,
      archetypeId: obs.archetypeId,
      penetrationClass: obs.penetrationClass,
      fStratum: obs.fStratum,
      status: 'GREY',
      greyReason: reason,
      tier: 'UNSUPPORTED',
      labels: uniqueLabels(labels),
      guarantee: false,
      ellHat: null,
      s: null,
      qUsed: null,
      loMl: null,
      hiMl: null,
      floorOnly: false,
      arms: Object.freeze([]),
      bundleId: this.getBundleId(),
      bundleSha256: this.getBundleSha256(),
      shadowMassLog: null,
    });
  }

  private lookupStratum(obs: PadObs): { stratum: StratumParams | null; reason: GreyReason | null } {
    if (!this.bundle) {
      return { stratum: null, reason: 'BUNDLE_VERIFICATION_FAILED' };
    }
    const key = makeStratumKey(obs.archetypeId, obs.penetrationClass, obs.fStratum);
    const stratum = this.bundle.payload.strata[key];
    if (!stratum) {
      return { stratum: null, reason: 'UNKNOWN_STRATUM' };
    }
    // Part VII §2 & §3: stratum promotion requires >= 3 clusters and >= 15 pads
    if (stratum.clusterCount < 3 || stratum.padCount < 15) {
      return { stratum: null, reason: 'UNSUPPORTED_STRATUM' };
    }
    if (
      !Number.isFinite(stratum.alphaG) ||
      !Number.isFinite(stratum.betaG) ||
      stratum.betaG <= 0 ||
      !Number.isFinite(stratum.deltaF) ||
      !Number.isFinite(stratum.sTab) ||
      stratum.sTab <= 0 ||
      !Number.isFinite(stratum.sParam) ||
      stratum.sParam < 0 ||
      !Number.isFinite(stratum.floorMl) ||
      stratum.floorMl <= 0
    ) {
      return { stratum: null, reason: 'INVALID_BUNDLE_PARAMS' };
    }
    return { stratum, reason: null };
  }

  /**
   * Estimate blood-volume interval for a single pad at miscoverage level `alphaPrime`
   * (defaults to nominal `alpha` = 0.10).
   */
  estimatePad(obs: PadObs, alphaPrime: number = this.alpha): PadInterval {
    if (!this.bundle) {
      return this.makeGreyPad(obs, 'BUNDLE_VERIFICATION_FAILED');
    }
    if (obs.captureFailed) {
      return this.makeGreyPad(obs, 'CAPTURE_FAILED');
    }
    // An invalid alpha' (corrupt bundle alpha_nominal or caller override)
    // must fail closed for every pad: the saturated branch below used to
    // return a FLOOR even when the quantile tier was UNSUPPORTED.
    if (!(alphaPrime > 0 && alphaPrime < 1)) {
      return this.makeGreyPad(obs, 'UNSUPPORTED_STRATUM');
    }

    const { stratum, reason } = this.lookupStratum(obs);
    if (!stratum) {
      return this.makeGreyPad(obs, reason ?? 'UNKNOWN_STRATUM');
    }

    // Saturation check = nurse OR optics; AMBIGUOUS => CENSORED_FLOOR (never finite UB)
    if (isSaturatedOrAmbiguous(obs)) {
      const qCheck = computeClusterQuantile(
        alphaPrime,
        stratum.clusterCount,
        stratum.clusterScores,
      );
      // Floors come directly from offline (archetype x f-stratum) saturation calibration.
      // NEVER multiply by any blood fraction at runtime!
      const floorLabels: TierLabel[] = ['FLOOR'];
      if (qCheck.tier === 'PARAMETRIC') {
        floorLabels.push('PARAMETRIC');
      } else if (qCheck.tier === 'GUARANTEED') {
        floorLabels.push('GUARANTEED');
      }
      return Object.freeze({
        padId: obs.padId,
        archetypeId: obs.archetypeId,
        penetrationClass: obs.penetrationClass,
        fStratum: obs.fStratum,
        status: 'CENSORED_FLOOR',
        greyReason: null,
        tier: qCheck.tier,
        labels: uniqueLabels(floorLabels),
        guarantee: false,
        ellHat: null,
        s: null,
        qUsed: null,
        loMl: stratum.floorMl,
        hiMl: Number.POSITIVE_INFINITY,
        floorOnly: true,
        arms: Object.freeze(['AREA'] as const),
        bundleId: this.getBundleId(),
        bundleSha256: this.getBundleSha256(),
        shadowMassLog: null,
      });
    }

    // Non-saturated pad requires valid area and per-capture sigmaLogArea (NO default sigma!)
    if (
      obs.areaCm2 === null ||
      !Number.isFinite(obs.areaCm2) ||
      obs.areaCm2 <= 0 ||
      obs.sigmaLogArea === null ||
      !Number.isFinite(obs.sigmaLogArea) ||
      obs.sigmaLogArea <= 0
    ) {
      return this.makeGreyPad(obs, 'AREA_GATE_FAILED');
    }

    const qRes = computeClusterQuantile(alphaPrime, stratum.clusterCount, stratum.clusterScores);
    if (qRes.tier === 'UNSUPPORTED' || qRes.q === null) {
      return this.makeGreyPad(obs, 'UNSUPPORTED_STRATUM');
    }

    // Part VII §1 exact formulas:
    // mu_A = alpha_g + beta_g * ln(a) + delta_f
    // s_A^2 = s_tab(g, f)^2 + beta_g^2 * sigma_logArea^2 + s_param(g)^2
    const muA = stratum.alphaG + stratum.betaG * Math.log(obs.areaCm2) + stratum.deltaF;
    const sASq =
      stratum.sTab * stratum.sTab +
      stratum.betaG * stratum.betaG * obs.sigmaLogArea * obs.sigmaLogArea +
      stratum.sParam * stratum.sParam;
    const sA = Math.sqrt(sASq);

    let ellHat = muA;
    let sEff = sA;
    let loMl = Math.exp(ellHat - qRes.q * sEff);
    let hiMl = Math.exp(ellHat + qRes.q * sEff);
    const arms: PadArm[] = ['AREA'];

    let shadowMassLog = null;
    if (obs.massObs) {
      const stratumKey = makeStratumKey(obs.archetypeId, obs.penetrationClass, obs.fStratum);
      shadowMassLog = evaluateShadowMass({
        stratumKey,
        muA,
        sA,
        qArea: qRes.q,
        loAreaMl: loMl,
        hiAreaMl: hiMl,
        massObs: obs.massObs,
        rhoAM: stratum.rhoAM,
        fuseOk: stratum.fuseOk,
        massPolicy: this.massPolicy,
      });

      if (
        shadowMassLog.appliedMode === 'FUSED' &&
        shadowMassLog.fusedMode.ellHat !== null &&
        shadowMassLog.fusedMode.s !== null &&
        shadowMassLog.fusedMode.loMl !== null &&
        shadowMassLog.fusedMode.hiMl !== null
      ) {
        ellHat = shadowMassLog.fusedMode.ellHat;
        sEff = shadowMassLog.fusedMode.s;
        loMl = shadowMassLog.fusedMode.loMl;
        hiMl = shadowMassLog.fusedMode.hiMl;
        arms.push('MASS_FUSED');
      } else if (
        shadowMassLog.appliedMode === 'BOUND' &&
        shadowMassLog.boundMode.loMl !== null &&
        shadowMassLog.boundMode.hiMl !== null
      ) {
        loMl = shadowMassLog.boundMode.loMl;
        hiMl = shadowMassLog.boundMode.hiMl;
        arms.push('MASS_BOUND');
      }
    }

    // Extreme-but-finite inputs (huge area, sigma or bundle coefficients)
    // overflow exp()/s^2 into Infinity/0 bounds. An ASSESSED pad must
    // carry a finite, ordered interval or be GREY — never a claimed
    // range with an infinite or zero endpoint.
    if (
      !Number.isFinite(ellHat) ||
      !Number.isFinite(sEff) ||
      sEff <= 0 ||
      !Number.isFinite(loMl) ||
      !Number.isFinite(hiMl) ||
      loMl <= 0 ||
      hiMl < loMl
    ) {
      return this.makeGreyPad(obs, 'INVALID_BUNDLE_PARAMS');
    }

    return Object.freeze({
      padId: obs.padId,
      archetypeId: obs.archetypeId,
      penetrationClass: obs.penetrationClass,
      fStratum: obs.fStratum,
      status: 'ASSESSED',
      greyReason: null,
      tier: qRes.tier,
      labels: uniqueLabels([qRes.label]),
      guarantee: qRes.guarantee,
      ellHat,
      s: sEff,
      qUsed: qRes.q,
      loMl,
      hiMl,
      floorOnly: false,
      arms: Object.freeze(arms),
      bundleId: this.getBundleId(),
      bundleSha256: this.getBundleSha256(),
      shadowMassLog,
    });
  }

  /**
   * Compute raw session interval on a non-empty set of already-supported pads (no GREY pads).
   */
  private computeRawSupportedSession(
    supportedObs: readonly PadObs[],
    supportedIntervalsAtAlpha: readonly PadInterval[],
    options?: SessionAggregationOptions,
  ): {
    readonly interval: SessionInterval | null;
    readonly regime: SessionRegime;
    readonly isLowClusterFallback: boolean;
    readonly lbForLowCluster: number;
  } {
    const bundle = this.bundle!;
    const k = supportedIntervalsAtAlpha.length;
    const floorPads = supportedIntervalsAtAlpha.filter((p) => p.status === 'CENSORED_FLOOR');
    const assessedPads = supportedIntervalsAtAlpha.filter((p) => p.status === 'ASSESSED');

    let minClusterL = Infinity;
    let allArchetypesVcEligible = true;
    const archetypesSeen = new Set<string>();

    for (let i = 0; i < k; i++) {
      const p = supportedIntervalsAtAlpha[i];
      const stKey = makeStratumKey(p.archetypeId, p.penetrationClass, p.fStratum);
      const st = bundle.payload.strata[stKey];
      const arch = bundle.payload.archetypes[p.archetypeId];
      const effL = Math.min(st.clusterCount, arch ? arch.clusterCount : st.clusterCount);
      if (effL < minClusterL) minClusterL = effL;
      archetypesSeen.add(p.archetypeId);

      const tauVal = options?.useNaiveTauHatForHarnessOnly ? arch?.tauHat : arch?.tauUB;
      const cpOk =
        arch?.sessionCoverageCpLower95 === null ||
        arch?.sessionCoverageCpLower95 === undefined ||
        arch.sessionCoverageCpLower95 >= 0.8;

      if (
        !arch ||
        effL < 5 ||
        tauVal === null ||
        tauVal === undefined ||
        !Number.isFinite(tauVal) ||
        arch.qSigma === null ||
        !Number.isFinite(arch.qSigma) ||
        arch.qSigma <= 0 ||
        !cpOk
      ) {
        allArchetypesVcEligible = false;
      }
    }

    const anyParametric = supportedIntervalsAtAlpha.some((p) => p.tier === 'PARAMETRIC');
    const sumLoAtAlpha = supportedIntervalsAtAlpha.reduce((acc, p) => acc + (p.loMl ?? 0), 0);

    // 1. Any floor (saturated) pad => LB = sum lo over supported pads, UB = Infinity, label FLOOR
    if (floorPads.length > 0) {
      const labels: TierLabel[] = ['FLOOR'];
      if (anyParametric) labels.push('PARAMETRIC');
      return {
        interval: Object.freeze({
          lbMl: sumLoAtAlpha,
          ubMl: Number.POSITIVE_INFINITY,
          vHatMl: null,
          rhoSigma: null,
          qSigmaUsed: null,
          regime: 'FLOOR',
          guarantee: false,
          labels: uniqueLabels(labels),
        }),
        regime: 'FLOOR',
        isLowClusterFallback: false,
        lbForLowCluster: sumLoAtAlpha,
      };
    }

    // 2. VC regime: every supported archetype has L >= 5, tau_UB present, q_Sigma present, >= 2 supported pads
    if (!options?.forceBonferroniForHarness && k >= 2 && allArchetypesVcEligible) {
      let vHatSigma = 0;
      const vHats = new Array<number>(assessedPads.length);
      for (let i = 0; i < assessedPads.length; i++) {
        const vh = Math.exp(assessedPads[i].ellHat!);
        vHats[i] = vh;
        vHatSigma += vh;
      }

      // Per-archetype weight sums W_arch
      const wByArch = new Map<string, number>();
      let indTerm = 0;
      for (let i = 0; i < assessedPads.length; i++) {
        const w = vHats[i] / vHatSigma;
        const archId = assessedPads[i].archetypeId;
        wByArch.set(archId, (wByArch.get(archId) ?? 0) + w);
        const si = assessedPads[i].s!;
        indTerm += w * w * si * si;
      }

      // Cross-archetype tau terms add as amplitudes inside one square: (sum_arch tau_UB,arch * W_arch)^2
      let tauAmpSum = 0;
      let qSigmaMax = 0;
      for (const archId of archetypesSeen) {
        const arch = bundle.payload.archetypes[archId];
        const tauUse = options?.useNaiveTauHatForHarnessOnly ? arch.tauHat : arch.tauUB!;
        const wArch = wByArch.get(archId) ?? 0;
        tauAmpSum += tauUse * wArch;
        if (arch.qSigma! > qSigmaMax) {
          qSigmaMax = arch.qSigma!;
        }
      }

      const rhoSigma = Math.sqrt(tauAmpSum * tauAmpSum + indTerm);
      const lbMl = vHatSigma * Math.exp(-qSigmaMax * rhoSigma);
      const ubMl = vHatSigma * Math.exp(qSigmaMax * rhoSigma);

      const labels: TierLabel[] = ['VARIANCE_COMPONENTS'];
      if (anyParametric) labels.push('PARAMETRIC');

      return {
        interval: Object.freeze({
          lbMl,
          ubMl,
          vHatMl: vHatSigma,
          rhoSigma,
          qSigmaUsed: qSigmaMax,
          regime: 'VARIANCE_COMPONENTS',
          // Part VII §3: VC is empirically validated, NEVER conformal-guaranteed
          guarantee: false,
          labels: uniqueLabels(labels),
        }),
        regime: 'VARIANCE_COMPONENTS',
        isLowClusterFallback: false,
        lbForLowCluster: lbMl,
      };
    }

    // 3. Low-cluster rule (L = 3..5) when VC is not active (unless harness explicitly forces Bonferroni)
    if (!options?.forceBonferroniForHarness && minClusterL >= 3 && minClusterL <= 5) {
      return {
        interval: null,
        regime: 'LOW_CLUSTER_FALLBACK',
        isLowClusterFallback: true,
        lbForLowCluster: sumLoAtAlpha,
      };
    }

    // 4. Bonferroni regime: per-pad intervals at alpha' = alpha / K, summed endpoints
    const alphaBonf = this.alpha / k;
    let lbSum = 0;
    let ubSum = 0;
    let allEmpiricalAtBonf = true;
    let anyParametricAtBonf = false;

    for (let i = 0; i < supportedObs.length; i++) {
      const pBonf = this.estimatePad(supportedObs[i], alphaBonf);
      lbSum += pBonf.loMl ?? 0;
      ubSum += pBonf.hiMl ?? 0;
      if (!pBonf.guarantee) allEmpiricalAtBonf = false;
      if (pBonf.tier === 'PARAMETRIC') anyParametricAtBonf = true;
    }

    const labels: TierLabel[] = ['PADWISE_COVERAGE_ONLY'];
    if (anyParametricAtBonf) labels.push('PARAMETRIC');
    if (allEmpiricalAtBonf) labels.push('GUARANTEED');

    return {
      interval: Object.freeze({
        lbMl: lbSum,
        ubMl: ubSum,
        vHatMl: null,
        rhoSigma: null,
        qSigmaUsed: null,
        regime: 'BONFERRONI',
        guarantee: allEmpiricalAtBonf,
        labels: uniqueLabels(labels),
      }),
      regime: 'BONFERRONI',
      isLowClusterFallback: false,
      lbForLowCluster: lbSum,
    };
  }

  /**
   * Permutation-invariant monotone subset closure ensuring adding an assessed pad
   * never lowers LB or UB (see DECISIONS.md §5).
   * For standard multi-pad sessions and golden vectors, raw S dominates all proper subsets.
   */
  private applyMonotoneClosure(
    supportedObs: readonly PadObs[],
    supportedIntervals: readonly PadInterval[],
    raw: SessionInterval,
    options?: SessionAggregationOptions,
  ): SessionInterval {
    if (options?.disableMonotoneClosureForRawCheck || raw.regime === 'FLOOR') {
      return raw;
    }
    const k = supportedObs.length;
    if (k <= 1) return raw;

    let bestLb = raw.lbMl;
    let bestUb = raw.ubMl;

    if (k <= 10) {
      // Exact subset maximization (strictly permutation-invariant)
      const totalMasks = 1 << k;
      for (let mask = 1; mask < totalMasks - 1; mask++) {
        const subObs: PadObs[] = [];
        const subInts: PadInterval[] = [];
        for (let b = 0; b < k; b++) {
          if (mask & (1 << b)) {
            subObs.push(supportedObs[b]);
            subInts.push(supportedIntervals[b]);
          }
        }
        const subRes = this.computeRawSupportedSession(subObs, subInts, options);
        if (subRes.interval) {
          if (subRes.interval.lbMl > bestLb) bestLb = subRes.interval.lbMl;
          if (subRes.interval.ubMl > bestUb) bestUb = subRes.interval.ubMl;
        }
      }
    } else {
      // Check leave-one-out subsets for large K
      for (let drop = 0; drop < k; drop++) {
        const subObs = supportedObs.filter((_, i) => i !== drop);
        const subInts = supportedIntervals.filter((_, i) => i !== drop);
        const subRes = this.computeRawSupportedSession(subObs, subInts, options);
        if (subRes.interval) {
          if (subRes.interval.lbMl > bestLb) bestLb = subRes.interval.lbMl;
          if (subRes.interval.ubMl > bestUb) bestUb = subRes.interval.ubMl;
        }
      }
    }

    if (bestLb === raw.lbMl && bestUb === raw.ubMl) {
      return raw;
    }
    return Object.freeze({
      ...raw,
      lbMl: bestLb,
      ubMl: Math.max(bestLb, bestUb),
    });
  }

  /**
   * Aggregate a multi-pad session (Part VII §4).
   * Pure, deterministic, permutation-invariant, padId-idempotent.
   */
  aggregateSession(
    pads: readonly PadObs[],
    options?: SessionAggregationOptions,
  ): SessionEvaluation {
    const dedupedObs = dedupeAndSortPads(pads);
    const padIntervals = dedupedObs.map((obs) => this.estimatePad(obs, this.alpha));

    const supportedObs: PadObs[] = [];
    const supportedIntervals: PadInterval[] = [];
    let greyPadCount = 0;
    let floorPadCount = 0;
    let assessedPadCount = 0;
    let hasUnknownNonPadAbsorbent = false;

    for (let i = 0; i < dedupedObs.length; i++) {
      const pi = padIntervals[i];
      if (pi.status === 'GREY') {
        greyPadCount++;
        if (dedupedObs[i].isNonPadAbsorbent) {
          hasUnknownNonPadAbsorbent = true;
        }
      } else {
        supportedObs.push(dedupedObs[i]);
        supportedIntervals.push(pi);
        if (pi.status === 'CENSORED_FLOOR') {
          floorPadCount++;
        } else {
          assessedPadCount++;
        }
      }
    }

    const hasGrey = greyPadCount > 0;
    const supportedPadCount = supportedIntervals.length;

    if (supportedPadCount === 0 || !this.bundle) {
      const coverage: CoverageStatus = hasGrey ? 'INCOMPLETE' : 'COMPLETE';
      const labels: TierLabel[] = hasGrey ? ['GREY'] : [];
      return Object.freeze({
        sessionInterval: null,
        coverage,
        regime: 'NO_ASSESSED_PADS',
        labels: uniqueLabels(labels),
        guarantee: false,
        supportedPadCount: 0,
        assessedPadCount: 0,
        greyPadCount,
        floorPadCount: 0,
        hasUnknownNonPadAbsorbent,
        displayFiniteUbAllowed: false,
        padIntervals: Object.freeze(padIntervals),
        lowClusterDisplay: null,
        subsetLbMl: null,
        canRaiseCameraCandidateFromSubsetLb: false,
        bundleId: this.getBundleId(),
        bundleSha256: this.getBundleSha256(),
        cameraLive: this.cameraLive,
      });
    }

    const rawRes = this.computeRawSupportedSession(supportedObs, supportedIntervals, options);

    // Low-cluster L = 3..5 fallback (Part VII §4)
    if (rawRes.isLowClusterFallback) {
      const coverage: CoverageStatus = hasGrey ? 'INCOMPLETE' : 'INCOMPLETE_SESSION_CALIBRATION';
      const showLbOnlyLine = !hasGrey;
      const lbOnlyLine = showLbOnlyLine
        ? `approx. at least ~${Math.round(rawRes.lbForLowCluster)} mL assessed`
        : null;
      const lowClusterDisplay: LowClusterDisplay = Object.freeze({
        perPadRanges: Object.freeze(padIntervals),
        showLbOnlyLine,
        lbOnlyLine,
        unassessedPadCount: greyPadCount,
        ubLine: 'UB not claimed: weigh pads.',
      });

      const labels: TierLabel[] = ['INCOMPLETE_SESSION_CALIBRATION', 'PARAMETRIC'];
      if (hasGrey) labels.push('GREY');

      return Object.freeze({
        sessionInterval: null,
        coverage,
        regime: 'LOW_CLUSTER_FALLBACK',
        labels: uniqueLabels(labels),
        guarantee: false,
        supportedPadCount,
        assessedPadCount,
        greyPadCount,
        floorPadCount,
        hasUnknownNonPadAbsorbent,
        displayFiniteUbAllowed: false,
        padIntervals: Object.freeze(padIntervals),
        lowClusterDisplay,
        subsetLbMl: rawRes.lbForLowCluster,
        // Parametric intervals never feed camera_candidate (Part VII §3)
        canRaiseCameraCandidateFromSubsetLb: false,
        bundleId: this.getBundleId(),
        bundleSha256: this.getBundleSha256(),
        cameraLive: this.cameraLive,
      });
    }

    // Apply monotone closure strictly over supported pads (GREY pads never alter sums!)
    const closedInterval = this.applyMonotoneClosure(
      supportedObs,
      supportedIntervals,
      rawRes.interval!,
      options,
    );

    const coverage: CoverageStatus = hasGrey ? 'INCOMPLETE' : 'COMPLETE';
    // Guarantee is false whenever coverage is INCOMPLETE
    const sessionGuarantee = !hasGrey && closedInterval.guarantee;
    const finalInterval: SessionInterval =
      sessionGuarantee === closedInterval.guarantee
        ? closedInterval
        : Object.freeze({ ...closedInterval, guarantee: false });

    const allLabels: TierLabel[] = [...finalInterval.labels];
    if (hasGrey) allLabels.push('GREY');

    // Part VII §4: A finite UB is shown only when every pad is supported, non-saturated, and non-GREY
    const displayFiniteUbAllowed =
      coverage === 'COMPLETE' &&
      floorPadCount === 0 &&
      Number.isFinite(finalInterval.ubMl);

    // Part VII §3 & §4: Post-unlock subset LB may raise camera_candidate ONLY if:
    // - supported subset >= 1 pad
    // - no pad in the subset is PARAMETRIC (parametric intervals never feed camera_candidate)
    // - no UNKNOWN-pad-type event flagged as a non-pad absorbent (e.g. gauze roll)
    const anyParametricSupported = supportedIntervals.some((p) => p.tier === 'PARAMETRIC');
    const canRaiseCameraCandidateFromSubsetLb =
      this.cameraLive &&
      supportedPadCount >= 1 &&
      !anyParametricSupported &&
      !hasUnknownNonPadAbsorbent;

    return Object.freeze({
      sessionInterval: finalInterval,
      coverage,
      regime: finalInterval.regime,
      labels: uniqueLabels(allLabels),
      guarantee: sessionGuarantee,
      supportedPadCount,
      assessedPadCount,
      greyPadCount,
      floorPadCount,
      hasUnknownNonPadAbsorbent,
      displayFiniteUbAllowed,
      padIntervals: Object.freeze(padIntervals),
      lowClusterDisplay: null,
      subsetLbMl: finalInterval.lbMl,
      canRaiseCameraCandidateFromSubsetLb,
      bundleId: this.getBundleId(),
      bundleSha256: this.getBundleSha256(),
      cameraLive: this.cameraLive,
    });
  }
}
