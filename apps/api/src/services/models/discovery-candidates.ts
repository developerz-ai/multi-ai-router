import { splitContextTag } from "../routing/context-tag"
import type { ListedAt } from "./model-line"

/**
 * Which ids are worth one request to an account whose provider has no model listing. Pure.
 *
 * No id is ever made up here, no version number guessed: each was written by the provider's own
 * client or by another provider's listing. Whether the account serves it is for the account to say
 * (`discovery.ts`).
 */

/** What another account's own endpoint listed. */
export interface NeighbourListing {
  readonly listed: readonly string[]
  readonly listedAt?: ListedAt
}

/** `releaseCheck` for one account. */
export type ReleaseCheck = (id: string) => "newer" | "new-line" | null

/** The model behind a name that may carry a client's context tag (`claude-opus-5-6[1m]`). */
export function untagged(id: string): string {
  return splitContextTag(id)?.base ?? id
}

const DOT_IN_VERSION = /(\d)\.(?=\d)/g
/** `:free`, `@20261001`, `[1m]`: another price or endpoint, so never the plain model. */
const VARIANT = /[:@[]/
const DAY_SECONDS = 86_400

interface Translated {
  readonly from: string
  readonly to: string
}

/**
 * New models another listing names, in the spelling this account's provider answers to.
 *
 * A gateway writes `vendor/model-5.6` where the vendor writes `model-5-6`. The two edits (drop the
 * prefix, dash the version) are trusted only where the same listing proves them: under one prefix and
 * one way of writing versions, some id must already translate to a model this account lists.
 *
 * A higher version of a known line is a candidate whatever its date. A line nobody knows is one only
 * if the listing dates it to a later day than every proven id: a gateway also lists the vendor's
 * retired lines, and those are not news.
 */
export function translatedCandidates(
  { listed, listedAt }: NeighbourListing,
  known: ReadonlySet<string>,
  serves: (id: string) => boolean,
  check: ReleaseCheck,
): readonly string[] {
  const spellings = new Map<string, Translated[]>()
  for (const from of listed) {
    if (VARIANT.test(from)) continue
    const slash = from.lastIndexOf("/") + 1
    const tail = from.slice(slash)
    const to = tail.replace(DOT_IN_VERSION, "$1-")
    if (!serves(to)) continue
    const spelling = `${from.slice(0, slash)} ${to === tail ? "dashed" : "dotted"}`
    spellings.set(spelling, [...(spellings.get(spelling) ?? []), { from, to }])
  }

  const dayOf = ({ from }: Translated): number => {
    const at = listedAt?.get(from)
    return at === undefined ? Number.NaN : Math.floor(at / DAY_SECONDS)
  }
  return [...spellings.values()].flatMap((ids) => {
    const proven = ids.filter(({ to }) => known.has(to))
    if (proven.length === 0) return []
    // `NaN` where any of them has no date: then no line can be told to be later, and none is.
    const latest = Math.max(...proven.map(dayOf))
    return ids
      .filter((id) => {
        const standing = check(id.to)
        return standing === "newer" || (standing === "new-line" && dayOf(id) > latest)
      })
      .map(({ to }) => to)
  })
}
