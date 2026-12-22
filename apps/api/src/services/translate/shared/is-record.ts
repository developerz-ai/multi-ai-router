/** A JSON object: not null, not an array. The one guard for reading an untyped body. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
