/**
 * Deterministic canonical JSON serializer (recursively sorted object keys).
 * Guarantees identical byte sequences across runtimes for SHA-256 hashing and ECDSA P-256 signing.
 */

function serializeValue(value: unknown, path: Set<object>): string {
  if (value === null) {
    return 'null';
  }
  const t = typeof value;
  if (t === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (t === 'number') {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new Error(`Canonical JSON rejects non-finite number: ${num}`);
    }
    // Normalize -0 to 0
    return Object.is(num, -0) ? '0' : JSON.stringify(num);
  }
  if (t === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (path.has(value)) {
      throw new Error('Canonical JSON rejects circular structures');
    }
    path.add(value);
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      parts.push(serializeValue(value[i], path));
    }
    path.delete(value);
    return `[${parts.join(',')}]`;
  }
  if (t === 'object') {
    // Only plain objects: a Date/Map/Set/class instance has no canonical
    // JSON form here and must not silently serialize as {} into a signed
    // payload.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const name =
        (value as { constructor?: { name?: string } }).constructor?.name ?? 'non-plain object';
      throw new Error(`Canonical JSON rejects non-plain object: ${name}`);
    }
    if (path.has(value as object)) {
      throw new Error('Canonical JSON rejects circular structures');
    }
    path.add(value as object);
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      parts.push(`${JSON.stringify(k)}:${serializeValue(obj[k], path)}`);
    }
    path.delete(value as object);
    return `{${parts.join(',')}}`;
  }
  throw new Error(`Unsupported value type in canonical JSON: ${t}`);
}

export function canonicalJson(value: unknown): string {
  return serializeValue(value, new Set());
}

export function utf8Bytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}
