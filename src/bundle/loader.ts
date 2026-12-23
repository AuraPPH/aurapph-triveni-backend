/**
 * Calibration Bundle v2 Verifier, Rollback Guard, and Atomic Loader (Part VII §2).
 *
 * Strict verification order:
 *   1. Signature (ECDSA P-256 over canonical payload bytes against trusted rotation list)
 *   2. Content hash (SHA-256 of canonical content matches payload.content_sha256)
 *   3. Schema (schema_version === 2, required fields, types, sorted scores)
 *   4. min_app (currentAppVersion >= payload.min_app)
 *   5. Rollback guard (payload.bundle_serial >= highestSeenSerial)
 *   6. Sanity (s > 0, q > 0, beta > 0, floor > 0, L >= 1, tau_UB >= tau_hat >= 0, q_Sigma > 0)
 *   7. Atomic load (deep-freeze and swap)
 *
 * Any failure => estimation disabled, every pad GREY.
 */

import { computeClusterQuantile } from '../engine/quantile';
import { canonicalJson, utf8Bytes } from './canonicalJson';
import {
  computeBundleContentHash,
  constantTimeEqualHex,
  verifyCanonicalBytesEcdsaP256,
} from './crypto';
import type {
  BundleLoadResult,
  CalibrationBundlePayload,
  SignedCalibrationBundle,
  TrustedPublicKeyEntry,
  VerifiedCalibrationBundle,
} from './types';

function deepFreeze<T>(obj: T): T {
  if (obj !== null && typeof obj === 'object') {
    Object.freeze(obj);
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      const val = (obj as Record<string, unknown>)[key];
      if (val !== null && typeof val === 'object' && !Object.isFrozen(val)) {
        deepFreeze(val);
      }
    }
  }
  return obj;
}

function parseSemver(v: string): [string, string, string] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  if (!m) return null;
  // Keep components as zero-stripped digit strings: Number() loses integer
  // precision past 2^53, so 9007199254740993.0.0 compared equal to
  // 9007199254740992.0.0 and could pass a min_app gate it should fail.
  const strip = (s: string) => s.replace(/^0+(?=\d)/, '');
  return [strip(m[1]), strip(m[2]), strip(m[3])];
}

export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    // Numeric order on digit strings: longer wins, then lexical.
    if (pa[i].length !== pb[i].length) return pa[i].length < pb[i].length ? -1 : 1;
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

const VALID_PEN_CLASSES = new Set(['SHALLOW', 'PARTIAL', 'THROUGH']);
const VALID_F_STRATA = new Set(['LOW', 'MID', 'HIGH']);
const VALID_VALIDATION_STATUS = new Set([
  'SYNTHETIC_PLUMBING',
  'EXPLORATORY_PARAMETRIC',
  'BENCH_PLAUSIBILITY',
  'CLINICAL_VALIDATED',
]);

export class BundleLoader {
  private readonly currentAppVersion: string;
  private readonly keyRing: readonly TrustedPublicKeyEntry[];
  private highestSeenSerial: number;
  private activeBundle: VerifiedCalibrationBundle | null = null;

  constructor(options: {
    readonly currentAppVersion: string;
    readonly trustedKeys: readonly TrustedPublicKeyEntry[];
    readonly initialHighestSerial?: number;
  }) {
    // A non-finite/negative/fractional watermark would silently disable the
    // rollback guard forever (serial < NaN is false, Math.max(NaN, s) is NaN),
    // so reject it loudly at construction instead of failing open at load.
    const initialSerial = options.initialHighestSerial ?? 0;
    if (!Number.isInteger(initialSerial) || initialSerial < 0) {
      throw new Error(
        `initialHighestSerial must be a non-negative integer, got ${String(initialSerial)}`,
      );
    }
    // Duplicate key_ids are ambiguous: verifyAndLoad picks the first match,
    // so a valid entry listed before a revoked entry with the same key_id
    // would bypass revocation. The rotation list must name each key once.
    const seenKeyIds = new Set<string>();
    for (const entry of options.trustedKeys) {
      if (seenKeyIds.has(entry.keyId)) {
        throw new Error(`Duplicate trusted key_id "${entry.keyId}" in rotation list`);
      }
      seenKeyIds.add(entry.keyId);
    }
    this.currentAppVersion = options.currentAppVersion;
    this.keyRing = Object.freeze([...options.trustedKeys]);
    this.highestSeenSerial = initialSerial;
  }

  getHighestSeenSerial(): number {
    return this.highestSeenSerial;
  }

  getActiveBundle(): VerifiedCalibrationBundle | null {
    return this.activeBundle;
  }

  /**
   * Verify and atomically load a signed Calibration Bundle v2.
   * On any failure, activeBundle is NOT replaced (or remains null if none loaded).
   */
  async verifyAndLoad(signed: SignedCalibrationBundle): Promise<BundleLoadResult> {
    // 1. SIGNATURE
    if (
      !signed ||
      typeof signed !== 'object' ||
      signed.signature_alg !== 'ECDSA_P256_SHA256' ||
      typeof signed.key_id !== 'string' ||
      typeof signed.signature_b64 !== 'string' ||
      !signed.payload ||
      typeof signed.payload !== 'object'
    ) {
      return {
        ok: false,
        failedStage: 'SIGNATURE',
        reason: 'Missing or unsupported signature envelope (ECDSA_P256_SHA256 required)',
      };
    }

    const keyEntry = this.keyRing.find((k) => k.keyId === signed.key_id);
    if (!keyEntry) {
      return {
        ok: false,
        failedStage: 'SIGNATURE',
        reason: `Unknown signing key_id "${signed.key_id}" not in trusted rotation list`,
      };
    }
    if (keyEntry.revoked) {
      return {
        ok: false,
        failedStage: 'SIGNATURE',
        reason: `Signing key_id "${signed.key_id}" is revoked`,
      };
    }

    let canonicalPayloadJson: string;
    try {
      canonicalPayloadJson = canonicalJson(signed.payload);
    } catch (err) {
      return {
        ok: false,
        failedStage: 'SIGNATURE',
        reason: `Failed to canonicalize payload: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const sigValid = await verifyCanonicalBytesEcdsaP256(
      utf8Bytes(canonicalPayloadJson),
      signed.signature_b64,
      keyEntry.publicKeyJwk,
    );
    if (!sigValid) {
      return {
        ok: false,
        failedStage: 'SIGNATURE',
        reason: 'ECDSA P-256 signature verification failed',
      };
    }

    // 2. CONTENT HASH
    const payload = signed.payload as CalibrationBundlePayload;
    if (typeof payload.content_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(payload.content_sha256)) {
      return {
        ok: false,
        failedStage: 'CONTENT_HASH',
        reason: 'Invalid or missing 64-char hex content_sha256',
      };
    }

    const computedHash = await computeBundleContentHash(payload);
    if (!constantTimeEqualHex(computedHash, payload.content_sha256)) {
      return {
        ok: false,
        failedStage: 'CONTENT_HASH',
        reason: `Content SHA-256 mismatch: expected ${payload.content_sha256}, computed ${computedHash}`,
      };
    }

    // 3. SCHEMA
    if (payload.schema_version !== 2) {
      return {
        ok: false,
        failedStage: 'SCHEMA',
        reason: `Unsupported schema_version: ${String(payload.schema_version)} (expected 2)`,
      };
    }
    if (typeof payload.bundle_id !== 'string' || payload.bundle_id.trim().length === 0) {
      return { ok: false, failedStage: 'SCHEMA', reason: 'bundle_id must be a non-empty string' };
    }
    if (!Number.isInteger(payload.bundle_serial) || payload.bundle_serial < 1) {
      return {
        ok: false,
        failedStage: 'SCHEMA',
        reason: `bundle_serial must be a positive integer, got ${String(payload.bundle_serial)}`,
      };
    }
    if (!VALID_VALIDATION_STATUS.has(payload.validation_status)) {
      return {
        ok: false,
        failedStage: 'SCHEMA',
        reason: `Invalid validation_status: ${String(payload.validation_status)}`,
      };
    }
    if (
      typeof payload.alpha_nominal !== 'number' ||
      !(payload.alpha_nominal > 0 && payload.alpha_nominal < 0.5)
    ) {
      return {
        ok: false,
        failedStage: 'SCHEMA',
        reason: `Invalid alpha_nominal: ${String(payload.alpha_nominal)}`,
      };
    }
    if (!payload.strata || typeof payload.strata !== 'object' || Array.isArray(payload.strata)) {
      return { ok: false, failedStage: 'SCHEMA', reason: 'strata map missing or invalid' };
    }
    if (
      !payload.archetypes ||
      typeof payload.archetypes !== 'object' ||
      Array.isArray(payload.archetypes)
    ) {
      return { ok: false, failedStage: 'SCHEMA', reason: 'archetypes map missing or invalid' };
    }
    if (!Array.isArray(payload.cluster_inventory)) {
      return { ok: false, failedStage: 'SCHEMA', reason: 'cluster_inventory must be an array' };
    }

    // 4. MIN_APP
    if (typeof payload.min_app !== 'string') {
      return { ok: false, failedStage: 'MIN_APP', reason: 'min_app version string missing' };
    }
    const cmp = compareSemver(this.currentAppVersion, payload.min_app);
    if (cmp === null) {
      return {
        ok: false,
        failedStage: 'MIN_APP',
        reason: `Invalid semver format: app="${this.currentAppVersion}", min_app="${payload.min_app}"`,
      };
    }
    if (cmp < 0) {
      return {
        ok: false,
        failedStage: 'MIN_APP',
        reason: `App version ${this.currentAppVersion} is older than bundle min_app ${payload.min_app}`,
      };
    }

    // 5. ROLLBACK GUARD
    if (payload.bundle_serial < this.highestSeenSerial) {
      return {
        ok: false,
        failedStage: 'ROLLBACK_GUARD',
        reason: `Rollback refused: bundle_serial ${payload.bundle_serial} < highest seen serial ${this.highestSeenSerial}`,
      };
    }

    // 6. SANITY CHECKS (s > 0, q > 0, L >= 1, sorted scores, finite params)
    for (const [key, st] of Object.entries(payload.strata)) {
      if (!st || typeof st !== 'object') {
        return { ok: false, failedStage: 'SANITY', reason: `Invalid stratum entry at "${key}"` };
      }
      if (!VALID_PEN_CLASSES.has(st.penetrationClass) || !VALID_F_STRATA.has(st.fStratum)) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `Invalid penClass/fStratum in stratum "${key}"`,
        };
      }
      if (!Number.isFinite(st.alphaG) || !Number.isFinite(st.deltaF)) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `Non-finite alphaG/deltaF in stratum "${key}"`,
        };
      }
      if (!Number.isFinite(st.betaG) || st.betaG <= 0) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `betaG must be > 0 in stratum "${key}", got ${st.betaG}`,
        };
      }
      if (!Number.isFinite(st.sTab) || st.sTab <= 0) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `sTab must be > 0 in stratum "${key}", got ${st.sTab}`,
        };
      }
      if (!Number.isFinite(st.sParam) || st.sParam < 0) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `sParam must be >= 0 in stratum "${key}", got ${st.sParam}`,
        };
      }
      if (!Number.isFinite(st.floorMl) || st.floorMl <= 0) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `floorMl must be > 0 in stratum "${key}", got ${st.floorMl}`,
        };
      }
      if (!Number.isInteger(st.clusterCount) || st.clusterCount < 1) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `clusterCount L must be integer >= 1 in stratum "${key}", got ${st.clusterCount}`,
        };
      }
      if (!Number.isInteger(st.padCount) || st.padCount < 1) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `padCount must be integer >= 1 in stratum "${key}", got ${st.padCount}`,
        };
      }
      if (!Array.isArray(st.clusterScores) || st.clusterScores.length !== st.clusterCount) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `clusterScores length must equal clusterCount (${st.clusterCount}) in "${key}"`,
        };
      }
      for (let i = 0; i < st.clusterScores.length; i++) {
        const sc = st.clusterScores[i];
        if (!Number.isFinite(sc) || sc < 0) {
          return {
            ok: false,
            failedStage: 'SANITY',
            reason: `Non-finite or negative clusterScore in "${key}"`,
          };
        }
        if (i > 0 && sc < st.clusterScores[i - 1]) {
          return {
            ok: false,
            failedStage: 'SANITY',
            reason: `clusterScores must be sorted ascending in "${key}"`,
          };
        }
      }
      if (st.clusterCount >= 3) {
        const qCheck = computeClusterQuantile(
          payload.alpha_nominal,
          st.clusterCount,
          st.clusterScores,
        );
        if (qCheck.q === null || !(qCheck.q > 0)) {
          return {
            ok: false,
            failedStage: 'SANITY',
            reason: `Computed quantile q must be > 0 in stratum "${key}"`,
          };
        }
      }
      if (st.rhoAM !== null && (!Number.isFinite(st.rhoAM) || st.rhoAM < -0.99 || st.rhoAM > 0.99)) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `Invalid rhoAM in stratum "${key}": ${st.rhoAM}`,
        };
      }
    }

    for (const [archId, arch] of Object.entries(payload.archetypes)) {
      if (!arch || typeof arch !== 'object') {
        return { ok: false, failedStage: 'SANITY', reason: `Invalid archetype entry "${archId}"` };
      }
      if (!Number.isInteger(arch.clusterCount) || arch.clusterCount < 1) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `Archetype "${archId}" clusterCount must be >= 1`,
        };
      }
      if (!Number.isFinite(arch.tauHat) || arch.tauHat < 0) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `Archetype "${archId}" tauHat must be >= 0`,
        };
      }
      if (arch.tauUB !== null && (!Number.isFinite(arch.tauUB) || arch.tauUB < arch.tauHat)) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `Archetype "${archId}" tauUB must be >= tauHat`,
        };
      }
      if (arch.qSigma !== null && (!Number.isFinite(arch.qSigma) || arch.qSigma <= 0)) {
        return {
          ok: false,
          failedStage: 'SANITY',
          reason: `Archetype "${archId}" qSigma must be > 0`,
        };
      }
    }

    // 7. ATOMIC LOAD (deep clone + deep freeze + update rollback watermark)
    const clonedPayload = deepFreeze(JSON.parse(canonicalPayloadJson) as CalibrationBundlePayload);
    const verified: VerifiedCalibrationBundle = Object.freeze({
      __verifiedBrand: 'TRIVENI_VERIFIED_BUNDLE_V2',
      payload: clonedPayload,
      canonicalPayloadJson,
      contentSha256: payload.content_sha256,
      keyId: signed.key_id,
      verifiedAtIso: new Date().toISOString(),
    });

    this.highestSeenSerial = Math.max(this.highestSeenSerial, payload.bundle_serial);
    this.activeBundle = verified;
    return { ok: true, bundle: verified };
  }
}
