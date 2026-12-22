import { describe, expect, test } from "bun:test"
import type { PoolRow } from "@multi-ai-router/db"
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import { followPool } from "../../../src/routes/v1/pool-events"
import type { VerifiedKey } from "../../../src/services/dataplane"
import { createVendEventHub, type VendEvent } from "../../../src/services/leases/events"

/** What one open event stream still does while the check of its key hangs on a slow Postgres. */

const POOL = { id: "pool-1", name: "images" } as PoolRow
const KEY: VerifiedKey = {
  id: "key-1",
  name: "app",
  prefix: "mar_live_test",
  scope: { kind: "pools", poolIds: [POOL.id] },
  rateLimitRequests: null,
  rateLimitWindowSeconds: null,
  expiresAt: null,
}

const event = (accountId: string, name: VendEvent["event"]): VendEvent => ({
  event: name,
  data: {
    accountId,
    label: accountId,
    pool: POOL.name,
    state: "ready",
    at: "2026-12-22T00:00:00Z",
  },
})

function watching(keepaliveSeconds: number) {
  const hub = createVendEventHub(() => undefined)
  let checks = 0
  let gate: Promise<void> = Promise.resolve()
  const client = new AbortController()
  const app = new Hono()
  app.get("/", (c) =>
    streamSSE(c, (stream) =>
      followPool(
        {
          events: hub,
          keepaliveSeconds,
          verifier: {
            verify: async () => {
              checks += 1
              await gate
              return KEY
            },
            invalidate: () => undefined,
            invalidateAll: () => undefined,
          },
        },
        stream,
        { pool: POOL, presented: "key", signal: client.signal, log: { warn: () => undefined } },
      ),
    ),
  )
  return {
    hub,
    checks: () => checks,
    leave: () => client.abort(),
    hold: () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      gate = promise
      return resolve
    },
    open: async () => {
      const response = await app.request("/")
      if (response.body === null) throw new Error("no stream")
      const reader = response.body.getReader()
      await reader.read()
      return reader
    },
  }
}

describe("a pool event stream whose key check hangs", () => {
  test("owes each account its latest state and one ping, however long it hung", async () => {
    const w = watching(0.01)
    const reader = await w.open()
    const release = w.hold()
    for (let round = 0; round < 20; round += 1) {
      w.hub.publish(POOL.id, event("a", "account.exhausted"))
      w.hub.publish(POOL.id, event("b", "account.cooling_down"))
      w.hub.publish(POOL.id, event("a", "account.ready"))
    }
    await Bun.sleep(100)
    expect(w.checks()).toBe(1)

    release()
    let text = ""
    while (!text.includes('"a"') || !text.includes('"b"') || !text.includes(": ping"))
      text += new TextDecoder().decode((await reader.read()).value)
    expect(text.match(/account\.\w+/g)).toEqual(["account.cooling_down", "account.ready"])
    w.leave()
  })

  test("a client that stopped reading is owed the latest state, not the backlog", async () => {
    const w = watching(60)
    const reader = await w.open()
    for (let round = 0; round < 50; round += 1) {
      w.hub.publish(POOL.id, event("a", "account.exhausted"))
      await Bun.sleep(1)
    }
    w.hub.publish(POOL.id, event("a", "account.ready"))
    let frames = 0
    let text = ""
    while (!text.includes("account.ready")) {
      text = new TextDecoder().decode((await reader.read()).value)
      frames += 1
    }
    expect(frames).toBeLessThan(10)
    w.leave()
  })

  test("asks nothing more once the client has left", async () => {
    const w = watching(0.01)
    await w.open()
    const release = w.hold()
    w.hub.publish(POOL.id, event("a", "account.exhausted"))
    await Bun.sleep(100)
    w.leave()
    release()
    await Bun.sleep(50)
    expect(w.checks()).toBe(1)
  })
})
