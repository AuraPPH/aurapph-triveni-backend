/**
 * Hand-computable Golden Vector Self-Checks (Part VII §2, §8).
 * Reference outputs asserted to 1e-9 tolerance.
 */

import { generateEcdsaP256KeyPair, signCalibrationBundle } from '../bundle/crypto';
import { BundleLoader } from '../bundle/loader';
import type { CalibrationBundleContent, VerifiedCalibrationBundle } from '../bundle/types';
import { AmountEngine } from '../engine/amountEngine';
import { computeClusterQuantile } from '../engine/quantile';
import { studentTQuantile } from '../engine/stats';
import { makeStratumKey, type MassObs, type PadObs } from '../engine/types';
import { processResonanceTrace } from '../resonance/dsp';
import { computeMassBoundMode, computeMassFusedGls, validateMassUnlockEvidence } from '../resonance/shadow';
import { DEFAULT_RESONANCE_RIG_CONFIG, type AccelSample3D } from '../resonance/types';

export interface GoldenVectorResult {
  readonly id: string;
  readonly name: string;
  readonly passed: boolean;
  readonly maxAbsError: number;
  readonly tolerance: number;
  readonly details: string;
}

const TOL = 1e-9;

function absErr(actual: number, expected: number): number {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) {
    return actual === expected ? 0 : Infinity;
  }
  return Math.abs(actual - expected);
}

export async function createReferenceSignedBundle(options?: {
  readonly serial?: number;
  readonly minApp?: string;
}): Promise<{
  readonly loader: BundleLoader;
  readonly verified: VerifiedCalibrationBundle;
  readonly keyPair: Awaited<ReturnType<typeof generateEcdsaP256KeyPair>>;
  readonly content: CalibrationBundleContent;
}> {
  const keyPair = await generateEcdsaP256KeyPair('triveni-golden-p256-v1');

  const scoresL9 = [0.25, 0.50, 0.75, 0.95, 1.10, 1.25, 1.40, 1.55, 1.72];
  const scoresL5 = [0.30, 0.65, 1.00, 1.35, 1.60];
  const scoresL6 = [0.20, 0.50, 0.80, 1.05, 1.30, 1.55];
  const scoresL4 = [0.40, 0.80, 1.10, 1.45];
  const scoresL2 = [0.50, 1.10];

  const content: CalibrationBundleContent = {
    schema_version: 2,
    bundle_id: 'triveni-golden-ref-v2',
    bundle_serial: options?.serial ?? 2,
    min_app: options?.minApp ?? '1.0.0',
    validation_status: 'SYNTHETIC_PLUMBING',
    data_provenance: 'SYNTHETIC',
    alpha_nominal: 0.10,
    strata: {
      [makeStratumKey('arch_A', 'PARTIAL', 'HIGH')]: {
        archetypeId: 'arch_A',
        penetrationClass: 'PARTIAL',
        fStratum: 'HIGH',
        alphaG: 0.80,
        betaG: 0.90,
        deltaF: 0.0,
        sTab: 0.20,
        sParam: 0.05,
        floorMl: 140.0,
        clusterCount: 9,
        padCount: 90,
        clusterScores: scoresL9,
        rhoAM: 0.50,
        fuseOk: true,
      },
      [makeStratumKey('arch_B', 'PARTIAL', 'MID')]: {
        archetypeId: 'arch_B',
        penetrationClass: 'PARTIAL',
        fStratum: 'MID',
        alphaG: 0.95,
        betaG: 0.85,
        deltaF: -0.20,
        sTab: 0.24,
        sParam: 0.06,
        floorMl: 112.0,
        clusterCount: 5,
        padCount: 45,
        clusterScores: scoresL5,
        rhoAM: null,
        fuseOk: false,
      },
      [makeStratumKey('arch_BONF', 'SHALLOW', 'HIGH')]: {
        archetypeId: 'arch_BONF',
        penetrationClass: 'SHALLOW',
        fStratum: 'HIGH',
        alphaG: 0.50,
        betaG: 0.95,
        deltaF: 0.0,
        sTab: 0.22,
        sParam: 0.04,
        floorMl: 130.0,
        clusterCount: 6,
        padCount: 60,
        clusterScores: scoresL6,
        rhoAM: 0.50,
        fuseOk: false,
      },
      [makeStratumKey('arch_LOW4', 'PARTIAL', 'HIGH')]: {
        archetypeId: 'arch_LOW4',
        penetrationClass: 'PARTIAL',
        fStratum: 'HIGH',
        alphaG: 0.75,
        betaG: 0.90,
        deltaF: 0.0,
        sTab: 0.21,
        sParam: 0.05,
        floorMl: 125.0,
        clusterCount: 4,
        padCount: 32,
        clusterScores: scoresL4,
        rhoAM: 0.50,
        fuseOk: false,
      },
      [makeStratumKey('arch_UNSUP2', 'PARTIAL', 'HIGH')]: {
        archetypeId: 'arch_UNSUP2',
        penetrationClass: 'PARTIAL',
        fStratum: 'HIGH',
        alphaG: 0.75,
        betaG: 0.90,
        deltaF: 0.0,
        sTab: 0.21,
        sParam: 0.05,
        floorMl: 125.0,
        clusterCount: 2,
        padCount: 20,
        clusterScores: scoresL2,
        rhoAM: 0.50,
        fuseOk: false,
      },
    },
    archetypes: {
      arch_A: {
        archetypeId: 'arch_A',
        clusterCount: 9,
        tauHat: 0.08,
        tauUB: 0.14,
        tauUBMethod: 'CHI_SQUARE_95',
        qSigma: 1.70,
        sessionCount: 40,
        sessionEmpiricalCoverage: 0.925,
        sessionCoverageCpLower95: 0.82,
      },
      arch_B: {
        archetypeId: 'arch_B',
        clusterCount: 5,
        tauHat: 0.10,
        tauUB: 0.22,
        tauUBMethod: 'CHI_SQUARE_95',
        qSigma: 1.85,
        sessionCount: 30,
        sessionEmpiricalCoverage: 0.90,
        sessionCoverageCpLower95: 0.80,
      },
      arch_BONF: {
        archetypeId: 'arch_BONF',
        clusterCount: 6,
        tauHat: 0.11,
        tauUB: null,
        tauUBMethod: 'CHI_SQUARE_95',
        qSigma: null,
        sessionCount: 0,
        sessionEmpiricalCoverage: null,
        sessionCoverageCpLower95: null,
      },
      arch_LOW4: {
        archetypeId: 'arch_LOW4',
        clusterCount: 4,
        tauHat: 0.12,
        tauUB: null,
        tauUBMethod: 'CHI_SQUARE_95',
        qSigma: null,
        sessionCount: 0,
        sessionEmpiricalCoverage: null,
        sessionCoverageCpLower95: null,
      },
      arch_UNSUP2: {
        archetypeId: 'arch_UNSUP2',
        clusterCount: 2,
        tauHat: 0.12,
        tauUB: null,
        tauUBMethod: 'CHI_SQUARE_95',
        qSigma: null,
        sessionCount: 0,
        sessionEmpiricalCoverage: null,
        sessionCoverageCpLower95: null,
      },
    },
    cluster_inventory: [
      {
        clusterKey: 'LOT1::Redmi_9A',
        lotId: 'LOT1',
        phoneModel: 'Redmi_9A',
        day: '2026-12-01',
        padCount: 30,
        sessionCount: 10,
      },
    ],
    resonance_config: DEFAULT_RESONANCE_RIG_CONFIG,
  };

  const signed = await signCalibrationBundle(content, keyPair.keyId, keyPair.privateKeyJwk);
  const loader = new BundleLoader({
    currentAppVersion: '1.0.0',
    trustedKeys: [{ keyId: keyPair.keyId, publicKeyJwk: keyPair.publicKeyJwk }],
  });
  const res = await loader.verifyAndLoad(signed);
  if (!res.ok) {
    throw new Error(`Reference golden bundle failed to load at ${res.failedStage}: ${res.reason}`);
  }
  return { loader, verified: res.bundle, keyPair, content };
}

export async function runGoldenVectors(): Promise<readonly GoldenVectorResult[]> {
  const results: GoldenVectorResult[] = [];
  const { loader, verified, keyPair, content } = await createReferenceSignedBundle();
  const engine = new AmountEngine(verified, { cameraLive: false });

  // GV1: Single pad GUARANTEED (L = 9, empirical 9th order statistic)
  {
    const obs: PadObs = {
      padId: 'GV1',
      archetypeId: 'arch_A',
      penetrationClass: 'PARTIAL',
      fStratum: 'HIGH',
      areaCm2: 50.0,
      sigmaLogArea: 0.05,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const out = engine.estimatePad(obs);
    const expMu = 0.80 + 0.90 * Math.log(50.0) + 0.0;
    const expS = Math.sqrt(0.20 ** 2 + (0.90 * 0.05) ** 2 + 0.05 ** 2);
    const expQ = 1.72; // ceil(0.9 * 10) = 9 <= 9 -> 9th element
    const expLo = Math.exp(expMu - expQ * expS);
    const expHi = Math.exp(expMu + expQ * expS);
    const err = Math.max(
      absErr(out.ellHat ?? NaN, expMu),
      absErr(out.s ?? NaN, expS),
      absErr(out.qUsed ?? NaN, expQ),
      absErr(out.loMl ?? NaN, expLo),
      absErr(out.hiMl ?? NaN, expHi),
    );
    const flagsOk = out.status === 'ASSESSED' && out.tier === 'GUARANTEED' && out.guarantee === true;
    results.push({
      id: 'GV1',
      name: 'Single-pad GUARANTEED (L=9 empirical conformal)',
      passed: flagsOk && err <= TOL,
      maxAbsError: err,
      tolerance: TOL,
      details: `lo=${out.loMl?.toFixed(4)} hi=${out.hiMl?.toFixed(4)} q=${out.qUsed} guarantee=${out.guarantee}`,
    });
  }

  // GV2: Single pad PARAMETRIC (L = 5, Student-t predictive multiplier)
  {
    const obs: PadObs = {
      padId: 'GV2',
      archetypeId: 'arch_B',
      penetrationClass: 'PARTIAL',
      fStratum: 'MID',
      areaCm2: 60.0,
      sigmaLogArea: 0.04,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const out = engine.estimatePad(obs);
    const expMu = 0.95 + 0.85 * Math.log(60.0) - 0.20;
    const expS = Math.sqrt(0.24 ** 2 + (0.85 * 0.04) ** 2 + 0.06 ** 2);
    const scoresL5 = [0.30, 0.65, 1.00, 1.35, 1.60];
    const tCrit = studentTQuantile(0.95, 4);
    const m = tCrit * Math.sqrt(1 + 1 / 5);
    const rms = Math.sqrt(scoresL5.reduce((a, z) => a + z * z, 0) / 4);
    const expQ = m * Math.max(1.0, rms);
    const expLo = Math.exp(expMu - expQ * expS);
    const expHi = Math.exp(expMu + expQ * expS);
    const err = Math.max(
      absErr(out.ellHat ?? NaN, expMu),
      absErr(out.s ?? NaN, expS),
      absErr(out.qUsed ?? NaN, expQ),
      absErr(out.loMl ?? NaN, expLo),
      absErr(out.hiMl ?? NaN, expHi),
    );
    const flagsOk =
      out.status === 'ASSESSED' &&
      out.tier === 'PARAMETRIC' &&
      out.guarantee === false &&
      out.labels.includes('PARAMETRIC');
    results.push({
      id: 'GV2',
      name: 'Single-pad PARAMETRIC (L=5 Student-t predictive)',
      passed: flagsOk && err <= TOL,
      maxAbsError: err,
      tolerance: TOL,
      details: `q=${out.qUsed?.toFixed(6)} lo=${out.loMl?.toFixed(4)} hi=${out.hiMl?.toFixed(4)} guarantee=${out.guarantee}`,
    });
  }

  // GV3: Single pad UNSUPPORTED (L = 2) -> GREY + UNSUPPORTED_STRATUM
  {
    const obs: PadObs = {
      padId: 'GV3',
      archetypeId: 'arch_UNSUP2',
      penetrationClass: 'PARTIAL',
      fStratum: 'HIGH',
      areaCm2: 45.0,
      sigmaLogArea: 0.04,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const out = engine.estimatePad(obs);
    const passed =
      out.status === 'GREY' &&
      out.greyReason === 'UNSUPPORTED_STRATUM' &&
      out.loMl === null &&
      out.hiMl === null &&
      out.guarantee === false &&
      out.labels.includes('UNSUPPORTED_STRATUM');
    results.push({
      id: 'GV3',
      name: 'L < 3 stratum rejected as GREY / UNSUPPORTED_STRATUM',
      passed,
      maxAbsError: passed ? 0 : Infinity,
      tolerance: 0,
      details: `status=${out.status} reason=${out.greyReason} labels=[${out.labels.join(',')}]`,
    });
  }

  // GV4: Saturated & AMBIGUOUS pads -> [floorMl, Infinity), no runtime f-multiplier
  {
    const obsAmbig: PadObs = {
      padId: 'GV4',
      archetypeId: 'arch_B',
      penetrationClass: 'PARTIAL',
      fStratum: 'MID',
      areaCm2: 120.0,
      sigmaLogArea: 0.05,
      nurseSaturated: false,
      opticsSaturated: 'AMBIGUOUS',
    };
    const out = engine.estimatePad(obsAmbig);
    const err = absErr(out.loMl ?? NaN, 112.0);
    const passed =
      out.status === 'CENSORED_FLOOR' &&
      out.floorOnly === true &&
      err <= TOL &&
      out.hiMl === Number.POSITIVE_INFINITY &&
      out.labels.includes('FLOOR') &&
      out.guarantee === false;
    results.push({
      id: 'GV4',
      name: 'Ambiguous optics saturation => CENSORED [floor, +Inf) with no runtime f-multiplier',
      passed,
      maxAbsError: err,
      tolerance: TOL,
      details: `lo=${out.loMl} hi=${out.hiMl} floorOnly=${out.floorOnly} labels=[${out.labels.join(',')}]`,
    });
  }

  // GV5: Mixed-archetype VC session aggregation with cross-archetype amplitude sum
  {
    const p1: PadObs = {
      padId: 'P1',
      archetypeId: 'arch_A',
      penetrationClass: 'PARTIAL',
      fStratum: 'HIGH',
      areaCm2: 50.0,
      sigmaLogArea: 0.05,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const p2: PadObs = {
      padId: 'P2',
      archetypeId: 'arch_B',
      penetrationClass: 'PARTIAL',
      fStratum: 'MID',
      areaCm2: 60.0,
      sigmaLogArea: 0.04,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const sess = engine.aggregateSession([p1, p2], { disableMonotoneClosureForRawCheck: true });

    const mu1 = 0.80 + 0.90 * Math.log(50.0);
    const s1 = Math.sqrt(0.20 ** 2 + (0.90 * 0.05) ** 2 + 0.05 ** 2);
    const v1 = Math.exp(mu1);

    const mu2 = 0.95 + 0.85 * Math.log(60.0) - 0.20;
    const s2 = Math.sqrt(0.24 ** 2 + (0.85 * 0.04) ** 2 + 0.06 ** 2);
    const v2 = Math.exp(mu2);

    const vSum = v1 + v2;
    const w1 = v1 / vSum;
    const w2 = v2 / vSum;
    // Cross-archetype amplitude sum: (tau_A * w1 + tau_B * w2)^2 + w1^2 s1^2 + w2^2 s2^2
    const expRho = Math.sqrt((0.14 * w1 + 0.22 * w2) ** 2 + w1 * w1 * s1 * s1 + w2 * w2 * s2 * s2);
    const expQSigma = Math.max(1.70, 1.85);
    const expLb = vSum * Math.exp(-expQSigma * expRho);
    const expUb = vSum * Math.exp(expQSigma * expRho);

    const iv = sess.sessionInterval;
    const err = iv
      ? Math.max(
          absErr(iv.vHatMl ?? NaN, vSum),
          absErr(iv.rhoSigma ?? NaN, expRho),
          absErr(iv.lbMl, expLb),
          absErr(iv.ubMl, expUb),
        )
      : Infinity;
    const flagsOk =
      iv !== null &&
      iv.regime === 'VARIANCE_COMPONENTS' &&
      iv.guarantee === false &&
      sess.guarantee === false &&
      sess.coverage === 'COMPLETE';
    results.push({
      id: 'GV5',
      name: 'Mixed-archetype VC regime with cross-archetype tau amplitude sum',
      passed: flagsOk && err <= TOL,
      maxAbsError: err,
      tolerance: TOL,
      details: `Vhat=${iv?.vHatMl?.toFixed(3)} rho=${iv?.rhoSigma?.toFixed(6)} [${iv?.lbMl.toFixed(3)}, ${iv?.ubMl.toFixed(3)}] guarantee=${iv?.guarantee}`,
    });
  }

  // GV6: Session Bonferroni regime (L=6 without qSigma, K=2, alpha'=0.05)
  {
    const p1: PadObs = {
      padId: 'B1',
      archetypeId: 'arch_BONF',
      penetrationClass: 'SHALLOW',
      fStratum: 'HIGH',
      areaCm2: 40.0,
      sigmaLogArea: 0.05,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const p2: PadObs = {
      padId: 'B2',
      archetypeId: 'arch_BONF',
      penetrationClass: 'SHALLOW',
      fStratum: 'HIGH',
      areaCm2: 55.0,
      sigmaLogArea: 0.05,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const sess = engine.aggregateSession([p1, p2], { disableMonotoneClosureForRawCheck: true });
    const qBonf = computeClusterQuantile(0.05, 6, [0.20, 0.50, 0.80, 1.05, 1.30, 1.55]).q!;
    const s = Math.sqrt(0.22 ** 2 + (0.95 * 0.05) ** 2 + 0.04 ** 2);
    const mu1 = 0.50 + 0.95 * Math.log(40.0);
    const mu2 = 0.50 + 0.95 * Math.log(55.0);
    const expLb = Math.exp(mu1 - qBonf * s) + Math.exp(mu2 - qBonf * s);
    const expUb = Math.exp(mu1 + qBonf * s) + Math.exp(mu2 + qBonf * s);
    const iv = sess.sessionInterval;
    const err = iv ? Math.max(absErr(iv.lbMl, expLb), absErr(iv.ubMl, expUb)) : Infinity;
    const passed =
      iv !== null &&
      iv.regime === 'BONFERRONI' &&
      iv.labels.includes('PADWISE_COVERAGE_ONLY') &&
      iv.guarantee === false &&
      err <= TOL;
    results.push({
      id: 'GV6',
      name: 'Session Bonferroni regime (L=6, K=2, PADWISE_COVERAGE_ONLY)',
      passed,
      maxAbsError: err,
      tolerance: TOL,
      details: `q(0.05)=${qBonf.toFixed(5)} [${iv?.lbMl.toFixed(3)}, ${iv?.ubMl.toFixed(3)}] labels=[${iv?.labels.join(',')}]`,
    });
  }

  // GV7: Low-cluster L=4 fallback rule (sessionInterval = null, INCOMPLETE_SESSION_CALIBRATION)
  {
    const p1: PadObs = {
      padId: 'LC1',
      archetypeId: 'arch_LOW4',
      penetrationClass: 'PARTIAL',
      fStratum: 'HIGH',
      areaCm2: 45.0,
      sigmaLogArea: 0.04,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const p2: PadObs = {
      padId: 'LC2',
      archetypeId: 'arch_LOW4',
      penetrationClass: 'PARTIAL',
      fStratum: 'HIGH',
      areaCm2: 55.0,
      sigmaLogArea: 0.04,
      nurseSaturated: false,
      opticsSaturated: false,
    };
    const sess = engine.aggregateSession([p1, p2]);
    const passed =
      sess.sessionInterval === null &&
      sess.coverage === 'INCOMPLETE_SESSION_CALIBRATION' &&
      sess.lowClusterDisplay !== null &&
      sess.lowClusterDisplay.showLbOnlyLine === true &&
      sess.lowClusterDisplay.lbOnlyLine !== null &&
      sess.lowClusterDisplay.lbOnlyLine.startsWith('approx. at least ~') &&
      sess.lowClusterDisplay.ubLine === 'UB not claimed: weigh pads.';
    results.push({
      id: 'GV7',
      name: 'Low-cluster L=3..5 display rule (sessionInterval=null + LB-only display)',
      passed,
      maxAbsError: passed ? 0 : Infinity,
      tolerance: 0,
      details: `coverage=${sess.coverage} lbLine="${sess.lowClusterDisplay?.lbOnlyLine}" ubLine="${sess.lowClusterDisplay?.ubLine}"`,
    });
  }

  // GV8: GLS fused mode (rho_AM = 0.5) + bound mode + shadow-only lock enforcement
  {
    const muA = Math.log(100);
    const sA = 0.25;
    const massObs: MassObs = {
      ellM: Math.log(110),
      sM: 0.20,
      deltaMassGrams: 115.5,
      sigmaDeltaMassGrams: 23.1,
      frequencyHz: 6.2,
      sigmaFrequencyHz: 0.02,
      emptyRigCheckPassed: true,
    };
    const q = 1.645;
    const fused = computeMassFusedGls({
      muA,
      sA,
      massObs,
      qFused: q,
      rhoAM: 0.5,
      fuseOk: true,
    });
    const cov = 0.5 * sA * 0.20;
    const wA = (0.20 ** 2 - cov) / (sA ** 2 + 0.20 ** 2 - 2 * cov);
    const wM = 1 - wA;
    const expEll = wA * muA + wM * massObs.ellM;
    const expS = Math.sqrt(wA * wA * sA * sA + wM * wM * 0.04 + 2 * wA * wM * cov);
    const err = Math.max(
      absErr(fused.ellHat ?? NaN, expEll),
      absErr(fused.s ?? NaN, expS),
    );
    const bound = computeMassBoundMode({
      muA,
      sA,
      qArea: q,
      loAreaMl: Math.exp(muA - q * sA),
      hiAreaMl: Math.exp(muA + q * sA),
      massObs,
    });
    const expBoundHi = Math.min(Math.exp(muA + q * sA), Math.exp(massObs.ellM + q * massObs.sM));
    const errBound = absErr(bound.hiMl ?? NaN, expBoundHi);

    // Unlock must refuse without valid evidence (e.g., 59 pads fails 60-pad gate)
    const refusedUnlock = validateMassUnlockEvidence({
      unlocked: true,
      requestedMode: 'BOUND',
      unlockEvidence: {
        boundModeBenchPads: 59,
        boundModeUbViolations: 0,
        heldOutClusterCount: 5,
        heldOutClusterCoverage: 0.92,
        heldOutClusterValidated: true,
        clinicianSignOffId: 'DR_TEST',
      },
    });
    const maxE = Math.max(err, errBound);
    const passed =
      maxE <= TOL &&
      (fused.s ?? Infinity) <= Math.min(sA, massObs.sM) + 1e-12 &&
      refusedUnlock.boundUnlocked === false;
    results.push({
      id: 'GV8',
      name: 'GLS fused (rho_AM=0.5), bound UB cap, and 60-pad unlock refusal',
      passed,
      maxAbsError: maxE,
      tolerance: TOL,
      details: `s_fused=${fused.s?.toFixed(6)} <= min(0.25,0.20); 59-pad unlock refused=${!refusedUnlock.boundUnlocked}`,
    });
  }

  // GV9: Resonance Mass DSP non-uniform trace + mass map 1/f^2 = a + b*m + sigma_dry^2
  {
    const cfg = DEFAULT_RESONANCE_RIG_CONFIG;
    const trueDeltaMass = 85.0;
    const dryRec = cfg.dryMassTable['maternity_cotton_v1|LOT_A'];
    const trueTotalMass = dryRec.dryMassGrams + trueDeltaMass;
    const trueFreq = 1 / Math.sqrt(cfg.massMapA + cfg.massMapB * trueTotalMass);
    const trueZeta = 0.015;
    const samples: AccelSample3D[] = [];
    // Non-uniform timestamps (~200 Hz with deterministic 3% jitter, 3.0 s total => 2.5 s post-transient)
    let tSec = 0;
    for (let i = 0; i < 620; i++) {
      const dt = 0.005 * (1 + 0.03 * Math.sin(i * 1.7));
      tSec += dt;
      const sig = 4.0 * Math.exp(-trueZeta * 2 * Math.PI * trueFreq * tSec) * Math.cos(2 * Math.PI * trueFreq * tSec + 0.4);
      // Dominant axis tilted along [0.2, 0.3, sqrt(1-0.13)] to test 3D PCA
      const vx = 0.2;
      const vy = 0.3;
      const vz = Math.sqrt(1 - vx * vx - vy * vy);
      samples.push({
        timestampNs: Math.round(tSec * 1e9),
        ax: vx * sig,
        ay: vy * sig,
        az: 9.81 + vz * sig,
      });
    }
    const dsp = processResonanceTrace({
      samples,
      archetypeId: 'maternity_cotton_v1',
      lotId: 'LOT_A',
      preRunEmptyRigFreqHz: cfg.emptyRigFreqHz * 1.001, // within 0.5%
      config: cfg,
    });
    const mObs = dsp.massObs;
    const expSigmaDm =
      mObs !== null
        ? Math.sqrt(
            (2 * mObs.sigmaFrequencyHz / (cfg.massMapB * mObs.frequencyHz ** 3)) ** 2 +
              dryRec.sigmaDryGrams ** 2,
          )
        : NaN;
    const freqErr = mObs ? Math.abs(mObs.frequencyHz - trueFreq) : Infinity;
    const massErr = mObs ? Math.abs(mObs.deltaMassGrams - trueDeltaMass) : Infinity;
    const sigmaFormulaErr = mObs ? absErr(mObs.sigmaDeltaMassGrams, expSigmaDm) : Infinity;
    const passed = mObs !== null && freqErr < 1e-4 && massErr < 1e-2 && sigmaFormulaErr <= TOL;
    results.push({
      id: 'GV9',
      name: 'Resonance Mass DSP (non-uniform PCA + LM + dry-pad variance formula)',
      passed,
      maxAbsError: sigmaFormulaErr,
      tolerance: TOL,
      details: `f=${mObs?.frequencyHz.toFixed(5)}Hz (true ${trueFreq.toFixed(5)}), dm=${mObs?.deltaMassGrams.toFixed(3)}g (true ${trueDeltaMass}g), s_dm=${mObs?.sigmaDeltaMassGrams.toFixed(4)}g`,
    });
  }

  // GV10: Bundle ECDSA P-256 tamper rejection, min_app rejection, and rollback guard
  {
    const signedValid = await signCalibrationBundle(content, keyPair.keyId, keyPair.privateKeyJwk);
    // Tamper bundle_id after signing -> must fail at SIGNATURE
    const tampered = {
      ...signedValid,
      payload: { ...signedValid.payload, bundle_id: 'tampered-id' },
    };
    const tamperRes = await loader.verifyAndLoad(tampered);

    // Rollback: valid signed bundle with lower serial (1 < 2) -> must fail at ROLLBACK_GUARD
    const rollbackSigned = await signCalibrationBundle(
      { ...content, bundle_serial: 1 },
      keyPair.keyId,
      keyPair.privateKeyJwk,
    );
    const rollbackRes = await loader.verifyAndLoad(rollbackSigned);

    // min_app too high -> must fail at MIN_APP
    const highMinAppSigned = await signCalibrationBundle(
      { ...content, bundle_serial: 3, min_app: '2.0.0' },
      keyPair.keyId,
      keyPair.privateKeyJwk,
    );
    const minAppRes = await loader.verifyAndLoad(highMinAppSigned);

    // Null bundle engine -> every pad GREY
    const failedEngine = new AmountEngine(null);
    const greyPad = failedEngine.estimatePad({
      padId: 'FAIL_PAD',
      archetypeId: 'arch_A',
      penetrationClass: 'PARTIAL',
      fStratum: 'HIGH',
      areaCm2: 50,
      sigmaLogArea: 0.05,
      nurseSaturated: false,
      opticsSaturated: false,
    });

    const passed =
      !tamperRes.ok &&
      tamperRes.failedStage === 'SIGNATURE' &&
      !rollbackRes.ok &&
      rollbackRes.failedStage === 'ROLLBACK_GUARD' &&
      !minAppRes.ok &&
      minAppRes.failedStage === 'MIN_APP' &&
      greyPad.status === 'GREY' &&
      greyPad.greyReason === 'BUNDLE_VERIFICATION_FAILED';

    results.push({
      id: 'GV10',
      name: 'Bundle ECDSA P-256 tamper, rollback guard (serial 2->1), min_app, & fail-closed GREY',
      passed,
      maxAbsError: passed ? 0 : Infinity,
      tolerance: 0,
      details: `tamper=${!tamperRes.ok ? tamperRes.failedStage : 'PASS'} rollback=${!rollbackRes.ok ? rollbackRes.failedStage : 'PASS'} minApp=${!minAppRes.ok ? minAppRes.failedStage : 'PASS'}`,
    });
  }

  return results;
}
