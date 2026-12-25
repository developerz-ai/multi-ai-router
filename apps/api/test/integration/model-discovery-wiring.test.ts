import { afterEach, describe, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test"
import {
  createAccountRepository,
  createModelTryRepository,
  modelTries,
  usageRecords,
} from "@multi-ai-router/db"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createRuntime } from "../../src/composition"
import { parseEnv } from "../../src/config/env"
import { silentLogger } from "../support/silent-logger"

/**
 * The hourly sweep of the **composed** router looks for new models. Every other discovery test builds
 * the service itself, so a port or an option dropped on the way to the task would switch the feature
 * off with all of them green.
 *
 * The account needs a sign-in, so the sweep spawns no CLI to list it and may not ask it anything; what
 * its traffic said is read all the same.
 */
setDefaultTimeout(30_000)
const fixture = ownDatabaseFixture("model_discovery_wiring", 6)
afterEach(() => mock.restore())

const LEARNED = "claude-sonnet-5-7"
const WAITING = "claude-opus-6"

describe.skipIf(ownDatabaseUrl === "")("the composed router's catalog sweep", () => {
  test("lists a model a client used, and asks a signed-out account for none", async () => {
    const fetched = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"))
    const database = fixture.get()
    const account = await createAccountRepository(database.db).create({
      label: "signed-out",
      provider: "anthropic-oauth",
      billing: "subscription",
      status: "needs_reauth",
      configDir: "/nonexistent/claude/signed-out",
    })
    await database.db.insert(usageRecords).values({
      correlationId: crypto.randomUUID(),
      accountId: account.id,
      upstreamModel: LEARNED,
      outcome: "success",
      tokensOut: 5,
      createdAt: new Date(Date.now() - 60_000),
    })
    const waiting = { accountId: account.id, modelId: WAITING }
    const proposedAt = new Date(Date.now() - 60_000)
    await createModelTryRepository(database.db).propose([waiting], proposedAt)

    const runtime = createRuntime({
      env: parseEnv({
        DATABASE_URL: fixture.url(),
        ADMIN_OIDC_ISSUER_URL: "https://sso.test",
        ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
        ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
        ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
        ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
        // Never the bundled CLI, whatever goes wrong here.
        CLAUDE_CLI_PATH: "/nonexistent/claude",
      }),
      database: database.db,
      sql: database.sql,
      dbPoolStats: database.poolStats,
      logger: silentLogger(),
    })
    try {
      expect(await runtime.scheduler.runNow("model_catalog_refresh")).toMatchObject({
        status: "success",
      })
      // Through the warm catalog the listing reads, so the reload after a change is wired too.
      expect(runtime.models.modelsOf(account.id)).toMatchObject([
        { id: LEARNED, listingSource: "answered" },
      ])
      const [row] = await database.db.select().from(modelTries)
      expect(row).toMatchObject({ ...waiting, tries: 0, triedAt: null })
      // Taken and given back: its turn is now behind whatever waited longer.
      expect(row?.nextTryAt?.getTime()).toBeGreaterThan(proposedAt.getTime())
      expect(fetched).not.toHaveBeenCalled()
    } finally {
      await runtime.stop()
    }
  })
})
