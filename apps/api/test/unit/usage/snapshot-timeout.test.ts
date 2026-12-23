import { expect, test } from "bun:test"
import { usageSnapshotStatementTimeoutMs } from "../../../src/config/usage-snapshot"

const bound = (serverIdleTimeoutSeconds: number, statementTimeoutMs: number) =>
  usageSnapshotStatementTimeoutMs({
    serverIdleTimeoutSeconds,
    databasePool: { statementTimeoutMs },
  })

test("a usage snapshot stops short of the listener's idle clock", () => {
  expect(bound(60, 60_000)).toBe(55_000)
  expect(bound(3, 60_000)).toBe(1_000)
  expect(bound(200, 0)).toBe(195_000)
})

// The driver gives up on every statement just past the pool's own bound, so a wider one is a lie.
test("it never asks for more than the pool allows", () => {
  expect(bound(200, 60_000)).toBeUndefined()
  expect(bound(65, 60_000)).toBeUndefined()
  expect(bound(0, 60_000)).toBeUndefined()
})
