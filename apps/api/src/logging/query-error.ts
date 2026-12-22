/**
 * Drizzle words a failed statement as `Failed query: <sql>\nparams: <bound values>`, and the values
 * are whatever was being read or written: an OAuth `state`, a credential envelope, a CSRF token.
 * The statement is the diagnostic half; the values are dropped from the error itself, before it is
 * logged or captured.
 *
 * Done on the object because its text cannot be parsed back: a value may hold a newline or a line
 * that looks like a stack frame. `redact-patterns.ts` keeps the pattern for text already flattened.
 */
const STATEMENT_PREFIX = "Failed query: "

export function dropQueryParams(error: unknown): void {
  const seen = new Set<unknown>()
  const pending: unknown[] = [error]
  while (pending.length > 0) {
    const next = pending.pop()
    if (!(next instanceof Error) || seen.has(next)) continue
    seen.add(next)
    dropOwnParams(next)
    pending.push(next.cause)
    if (next instanceof AggregateError) pending.push(...next.errors)
  }
}

function dropOwnParams(error: Error): void {
  if (!("query" in error) || typeof error.query !== "string") return
  const { message, stack } = error
  const statement = `${STATEMENT_PREFIX}${error.query}`
  if (!message.startsWith(`${statement}\n`)) return
  error.message = statement
  // An uncaught error is printed with its own fields.
  if ("params" in error) error.params = []
  // A replacer function: a statement holds `$1`, which a replacement string would expand.
  if (stack !== undefined) error.stack = stack.replace(message, () => statement)
}
