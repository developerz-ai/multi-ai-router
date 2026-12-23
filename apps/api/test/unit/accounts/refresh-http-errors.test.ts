import { expect, test } from "bun:test"
import { accountRow, harness, tokenResponse } from "./refresh-fixtures"

for (const [status, body] of [
  [502, "<html>Bad Gateway</html>"],
  [503, "Service Unavailable"],
] as const) {
  test(`non-JSON HTTP ${status} uses transient retry budget without false parking`, async () => {
    const h = harness([accountRow()], { maxAttempts: 3 })
    h.upstream.respondWith(async () => new Response(body, { status }))
    const initial = await h.refresher.refreshNow("acct-1")
    expect(initial).toMatchObject({ kind: "failure", reason: "unreachable" })
    expect(h.rows[0]?.status).toBe("active")
    expect(h.events).toEqual([])
    expect(h.schedule.delays()).toEqual([1000])
    await h.refresher.sync("acct-1")
    const second = await h.refresher.refreshNow("acct-1")
    expect(second).toMatchObject({ kind: "failure", reason: "unreachable" })
    expect(h.rows[0]?.status).toBe("active")
    expect(h.events).toEqual([])
    expect(h.schedule.delays()[0]).toBeGreaterThanOrEqual(1000)
    await h.refresher.sync("acct-1")
    await h.refresher.refreshNow("acct-1")
    expect(h.rows[0]?.status).toBe("needs_reauth")
    expect(h.events).toHaveLength(1)
    expect(h.upstream.calls()).toBe(3)
    await h.refresher.stop()
  })
}

const EDGE_PAGE = (contentType = "text/html; charset=UTF-8") =>
  new Response("<!DOCTYPE html><title>Just a moment...</title>", {
    status: 403,
    headers: { "content-type": contentType },
  })

test.each(["text/html; charset=UTF-8", "Text/HTML;charset=UTF-8", "text/html ; charset=UTF-8"])(
  "an edge's HTML 403 (%s) is retried, and the refresh after it keeps the account in service",
  async (contentType) => {
    const h = harness([accountRow()], { maxAttempts: 3 })
    h.upstream.respondWith(async () => EDGE_PAGE(contentType))
    expect(await h.refresher.refreshNow("acct-1")).toMatchObject({ reason: "unreachable" })
    expect(h.rows[0]?.status).toBe("active")
    expect(h.schedule.count()).toBe(1)

    h.upstream.respondWith(async () =>
      tokenResponse({ access_token: "new-access", refresh_token: "rt-2", expires_in: 3_600 }),
    )
    expect(await h.refresher.refreshNow("acct-1")).toMatchObject({ kind: "success" })
    expect(h.rows[0]?.status).toBe("active")
    await h.refresher.stop()
  },
)

test("an edge that never clears parks the account once the budget is spent", async () => {
  const h = harness([accountRow()], { maxAttempts: 2 })
  h.upstream.respondWith(async () => EDGE_PAGE())
  await h.refresher.refreshNow("acct-1")
  await h.refresher.refreshNow("acct-1")
  expect(h.rows[0]?.status).toBe("needs_reauth")
  await h.refresher.stop()
})

test.each([400, 401, 403])(
  "a JSON %d is the issuer's own refusal and parks at once",
  async (status) => {
    const h = harness([accountRow()], { maxAttempts: 3 })
    h.upstream.respondWith(async () => tokenResponse({ error: "invalid_grant" }, status))
    expect(await h.refresher.refreshNow("acct-1")).toMatchObject({ reason: "refused" })
    expect(h.rows[0]?.status).toBe("needs_reauth")
    expect(h.upstream.calls()).toBe(1)
    await h.refresher.stop()
  },
)

test("HTTP 200 with invalid JSON remains malformed tokens and parks immediately", async () => {
  const h = harness([accountRow()])
  h.upstream.respondWith(async () => new Response("not-json", { status: 200 }))
  expect(await h.refresher.refreshNow("acct-1")).toMatchObject({
    kind: "failure",
    reason: "unreadable-tokens",
  })
  expect(h.rows[0]?.status).toBe("needs_reauth")
  expect(h.events).toHaveLength(1)
  expect(h.upstream.calls()).toBe(1)
  await h.refresher.stop()
})
