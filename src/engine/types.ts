/**
 * Immutable, unit-explicit domain types for the TRIVENI Amount Engine (Part VII §1, §3, §4)
 * and Clinical State Machine (Part VI §2).
 *
 * Hard boundary: zero UI imports, zero network imports, zero "GREEN" clinical state.
 */

export type PenetrationClass = 'SHALLOW' | 'PARTIAL' | 'THROUGH';

export type BloodFractionStratum = 'LOW' | 'MID' | 'HIGH';

export type SaturationInput = boolean | 'AMBIGUOUS';

export type QuantileTier = 'GUARANTEED' | 'PARAMETRIC' | 'UNSUPPORTED';

export type TierLabel =
  | 'GUARANTEED'
  | 'PARAMETRIC'
  | 'PADWISE_COVERAGE_ONLY'
  | 'INCOMPLETE_SESSION_CALIBRATION'
  | 'UNSUPPORTED_STRATUM'
  | 'FLOOR'
  | 'VARIANCE_COMPONENTS'
  | 'GREY';

export type GreyReason =
  | 'CAPTURE_FAILED'
  | 'AREA_GATE_FAILED'
  | 'UNKNOWN_STRATUM'
  | 'UNSUPPORTED_STRATUM'
  | 'BUNDLE_VERIFICATION_FAILED'
  | 'INVALID_BUNDLE_PARAMS';

/**
 * Resonance Mass observation AFTER passing all DSP quality gates (Part VII §7).
 * Units are explicitly encoded in field names.
 */
export interface MassObs {
  /** Log fluid volume estimate ln(deltaMassGrams / fluidDensityGPerMl). */
  readonly ellM: number;
  /** Log-space standard error sigmaDeltaMassGrams / deltaMassGrams. */
  readonly sM: number;
  readonly deltaMassGrams: number;
  readonly sigmaDeltaMassGrams: number;
  readonly frequencyHz: number;
  readonly sigmaFrequencyHz: number;
  readonly emptyRigCheckPassed: boolean;
}

/**
 * Single pad observation entering the Amount Engine (Part VII §1).
 */
export interface PadObs {
  readonly padId: string;
  readonly archetypeId: string;
  readonly penetrationClass: PenetrationClass;
  readonly fStratum: BloodFractionStratum;
  /** Rectified stain area in cm^2 from ArUco homography. null/<=0 => GREY. */
  readonly areaCm2: number | null;
  /** Per-capture log-area uncertainty from homography residual + segmentation quality. NO default sigma. */
  readonly sigmaLogArea: number | null;
  /** True if camera capture or card/quality gates failed. */
  readonly captureFailed?: boolean;
  /** Nurse saturation flag (combined via OR with opticsSaturated). */
  readonly nurseSaturated: SaturationInput;
  /** Optics saturation flag (combined via OR with nurseSaturated). */
  readonly opticsSaturated: SaturationInput;
  /**
   * True if this pad event represents an unknown non-pad absorbent (e.g., gauze roll).
   * Per Part VII §4, prevents post-unlock subset-LB state raising.
   */
  readonly isNonPadAbsorbent?: boolean;
  /** Optional gate-passed Resonance Mass observation (shadow-only in v1). */
  readonly massObs?: MassObs | null;
}

export interface ShadowMassModeResult {
  readonly mode: 'BOUND' | 'FUSED';
  readonly applicable: boolean;
  readonly rejectionReason: string | null;
  readonly ellHat: number | null;
  readonly s: number | null;
  readonly loMl: number | null;
  readonly hiMl: number | null;
  readonly rhoAMUsed?: number;
  readonly boundDisagreement?: boolean;
}

export interface ShadowMassLog {
  readonly massObs: MassObs;
  readonly boundMode: ShadowMassModeResult;
  readonly fusedMode: ShadowMassModeResult;
  readonly appliedMode: 'SHADOW_ONLY' | 'BOUND' | 'FUSED';
}

export type PadArm = 'AREA' | 'MASS_BOUND' | 'MASS_FUSED';

export interface PadInterval {
  readonly padId: string;
  readonly archetypeId: string;
  readonly penetrationClass: PenetrationClass;
  readonly fStratum: BloodFractionStratum;
  readonly status: 'ASSESSED' | 'CENSORED_FLOOR' | 'GREY';
  readonly greyReason: GreyReason | null;
  readonly tier: QuantileTier;
  /** Mandatory API tier labels; never stripped in UI or downstream consumers. */
  readonly labels: readonly TierLabel[];
  /** Mechanically derived from cluster count L and alpha'; NEVER set by hand. */
  readonly guarantee: boolean;
  readonly ellHat: number | null;
  readonly s: number | null;
  readonly qUsed: number | null;
  readonly loMl: number | null;
  /** +Infinity when floorOnly is true; null when status === 'GREY'. */
  readonly hiMl: number | null;
  readonly floorOnly: boolean;
  readonly arms: readonly PadArm[];
  readonly bundleId: string | null;
  readonly bundleSha256: string | null;
  /** Shadow-logged Resonance Mass bound & fused outputs (always logged when massObs present). */
  readonly shadowMassLog: ShadowMassLog | null;
}

export type SessionRegime =
  | 'VARIANCE_COMPONENTS'
  | 'BONFERRONI'
  | 'FLOOR'
  | 'LOW_CLUSTER_FALLBACK'
  | 'NO_ASSESSED_PADS';

export type CoverageStatus = 'COMPLETE' | 'INCOMPLETE' | 'INCOMPLETE_SESSION_CALIBRATION';

export interface SessionInterval {
  readonly lbMl: number;
  readonly ubMl: number;
  readonly vHatMl: number | null;
  readonly rhoSigma: number | null;
  readonly qSigmaUsed: number | null;
  readonly regime: SessionRegime;
  /** ALWAYS false in VARIANCE_COMPONENTS and FLOOR regimes. */
  readonly guarantee: boolean;
  readonly labels: readonly TierLabel[];
}

export interface LowClusterDisplay {
  readonly perPadRanges: readonly PadInterval[];
  /** True only when every counted pad in the session is supported (zero GREY/UNSUPPORTED). */
  readonly showLbOnlyLine: boolean;
  /** "approx. at least ~LB mL assessed" when showLbOnlyLine is true, else null. */
  readonly lbOnlyLine: string | null;
  readonly unassessedPadCount: number;
  /** Always "UB not claimed: weigh pads." */
  readonly ubLine: string;
}

export interface SessionEvaluation {
  readonly sessionInterval: SessionInterval | null;
  readonly coverage: CoverageStatus;
  readonly regime: SessionRegime;
  readonly labels: readonly TierLabel[];
  readonly guarantee: boolean;
  readonly supportedPadCount: number;
  readonly assessedPadCount: number;
  readonly greyPadCount: number;
  readonly floorPadCount: number;
  readonly hasUnknownNonPadAbsorbent: boolean;
  /** True only when EVERY pad is supported, non-saturated, non-GREY, and sessionInterval has finite UB. */
  readonly displayFiniteUbAllowed: boolean;
  readonly padIntervals: readonly PadInterval[];
  readonly lowClusterDisplay: LowClusterDisplay | null;
  /** Lower bound across supported pads (for post-unlock raising check). */
  readonly subsetLbMl: number | null;
  readonly canRaiseCameraCandidateFromSubsetLb: boolean;
  readonly bundleId: string | null;
  readonly bundleSha256: string | null;
  readonly cameraLive: boolean;
}

/**
 * Unlock evidence required before Resonance Mass bound or fused mode can leave shadow-only status
 * (Part VII §7). Defaults to locked/shadow-only in v1.
 */
export interface DilutionStratumEvidence {
  readonly stratumKey: string;
  readonly coverageAtF06: number;
  readonly coverageAtF08: number;
  readonly coverageAtF10: number;
  readonly padsPerDilutionLevel: number;
}

export interface MassUnlockEvidence {
  readonly boundModeBenchPads: number;
  readonly boundModeUbViolations: number;
  readonly heldOutClusterCount: number;
  readonly heldOutClusterCoverage: number;
  readonly heldOutClusterValidated: boolean;
  readonly clinicianSignOffId: string;
  readonly dilutionValidationByStratum?: Readonly<Record<string, DilutionStratumEvidence>>;
}

export interface MassModePolicy {
  /** Defaults to false (v1 shadow-only). Cannot be enabled without valid unlockEvidence. */
  readonly unlocked: boolean;
  readonly requestedMode: 'SHADOW_ONLY' | 'BOUND' | 'FUSED';
  readonly unlockEvidence?: MassUnlockEvidence | null;
}

/** Clinical states (Part VI §2). Strictly NO GREEN state anywhere. */
export type ClinicalState = 'BLUE' | 'AMBER' | 'RED' | 'DARK_RED';

export const CLINICAL_STATE_ORDER: Readonly<Record<ClinicalState, number>> = Object.freeze({
  BLUE: 0,
  AMBER: 1,
  RED: 2,
  DARK_RED: 3,
});

export function makeStratumKey(
  archetypeId: string,
  penetrationClass: PenetrationClass,
  fStratum: BloodFractionStratum,
): string {
  return `${archetypeId}|${penetrationClass}|${fStratum}`;
}
