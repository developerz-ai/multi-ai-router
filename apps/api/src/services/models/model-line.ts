/**
 * **Which listed ids are a newer version of a model an account already names.**
 *
 * An id is read as its **line** and its **version**: `tencent/hy4-flash` and `tencent/hy4.1-flash`
 * are one line at 4 and 4.1, `openai/gpt-6.2-sol` and `openai/gpt-6.3-astra` are two lines. The
 * vendor prefix and the variant (`:free`, `:batch`, `:tee`) are part of the line, because each is
 * another price or another endpoint: a bare name never brings in a variant, nor a variant the bare
 * name.
 *
 * What is refused, since a wrong guess puts a name on an account nobody chose, and a refusal only
 * leaves the list as it is: an id that says it is unfinished or names whatever is newest (`preview`,
 * `latest`), one with no version, and one whose version cannot be told (two of them, or a glued `52`).
 *
 * A dated id (`-1214`) may be a release of its own or a second name for the plain one, and its digits
 * cannot say which: `-0115` follows `-1214` across a new year. The day the upstream listed each id
 * can, so a dated id counts only where the listing dates both. Pure.
 */

/** When the upstream says it published each id, epoch seconds. An id it does not date is absent. */
export type ListedAt = ReadonlyMap<string, number>

interface ModelVersion {
  readonly id: string
  readonly line: string
  /** `6.3` is `[6, 3]`. Never empty. */
  readonly version: readonly number[]
  readonly dated: boolean
}

/** Words that say an id is not a finished release, or names whatever is newest. */
const UNFINISHED: ReadonlySet<string> = new Set([
  "alpha",
  "auto",
  "beta",
  "canary",
  "exp",
  "experimental",
  "latest",
  "nightly",
  "preview",
  "rc",
  "reserve",
  "review",
  "test",
])

const MONTH = "(?:0[1-9]|1[0-2])"
const DAY = "(?:0[1-9]|[12]\\d|3[01])"
/** `2026-10-17`, `08-2024`: stamps wherever they stand. */
const FULL_STAMPS = [
  new RegExp(`-\\d{4}-${MONTH}-${DAY}(?=-|$)`),
  new RegExp(`-${MONTH}-20\\d{2}(?=-|$)`),
]
/** `-10-15` also reads as a version (`x-11-17`), so it is a stamp only after one of its own. */
const MONTH_DAY = new RegExp(`-${MONTH}-${DAY}(?=-|$)`, "g")
/** `20261017`, `261017`, `1017`. */
const COMPACT_STAMP = /-(?:\d{8}|\d{6}|\d{4})(?=-|$)/

/** An optional letter prefix (`v4`, `k3.1`, `hy4`), then one to three dotted numbers. */
const VERSION_TOKEN = /^([a-z]*)(\d{1,2}(?:\.\d{1,2}){0,2})$/
const MINOR_TOKEN = /^\d{1,2}$/
/** Letter prefixes whose number is a precision, not a version. */
const PRECISIONS: ReadonlySet<string> = new Set(["fp", "int", "nvfp", "q", "w"])
/** No product has a major this high: `gpt-52` is 5.2 with its dot lost. */
const MAX_MAJOR = 20

interface VersionAt {
  readonly version: readonly number[]
  /** The letters the number was glued to, kept in the line's name; `v` says nothing. */
  readonly prefix: string
  readonly at: number
  readonly length: number
}

/** Every version among an id's dash-separated tokens, left to right; `5-5` is one. */
function versionsIn(tokens: readonly string[]): VersionAt[] {
  const found: VersionAt[] = []
  for (let at = 0; at < tokens.length; at += 1) {
    const [, prefix = "", digits] = VERSION_TOKEN.exec(tokens[at] ?? "") ?? []
    if (digits === undefined || PRECISIONS.has(prefix)) continue
    const version = digits.split(".").map(Number)
    const next = tokens[at + 1]
    const dashed = version.length === 1 && next !== undefined && MINOR_TOKEN.test(next)
    if (dashed) version.push(Number(next))
    const length = dashed ? 2 : 1
    found.push({ version, prefix: prefix === "v" ? "" : prefix, at, length })
    at += length - 1
  }
  return found
}

function withoutStamp(name: string): string {
  for (const stamp of FULL_STAMPS) if (stamp.test(name)) return name.replace(stamp, "")
  for (const match of name.matchAll(MONTH_DAY)) {
    const before = name.slice(0, match.index)
    if (versionsIn(before.split("-")).length > 0)
      return before + name.slice(match.index + match[0].length)
  }
  return name.replace(COMPACT_STAMP, "")
}

/** An id's line and version, or null where it names no finished, readable one. */
function versionOf(id: string): ModelVersion | null {
  const lower = id.trim().toLowerCase()
  const slash = lower.lastIndexOf("/") + 1
  const vendor = lower.slice(0, slash)
  const tail = lower.slice(slash)
  const cut = tail.search(/[:@[]/)
  const name = cut < 0 ? tail : tail.slice(0, cut)
  const suffix = cut < 0 ? "" : tail.slice(cut)
  // `@20251001` is a date stamp in Vertex's spelling, not another endpoint.
  const variant = suffix.replace(/^@\d{8}/, "")
  // `~vendor/x-latest` is an alias that moves by itself.
  if (vendor.startsWith("~")) return null
  if (`${name}${variant}`.split(/[^a-z]+/).some((word) => UNFINISHED.has(word))) return null

  const plain = withoutStamp(name)
  const tokens = plain.split("-")
  const [found, second] = versionsIn(tokens)
  if (found === undefined || second !== undefined || (found.version[0] ?? 0) >= MAX_MAJOR)
    return null
  const rest = [
    ...tokens.slice(0, found.at),
    ...(found.prefix === "" ? [] : [found.prefix]),
    ...tokens.slice(found.at + found.length),
  ].join("-")
  if (rest === "") return null
  return {
    id,
    line: `${vendor}${rest}${variant}`,
    version: found.version,
    dated: plain !== name || variant !== suffix,
  }
}

/** Part by part as numbers: 6.10 is above 6.9, and 5 equals 5.0. */
function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let part = 0; part < Math.max(a.length, b.length); part += 1) {
    const difference = (a[part] ?? 0) - (b[part] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

const DAY_SECONDS = 86_400

/**
 * Whole UTC days from `than`'s listing to `next`'s, or null where either has no date. Days, because
 * a vendor lists a family in one go and in any order: `claude-mythos-5.1` stands seconds before `-5`.
 */
function daysAfter(next: ModelVersion, than: ModelVersion, listedAt: ListedAt): number | null {
  const [nextAt, thanAt] = [listedAt.get(next.id), listedAt.get(than.id)]
  if (nextAt === undefined || thanAt === undefined) return null
  return Math.floor(nextAt / DAY_SECONDS) - Math.floor(thanAt / DAY_SECONDS)
}

/**
 * Is `next` a later version than `than`, both of one line? By number, and never one published
 * earlier (`grok-4.20` came out before `grok-4.7`). Where either id is dated, by the day alone, at
 * the same number or a higher one.
 */
function isLater(next: ModelVersion, than: ModelVersion, listedAt: ListedAt): boolean {
  const order = compareVersions(next.version, than.version)
  const days = daysAfter(next, than, listedAt)
  if (next.dated || than.dated) return order >= 0 && days !== null && days > 0
  return order > 0 && (days === null || days >= 0)
}

/**
 * Is an id a release the shipped table is too old to name? `newer`: above every shipped version of
 * its line. `new-line`: of a line neither the table nor the account's rows hold. Null: another
 * spelling of a model already listed, an older one, or no finished release at all. By number alone,
 * so only for an id the account then proves by answering.
 */
export function releaseCheck(
  shipped: readonly string[],
  listed: readonly string[],
): (id: string) => "newer" | "new-line" | null {
  const versions = (ids: readonly string[]) =>
    ids.map(versionOf).filter((version) => version !== null)
  const known = versions(shipped)
  const rows = versions(listed)
  return (id) => {
    const next = versionOf(id)
    if (next === null) return null
    const against = (than: ModelVersion) => compareVersions(next.version, than.version)
    const sameLine = (than: ModelVersion) => than.line === next.line
    const [shippedLine, listedLine] = [known.filter(sameLine), rows.filter(sameLine)]
    if (listedLine.some((than) => against(than) === 0)) return null
    if (shippedLine.length + listedLine.length === 0) return "new-line"
    return shippedLine.every((than) => against(than) > 0) ? "newer" : null
  }
}

/**
 * The ids of `listed`, none of them `named`, that are a newer version of one `named` holds, and that
 * nothing `named` is newer than: an account on 4.2 is not handed 4.1 because it also names 4. Each id
 * is read once, because this runs under the account's row lock and an aggregator account can name
 * hundreds.
 */
export function newerVersions(
  named: readonly string[],
  listed: readonly string[],
  listedAt: ListedAt,
): string[] {
  const lines = new Map<string, ModelVersion[]>()
  for (const id of named) {
    const version = versionOf(id)
    if (version === null) continue
    const line = lines.get(version.line)
    if (line === undefined) lines.set(version.line, [version])
    else line.push(version)
  }
  const held = new Set(named)
  return listed.filter((id) => {
    if (held.has(id)) return false
    const next = versionOf(id)
    const own = next === null ? undefined : lines.get(next.line)
    if (next === null || own === undefined) return false
    return (
      own.some((than) => isLater(next, than, listedAt)) &&
      !own.some((than) => isLater(than, next, listedAt))
    )
  })
}
