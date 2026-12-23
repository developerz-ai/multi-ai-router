import { describe, expect, test } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { accountRecoveries } from "../../src/schema/account-recoveries"
import { accounts as accountTable } from "../../src/schema/accounts"
import { recoveryFixture, url } from "./account-recovery-fixture"

const fixture = recoveryFixture()

/** Lets the next re-check of an account past the one just made. */
async function endCooldown(accountId: string) {
  await fixture
    .db()
    .update(accountRecoveries)
    .set({ nextAllowedAt: sql`clock_timestamp() - interval '1 second'` })
    .where(eq(accountRecoveries.accountId, accountId))
}

describe.skipIf(!url)("operator recovery intent and database cooldown", () => {
  test("matching negative CLI report preserves billing and cancels eligibility", async () => {
    const account = await fixture.seed("exhausted")
    const result = await fixture.repositories().recovery.beginOperatorRecovery({
      accountId: account.id,
      generationCandidate: crypto.randomUUID(),
      cooldownMs: 60000,
      negativeAuthObservation: {
        lifecycleVersion: account.lifecycleVersion,
        authMaterial: account.authMaterial,
        loggedIn: false,
      },
    })
    expect(result).toMatchObject({
      rechecked: true,
      clearedStatus: null,
      account: {
        status: "exhausted",
        lifecycleVersion: 1,
        healthRecoveryVersion: 1,
        authRecoveryVersion: 0,
      },
      recovery: { state: "cancelled" },
    })
  })
  test("a re-check clears exhausted alone and keeps disabled, the credential and the auth epoch", async () => {
    const account = await fixture.seed("exhausted")
    const { accounts, recovery } = fixture.repositories()
    const recheck = () =>
      recovery.beginOperatorRecovery({
        accountId: account.id,
        generationCandidate: crypto.randomUUID(),
        cooldownMs: 60000,
      })
    expect(await recheck()).toMatchObject({
      rechecked: true,
      clearedStatus: "exhausted",
      account: {
        status: "active",
        lifecycleVersion: 1,
        healthRecoveryVersion: 1,
        authRecoveryVersion: 0,
        authMaterial: account.authMaterial,
      },
      recovery: { state: "pending" },
    })
    await accounts.disable(account.id, new Date())
    await endCooldown(account.id)
    expect(await recheck()).toMatchObject({
      rechecked: true,
      clearedStatus: null,
      account: { status: "disabled", lifecycleVersion: 3, healthRecoveryVersion: 2 },
      recovery: { state: "cancelled" },
    })
  })
  test("new operator intent invalidates stale negative CLI observation", async () => {
    const account = await fixture.seed("exhausted")
    const { recovery } = fixture.repositories()
    await recovery.beginOperatorRecovery({
      accountId: account.id,
      generationCandidate: crypto.randomUUID(),
      cooldownMs: 60000,
    })
    await endCooldown(account.id)
    const result = await recovery.beginOperatorRecovery({
      accountId: account.id,
      generationCandidate: crypto.randomUUID(),
      cooldownMs: 60000,
      negativeAuthObservation: {
        lifecycleVersion: account.lifecycleVersion,
        authMaterial: account.authMaterial,
        loggedIn: false,
      },
    })
    expect(result).toMatchObject({
      account: { status: "active", lifecycleVersion: 2, healthRecoveryVersion: 2 },
      recovery: { state: "pending" },
    })
  })
  test("database cooldown rejects replica recheck without advancing account epochs", async () => {
    const account = await fixture.seed()
    const repo = fixture.repositories().recovery
    const first = await repo.beginOperatorRecovery({
      accountId: account.id,
      generationCandidate: crypto.randomUUID(),
      cooldownMs: 60000,
    })
    const second = await repo.beginOperatorRecovery({
      accountId: account.id,
      generationCandidate: crypto.randomUUID(),
      cooldownMs: 1,
    })
    expect(second?.rechecked).toBe(false)
    expect(second?.account).toEqual(first?.account)
    expect(second?.recovery).toEqual(first?.recovery)
  })
  test("disable after issue fences outcome and capability hydration", async () => {
    const issued = await fixture.issue()
    const { accounts, recovery } = fixture.repositories()
    await accounts.disable(issued.accountId, new Date())
    expect(await recovery.hydrateIssued({ ...issued, maximumOutcomeAgeMs: 60000 })).toBeUndefined()
    expect(
      await recovery.outcome({
        ...issued,
        state: "succeeded",
        cooldownMs: 1000,
        quotaSpentThreshold: 1,
      }),
    ).toBeUndefined()
  })
  test("a reservation the cooldown refuses returns the current account without advancing epochs or recovery", async () => {
    const account = await fixture.seed()
    const repo = fixture.repositories().recovery
    const claimToken = crypto.randomUUID()
    const reserve = () =>
      repo.reserveOperatorCheck({ accountId: account.id, claimToken, leaseMs: 30000 })
    expect(await reserve()).toMatchObject({ kind: "acquired" })
    await repo.releaseOperatorCheck({ accountId: account.id, claimToken })
    const begin = await repo.beginOperatorRecovery({
      accountId: account.id,
      generationCandidate: crypto.randomUUID(),
      cooldownMs: 60000,
    })
    await fixture
      .db()
      .update(accountTable)
      .set({ status: "needs_reauth" })
      .where(eq(accountTable.id, account.id))
    const held = await reserve()
    expect(held).toMatchObject({
      kind: "cooldown",
      account: { status: "needs_reauth", lifecycleVersion: 1, healthRecoveryVersion: 1 },
      recovery: { state: "pending" },
    })
    if (held?.kind !== "cooldown" || held.recovery === undefined || begin === undefined)
      throw new Error("expected the cooldown to refuse")
    expect(held.recovery).toEqual(begin.recovery)
    expect(held.retryAt).toEqual(held.recovery.nextAllowedAt)
    await endCooldown(account.id)
    expect(await reserve()).toMatchObject({ kind: "acquired" })
    await fixture.db().delete(accountTable).where(eq(accountTable.id, account.id))
    expect(await reserve()).toBeUndefined()
  })
  test("a settled re-check publishes a closed generation instead of a probe", async () => {
    const account = await fixture.seed()
    const result = await fixture.repositories().recovery.beginOperatorRecovery({
      accountId: account.id,
      generationCandidate: crypto.randomUUID(),
      cooldownMs: 60000,
      settled: true,
    })
    // Still a real re-check: versions advance and the cooldown holds, but nothing is gated.
    expect(result).toMatchObject({
      rechecked: true,
      clearedStatus: null,
      account: { status: "active", lifecycleVersion: 1, healthRecoveryVersion: 1 },
      recovery: { state: "cancelled", reason: "operator-recheck", permitId: null },
    })
    expect(result?.recovery.outcomeAt).not.toBeNull()
    expect(result?.recovery.nextAllowedAt.getTime()).toBeGreaterThan(Date.now())
  })
  test("a settled finalize through the operator claim is closed as well", async () => {
    const account = await fixture.seed()
    const { recovery } = fixture.repositories()
    const claimToken = crypto.randomUUID()
    const reserved = await recovery.reserveOperatorCheck({
      accountId: account.id,
      claimToken,
      leaseMs: 60000,
    })
    expect(reserved?.kind).toBe("acquired")
    const finalized = await recovery.finalizeOperatorCheck({
      accountId: account.id,
      generationCandidate: crypto.randomUUID(),
      cooldownMs: 60000,
      claimToken,
      settled: true,
    })
    expect(finalized).toMatchObject({
      kind: "committed",
      result: { recovery: { state: "cancelled" } },
    })
  })
})
