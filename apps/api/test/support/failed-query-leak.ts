import {
  createAccountRepository,
  createDatabase,
  createOauthStateRepository,
} from "@multi-ai-router/db"
import * as Sentry from "@sentry/bun"
import { Hono } from "hono"
import { parseEnv } from "../../src/config/env"
import { createLogger } from "../../src/logging/logger"
import { errorHandler } from "../../src/middleware/errorHandler"
import { captureException, flushSentry, initSentry } from "../../src/observability/sentry"
import { installCrashHandlers } from "../../src/services/shutdown/crash-handlers"
import type { AppEnv } from "../../src/types"

/**
 * Failed statements through the real error handler, logger and Sentry client, in a subprocess
 * because the SDK is process-global (precedent: `sentry-transport.ts`). The database is a port
 * nothing listens on, so the real driver words the failure. Prints every log line and envelope for
 * the parent to search.
 */

const logs: string[] = []
const envelopes: string[] = []
const logger = createLogger({ level: "debug", write: (line) => void logs.push(line) })
const env = parseEnv({
  DATABASE_URL: "postgres://unused",
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SENTRY_DSN: "https://public@example.invalid/1",
})
initSentry(env, logger, (options) =>
  Sentry.createTransport(options, async (request) => {
    envelopes.push(
      typeof request.body === "string" ? request.body : new TextDecoder().decode(request.body),
    )
    return { statusCode: 200 }
  }),
)

// In `main.ts`'s order: the SDK is live before the router's own handlers are.
installCrashHandlers({
  signals: { on: (event, callback) => void process.on(event, callback) },
  logger,
  capture: (error) => captureException(error),
  shutdown: () => process.exit(1),
})

const database = createDatabase({ url: "postgres://u:p@127.0.0.1:1/none", closeTimeoutSeconds: 0 })
const states = createOauthStateRepository(database.db)
const accounts = createAccountRepository(database.db)

const app = new Hono<AppEnv>()
app.onError(errorHandler(logger))
app.get("/state", async (c) => c.json(await states.consume("CANARY-state", new Date())))
app.get("/account", async (c) => {
  // A value with a newline and a line shaped like a stack frame, ahead of the credential envelope.
  const label = "CANARY-label\n    at CANARY-frame (/srv/CANARY-file.ts:1:1)"
  await accounts.create({ label, provider: "openai-api", authMaterial: "CANARY-envelope" })
  return c.body(null)
})
app.get("/wrapped", async () => {
  const cause = await states.consume("CANARY-state", new Date()).catch((error: unknown) => error)
  throw new Error("the sign-in could not be judged", { cause })
})

const bodies: string[] = []
for (const path of ["/account", "/state", "/wrapped"]) {
  const response = await app.request(path)
  bodies.push(`${response.status} ${await response.text()}`)
}
// Captured with no error handler in front of it, as a boot that fails on its database is.
const label = "CANARY-direct\n    at CANARY-direct (/srv/CANARY-file.ts:1:1)"
await accounts
  .create({ label, provider: "openai-api", authMaterial: "CANARY-envelope" })
  .catch((error: unknown) => captureException(error))
// Awaited by nobody, as a background write that lost its database is. The second is wrapped, so the
// SDK does not take its event for a repeat of the one above.
const stray = "CANARY-stray\n    at CANARY-stray (/srv/CANARY-file.ts:1:1)"
const lost = () =>
  accounts.update("11111111-1111-4111-8111-111111111111", { label: stray }, new Date())
let unhandled = 0
process.on("unhandledRejection", () => void unhandled++)
void lost()
void lost().catch((cause: unknown) => {
  throw new Error("a background write failed", { cause })
})
while (unhandled < 2) await Bun.sleep(5)
await flushSentry(2_000)
await database.close()
process.stdout.write(JSON.stringify({ logs, envelopes, bodies }))
