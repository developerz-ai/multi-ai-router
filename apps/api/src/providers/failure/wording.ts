/**
 * What a wording rule may read of an upstream's message (`classify.ts`). The words are the provider's
 * and the values quoted among them the client's; only the first may decide an account.
 */

/**
 * The longest message a wording rule reads. Every provenance sentence a rule here was written from is
 * under 200 characters; past this is a gateway's HTML page or an echoed request, and an unbounded
 * read hands a quadratic regex 64 KB of upstream-controlled text on the event loop. A safety bound on
 * regex input, not a tunable: no reading changes with it.
 */
const WORDING_MAX_CHARS = 2048

/** Where a quoted value may begin: an apostrophe follows a letter (`You've`), an opening `'` never. */
const OPENING_QUOTE = /["`“‘]|(?<!\w)'/
/** Every quote mark, which an apostrophe inside a word (`it's`) is not. */
const QUOTE_MARK = /["`“”‘]|(?<!\w)['’]|['’](?!\w)/g
const CLOSING_QUOTE: Readonly<Record<string, string>> = {
  '"': '"',
  "`": "`",
  "“": "”",
  "‘": "’",
  "'": "'",
}

/**
 * The text a wording rule may take as the provider's own: capped, without what it quotes. Quoted text
 * is an echo — a model name, a field, a whole prompt printed back — and the client chose it, so a
 * client that writes `insufficient balance` must never read as a dead balance
 * (docs/idea/05-routing-and-failover.md).
 *
 * The value may hold quotes, apostrophes and newlines of its own, so where it ends is a guess unless
 * the message holds one opening quote, the one that closes it, and no other. Then the text after it is
 * the provider's too. In every other case everything after the first quote is the client's, which costs
 * least: read span by span, `'it's credit balance is too low'` parked every account one request was
 * tried on. The classification still carries the upstream's whole message; only the verdict is shielded.
 */
export function wordingOf(message: string | undefined): string | undefined {
  if (message === undefined) return undefined
  const read = message.slice(0, WORDING_MAX_CHARS)
  const start = read.search(OPENING_QUOTE)
  if (start === -1) return read.trim()
  const before = read.slice(0, start)
  const [open, close, ...more] = [...read.slice(start).matchAll(QUOTE_MARK)]
  const closed =
    close !== undefined &&
    more.length === 0 &&
    close[0] === CLOSING_QUOTE[open?.[0] ?? ""] &&
    message.length <= WORDING_MAX_CHARS
  return (closed ? `${before} ${read.slice(start + close.index + 1)}` : before).trim()
}

/**
 * The same text with the words between two quoted values kept, for an `invalid-request` rule alone:
 * that verdict holds no account and no model, and Groq's `'messages.0' : … property 'reasoning' is
 * unsupported` says what it says between two of them.
 */
const QUOTED_SPANS = /"[^"]*"|`[^`]*`|“[^”]*”|‘[^’]*’|(?<!\w)'[^'\n]*'(?!\w)/g

export function wordingAmongQuotes(message: string | undefined): string | undefined {
  return message?.slice(0, WORDING_MAX_CHARS).replace(QUOTED_SPANS, " ").trim()
}
