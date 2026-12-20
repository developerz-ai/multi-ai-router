import { expect, test } from "bun:test"
import { AdminAuthError } from "@multi-ai-router/core"
import { Hono } from "hono"
import { z } from "zod"
import { adminAuth } from "../../src/middleware/adminAuth"
import { errorHandler } from "../../src/middleware/errorHandler"
import { requestId } from "../../src/middleware/requestId"
import { ADMIN_SETTINGS_BASE_PATH, adminSettingsRoutes } from "../../src/routes/admin/settings"
import type { AppEnv } from "../../src/types"
import { silentLogger } from "../support/silent-logger"
import { harness } from "../unit/settings/fixtures"

test("only an authenticated admin can inspect the Claude boot verdict", async () => {
  const token = "a".repeat(48)
  const { service } = harness()
  const guard = adminAuth(
    {
      authenticate: async () => Promise.reject(new AdminAuthError("token only")),
      assertCsrf: () => {},
    },
    false,
    token,
    0,
  )
  const app = new Hono<AppEnv>()
  app.use("*", requestId())
  app.onError(errorHandler(silentLogger(), null))
  app.route(ADMIN_SETTINGS_BASE_PATH, adminSettingsRoutes({ guard, service }))

  const denied = await app.request(ADMIN_SETTINGS_BASE_PATH)
  expect(denied.status).toBe(401)
  expect(await denied.text()).not.toContain("claudeTransport")

  const response = await app.request(ADMIN_SETTINGS_BASE_PATH, {
    headers: { authorization: `Bearer ${token}` },
  })
  expect(response.status).toBe(200)
  const body = z.object({ claudeTransport: z.unknown() }).parse(await response.json())
  expect(body.claudeTransport).toEqual({
    fastMode: true,
    fastOnly: true,
    profile: "checksum",
  })
})
