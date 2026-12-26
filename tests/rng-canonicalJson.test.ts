import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { canonicalJson, utf8Bytes } from '../src/bundle/canonicalJson';
import { SeededRng } from '../src/engine/rng';

describe('SeededRng', () => {
  it('is deterministic for the same seed and differs across seeds', () => {
    const a = new SeededRng(42);
    const b = new SeededRng(42);
    const c = new SeededRng(43);
    const seqA = Array.from({ length: 20 }, () => a.next());
    assert.deepEqual(seqA, Array.from({ length: 20 }, () => b.next()));
    assert.notDeepEqual(seqA, Array.from({ length: 20 }, () => c.next()));
  });

  it('seed 0 does not degenerate', () => {
    const rng = new SeededRng(0);
    const values = Array.from({ length: 10 }, () => rng.next());
    assert.ok(new Set(values).size > 1);
    assert.ok(values.every((v) => v >= 0 && v < 1));
  });

  it('next/uniform/int stay in bounds', () => {
    const rng = new SeededRng(7);
    for (let i = 0; i < 1000; i++) {
      const u = rng.next();
      assert.ok(u >= 0 && u < 1, `next() out of [0,1): ${u}`);
      const open = rng.nextOpen();
      assert.ok(open > 0 && open < 1, `nextOpen() out of (0,1): ${open}`);
      const uni = rng.uniform(-2, 3);
      assert.ok(uni >= -2 && uni < 3, `uniform out of [-2,3): ${uni}`);
      const n = rng.int(1, 6);
      assert.ok(Number.isInteger(n) && n >= 1 && n <= 6, `int out of [1,6]: ${n}`);
    }
  });

  it('shuffle is a permutation and does not mutate its input', () => {
    const rng = new SeededRng(99);
    const input = [1, 2, 3, 4, 5, 6, 7, 8];
    const shuffled = rng.shuffle(input);
    assert.deepEqual([...shuffled].sort((x, y) => x - y), input);
    assert.deepEqual(input, [1, 2, 3, 4, 5, 6, 7, 8]);
    // Same seed reproduces the same shuffle.
    assert.deepEqual(new SeededRng(99).shuffle(input), shuffled);
  });

  it('normal/gamma/chiSquare/studentT are finite; gamma rejects bad shape', () => {
    const rng = new SeededRng(1234);
    for (let i = 0; i < 200; i++) {
      assert.ok(Number.isFinite(rng.normal()));
      assert.ok(rng.gamma(2.5) > 0);
      assert.ok(rng.gamma(0.5) > 0);
      assert.ok(rng.chiSquare(4) > 0);
      assert.ok(Number.isFinite(rng.studentT(5)));
    }
    assert.throws(() => rng.gamma(0));
    assert.throws(() => rng.gamma(-1));
  });

  it('rejects invalid arguments instead of silently sampling garbage', () => {
    assert.throws(() => new SeededRng(NaN));
    assert.throws(() => new SeededRng(Infinity));
    const rng = new SeededRng(11);
    assert.throws(() => rng.uniform(3, -2));
    assert.throws(() => rng.uniform(0, NaN));
    assert.throws(() => rng.int(6, 1));
    assert.throws(() => rng.int(1.5, 6));
    assert.throws(() => rng.normal(0, -1));
    assert.throws(() => rng.normal(NaN));
    assert.throws(() => rng.gamma(NaN));
    assert.throws(() => rng.gamma(Infinity));
    assert.throws(() => rng.chiSquare(0));
    assert.throws(() => rng.studentT(-3));
    // Degenerate-but-valid ranges still work.
    assert.equal(rng.uniform(2, 2), 2);
    assert.equal(rng.int(4, 4), 4);
    // Opposite extremes: width overflow must not yield Infinity/NaN.
    for (let i = 0; i < 100; i++) {
      const wide = rng.uniform(-1e308, 1e308);
      assert.ok(Number.isFinite(wide) && wide >= -1e308 && wide <= 1e308);
    }
    // Ranges wider than the 32-bit granularity of next() are rejected.
    assert.throws(() => rng.int(0, Number.MAX_SAFE_INTEGER));
    assert.throws(() => rng.int(-4294967296, 0));
    assert.equal(rng.normal(5, 0), 5);
  });

  it('pick returns an element and rejects empty arrays', () => {
    const rng = new SeededRng(5);
    assert.ok(['a', 'b', 'c'].includes(rng.pick(['a', 'b', 'c'])));
    assert.throws(() => rng.pick([]));
  });
});

describe('canonicalJson', () => {
  it('sorts keys recursively and is insertion-order independent', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":1}');
    assert.equal(
      canonicalJson({ a: { c: 3, d: 4 }, b: 1 }),
      canonicalJson({ b: 1, a: { d: 4, c: 3 } }),
    );
    // Array order is significant and preserved.
    assert.equal(canonicalJson([3, 1, 2]), '[3,1,2]');
  });

  it('handles primitives, nesting, null and strings', () => {
    assert.equal(canonicalJson(null), 'null');
    assert.equal(canonicalJson(true), 'true');
    assert.equal(canonicalJson('a"b'), '"a\\"b"');
    assert.equal(canonicalJson({ x: [1, null, { y: 'z' }] }), '{"x":[1,null,{"y":"z"}]}');
    assert.equal(canonicalJson({}), '{}');
    assert.equal(canonicalJson([]), '[]');
  });

  it('preserves Unicode keys and values byte for byte without normalizing them', () => {
    const input = { '🚀': 'café', 'नमस्ते': 'cafe\u0301' };
    const expected = '{"नमस्ते":"cafe\u0301","🚀":"café"}';
    const actual = canonicalJson(input);
    assert.equal(actual, expected);
    assert.deepEqual(utf8Bytes(actual), new TextEncoder().encode(expected));
  });

  it('sorts objects inside nested arrays while retaining empty containers and array order', () => {
    const first = { z: [], a: [[{ y: {}, x: [2, 1] }], []] };
    const shuffled = { a: [[{ x: [2, 1], y: {} }], []], z: [] };
    const expected = '{"a":[[{"x":[2,1],"y":{}}],[]],"z":[]}';
    assert.equal(canonicalJson(first), expected);
    assert.equal(canonicalJson(shuffled), expected);
  });

  it('normalizes -0 to 0', () => {
    assert.equal(canonicalJson(-0), '0');
    assert.equal(canonicalJson({ v: -0 }), '{"v":0}');
  });

  it('omits undefined object properties (JSON semantics)', () => {
    assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  });

  it('rejects non-finite numbers anywhere in the structure', () => {
    assert.throws(() => canonicalJson(NaN), {
      message: 'Canonical JSON rejects non-finite number: NaN',
    });
    assert.throws(() => canonicalJson({ v: Infinity }), {
      message: 'Canonical JSON rejects non-finite number: Infinity',
    });
    assert.throws(() => canonicalJson([1, -Infinity]), {
      message: 'Canonical JSON rejects non-finite number: -Infinity',
    });
  });

  it('rejects undefined in arrays and unsupported types', () => {
    assert.throws(() => canonicalJson([undefined]));
    assert.throws(() => canonicalJson(undefined));
    assert.throws(() => canonicalJson(() => 1));
    assert.throws(() => canonicalJson(10n));
  });

  it('rejects non-plain objects instead of silently serializing {}', () => {
    // Regression: a Date in a signed payload used to become {}.
    assert.throws(() => canonicalJson({ at: new Date(0) }), /non-plain object: Date/);
    assert.throws(() => canonicalJson(new Map([['a', 1]])), /non-plain object: Map/);
    assert.throws(() => canonicalJson(new Set([1])), /non-plain object: Set/);
    class Widget {
      x = 1;
    }
    assert.throws(() => canonicalJson(new Widget()), /non-plain object: Widget/);
  });

  it('accepts null-prototype objects and shared (non-circular) references', () => {
    const bare = Object.create(null) as Record<string, unknown>;
    bare.b = 2;
    bare.a = 1;
    assert.equal(canonicalJson(bare), '{"a":1,"b":2}');
    const shared = { v: 1 };
    assert.equal(canonicalJson({ x: shared, y: shared }), '{"x":{"v":1},"y":{"v":1}}');
  });

  it('rejects circular structures with a clear error', () => {
    const obj: Record<string, unknown> = { a: 1 };
    obj.self = obj;
    const error = { message: 'Canonical JSON rejects circular structures' };
    assert.throws(() => canonicalJson(obj), error);
    const arr: unknown[] = [1];
    arr.push(arr);
    assert.throws(() => canonicalJson(arr), error);
  });

  it('utf8Bytes encodes as UTF-8', () => {
    assert.deepEqual([...utf8Bytes('{"a":1}')], [...new TextEncoder().encode('{"a":1}')]);
    assert.equal(utf8Bytes('é').length, 2);
  });
});
