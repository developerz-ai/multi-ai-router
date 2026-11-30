import type { ApiKeyView, PoolMemberView, PoolView } from "../src/lib/api/types"
import { DAY, HOUR, iso, MINUTE } from "./demo-time"

// The demo fleet's router keys and pools. Fake like the rest: a prefix is a display stub, never
// the start of a value that exists anywhere.

const key = (over: Partial<ApiKeyView> & Pick<ApiKeyView, "id" | "name" | "prefix">) => ({
  owner: null,
  ownerKind: null,
  tool: null,
  purpose: null,
  scope: { kind: "all" as const, poolIds: [], accountIds: [] },
  rateLimit: null,
  expiresAt: null,
  revoked: false,
  revokedAt: null,
  lastUsedAt: iso(-3 * MINUTE),
  createdAt: iso(-75 * DAY),
  updatedAt: iso(-4 * DAY),
  ...over,
})

/** `GET /keys` — people and services, one scoped to an account list, one revoked, one expiring. */
export const keys: readonly ApiKeyView[] = [
  key({
    id: "demo-key-ci",
    name: "team-ci",
    prefix: "mar_demo_c1",
    owner: "ci",
    ownerKind: "service",
    tool: "github-actions",
    purpose: "PR review bots",
    scope: { kind: "pools", poolIds: ["demo-pool-claude"], accountIds: [] },
    rateLimit: { requests: 600, windowSeconds: 60 },
  }),
  key({
    id: "demo-key-alice",
    name: "alice-laptop",
    prefix: "mar_demo_a1",
    owner: "alice",
    ownerKind: "person",
    tool: "claude-code",
    scope: { kind: "pools", poolIds: ["demo-pool-claude"], accountIds: [] },
  }),
  key({
    id: "demo-key-bob",
    name: "bob-opencode",
    prefix: "mar_demo_b1",
    owner: "bob",
    ownerKind: "person",
    tool: "opencode",
    lastUsedAt: iso(-40 * MINUTE),
  }),
  key({
    id: "demo-key-evals",
    name: "nightly-evals",
    prefix: "mar_demo_e1",
    owner: "evals",
    ownerKind: "service",
    tool: "eval-harness",
    purpose: "benchmark sweep",
    scope: { kind: "pools", poolIds: ["demo-pool-api"], accountIds: [] },
    rateLimit: { requests: 120, windowSeconds: 60 },
    expiresAt: iso(3 * DAY),
    lastUsedAt: iso(-9 * HOUR),
  }),
  key({
    id: "demo-key-codex",
    name: "codex-sandbox",
    prefix: "mar_demo_x1",
    owner: "carol",
    ownerKind: "person",
    tool: "codex",
    scope: { kind: "accounts", poolIds: [], accountIds: ["demo-chatgpt-1"] },
    lastUsedAt: iso(-2 * HOUR),
  }),
  key({
    id: "demo-key-legacy",
    name: "legacy-runner",
    prefix: "mar_demo_l1",
    revoked: true,
    revokedAt: iso(-12 * DAY),
    lastUsedAt: iso(-13 * DAY),
    createdAt: iso(-210 * DAY),
    updatedAt: iso(-12 * DAY),
  }),
]

const member = (
  accountId: string,
  label: string,
  provider: PoolMemberView["provider"],
  status: PoolMemberView["status"],
  priority: number,
): PoolMemberView => ({ accountId, label, provider, status, weight: 1, priority })

const claude = (n: number, status: PoolMemberView["status"]) =>
  member(`demo-claude-${n}`, `claude-max-${n}`, "anthropic-oauth", status, n)

/** `GET /pools` — the subscription pool overflowing onto a metered key, and a metered failover chain. */
export const pools: readonly PoolView[] = [
  {
    id: "demo-pool-claude",
    name: "claude-subs",
    policy: "quota-aware",
    overflowAccountId: "demo-anthropic-api",
    members: [
      claude(1, "active"),
      claude(2, "active"),
      claude(3, "cooling_down"),
      claude(4, "active"),
      claude(5, "exhausted"),
      member("demo-claude-6", "claude-pro-6", "anthropic-oauth", "needs_reauth", 6),
      // The overflow account is a member too: it is parked until every subscription is held.
      member("demo-anthropic-api", "anthropic-api-team", "anthropic-api", "active", 7),
    ],
    createdAt: iso(-110 * DAY),
    updatedAt: iso(-2 * DAY),
    revision: "demo-1",
  },
  {
    id: "demo-pool-api",
    name: "api-failover",
    policy: "priority-failover",
    overflowAccountId: null,
    members: [
      member("demo-anthropic-api", "anthropic-api-team", "anthropic-api", "active", 1),
      member("demo-openai-api", "openai-api-team", "openai-api", "active", 2),
      member("demo-openrouter", "openrouter-bulk", "openrouter", "active", 3),
    ],
    createdAt: iso(-100 * DAY),
    updatedAt: iso(-9 * DAY),
    revision: "demo-1",
  },
]
