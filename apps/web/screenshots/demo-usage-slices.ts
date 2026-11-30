// The demo fleet's traffic split: which share of each day every account, key, pool and model
// carries, and how much of it is metered. Split from `demo-usage.ts`, which turns these into the
// wire; scopes mirror `demo-keys-pools.ts`. All of it is invented.

/** A breakdown member: its share of traffic, and how its usage is billed. */
export interface Member {
  readonly id: string
  readonly label: string
  readonly share: number
  readonly billing: "metered" | "subscription"
}

export const ACCOUNTS: readonly Member[] = [
  { id: "demo-claude-1", label: "claude-max-1", share: 0.15, billing: "subscription" },
  { id: "demo-claude-2", label: "claude-max-2", share: 0.15, billing: "subscription" },
  { id: "demo-claude-3", label: "claude-max-3", share: 0.15, billing: "subscription" },
  { id: "demo-claude-4", label: "claude-max-4", share: 0.12, billing: "subscription" },
  { id: "demo-claude-5", label: "claude-max-5", share: 0.08, billing: "subscription" },
  { id: "demo-claude-6", label: "claude-pro-6", share: 0.02, billing: "subscription" },
  { id: "demo-chatgpt-1", label: "chatgpt-pro-1", share: 0.08, billing: "subscription" },
  { id: "demo-anthropic-api", label: "anthropic-api-team", share: 0.13, billing: "metered" },
  { id: "demo-openai-api", label: "openai-api-team", share: 0.07, billing: "metered" },
  { id: "demo-openrouter", label: "openrouter-bulk", share: 0.05, billing: "metered" },
]

/**
 * The metered fraction of traffic over the accounts a key or pool can reach, weighted by their
 * shares: a key that reaches only subscriptions has no metered spend, one that reaches only API
 * keys has no notional value. Scopes mirror `demo-keys-pools.ts`.
 */
export function meteredOver(accountIds: readonly string[] | "all"): number {
  const reach = ACCOUNTS.filter((a) => accountIds === "all" || accountIds.includes(a.id))
  const total = reach.reduce((s, a) => s + a.share, 0)
  const metered = reach.filter((a) => a.billing === "metered").reduce((s, a) => s + a.share, 0)
  return total === 0 ? 0 : metered / total
}

const CLAUDE_SUBS = [
  ...[1, 2, 3, 4, 5, 6].map((n) => `demo-claude-${n}`),
  // The pool's overflow account: reachable, so its metered spend counts.
  "demo-anthropic-api",
]
const API_FAILOVER = ["demo-anthropic-api", "demo-openai-api", "demo-openrouter"]

/** A breakdown row's source: its traffic share, metered fraction, and the last day it was used. */
export interface Slice {
  readonly id: string
  readonly label: string
  readonly share: number
  readonly metered: number
  /** Days before today of its last traffic; 0 is "still in use". */
  readonly lastUsedDaysAgo?: number
}

export interface KeySlice extends Slice {
  readonly owner: { readonly name: string; readonly kind: "person" | "service" } | null
  readonly tool: string | null
}

const key = (
  id: string,
  label: string,
  share: number,
  scope: readonly string[] | "all",
  owner: KeySlice["owner"],
  tool: string | null,
  lastUsedDaysAgo = 0,
): KeySlice => ({ id, label, share, metered: meteredOver(scope), owner, tool, lastUsedDaysAgo })

/** Shares sum to 1 while every key is live; `legacy-runner` went quiet when it was revoked. */
export const KEYS: readonly KeySlice[] = [
  key(
    "demo-key-ci",
    "team-ci",
    0.38,
    CLAUDE_SUBS,
    { name: "ci", kind: "service" },
    "github-actions",
  ),
  key(
    "demo-key-alice",
    "alice-laptop",
    0.21,
    CLAUDE_SUBS,
    { name: "alice", kind: "person" },
    "claude-code",
  ),
  key("demo-key-bob", "bob-opencode", 0.16, "all", { name: "bob", kind: "person" }, "opencode"),
  key(
    "demo-key-evals",
    "nightly-evals",
    0.14,
    API_FAILOVER,
    { name: "evals", kind: "service" },
    "eval-harness",
  ),
  key(
    "demo-key-codex",
    "codex-sandbox",
    0.09,
    ["demo-chatgpt-1"],
    { name: "carol", kind: "person" },
    "codex",
  ),
  key("demo-key-legacy", "legacy-runner", 0.02, "all", null, null, 13),
]

export const POOLS: readonly Slice[] = [
  { id: "demo-pool-claude", label: "claude-subs", share: 0.59, metered: meteredOver(CLAUDE_SUBS) },
  { id: "demo-pool-api", label: "api-failover", share: 0.14, metered: 1 },
]

export const MODELS: readonly Slice[] = [
  { id: "claude-sonnet-4-5", label: "claude-sonnet-4-5", share: 0.46, metered: 0.2 },
  { id: "claude-opus-4-1", label: "claude-opus-4-1", share: 0.22, metered: 0.1 },
  { id: "gpt-5-codex", label: "gpt-5-codex", share: 0.17, metered: 0.4 },
  { id: "claude-haiku-4-5", label: "claude-haiku-4-5", share: 0.15, metered: 0.5 },
]
