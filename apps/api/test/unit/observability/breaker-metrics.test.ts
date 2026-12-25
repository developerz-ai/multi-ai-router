import { describe, expect, test } from "bun:test"
import { createLogger, type Logger } from "../../../src/logging/logger"
import { createRuntimeMetrics } from "../../../src/observability"
import { createHealthStore } from "../../../src/services/dataplane"
import { account, catalog } from "../dataplane/fixtures"

/**
 * The breaker's own phase, and the half-open gate's admit/refuse count, seen from outside the
 * process.
 *
 * Before these, `router_accounts{status="cooling_down"}` was the only signal an operator had, and
 * it cannot answer either question a dashboard actually needs: whether a cooling account's reset
 * has already passed (a `429` a client keeps hitting is different from a probe that has not fired
 * yet), and whether the one-probe gate (`HealthStore.admitProbe`) is admitting or turning every
 * other request away while it waits.
 */

const SILENT: Logger = createLogger({ level: "error", write: () => {} })
const NOW = new Date("2026-07-27T12:00:00.000Z")

describe("router_breaker_state", () => {
  test("a healthy account reads closed=1 and every other phase zeroed", () => {
    const metrics = createRuntimeMetrics({
      catalog: catalog([account("acct-1")]),
      health: createHealthStore(),
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => NOW,
    })
    const body = metrics.expose()

    expect(body).toContain('router_breaker_state{account_id="acct-1",phase="closed"} 1')
    expect(body).toContain('router_breaker_state{account_id="acct-1",phase="open"} 0')
    expect(body).toContain('router_breaker_state{account_id="acct-1",phase="half-open"} 0')
    expect(body).toContain('router_breaker_state{account_id="acct-1",phase="blocked"} 0')
  })

  test("a tripped account reads open until its reset passes, then half-open", () => {
    const health = createHealthStore()
    health.recordFailure(
      "acct-1",
      { kind: "rate-limited", retryAfterSeconds: 60, message: "rate limited" },
      NOW,
    )
    const metrics = createRuntimeMetrics({
      catalog: catalog([account("acct-1")]),
      health,
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => NOW,
    })

    expect(metrics.expose()).toContain('router_breaker_state{account_id="acct-1",phase="open"} 1')

    const past = new Date(NOW.getTime() + 61_000)
    const later = createRuntimeMetrics({
      catalog: catalog([account("acct-1")]),
      health,
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => past,
    })
    expect(later.expose()).toContain(
      'router_breaker_state{account_id="acct-1",phase="half-open"} 1',
    )
  })

  test("exhausted reads blocked, never open — the two must never be conflated", () => {
    const health = createHealthStore()
    health.recordFailure("acct-1", { kind: "credits-exhausted", message: "out of credits" }, NOW)
    const metrics = createRuntimeMetrics({
      catalog: catalog([account("acct-1")]),
      health,
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => NOW,
    })
    const body = metrics.expose()

    expect(body).toContain('router_breaker_state{account_id="acct-1",phase="blocked"} 1')
    expect(body).toContain('router_breaker_state{account_id="acct-1",phase="open"} 0')
  })

  test("a deleted account's phase is not left reporting stale — the gauge is cleared per scrape", () => {
    const health = createHealthStore()
    health.recordFailure("acct-1", { kind: "credits-exhausted", message: "out of credits" }, NOW)
    let accounts = [account("acct-1")]
    const metrics = createRuntimeMetrics({
      catalog: { accounts: () => accounts, pools: () => [] },
      health,
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => NOW,
    })
    expect(metrics.expose()).toContain('account_id="acct-1"')

    accounts = []
    expect(metrics.expose()).not.toContain('account_id="acct-1"')
  })
})

describe("router_breaker_probe_admissions_total", () => {
  test("reports nothing until a half-open account is actually probed", () => {
    const metrics = createRuntimeMetrics({
      catalog: catalog([account("acct-1")]),
      health: createHealthStore(),
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => NOW,
    })
    const body = metrics.expose()

    expect(body).toContain("# TYPE router_breaker_probe_admissions_total counter")
    expect(body).not.toContain("router_breaker_probe_admissions_total{")
  })

  test("counts one admission and every refusal behind it, as a delta per scrape", () => {
    const health = createHealthStore()
    health.recordFailure(
      "acct-1",
      { kind: "rate-limited", retryAfterSeconds: 60, message: "rate limited" },
      NOW,
    )
    const past = new Date(NOW.getTime() + 61_000)
    const metrics = createRuntimeMetrics({
      catalog: catalog([account("acct-1")]),
      health,
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => past,
    })

    // One caller takes the hold; the next four find it already taken.
    health.admitProbe("acct-1", past)
    for (let i = 0; i < 4; i += 1) health.admitProbe("acct-1", past)

    const body = metrics.expose()
    expect(body).toContain('router_breaker_probe_admissions_total{result="admitted"} 1')
    expect(body).toContain('router_breaker_probe_admissions_total{result="refused"} 4')
  })
})

/**
 * Review of #139: a revoked key used to read `router_accounts{status="disabled"}` and
 * `phase="blocked"`; since it became a re-tested cooldown it reads as an ordinary `cooling_down` /
 * `open`, indistinguishable from a spent window. This gauge is the half of that state an alert needs:
 * which accounts are out because the provider refused their key, which a human has to fix.
 */
describe("router_credential_rejected", () => {
  const metricsFor = (
    health: ReturnType<typeof createHealthStore>,
    accounts = [account("acct-1")],
  ) =>
    createRuntimeMetrics({
      catalog: catalog(accounts),
      health,
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => NOW,
    })

  test("a refused key reads 1, while its breaker reads an ordinary open cooldown", () => {
    const health = createHealthStore()
    health.recordFailure("acct-1", { kind: "auth", message: "401" }, NOW, { authKind: "api-key" })
    const body = metricsFor(health).expose()

    expect(body).toContain('router_credential_rejected{account_id="acct-1"} 1')
    expect(body).toContain('router_breaker_state{account_id="acct-1",phase="open"} 1')
  })

  test("a spent window and a healthy account both read 0 — the series is there, not absent", () => {
    const health = createHealthStore()
    health.recordFailure(
      "spent",
      { kind: "rate-limited", retryAfterSeconds: 60, message: "rate limited" },
      NOW,
    )
    const body = metricsFor(health, [account("spent"), account("fine")]).expose()

    expect(body).toContain('router_credential_rejected{account_id="spent"} 0')
    expect(body).toContain('router_credential_rejected{account_id="fine"} 0')
  })

  test("an account the operator disabled reads 0: the operator's word wins, as it does in routing", () => {
    const health = createHealthStore()
    health.recordFailure("acct-1", { kind: "auth", message: "401" }, NOW, { authKind: "api-key" })
    const disabled = account("acct-1", { snapshot: { status: "disabled" } })
    const body = metricsFor(health, [disabled]).expose()

    expect(body).toContain('router_credential_rejected{account_id="acct-1"} 0')
  })

  test("a deleted account stops reporting — cleared per scrape", () => {
    const health = createHealthStore()
    health.recordFailure("acct-1", { kind: "auth", message: "401" }, NOW, { authKind: "api-key" })
    let accounts = [account("acct-1")]
    const metrics = createRuntimeMetrics({
      catalog: { accounts: () => accounts, pools: () => [] },
      health,
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => NOW,
    })
    expect(metrics.expose()).toContain("router_credential_rejected{")

    accounts = []
    expect(metrics.expose()).not.toContain("router_credential_rejected{")
  })
})

describe("router_account_needs_reauth", () => {
  const scrape = (accounts: Parameters<typeof catalog>[0]) =>
    createRuntimeMetrics({
      catalog: catalog(accounts),
      health: createHealthStore(),
      usage: () => ({
        stats: () => ({
          depth: 0,
          dropped: 0,
          written: 0,
          writeFailures: 0,
          writeDiscarded: 0,
          rejectedAfterStop: 0,
        }),
      }),
      logger: SILENT,
      now: () => NOW,
    }).expose()

  test("names the account that needs a sign-in, and reads 0 for every other", () => {
    const body = scrape([
      account("a", { snapshot: { status: "needs_reauth", label: 'first "seat"' } }),
      account("b", { snapshot: { status: "active", label: "second" } }),
      account("c", { snapshot: { status: "disabled", label: "third" } }),
    ])
    const provider = account("a").snapshot.provider
    const series = (id: string, label: string) =>
      `router_account_needs_reauth{account_id="${id}",provider="${provider}",account_label="${label}"}`
    expect(body).toContain(`${series("a", 'first \\"seat\\"')} 1`)
    expect(body).toContain(`${series("b", "second")} 0`)
    expect(body).toContain(`${series("c", "third")} 0`)
  })
})
