// Canonical JSON: the same data always produces the same string.
// JSON.stringify keeps keys in insertion order, and Postgres jsonb reorders
// keys when it stores them, so a hash over plain JSON.stringify would not
// match after a round trip through the database. Sorting keys at every level
// and using no whitespace fixes that.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    // Primitives: JSON.stringify is already deterministic.
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error(`Cannot canonicalize ${typeof value}`);
    return json;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v ?? null)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined) // same as JSON.stringify: undefined properties are dropped
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}
