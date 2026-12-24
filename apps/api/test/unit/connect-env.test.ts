import { describe, expect, test } from "bun:test"
import { parseEnv } from "../../src/config/env"

const read = (over: Record<string, string> = {}) =>
  parseEnv({
    DATABASE_URL: "postgres://router:router@localhost/router",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    ...over,
  }).connectRequests

describe("CONNECT_*", () => {
  test("a poll interval longer than the request lives is cut to it: some poll must hear the answer", () => {
    expect(
      read({ CONNECT_REQUEST_TTL_SECONDS: "60", CONNECT_POLL_INTERVAL_SECONDS: "120" }),
    ).toMatchObject({ ttlSeconds: 60, pollIntervalSeconds: 60 })
  })

  test("the defaults, and every one of them set", () => {
    expect(read()).toEqual({
      ttlSeconds: 600,
      pollIntervalSeconds: 5,
      maxPending: 1_000,
      maxPendingPerAddress: 10,
    })
    expect(
      read({
        CONNECT_REQUEST_TTL_SECONDS: "300",
        CONNECT_POLL_INTERVAL_SECONDS: "2",
        CONNECT_MAX_PENDING: "20",
        CONNECT_MAX_PENDING_PER_ADDRESS: "3",
      }),
    ).toEqual({ ttlSeconds: 300, pollIntervalSeconds: 2, maxPending: 20, maxPendingPerAddress: 3 })
  })
})
