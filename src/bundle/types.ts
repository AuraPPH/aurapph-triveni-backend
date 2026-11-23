/**
 * Calibration Bundle v2 schema types (Part VII §2).
 * Canonical sorted-key JSON, ECDSA P-256 signature, SHA-256 content hash, rollback serial.
 */

import type { BloodFractionStratum, PenetrationClass } from '../engine/types';
import type { ResonanceRigConfig } from '../resonance/types';

export type BundleValidationStatus =
  | 'SYNTHETIC_PLUMBING'
  | 'EXPLORATORY_PARAMETRIC'
  | 'BENCH_PLAUSIBILITY'
  | 'CLINICAL_VALIDATED';

export type DataProvenance = 'SYNTHETIC' | 'BENCH_ANIMAL_BLOOD' | 'CLINICAL_GRAVIMETRIC';

export interface ClusterInventoryEntry {
  readonly clusterKey: string;
  readonly lotId: string;
  readonly phoneModel: string;
  readonly day: string;
  readonly padCount: number;
  readonly sessionCount: number;
}

export interface ArchetypeSessionParams {
  readonly archetypeId: string;
  /** Number of independent (lot x phone model) clusters L. */
  readonly clusterCount: number;
  /** Point estimate tau_hat of between-cluster shared bias SD. */
  readonly tauHat: number;
  /** 95% upper bound tau_UB via profile-likelihood (chi-square fallback). */
  readonly tauUB: number | null;
  readonly tauUBMethod: 'PROFILE_LIKELIHOOD' | 'CHI_SQUARE_95';
  /** Multi-pad session conformal/predictive quantile q_Sigma (calibrated separately on LOCO sessions). */
  readonly qSigma: number | null;
  readonly sessionCount: number;
  readonly sessionEmpiricalCoverage: number | null;
  /** One-sided 95% Clopper-Pearson lower bound on empirical session coverage (< 0.80 blocks session UB). */
  readonly sessionCoverageCpLower95: number | null;
}

export interface StratumParams {
  readonly archetypeId: string;
  readonly penetrationClass: PenetrationClass;
  readonly fStratum: BloodFractionStratum;
  /** Intercept alpha_g for g = (archetype, pen). */
  readonly alphaG: number;
  /** Log-area slope beta_g for g = (archetype, pen). Must be > 0. */
  readonly betaG: number;
  /** Blood-fraction stratum covariate shift delta_f (NEVER a multiplicative factor). */
  readonly deltaF: number;
  /** Table residual spread s_tab(g, f) > 0. */
  readonly sTab: number;
  /** Coefficient/parameter uncertainty s_param(g) >= 0 from fit covariance. */
  readonly sParam: number;
  /**
   * Offline-computed saturation floor in mL: 10th percentile of retained blood volume
   * across lots in saturation trials for (archetype x f-stratum).
   * NEVER multiplied by any blood fraction at runtime.
   */
  readonly floorMl: number;
  /** Number of independent clusters L for this stratum. */
  readonly clusterCount: number;
  /** Number of bench pads contributing to this stratum (>= 15 required for promotion). */
  readonly padCount: number;
  /**
   * Sorted ascending cluster-level standardized residual scores |z_c| (length === clusterCount).
   * Stored in full so any q(alpha') can be recomputed on-device.
   */
  readonly clusterScores: readonly number[];
  /** Shared-bias correlation rho_AM between area and mass arms (null => defaults to conservative 0.5). */
  readonly rhoAM: number | null;
  /** Whether this stratum is in the bundle's fuse_ok set (high-blood strata eligible for future fused unlock). */
  readonly fuseOk: boolean;
}

export interface CalibrationBundleContent {
  readonly schema_version: 2;
  readonly bundle_id: string;
  /** Strictly increasing positive integer enforced by rollback guard. */
  readonly bundle_serial: number;
  /** Minimum compatible application semver string (e.g. "1.0.0"). */
  readonly min_app: string;
  readonly validation_status: BundleValidationStatus;
  readonly data_provenance: DataProvenance;
  readonly alpha_nominal: number;
  readonly strata: Readonly<Record<string, StratumParams>>;
  readonly archetypes: Readonly<Record<string, ArchetypeSessionParams>>;
  readonly cluster_inventory: readonly ClusterInventoryEntry[];
  readonly resonance_config?: ResonanceRigConfig;
}

export interface CalibrationBundlePayload extends CalibrationBundleContent {
  /** Lowercase hex SHA-256 digest of canonical JSON of CalibrationBundleContent (without content_sha256). */
  readonly content_sha256: string;
}

export interface SignedCalibrationBundle {
  readonly payload: CalibrationBundlePayload;
  readonly signature_alg: 'ECDSA_P256_SHA256';
  readonly key_id: string;
  /** Base64-encoded IEEE P1363 ECDSA P-256 signature over UTF-8 canonical JSON of payload. */
  readonly signature_b64: string;
}

export interface TrustedPublicKeyEntry {
  readonly keyId: string;
  readonly publicKeyJwk: JsonWebKey;
  readonly revoked?: boolean;
}

/**
 * Branded immutable verified bundle produced ONLY by BundleLoader after passing the full
 * verification chain: signature -> content hash -> schema -> min_app -> rollback -> sanity -> atomic load.
 */
export interface VerifiedCalibrationBundle {
  readonly __verifiedBrand: 'TRIVENI_VERIFIED_BUNDLE_V2';
  readonly payload: CalibrationBundlePayload;
  readonly canonicalPayloadJson: string;
  readonly contentSha256: string;
  readonly keyId: string;
  readonly verifiedAtIso: string;
}

export type BundleVerificationStage =
  | 'SIGNATURE'
  | 'CONTENT_HASH'
  | 'SCHEMA'
  | 'MIN_APP'
  | 'ROLLBACK_GUARD'
  | 'SANITY';

export type BundleLoadResult =
  | { readonly ok: true; readonly bundle: VerifiedCalibrationBundle }
  | {
      readonly ok: false;
      readonly failedStage: BundleVerificationStage;
      readonly reason: string;
    };
