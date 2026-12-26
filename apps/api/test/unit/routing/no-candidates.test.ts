/**
 * The message an empty candidate set produces — every rejected member accounted for, by what fixes
 * it (docs/idea/05-routing-and-failover.md#when-every-candidate-is-unavailable).
 *
 * Pure: a rejection list in, an error out. No snapshot, no clock beyond the injected `now`.
 */

import { describe, expect, test } from "bun:test"
import {
  CreditsExhaustedError,
  NoHealthyAccountError,
  QuotaExhaustedError,
} from "@multi-ai-router/core"
import type { RejectedCandidate } from "../../../src/services/routing"
import { noCandidatesError } from "../../../src/services/routing"
import { at, NOW } from "./fixtures"

function rejected(
  label: string,
  reason: RejectedCandidate["reason"],
  extra: Partial<RejectedCandidate> = {},
): RejectedCandidate {
  return { accountId: `id-${label}`, label, reason, ...extra }
}

function error(entries: readonly RejectedCandidate[]) {
  return noCandidatesError({
    scope: {
      scope: { kind: "pools", poolIds: ["cn"] },
      inScopeAccountIds: entries.map((entry) => entry.accountId),
      unresolvedTargetIds: [],
    },
    groups: [
      {
        poolId: "cn",
        poolName: "cn-models-team",
        policy: "priority-failover",
        ordered: [],
        notes: [],
      },
    ],
    rejected: entries,
    binding: { state: "none" },
    now: NOW,
  })
}

describe("the count in the message equals the rejections it accounts for (#88)", () => {
  test("two spent windows and one needs-reauth: the third is named, not implied healthy", () => {
    // The production message this pins: "2 of 3 accounts ... are rate limited or out of quota
    // (zai, minimax)" with kimi silently `needs_reauth` — read as though one account were fine.
    const result = error([
      rejected("zai", "quota-window-spent", { resetsAt: at(60_000), resetSource: "estimated" }),
      rejected("minimax", "quota-window-spent", { resetsAt: at(30_000), resetSource: "estimated" }),
      rejected("kimi", "needs-reauth"),
    ])

    expect(result).toBeInstanceOf(QuotaExhaustedError)
    expect(result.status).toBe(429)
    expect(result.message).toContain("2 of 3 accounts in pool cn-models-team")
    expect(result.message).toContain("rate limited or out of quota (zai, minimax)")
    expect(result.message).toContain("1 more needs a human (kimi needs re-auth)")
    expect(result.message).toContain(`earliest reset ${at(30_000).toISOString()} (estimated)`)
  })

  test("the all-recoverable case renders exactly as before", () => {
    const result = error([
      rejected("a", "cooling-down", { resetsAt: at(10_000) }),
      rejected("b", "cooling-down", { resetsAt: at(20_000) }),
    ])

    expect(result.message).toBe(
      `2 of 2 accounts in pool cn-models-team are rate limited or out of quota (a, b), earliest reset ${at(10_000).toISOString()}`,
    )
  })

  test("recoverable, exhausted, disabled, and model-unsupported each get their own clause", () => {
    const result = error([
      rejected("a", "cooling-down", { resetsAt: at(10_000) }),
      rejected("b", "exhausted"),
      rejected("c", "disabled"),
      rejected("d", "model-unsupported"),
    ])

    expect(result.status).toBe(429)
    expect(result.message).toContain("1 of 4 accounts")
    expect(result.message).toContain("1 more account out of credits and needs a top-up (b)")
    expect(result.message).toContain("1 more needs a human (c disabled)")
    expect(result.message).toContain("1 more does not serve this model — a client change (d)")
  })

  test("exhausted plus disabled is a 402 that still names the disabled one", () => {
    const result = error([
      rejected("a", "exhausted"),
      rejected("b", "exhausted"),
      rejected("c", "disabled"),
    ])

    expect(result).toBeInstanceOf(CreditsExhaustedError)
    expect(result.message).toContain("2 of 3 accounts in pool cn-models-team are out of credits")
    expect(result.message).toContain("(a, b)")
    expect(result.message).toContain("1 more needs a human (c disabled)")
  })

  test("everything exhausted still says `all`", () => {
    const result = error([rejected("a", "exhausted"), rejected("b", "exhausted")])

    expect(result.message).toContain("all 2 accounts in pool cn-models-team are out of credits")
  })

  test("nothing recoverable and nothing exhausted is the 503 that lists every reason", () => {
    const result = error([rejected("a", "disabled"), rejected("b", "needs-reauth")])

    expect(result).toBeInstanceOf(NoHealthyAccountError)
    expect(result.message).toBe(
      "no eligible account in pool cn-models-team: a disabled, b needs re-auth",
    )
  })

  /**
   * The production message of 2026-10-02 07:47Z, minus the defect: kimi's `403` had been read as a
   * dead key and rendered "1 more needs a human (kimi disabled)" while its row said `active`.
   */
  test("a rejected credential needs a human, says so, and is never called disabled", () => {
    const result = error([
      rejected("alibaba", "quota-window-spent", {
        resetsAt: at(86_400_000),
        resetSource: "provider-reported",
      }),
      rejected("kimi", "credential-rejected", { resetsAt: at(900_000), resetSource: "estimated" }),
      rejected("zai", "model-unsupported"),
    ])

    expect(result.status).toBe(429)
    expect(result.message).toContain(
      `1 more needs a human (kimi credential rejected upstream, re-checked after ${at(900_000).toISOString()} (estimated))`,
    )
    expect(result.message).not.toContain("disabled")
  })

  test("a rejected credential's re-check never poses as the pool's earliest reset", () => {
    // It is a re-test of a credential a human should look at, not a window refilling. Offering it
    // as the reset would tell a client to come back in fifteen minutes to a key that may be dead.
    const result = error([
      rejected("alibaba", "quota-window-spent", {
        resetsAt: at(86_400_000),
        resetSource: "provider-reported",
      }),
      rejected("kimi", "credential-rejected", { resetsAt: at(900_000), resetSource: "estimated" }),
    ])

    expect(result.message).toContain(`earliest reset ${at(86_400_000).toISOString()}`)
  })

  test("with nothing else in the pool, a rejected credential is the 503 that names it", () => {
    const result = error([
      rejected("kimi", "credential-rejected", { resetsAt: at(900_000), resetSource: "estimated" }),
    ])

    expect(result).toBeInstanceOf(NoHealthyAccountError)
    expect(result.message).toBe(
      `no eligible account in pool cn-models-team: kimi credential rejected upstream, re-checked after ${at(900_000).toISOString()} (estimated)`,
    )
  })

  test("which class wins is unchanged: recoverable over exhausted over the rest", () => {
    expect(error([rejected("a", "disabled"), rejected("b", "exhausted")]).status).toBe(402)
    expect(
      error([rejected("a", "exhausted"), rejected("b", "probe-in-flight", { resetsAt: at(500) })])
        .status,
    ).toBe(429)
  })
})

// Prod 2026-10-04: an account whose recovery probe settled `uncertain` (quota windows at 18% and
// 5%) was reported as "rate limited or out of quota". Still a 429 — the hold is clock-recoverable
// (non-negotiable 7) — but the words name the condition the client is actually waiting on.
describe("a recovery-probe hold is not reported as quota", () => {
  test("every rejection a probe hold: says so, and never says quota", () => {
    const result = error([
      rejected("codex", "probe-in-flight", { resetsAt: at(1_000), resetSource: "estimated" }),
    ])
    expect(result).toBeInstanceOf(QuotaExhaustedError)
    expect(result.status).toBe(429)
    expect(result.message).toContain(
      "1 of 1 account in pool cn-models-team is settling a recovery probe (codex)",
    )
    expect(result.message).not.toContain("quota")
    expect(result.message).not.toContain("rate limited")
  })

  test("mixed with a cooldown: each condition present is named", () => {
    const result = error([
      rejected("a", "cooling-down", { resetsAt: at(10_000) }),
      rejected("b", "probe-in-flight", { resetsAt: at(1_000), resetSource: "estimated" }),
    ])
    expect(result.status).toBe(429)
    expect(result.message).toContain(
      "are rate limited or out of quota, or settling a recovery probe (a, b)",
    )
  })
})

// `error.router.accounts[]` says which account is out without a client reading the prose. It may
// only repeat a label the sentence already told the same client.
describe("the accounts beside the sentence carry the names it says", () => {
  test("a pool with one cooling account names it, with its provider", () => {
    const result = error([
      rejected("team-a", "cooling-down", { provider: "kimi", resetsAt: at(30_000) }),
    ])
    expect(result.message).toContain("(team-a)")
    expect(result.detail.accounts).toEqual([
      {
        accountId: "id-team-a",
        label: "team-a",
        provider: "kimi",
        state: "cooling-down",
        resetsAt: at(30_000),
      },
    ])
  })

  test("whatever the mix of reasons, a labelled account is one the sentence names", () => {
    const reasons: readonly RejectedCandidate["reason"][] = [
      "disabled",
      "needs-reauth",
      "exhausted",
      "cooling-down",
      "credential-rejected",
      "probe-in-flight",
      "quota-window-spent",
      "model-unsupported",
    ]
    for (const first of reasons) {
      for (const second of reasons) {
        const result = error([rejected("team-a", first), rejected("team-b", second)])
        expect(result.detail.accounts?.map((entry) => entry.label)).toEqual(["team-a", "team-b"])
        expect(result.message).toContain("team-a")
        expect(result.message).toContain("team-b")
      }
    }
  })

  test("a bound session's account keeps its label back: the sentence says only its id", () => {
    const bound = rejected("team-a", "cooling-down", { provider: "kimi", resetsAt: at(30_000) })
    const result = noCandidatesError({
      scope: {
        scope: { kind: "all" },
        inScopeAccountIds: [bound.accountId],
        unresolvedTargetIds: [],
      },
      groups: [],
      rejected: [bound],
      binding: {
        state: "blocked",
        accountId: bound.accountId,
        reason: "cooling-down",
        resetsAt: at(30_000),
      },
      now: NOW,
    })
    expect(result.message).toStartWith("session is bound to account id-team-a, which is")
    expect(result.detail.accounts).toEqual([
      { accountId: "id-team-a", provider: "kimi", state: "cooling-down", resetsAt: at(30_000) },
    ])
  })
})
