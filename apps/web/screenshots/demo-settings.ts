// The demo router's own housekeeping, for the Settings screen: scheduler runs, the audit trail and
// two egress proxies. Fake like the rest of the demo fleet; the addresses are RFC 5737 examples.
import type { AuditEvent, AuditPage } from "../src/lib/api/audit"
import type { EgressOverview } from "../src/lib/api/egress"
import type { TaskHealthRow } from "../src/lib/api/tasks"
import { accounts } from "./demo-fixture"
import { DAY, HOUR, iso, MINUTE } from "./demo-time"

const task = (
  name: string,
  intervalMinutes: number,
  agoMs: number,
  itemsProcessed: number,
  over: Partial<TaskHealthRow> = {},
): TaskHealthRow => ({
  task: name,
  intervalMinutes,
  health: "ok",
  lastRun: {
    startedAt: iso(-agoMs),
    finishedAt: iso(-agoMs + 900),
    outcome: "success",
    itemsProcessed,
    error: null,
  },
  lastSuccessAt: iso(-agoMs + 900),
  ...over,
})

/** `GET /tasks` — healthy but for one failing and one stale, the two states the table is for. */
export const tasks: { readonly tasks: readonly TaskHealthRow[] } = {
  tasks: [
    task("janitor_sweep", 15, 4 * MINUTE, 812),
    task("usage_rollup", 60, 22 * MINUTE, 3140),
    task("credential_keepalive", 3, MINUTE, 1),
    task("idle_account_probe", 360, 2 * HOUR, 6),
    task("model_catalog_refresh", 60, 31 * MINUTE, 10),
    task("plan_quota_read", 15, 9 * MINUTE, 0, {
      health: "failing",
      lastRun: {
        startedAt: iso(-9 * MINUTE),
        finishedAt: iso(-9 * MINUTE + 10_000),
        outcome: "failed",
        itemsProcessed: 0,
        error: "upstream did not answer within its deadline",
      },
      lastSuccessAt: iso(-3 * HOUR),
    }),
    task("usage_weekly_report", 10_080, 9 * DAY, 1, { health: "stale" }),
  ],
}

const event = (
  id: string,
  kind: string,
  subjectType: string,
  subjectId: string,
  agoMs: number,
  over: Partial<AuditEvent> = {},
): AuditEvent => ({
  id,
  kind,
  subjectType,
  subjectId,
  detail: null,
  actor: "ops@example.com",
  actorKind: "session",
  actorSays: null,
  clientIp: "192.0.2.10",
  userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
  requestId: `req-${id}`,
  createdAt: iso(-agoMs),
  ...over,
})

/** `GET /audit` */
export const audit: AuditPage = {
  limit: 50,
  events: [
    event("a1", "key.viewed", "key", "8d0a5e0e-0c53-4a55-9a5e-1f7d4c3b2a10", 12 * MINUTE),
    event("a2", "account.updated", "account", "2b0f6c1d-7a44-4f0e-8d1c-5e9a3b7c6d20", 2 * HOUR, {
      detail: { priority: { from: 3, to: 1 } },
    }),
    event("a3", "pool.created", "pool", "5c9e7b3a-1d22-4b6f-a0c8-9f4e2d1b8a30", 5 * HOUR, {
      actor: "admin-api-token",
      actorKind: "api_token",
      actorSays: "provision-script",
    }),
    event("a4", "settings.changed", "settings", "price_overrides", DAY),
    event("a5", "admin.login", "admin", "ops@example.com", DAY + HOUR),
  ],
}

const [first, second] = accounts

/** `GET /egress-proxies` */
export const egress: EgressOverview = {
  configured: true,
  vendors: [{ vendor: "webshare", state: "ok", complete: true, error: null }],
  proxies: [first, second].flatMap((account, index) =>
    account === undefined
      ? []
      : [
          {
            vendor: "webshare",
            id: `d-${index + 1}`,
            address: `198.51.100.${10 + index}:8080`,
            location: "Ashburn, US",
            country: "US",
            city: "Ashburn",
            valid: true,
            lastVerifiedAt: iso(-20 * MINUTE),
            accounts: [{ id: account.id, label: account.label }],
          },
        ],
  ),
  assigned: [first, second].flatMap((account, index) =>
    account === undefined
      ? []
      : [
          {
            account,
            address: `198.51.100.${10 + index}:8080`,
            vendor: "webshare",
            vendorId: `d-${index + 1}`,
            country: "US",
            replace: "on-failure" as const,
            listed: true,
            valid: true,
            health: {
              outcome: index === 0 ? ("ok" as const) : ("timeout" as const),
              status: index === 0 ? 200 : null,
              latencyMs: index === 0 ? 142 : null,
              consecutiveFailures: index,
              lastCheckedAt: iso(-3 * MINUTE),
              lastOkAt: iso(-3 * MINUTE - index * HOUR),
              repair: "idle" as const,
              lastSwapAt: null,
              swaps: 0,
            },
          },
        ],
  ),
}
