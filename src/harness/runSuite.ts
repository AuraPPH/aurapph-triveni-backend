/**
 * Unified TRIVENI Test Suite Runner (pure TypeScript, browser + Node compatible).
 * Executes:
 *  1. Golden Vectors (to 1e-9)
 *  2. Randomized Property Tests (12 invariants)
 *  3. Calibration Pipeline Round-Trip (SYNTHETIC bench -> REML + LOCO -> ECDSA P-256 -> BundleLoader -> AmountEngine)
 *  4. Monte Carlo Scenarios S1–S8 (>= 2,000 sessions/scenario)
 */

import { generateEcdsaP256KeyPair } from '../bundle/crypto';
import { BundleLoader } from '../bundle/loader';
import type { VerifiedCalibrationBundle } from '../bundle/types';
import { fitCalibrationBundle } from '../calibration/pipeline';
import { generateSyntheticBenchDataset } from '../calibration/syntheticBench';
import type { CalibrationPipelineResult } from '../calibration/types';
import { AmountEngine } from '../engine/amountEngine';
import { DEFAULT_RESONANCE_RIG_CONFIG } from '../resonance/types';
import { runGoldenVectors, type GoldenVectorResult } from './goldenVectors';
import { runPropertyTests, type PropertyTestResult } from './propertyTests';
import { runAllScenarios, type ScenarioResult } from './scenarios';

export interface PipelineRoundTripResult {
  readonly passed: boolean;
  readonly bundleId: string;
  readonly bundleSerial: number;
  readonly contentSha256: string;
  readonly promotedStrataCount: number;
  readonly rejectedStrataCount: number;
  readonly verificationStageFailure: string | null;
  readonly pipelineResult: CalibrationPipelineResult;
  readonly verifiedBundle: VerifiedCalibrationBundle | null;
  readonly samplePadSummary: string;
  readonly sampleSessionSummary: string;
}

export async function runCalibrationRoundTrip(): Promise<PipelineRoundTripResult> {
  const keyPair = await generateEcdsaP256KeyPair('triveni-pipeline-p256-v1');
  const synthetic = generateSyntheticBenchDataset({
    seed: 20261123,
    lots: ['LOT_A', 'LOT_B', 'LOT_C'],
    phoneModels: ['Redmi_9A', 'Realme_C11', 'Samsung_M01'],
    padsPerClusterStratum: 4,
    sessionsPerCluster: 5,
  });

  const pipelineResult = await fitCalibrationBundle({
    bundleId: 'triveni-synthetic-bench-v2',
    bundleSerial: 1,
    minApp: '1.0.0',
    validationStatus: 'SYNTHETIC_PLUMBING',
    dataProvenance: 'SYNTHETIC',
    alphaNominal: 0.10,
    padRecords: synthetic.padRecords,
    sessionRecords: synthetic.sessionRecords,
    signingKeyId: keyPair.keyId,
    signingPrivateKeyJwk: keyPair.privateKeyJwk,
    resonanceConfig: DEFAULT_RESONANCE_RIG_CONFIG,
  });

  const loader = new BundleLoader({
    currentAppVersion: '1.0.0',
    trustedKeys: [{ keyId: keyPair.keyId, publicKeyJwk: keyPair.publicKeyJwk }],
  });
  const loadRes = await loader.verifyAndLoad(pipelineResult.signedBundle);

  if (!loadRes.ok) {
    return {
      passed: false,
      bundleId: pipelineResult.signedBundle.payload.bundle_id,
      bundleSerial: pipelineResult.signedBundle.payload.bundle_serial,
      contentSha256: pipelineResult.signedBundle.payload.content_sha256,
      promotedStrataCount: pipelineResult.promotedStrataCount,
      rejectedStrataCount: pipelineResult.rejectedStrata.length,
      verificationStageFailure: `${loadRes.failedStage}: ${loadRes.reason}`,
      pipelineResult,
      verifiedBundle: null,
      samplePadSummary: 'GREY (bundle failed verification)',
      sampleSessionSummary: 'NO_ASSESSED_PADS',
    };
  }

  const engine = new AmountEngine(loadRes.bundle, { cameraLive: false });
  const samplePad = engine.estimatePad({
    padId: 'RT_PAD_1',
    archetypeId: 'maternity_cotton_v1',
    penetrationClass: 'PARTIAL',
    fStratum: 'HIGH',
    areaCm2: 55,
    sigmaLogArea: 0.045,
    nurseSaturated: false,
    opticsSaturated: false,
  });
  const sampleSession = engine.aggregateSession([
    {
      padId: 'RT_PAD_1',
      archetypeId: 'maternity_cotton_v1',
      penetrationClass: 'PARTIAL',
      fStratum: 'HIGH',
      areaCm2: 55,
      sigmaLogArea: 0.045,
      nurseSaturated: false,
      opticsSaturated: false,
    },
    {
      padId: 'RT_PAD_2',
      archetypeId: 'maternity_cotton_v1',
      penetrationClass: 'THROUGH',
      fStratum: 'MID',
      areaCm2: 65,
      sigmaLogArea: 0.05,
      nurseSaturated: false,
      opticsSaturated: false,
    },
  ]);

  const passed =
    pipelineResult.promotedStrataCount === 9 &&
    samplePad.status === 'ASSESSED' &&
    samplePad.tier === 'GUARANTEED' &&
    samplePad.guarantee === true &&
    sampleSession.sessionInterval !== null &&
    sampleSession.regime === 'VARIANCE_COMPONENTS' &&
    sampleSession.guarantee === false;

  return {
    passed,
    bundleId: loadRes.bundle.payload.bundle_id,
    bundleSerial: loadRes.bundle.payload.bundle_serial,
    contentSha256: loadRes.bundle.contentSha256,
    promotedStrataCount: pipelineResult.promotedStrataCount,
    rejectedStrataCount: pipelineResult.rejectedStrata.length,
    verificationStageFailure: null,
    pipelineResult,
    verifiedBundle: loadRes.bundle,
    samplePadSummary: `[${samplePad.loMl?.toFixed(1)}, ${samplePad.hiMl?.toFixed(1)}] mL | labels=${samplePad.labels.join(',')} | guarantee=${samplePad.guarantee}`,
    sampleSessionSummary: sampleSession.sessionInterval
      ? `[${sampleSession.sessionInterval.lbMl.toFixed(1)}, ${sampleSession.sessionInterval.ubMl.toFixed(1)}] mL | regime=${sampleSession.regime} | labels=${sampleSession.labels.join(',')} | guarantee=${sampleSession.guarantee}`
      : `null | coverage=${sampleSession.coverage}`,
  };
}

export interface FullSuiteReport {
  readonly timestampIso: string;
  readonly durationMs: number;
  readonly sessionsPerScenario: number;
  readonly goldenVectors: readonly GoldenVectorResult[];
  readonly propertyTests: readonly PropertyTestResult[];
  readonly calibrationRoundTrip: PipelineRoundTripResult;
  readonly scenarios: readonly ScenarioResult[];
  readonly allPassed: boolean;
}

export async function runFullSuite(options?: {
  readonly sessionsPerScenario?: number;
  readonly propertyTrials?: number;
  readonly onProgress?: (step: string) => void;
}): Promise<FullSuiteReport> {
  const t0 = performance.now();
  const sessionsPerScenario = Math.max(2000, options?.sessionsPerScenario ?? 2000);

  options?.onProgress?.('Running Golden Vectors (1e-9)...');
  const goldenVectors = await runGoldenVectors();

  options?.onProgress?.('Running 12 Randomized Property Tests...');
  const propertyTests = await runPropertyTests(options?.propertyTrials ?? 200);

  options?.onProgress?.('Running SYNTHETIC Calibration Pipeline -> ECDSA P-256 -> BundleLoader...');
  const calibrationRoundTrip = await runCalibrationRoundTrip();

  const scenarios = await runAllScenarios({
    sessionsPerScenario,
    onProgress: (id, idx, total) => {
      options?.onProgress?.(`Completed scenario ${id} (${idx}/${total})...`);
    },
  });

  const allPassed =
    goldenVectors.every((g) => g.passed) &&
    propertyTests.every((p) => p.passed) &&
    calibrationRoundTrip.passed &&
    scenarios.every((s) => s.passed);

  return {
    timestampIso: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    sessionsPerScenario,
    goldenVectors,
    propertyTests,
    calibrationRoundTrip,
    scenarios,
    allPassed,
  };
}
