import type { ApiKeyView } from "./api/types"
import { formatRelative } from "./format"

/** "owner · tool" — whichever halves the key carries, or `null` when it carries neither. */
export function attributionLine(key: Pick<ApiKeyView, "owner" | "tool">): string | null {
  const parts = [key.owner, key.tool].filter((part): part is string => part !== null)
  return parts.length === 0 ? null : parts.join(" · ")
}

/**
 * Who a destructive action on this key breaks, by name: "sam-laptop (Sam · Claude Code, used 35m
 * ago)". The last use is what tells the operator whether anyone is still holding it.
 */
export function whoBreaks(
  key: Pick<ApiKeyView, "name" | "owner" | "tool" | "lastUsedAt">,
  nowMs: number,
): string {
  const who = attributionLine(key) ?? "no owner or tool recorded"
  const used =
    key.lastUsedAt === null ? "never used" : `used ${formatRelative(key.lastUsedAt, nowMs)}`
  return `${key.name} (${who}, ${used})`
}

/** The stored display prefix and a mask. The value itself only ever arrives through a reveal. */
export function maskedValue(key: Pick<ApiKeyView, "prefix">): string {
  return `${key.prefix}…••••`
}

/**
 * The usage page narrowed to this key's attribution. The page filters by owner and tool, not by
 * key id, so an unattributed key opens it unfiltered, where the by-key breakdown names it.
 */
export function keyUsageHref(key: Pick<ApiKeyView, "owner" | "tool">): string {
  const params = new URLSearchParams()
  if (key.owner !== null) params.set("owner", key.owner)
  if (key.tool !== null) params.set("tool", key.tool)
  const query = params.toString()
  return query === "" ? "/usage" : `/usage?${query}`
}
