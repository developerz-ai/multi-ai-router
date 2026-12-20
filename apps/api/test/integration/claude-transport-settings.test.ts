import { expect, spyOn, test } from "bun:test"
import { z } from "zod"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createApp } from "../../src/app"
import { createRuntime } from "../../src/composition"
import { parseEnv } from "../../src/config/env"
import * as availability from "../../src/providers/claude-fast/availability"
import { ADMIN_SETTINGS_BASE_PATH } from "../../src/routes/admin/settings"
import { silentLogger } from "../support/silent-logger"

const fixture = ownDatabaseFixture("claude_settings")

test.skipIf(!ownDatabaseUrl)(
  "only an authenticated admin can inspect the Claude boot verdict",
  async () => {
    const token = "a".repeat(48)
    const env = parseEnv({
      DATABASE_URL: fixture.url(),
      ADMIN_OIDC_ISSUER_URL: "https://sso.test",
      ADMIN_OIDC_CLIENT_ID: "transport-settings",
      ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
      ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      CLAUDE_FAST_MODE: "false",
      CLAUDE_FAST_ONLY: "true",
    })
    const logger = silentLogger()
    const handle = fixture.get()
    const profile = spyOn(availability, "fastProfileState").mockReturnValue("checksum")
    try {
      const runtime = createRuntime({
        env,
        logger,
        database: handle.db,
        sql: handle.sql,
        dbPoolStats: handle.poolStats,
      })
      try {
        const app = createApp({
          logger,
          admin: runtime.admin,
          adminApiToken: token,
          probes: {
            database: async () => true,
            accounts: async () => "ok",
            claudeCli: async () => "platform_package",
            shuttingDown: () => false,
          },
        })
        const denied = await app.request(ADMIN_SETTINGS_BASE_PATH)
        expect(denied.status).toBe(401)
        expect(await denied.text()).not.toContain("claudeTransport")

        const response = await app.request(ADMIN_SETTINGS_BASE_PATH, {
          headers: { authorization: `Bearer ${token}` },
        })
        expect(response.status).toBe(200)
        const body = z.object({ claudeTransport: z.unknown() }).parse(await response.json())
        expect(body.claudeTransport).toEqual({
          fastMode: false,
          fastOnly: true,
          profile: "checksum",
        })
        expect(profile).toHaveBeenCalledTimes(1)
      } finally {
        await runtime.stop()
      }
    } finally {
      profile.mockRestore()
    }
  },
)
