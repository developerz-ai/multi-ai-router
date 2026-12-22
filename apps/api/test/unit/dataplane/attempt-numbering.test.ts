import { expect, test } from "bun:test"
import { createAttemptNumbering } from "../../../src/services/dataplane/attempt-numbering"

test("each chain of one request continues where the last one stopped", () => {
  const numbering = createAttemptNumbering()
  expect([numbering.of(1), numbering.of(2)]).toEqual([1, 2])
  numbering.chainEnded()
  expect([numbering.of(1), numbering.of(2)]).toEqual([3, 4])
})

test("an in-place retry keeps its number", () => {
  const numbering = createAttemptNumbering()
  expect([numbering.of(1), numbering.of(1), numbering.of(2)]).toEqual([1, 1, 2])
})

test("a refusal row follows the attempts, and the next chain follows the refusal", () => {
  const numbering = createAttemptNumbering()
  numbering.of(1)
  numbering.chainEnded()
  expect(numbering.next()).toBe(2)
  expect(numbering.of(1)).toBe(3)
})

test("a request refused before any attempt has one row, numbered 1", () => {
  expect(createAttemptNumbering().next()).toBe(1)
})
