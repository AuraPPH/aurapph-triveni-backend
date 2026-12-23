import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  constantTimeEqualHex,
  sha256Hex,
} from '../src/bundle/crypto';
import { BundleLoader, compareSemver } from '../src/bundle/loader';

describe('compareSemver', () => {
  it('equal versions compare 0', () => {
    assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
    assert.equal(compareSemver('0.0.0', '0.0.0'), 0);
  });

  it('orders by major, then minor, then patch', () => {
    assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
    assert.equal(compareSemver('1.9.9', '2.0.0'), -1);
    assert.equal(compareSemver('1.3.0', '1.2.9'), 1);
    assert.equal(compareSemver('1.2.4', '1.2.3'), 1);
    assert.equal(compareSemver('1.2.3', '1.2.4'), -1);
  });

  it('compares numerically, not lexically', () => {
    assert.equal(compareSemver('1.10.0', '1.9.0'), 1);
    assert.equal(compareSemver('1.2.10', '1.2.9'), 1);
    assert.equal(compareSemver('10.0.0', '9.0.0'), 1);
  });

  it('is antisymmetric', () => {
    for (const [a, b] of [
      ['1.2.3', '1.2.4'],
      ['3.0.0', '2.9.9'],
      ['0.1.0', '0.0.9'],
    ] as const) {
      assert.equal(compareSemver(a, b), -(compareSemver(b, a) ?? 0));
    }
  });

  it('trims surrounding whitespace and tolerates leading zeros', () => {
    assert.equal(compareSemver(' 1.2.3 ', '1.2.3'), 0);
    assert.equal(compareSemver('01.02.003', '1.2.3'), 0);
  });

  it('orders components past 2^53 without precision loss', () => {
    // Number('9007199254740993') === Number('9007199254740992'), so the
    // old numeric compare called these equal and could pass min_app.
    assert.equal(compareSemver('9007199254740993.0.0', '9007199254740992.0.0'), 1);
    assert.equal(compareSemver('1.9007199254740992.0', '1.9007199254740993.0'), -1);
    assert.equal(compareSemver('0009007199254740993.0.0', '9007199254740993.0.0'), 0);
  });

  it('returns null for anything that is not strict x.y.z', () => {
    for (const bad of [
      '',
      '1',
      '1.2',
      '1.2.3.4',
      'v1.2.3',
      '1.2.x',
      '1.-2.3',
      '1.2.3-beta',
      '1.2.3+build',
      'a.b.c',
      '1..3',
    ]) {
      assert.equal(compareSemver(bad, '1.2.3'), null, `expected null for "${bad}"`);
      assert.equal(compareSemver('1.2.3', bad), null, `expected null for "${bad}"`);
    }
  });
});

describe('bytesToHex', () => {
  it('encodes lowercase, zero-padded, two chars per byte', () => {
    assert.equal(bytesToHex(new Uint8Array([])), '');
    assert.equal(bytesToHex(new Uint8Array([0])), '00');
    assert.equal(bytesToHex(new Uint8Array([1, 15, 16, 255])), '010f10ff');
    assert.equal(bytesToHex(new Uint8Array([0xde, 0xad, 0xbe, 0xef])), 'deadbeef');
  });
});

describe('base64 round-trip', () => {
  it('round-trips every byte value and empty input', () => {
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i++) all[i] = i;
    assert.deepEqual(base64ToBytes(bytesToBase64(all)), all);
    assert.equal(bytesToBase64(new Uint8Array([])), '');
    assert.deepEqual(base64ToBytes(''), new Uint8Array([]));
  });

  it('matches known encodings including padding', () => {
    const hello = new TextEncoder().encode('hello');
    assert.equal(bytesToBase64(hello), 'aGVsbG8=');
    assert.deepEqual(base64ToBytes('aGVsbG8='), hello);
    assert.equal(bytesToBase64(new Uint8Array([0xff])), '/w==');
    assert.equal(bytesToBase64(new Uint8Array([0xff, 0xff])), '//8=');
    assert.equal(bytesToBase64(new Uint8Array([0xff, 0xff, 0xff])), '////');
  });

  it('rejects invalid base64', () => {
    assert.throws(() => base64ToBytes('!!!not-base64!!!'));
  });
});

describe('constantTimeEqualHex', () => {
  it('true only for identical strings', () => {
    assert.equal(constantTimeEqualHex('deadbeef', 'deadbeef'), true);
    assert.equal(constantTimeEqualHex('', ''), true);
    assert.equal(constantTimeEqualHex('deadbeef', 'deadbeee'), false);
    assert.equal(constantTimeEqualHex('deadbeef', 'aeadbeef'), false);
  });

  it('false for different lengths and different case', () => {
    assert.equal(constantTimeEqualHex('abc', 'abcd'), false);
    assert.equal(constantTimeEqualHex('abcd', 'abc'), false);
    assert.equal(constantTimeEqualHex('AB', 'ab'), false);
  });
});

describe('sha256Hex known vectors', () => {
  it('hashes empty input and "abc" to the standard digests', async () => {
    assert.equal(
      await sha256Hex(new Uint8Array([])),
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    assert.equal(
      await sha256Hex(new TextEncoder().encode('abc')),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('BundleLoader constructor invariants', () => {
  const key = (keyId: string, revoked = false) => ({
    keyId,
    publicKeyJwk: {},
    revoked,
  });

  it('rejects a watermark that would silently disable the rollback guard', () => {
    // serial < NaN is false and Math.max(NaN, serial) stays NaN, so a NaN
    // initialHighestSerial accepted every bundle forever, rollback included.
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, 2.5]) {
      assert.throws(
        () =>
          new BundleLoader({
            currentAppVersion: '1.0.0',
            trustedKeys: [key('k1')],
            initialHighestSerial: bad,
          }),
        /initialHighestSerial/,
      );
    }
  });

  it('accepts omitted, zero and positive-integer watermarks', () => {
    const omitted = new BundleLoader({ currentAppVersion: '1.0.0', trustedKeys: [key('k1')] });
    assert.equal(omitted.getHighestSeenSerial(), 0);
    const seeded = new BundleLoader({
      currentAppVersion: '1.0.0',
      trustedKeys: [key('k1')],
      initialHighestSerial: 7,
    });
    assert.equal(seeded.getHighestSeenSerial(), 7);
  });

  it('rejects duplicate key_ids so a revoked entry cannot be shadowed', () => {
    // verifyAndLoad uses the first match, so [valid k, revoked k] would
    // have bypassed revocation entirely.
    assert.throws(
      () =>
        new BundleLoader({
          currentAppVersion: '1.0.0',
          trustedKeys: [key('k1'), key('k1', true)],
        }),
      /Duplicate trusted key_id/,
    );
    assert.throws(
      () =>
        new BundleLoader({
          currentAppVersion: '1.0.0',
          trustedKeys: [key('k1', true), key('k1')],
        }),
      /Duplicate trusted key_id/,
    );
    // Distinct ids, one revoked, remain a valid rotation list.
    assert.ok(
      new BundleLoader({
        currentAppVersion: '1.0.0',
        trustedKeys: [key('k1', true), key('k2')],
      }),
    );
  });
});
