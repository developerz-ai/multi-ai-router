/**
 * Ceiling on label text taken from a request body. Not an operator knob: a model name is a
 * client-supplied string, and an unbounded one would put a kilobyte into an exposition line.
 */
const MAX_LABEL_CHARS = 64

/** Client-supplied text, bounded. Empty reads as unknown so a series is never label-less. */
export function labelText(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) return "unknown"
  return trimmed.length <= MAX_LABEL_CHARS ? trimmed : trimmed.slice(0, MAX_LABEL_CHARS)
}
