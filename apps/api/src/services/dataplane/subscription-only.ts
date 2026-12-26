import { createModelGlobMatcher, type ModelMatcher } from "../routing/model-globs"

/** A pattern with this in front takes models back out: `!gpt-oss-*`. */
export const EXCEPTION = "!"

/**
 * `SUBSCRIPTION_ONLY_MODELS`: the models no account may be billed for by the token. Price cannot name
 * them: of the 140 GPT and Claude ids OpenRouter listed on 2026-12-26, 49 cost at most $1/$5.
 *
 * Patterns name vendors and families, never one release, so a new model needs no edit. A pattern is
 * held against every spelling a gateway sells the model under ({@link soldName}, {@link atASegment}).
 * Undefined for an empty list: no rule.
 */
export function createSubscriptionOnlyMatcher(
  patterns: readonly string[],
): ModelMatcher | undefined {
  if (patterns.length === 0) return undefined
  const lower = patterns.map((pattern) => pattern.toLowerCase())
  const named = createModelGlobMatcher(lower.filter((pattern) => !pattern.startsWith(EXCEPTION)))
  const excepted = createModelGlobMatcher(
    lower
      .filter((pattern) => pattern.startsWith(EXCEPTION))
      .map((pattern) => pattern.slice(EXCEPTION.length)),
  )
  return (modelId) => {
    const name = soldName(modelId)
    return atASegment(name, named) && !atASegment(name, excepted)
  }
}

/**
 * `~OpenAI/GPT-6-Luna:batch` is `openai/gpt-6-luna`. Case, an alias mark (`~`), a `:variant`, an
 * `@preset` and an `@region` say how a gateway sells a model, never whose it is. OpenRouter answers to
 * an id in any case (`GET /api/v1/model/OPENAI/…`, read 2026-12-26).
 */
function soldName(modelId: string): string {
  const name = modelId.toLowerCase().replace(/^[~@]+/, "")
  const end = name.search(/[:@]/)
  return end === -1 ? name : name.slice(0, end)
}

/**
 * Whether the name matches from its start or from after any `/`: a gateway may put a name of its own
 * before the vendor's (`azure/gpt-…`, `@cf/openai/gpt-oss-…`), or leave the vendor's out. Read in
 * place, because the segments are the client's to choose and a copy of each is the square of them.
 */
function atASegment(name: string, matches: ModelMatcher): boolean {
  for (let from = 0; ; ) {
    if (matches(name, from)) return true
    const slash = name.indexOf("/", from)
    if (slash === -1) return false
    from = slash + 1
  }
}
