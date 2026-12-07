import { describe, expect, test } from "bun:test"
import { createAccountRepository } from "../../src/repositories/account-repository"
import { ownDatabaseFixture, ownDatabaseUrl } from "./own-database-fixture"

/**
 * A `generic-key` account's `vend_profile` is an operator edit like any other: both write paths
 * (`update` and the console's `updateOperatorAccount`) persist it, and a re-read shows it.
 */
const fixture = ownDatabaseFixture("vend_profile_update")
const NOW = new Date("2026-12-06T12:00:00.000Z")
const BEFORE = { service: "kubeez", authHeader: "X-API-Key", authScheme: "raw" } as const
const AFTER = {
  service: "kubeez",
  authHeader: "Authorization",
  authScheme: "bearer",
  balance: { path: "/v2/balance", field: "credits" },
} as const

describe.skipIf(ownDatabaseUrl === "")("vend profile writes", () => {
  test("update persists a changed profile, and a re-read shows it", async () => {
    const accounts = createAccountRepository(fixture.db())
    const row = await accounts.create({
      label: "kubeez-patch",
      provider: "generic-key",
      authMaterial: "sealed",
      baseUrl: "https://api.kubeez.test",
      vendProfile: BEFORE,
    })
    await accounts.update(row.id, { vendProfile: AFTER }, NOW)
    expect((await accounts.findById(row.id))?.vendProfile).toEqual(AFTER)
  })

  test("the console's operator write persists it too", async () => {
    const accounts = createAccountRepository(fixture.db())
    const row = await accounts.create({
      label: "kubeez-operator-patch",
      provider: "generic-key",
      authMaterial: "sealed",
      baseUrl: "https://api.kubeez.test",
      vendProfile: BEFORE,
    })
    await accounts.updateOperatorAccount({ id: row.id, patch: { vendProfile: AFTER }, now: NOW })
    expect((await accounts.findById(row.id))?.vendProfile).toEqual(AFTER)
  })
})
