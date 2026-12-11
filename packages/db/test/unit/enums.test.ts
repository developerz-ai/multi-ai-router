import { describe, expect, test } from "bun:test"
import {
  AccountStatus,
  KeyOwnerKind,
  KeyScope,
  ProviderId,
  ResetSource,
  RoutingPolicy,
  UtilizationSource,
} from "@multi-ai-router/core"
import {
  accountStatus,
  costBasis,
  keyOwnerKind,
  keyScope,
  providerId,
  resetSource,
  routingPolicy,
  scheduledTask,
  scheduledTaskOutcome,
  utilizationSource,
} from "../../src/schema/enums"
import { quotaWindows } from "../../src/schema/quota-windows"
import { usageRecords } from "../../src/schema/usage-records"

describe("postgres enums track @multi-ai-router/core", () => {
  test("every shared enum is built from core's option list, in order", () => {
    expect([...providerId.enumValues]).toEqual([...ProviderId.options])
    expect([...accountStatus.enumValues]).toEqual([...AccountStatus.options])
    expect([...routingPolicy.enumValues]).toEqual([...RoutingPolicy.options])
    expect([...keyScope.enumValues]).toEqual([...KeyScope.options])
    expect([...keyOwnerKind.enumValues]).toEqual([...KeyOwnerKind.options])
    expect([...utilizationSource.enumValues]).toEqual([...UtilizationSource.options])
    expect([...resetSource.enumValues]).toEqual([...ResetSource.options])
  })
})

describe("closed sets are enums, open labels are text", () => {
  test("a quota window kind is text — providers define their own windows", () => {
    // Typed against core's QuotaWindowKind, but observing a window we have not
    // seen must cost a core change, not a core change plus a migration.
    expect(quotaWindows.window.getSQLType()).toBe("text")
    expect(quotaWindows.window.notNull).toBe(true)
  })

  test("an attempt outcome is text, for the same reason", () => {
    expect(usageRecords.outcome.getSQLType()).toBe("text")
  })

  test("the sets where an unknown value is a bug stay real postgres enums", () => {
    for (const enumType of [
      providerId,
      accountStatus,
      routingPolicy,
      keyScope,
      keyOwnerKind,
      utilizationSource,
      resetSource,
    ]) {
      expect(enumType.enumValues.length).toBeGreaterThan(0)
    }
  })
})

describe("documented enum values", () => {
  test("account status is exactly the five documented states", () => {
    expect(accountStatus.enumValues).toEqual([
      "active",
      "disabled",
      "cooling_down",
      "exhausted",
      "needs_reauth",
    ])
  })

  test("exhausted is a state of its own, never folded into cooling_down", () => {
    // A clock fixes `cooling_down`; only a human fixes `exhausted`. Losing this
    // distinction makes the router retry a dead account on a timer.
    expect(accountStatus.enumValues).toContain("exhausted")
    expect(accountStatus.enumValues).toContain("cooling_down")
  })

  test("routing policy is exactly the seven pool policies, sticky first", () => {
    expect(routingPolicy.enumValues).toEqual([
      "sticky",
      "round-robin",
      "weighted",
      "least-used",
      "priority-failover",
      "quota-aware",
      "cost-tier",
    ])
  })

  test("provider ids keep anthropic-oauth and anthropic-api separate", () => {
    // Counted off core rather than restated: the list grows with every driver, and a literal here
    // would fail a provider addition for no reason the failure names.
    expect(providerId.enumValues).toHaveLength(ProviderId.options.length)
    expect(providerId.enumValues).toContain("anthropic-oauth")
    expect(providerId.enumValues).toContain("anthropic-api")
  })

  test("key scope is all | pools | accounts", () => {
    expect(keyScope.enumValues).toEqual(["all", "pools", "accounts"])
  })

  test("a key's owner is a person or a service, and that is the whole set", () => {
    // Attribution only: the enum exists so a filter or chart can group by it, never to
    // gate a request — an unknown value here is a bug, which is why it is an enum.
    expect(keyOwnerKind.enumValues).toEqual(["person", "service"])
  })

  test("utilization and reset sources are carried, and separate", () => {
    expect(utilizationSource.enumValues).toEqual(["continuous", "threshold-triggered", "none"])
    expect(resetSource.enumValues).toEqual(["provider-reported", "estimated", "unknown"])
  })

  test("cost basis separates metered from notional spend", () => {
    expect(costBasis.enumValues).toEqual(["metered", "notional", "unknown"])
  })

  test("scheduled tasks and their outcomes are enumerated", () => {
    expect(scheduledTask.enumValues).toEqual([
      "janitor_sweep",
      "usage_rollup",
      "oauth_state_purge",
      "quota_floor_refresh",
      "config_dir_reap",
      "admin_session_purge",
      "idle_account_probe",
      "model_catalog_refresh",
      "sdk_transcript_sweep",
      "credential_keepalive",
      "login_lifetime_watch",
      "usage_weekly_report",
      "cooldown_recheck",
      "plan_quota_read",
      "pool_reap",
      "pool_roster_check",
      "egress_proxy_check",
      "balance_read",
      "lease_sweep",
      "vend_refill",
      "openrouter_price_refresh",
    ])
    expect(scheduledTaskOutcome.enumValues).toEqual(["success", "failed", "partial"])
  })
})
