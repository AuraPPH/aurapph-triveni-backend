/**
 * Bench record & session schemas for the Offline Calibration Pipeline (Part VII §6).
 * All sample/demo datasets MUST be labelled dataProvenance: 'SYNTHETIC'.
 */

import type {
  BundleValidationStatus,
  DataProvenance,
  SignedCalibrationBundle,
} from '../bundle/types';
import type { BloodFractionStratum, PenetrationClass } from '../engine/types';
import type { ResonanceRigConfig } from '../resonance/types';

export interface BenchPadRecord {
  readonly recordId: string;
  readonly padId: string;
  readonly sessionId: string | null;
  readonly archetypeId: string;
  readonly lotId: string;
  readonly phoneModel: string;
  readonly day: string;
  /** Pre-registered exchangeability unit: `${lotId}::${phoneModel}` (Part VII §5). */
  readonly clusterKey: string;
  readonly dryMassGrams: number;
  readonly wetMassGrams: number;
  readonly fluidType: string;
  readonly fluidDensityGPerMl: number;
  /** Known poured blood fraction f in (0, 1]. Retained blood = retained total * f. */
  readonly pouredBloodFraction: number;
  readonly hematocritPct?: number;
  readonly dispenseRateMlPerMin?: number;
  readonly measuredAreaCm2: number;
  readonly groundTruthAreaCm2: number;
  readonly sigmaLogArea: number;
  readonly penetrationClass: PenetrationClass;
  readonly fStratum: BloodFractionStratum;
  readonly isSaturated: boolean;
  readonly lightingCondition: string;
  readonly temperatureC?: number;
  readonly dataProvenance: DataProvenance;
}

export interface BenchSessionRecord {
  readonly sessionId: string;
  readonly padIds: readonly string[];
  readonly archetypeIds: readonly string[];
  readonly clusterKeys: readonly string[];
  readonly totalWeighedBloodMl: number;
  readonly compositionNote?: string;
}

export interface CalibrationPipelineInput {
  readonly bundleId: string;
  readonly bundleSerial: number;
  readonly minApp: string;
  readonly validationStatus: BundleValidationStatus;
  readonly dataProvenance: DataProvenance;
  readonly alphaNominal?: number;
  readonly padRecords: readonly BenchPadRecord[];
  readonly sessionRecords: readonly BenchSessionRecord[];
  readonly signingKeyId: string;
  readonly signingPrivateKeyJwk: JsonWebKey;
  readonly resonanceConfig?: ResonanceRigConfig;
}

export interface RejectedStratumInfo {
  readonly stratumKey: string;
  readonly clusterCount: number;
  readonly padCount: number;
  readonly reason: string;
}

export interface CalibrationPipelineResult {
  readonly signedBundle: SignedCalibrationBundle;
  readonly promotedStrataCount: number;
  readonly rejectedStrata: readonly RejectedStratumInfo[];
  readonly remlSummaryByArchetype: Readonly<
    Record<
      string,
      {
        readonly clusterCount: number;
        readonly nonSaturatedPadCount: number;
        readonly saturatedPadCount: number;
        readonly tauHat: number;
        readonly tauUBProfile: number | null;
        readonly tauUBChi2: number | null;
        readonly tauUBChosen: number | null;
        readonly sigmaWithin: number;
        readonly qSigma: number | null;
        readonly sessionCount: number;
        readonly sessionEmpiricalCoverage: number | null;
        readonly sessionCoverageCpLower95: number | null;
      }
    >
  >;
}
