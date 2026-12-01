import type { PoolView } from "./api/pool-types"
import type { AccountView, ApiKeyView } from "./api/types"
import type { AttentionRow } from "./overview-attention"

// Pure half of the command palette: what can be run, in what order, and which
// key presses mean what. No queries, no clock read, no navigation. The shell
// injects loaded rows and calls back into the existing authorized flows.

export type PaletteCommandKind =
  | "page"
  | "account"
  | "pool"
  | "key"
  | "reconnect"
  | "recheck"
  | "recheckAll"

export interface PaletteCommand {
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly group: "Suggested" | "Pages" | "Accounts" | "Pools" | "Keys"
  readonly kind: PaletteCommandKind
  /** Where navigation-type commands land. Action-type commands carry their subject in `id`. */
  readonly href?: string
  /** Destructive commands open the route's own confirmation rather than running here. */
  readonly destructive?: boolean
}

export interface PaletteInput {
  readonly pages: readonly { readonly path: string; readonly label: string }[]
  readonly accounts: readonly AccountView[]
  readonly pools: readonly PoolView[]
  readonly keys: readonly ApiKeyView[]
  readonly attention: readonly AttentionRow[]
}

export type GlobalShortcut = "open" | "recheckAll"

const MAX_RESULTS = 8

export const PALETTE_PAGES: readonly { readonly path: string; readonly label: string }[] = [
  { path: "/", label: "Overview" },
  { path: "/accounts", label: "Accounts" },
  { path: "/pools", label: "Pools" },
  { path: "/keys", label: "Keys" },
  { path: "/usage", label: "Usage" },
  { path: "/settings", label: "Settings" },
]

/** The empty query is a to-do list: urgent inbox items, then Re-check all. */
export function emptySuggestions(input: PaletteInput): readonly PaletteCommand[] {
  const urgent: readonly PaletteCommand[] = input.attention
    .filter((row) => row.urgent)
    .map((row) => ({
      id: `suggestion:${row.account.id}:${row.kind}`,
      title: `${row.action.label} ${row.account.label}`,
      detail: row.text,
      group: "Suggested" as const,
      kind: (row.kind === "exhausted" ? "recheck" : "reconnect") as PaletteCommandKind,
      href: row.action.href,
    }))
  const suggestions: readonly PaletteCommand[] = [
    ...urgent,
    {
      id: "recheck-all",
      title: "Re-check all",
      detail: "Clear breaker marks on every account",
      group: "Suggested",
      kind: "recheckAll",
    },
  ]
  return suggestions.slice(0, MAX_RESULTS)
}

/** Every navigable thing in the console, derived from the same loaded rows the screens use. */
export function paletteCommands(input: PaletteInput): readonly PaletteCommand[] {
  const pages = input.pages.map((page) => ({
    id: `page:${page.path}`,
    title: page.label,
    detail: page.path,
    group: "Pages" as const,
    kind: "page" as PaletteCommandKind,
    href: page.path,
  }))
  const accounts = input.accounts.map((account) => ({
    id: `account:${account.id}`,
    title: account.label,
    detail: `${account.provider} · ${account.status}`,
    group: "Accounts" as const,
    kind: (account.status === "needs_reauth" ? "reconnect" : "account") as PaletteCommandKind,
    href:
      account.status === "needs_reauth"
        ? `/accounts?reconnect=${encodeURIComponent(account.id)}`
        : `/accounts?account=${encodeURIComponent(account.id)}`,
  }))
  const pools = input.pools.map((pool) => ({
    id: `pool:${pool.id}`,
    title: pool.name,
    detail: `${pool.members.length} member${pool.members.length === 1 ? "" : "s"}`,
    group: "Pools" as const,
    kind: "pool" as PaletteCommandKind,
    href: `/pools?pool=${encodeURIComponent(pool.id)}`,
  }))
  const keys = input.keys.map((key) => ({
    id: `key:${key.id}`,
    title: key.name,
    detail: `${key.prefix}… · ${key.revoked ? "revoked" : "active"}`,
    group: "Keys" as const,
    kind: "key" as PaletteCommandKind,
    href: `/keys?reveal=${encodeURIComponent(key.id)}`,
  }))

  // Action commands reuse the screens' authorized deep links. Destructive ones
  // carry a flag so the palette hands them to an existing confirmation.
  const actions: PaletteCommand[] = [
    ...input.accounts.flatMap((account): PaletteCommand[] => [
      {
        id: `test:${account.id}`,
        title: `Test ${account.label}`,
        detail: "Send a minimal request to this account",
        group: "Accounts",
        kind: "account",
        href: `/accounts?test=${encodeURIComponent(account.id)}`,
      },
      {
        id: `delete:${account.id}`,
        title: `Delete ${account.label}`,
        detail: "Opens the account deletion confirmation",
        group: "Accounts",
        kind: "account",
        destructive: true,
        href: `/accounts?delete=${encodeURIComponent(account.id)}`,
      },
    ]),
    ...input.keys.map(
      (key): PaletteCommand => ({
        id: `copy:${key.id}`,
        title: `Copy ${key.name}`,
        detail: "Copy this router key to the clipboard",
        group: "Keys",
        kind: "key",
        href: `/keys?copy=${encodeURIComponent(key.id)}`,
      }),
    ),
    ...input.keys.map(
      (key): PaletteCommand => ({
        id: `revoke:${key.id}`,
        title: `Revoke ${key.name}`,
        detail: "Opens the key revocation confirmation",
        group: "Keys",
        kind: "key",
        destructive: true,
        href: `/keys?revoke=${encodeURIComponent(key.id)}`,
      }),
    ),
    {
      id: "mint:key",
      title: "Create key",
      detail: "Open the new router key form",
      group: "Keys",
      kind: "key",
      href: "/keys?create=1",
    },
  ]
  return [...pages, ...accounts, ...pools, ...keys, ...actions]
}

/**
 * Match on a subsequence of the title, with bonuses for prefix, whole words and
 * adjacency. Ties break on the command's id, so a result set is stable across
 * polling updates that reorder the loaded rows.
 */
export function rankCommands(
  commands: readonly PaletteCommand[],
  query: string,
  limit = MAX_RESULTS,
): readonly PaletteCommand[] {
  const needle = query.trim().toLocaleLowerCase()
  if (needle === "") return commands.slice(0, limit)
  return commands
    .map((command) => ({ command, score: fuzzyScore(command.title.toLocaleLowerCase(), needle) }))
    .filter((entry): entry is { command: PaletteCommand; score: number } => entry.score !== null)
    .sort((a, b) => b.score - a.score || a.command.id.localeCompare(b.command.id))
    .slice(0, limit)
    .map((entry) => entry.command)
}

function fuzzyScore(haystack: string, needle: string): number | null {
  let cursor = 0
  let score = 0
  let previous = -2
  for (const char of needle) {
    const found = haystack.indexOf(char, cursor)
    if (found === -1) return null
    score += 10
    if (found === 0) score += 12
    if (found === previous + 1) score += 8
    if (found > 0 && /[\s\-_/:.]/.test(haystack[found - 1] ?? "")) score += 6
    previous = found
    cursor = found + 1
  }
  // A shorter title that matches the same way is the tighter match.
  return score - haystack.length / 10
}

/** Text-entry targets own their keystrokes: palette shortcuts never steal them. */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  return target.matches("input, textarea, select")
}

/**
 * Global shortcuts. Cmd/Ctrl+K opens the palette; Shift+R reuses Re-check all.
 * Plain "r" is deliberately not a shortcut — typing into a page must stay quiet.
 */
export function globalShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  target: EventTarget | null = null,
): GlobalShortcut | null {
  if (isTextEntry(target) || event.altKey) return null
  if (event.key.toLowerCase() === "k" && !event.shiftKey && (event.metaKey || event.ctrlKey)) {
    return "open"
  }
  if (event.key === "R" && event.shiftKey && !event.metaKey && !event.ctrlKey) return "recheckAll"
  return null
}
