/** Whether a model id is one of a configured set, read from `from` (its start) to its end. */
export type ModelMatcher = (modelId: string, from?: number) => boolean

/**
 * A pure matcher over a configured list of exact model ids and `prefix*` globs (the only glob form:
 * a trailing `*`, matched as a prefix). Whitespace-only entries are ignored, and an empty list
 * matches nothing — the default of every setting built on it. Built once, in composition.
 *
 * It copies nothing, so a caller may ask at every segment of an id for the price of the comparisons.
 */
export function createModelGlobMatcher(patterns: readonly string[]): ModelMatcher {
  const trimmed = patterns.map((pattern) => pattern.trim()).filter((pattern) => pattern.length > 0)
  const prefixes = trimmed.filter((each) => each.endsWith("*")).map((each) => each.slice(0, -1))
  const exact = trimmed.filter((each) => !each.endsWith("*"))
  return (id, from = 0) =>
    exact.some((each) => id.length - from === each.length && id.startsWith(each, from)) ||
    prefixes.some((prefix) => id.startsWith(prefix, from))
}
