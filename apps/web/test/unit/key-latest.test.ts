import { expect, test } from "bun:test"
import { createLatestGate } from "../../src/lib/key-latest"

test("only the latest claim is current, whatever order the responses land in", () => {
  const gate = createLatestGate()
  const first = gate.claim()
  expect(first()).toBe(true)
  const second = gate.claim()
  expect(first()).toBe(false)
  expect(second()).toBe(true)
})

test("gates are independent", () => {
  const copy = createLatestGate()
  const snippet = createLatestGate()
  const copying = copy.claim()
  snippet.claim()
  expect(copying()).toBe(true)
})
