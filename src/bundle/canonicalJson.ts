/**
 * Deterministic canonical JSON serializer (recursively sorted object keys).
 * Guarantees identical byte sequences across runtimes for SHA-256 hashing and ECDSA P-256 signing.
 */

function serializeValue(value: unknown): string {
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
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      parts.push(serializeValue(value[i]));
    }
    return `[${parts.join(',')}]`;
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      parts.push(`${JSON.stringify(k)}:${serializeValue(obj[k])}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new Error(`Unsupported value type in canonical JSON: ${t}`);
}

export function canonicalJson(value: unknown): string {
  return serializeValue(value);
}

export function utf8Bytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}
