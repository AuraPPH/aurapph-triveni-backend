/**
 * WebCrypto ECDSA P-256 (SHA-256) signing/verification and SHA-256 content hashing.
 * Strictly ECDSA P-256 — Ed25519 is NOT available in Android 9's platform provider and is NOT used.
 * Works natively in both modern browsers and Node.js (>= 19) with zero third-party crypto packages.
 */

import { canonicalJson, utf8Bytes } from './canonicalJson';
import type {
  CalibrationBundleContent,
  CalibrationBundlePayload,
  SignedCalibrationBundle,
} from './types';

function getSubtle(): SubtleCrypto {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error('WebCrypto subtle API unavailable in this runtime');
  }
  return c.subtle;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await getSubtle().digest('SHA-256', data as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

export interface EcdsaP256KeyPairExport {
  readonly keyId: string;
  readonly publicKeyJwk: JsonWebKey;
  readonly privateKeyJwk: JsonWebKey;
}

/** Generate a fresh ECDSA P-256 keypair via WebCrypto. */
export async function generateEcdsaP256KeyPair(keyId: string): Promise<EcdsaP256KeyPairExport> {
  const subtle = getSubtle();
  const kp = await subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const publicKeyJwk = await subtle.exportKey('jwk', kp.publicKey);
  const privateKeyJwk = await subtle.exportKey('jwk', kp.privateKey);
  return { keyId, publicKeyJwk, privateKeyJwk };
}

export async function signCanonicalBytesEcdsaP256(
  canonicalBytes: Uint8Array,
  privateKeyJwk: JsonWebKey,
): Promise<string> {
  const subtle = getSubtle();
  const privKey = await subtle.importKey(
    'jwk',
    privateKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const sigBuf = await subtle.sign(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    privKey,
    canonicalBytes as BufferSource,
  );
  return bytesToBase64(new Uint8Array(sigBuf));
}

export async function verifyCanonicalBytesEcdsaP256(
  canonicalBytes: Uint8Array,
  signatureB64: string,
  publicKeyJwk: JsonWebKey,
): Promise<boolean> {
  try {
    const subtle = getSubtle();
    const pubKey = await subtle.importKey(
      'jwk',
      publicKeyJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const sigBytes = base64ToBytes(signatureB64);
    return await subtle.verify(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      pubKey,
      sigBytes as BufferSource,
      canonicalBytes as BufferSource,
    );
  } catch {
    return false;
  }
}

/** Compute content_sha256 over canonical JSON of bundle content (excluding content_sha256). */
export async function computeBundleContentHash(
  content: CalibrationBundleContent,
): Promise<string> {
  const stripped: Record<string, unknown> = { ...content };
  delete stripped.content_sha256;
  return sha256Hex(utf8Bytes(canonicalJson(stripped)));
}

/** Create a fully hashed and ECDSA P-256 signed Calibration Bundle v2. */
export async function signCalibrationBundle(
  content: CalibrationBundleContent,
  keyId: string,
  privateKeyJwk: JsonWebKey,
): Promise<SignedCalibrationBundle> {
  const contentSha256 = await computeBundleContentHash(content);
  const payload: CalibrationBundlePayload = {
    ...content,
    content_sha256: contentSha256,
  };
  const payloadBytes = utf8Bytes(canonicalJson(payload));
  const signatureB64 = await signCanonicalBytesEcdsaP256(payloadBytes, privateKeyJwk);
  return {
    payload,
    signature_alg: 'ECDSA_P256_SHA256',
    key_id: keyId,
    signature_b64: signatureB64,
  };
}
