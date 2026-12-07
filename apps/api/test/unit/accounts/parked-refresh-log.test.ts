import { describe, expect, test } from "bun:test"
import { createLogger } from "../../../src/logging/logger"
import { parkedRefreshLogger } from "../../../src/services/accounts"
import { accountRow } from "../../support/account-row"

/**
 * Prod 2026-12-07: a Codex account parked a second time got no refresh (its one was spent) and the
 * log said nothing after "account parked by the router". The park's outcome now says why it waits.
 */

function sink() {
  const lines: Record<string, unknown>[] = []
  const logger = createLogger({
    level: "info",
    write: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
  })
  return { lines, log: parkedRefreshLogger(logger) }
}

describe("a parked account's refresh outcome", () => {
  test("a spent refresh on a router-owned OAuth credential says so", () => {
    const { lines, log } = sink()
    const row = accountRow({ id: "codex", provider: "openai-oauth", status: "needs_reauth" })
    log("codex", { kind: "skipped", reason: "not-refreshable", row })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      level: "warn",
      component: "account-refresher",
      accountId: "codex",
      cause: "refresh-spent",
    })
  })

  test("a credential whose refresh the CLI owns says that instead", () => {
    const { lines, log } = sink()
    const row = accountRow({ id: "claude", provider: "anthropic-oauth", status: "needs_reauth" })
    log("claude", { kind: "skipped", reason: "not-refreshable", row })
    expect(lines[0]).toMatchObject({ cause: "not-router-owned" })
  })

  test("outcomes that already log where they settle add nothing", () => {
    const { lines, log } = sink()
    const row = accountRow({ id: "codex", provider: "openai-oauth" })
    log("codex", { kind: "success", row, revived: true })
    log("codex", { kind: "skipped", reason: "busy" })
    log("codex", { kind: "failure", reason: "refused", observed: row })
    expect(lines).toHaveLength(0)
  })
})
