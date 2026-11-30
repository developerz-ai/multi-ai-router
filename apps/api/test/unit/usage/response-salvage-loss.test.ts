import { expect, test } from "bun:test"
import { createResponseObserver } from "../../../src/services/usage"
import { createResponseSalvage } from "../../../src/services/usage/response-salvage"
import { measuredSalvage } from "../../../src/services/usage/response-salvage-loss"

/**
 * Prod v2.83.1: 122 over-cap Codex `response.completed` frames got their blank line and were still
 * lost to `salvage`, and the log line could not say why. `finish` now names the reason from the
 * scanner's own state, so the line can carry it without a byte of the frame.
 */

const encoder = new TextEncoder()

function scan(text: string, maximumBytes = 4096) {
  const scanner = measuredSalvage(createResponseSalvage(maximumBytes))
  const bytes = encoder.encode(text)
  scanner.pushChunk(bytes, 0, bytes.length)
  return { body: scanner.finish(), loss: scanner.loss, scanned: scanner.scannedBytes }
}

const FRAME = `{"type":"response.completed","response":{"instructions":"${"i".repeat(500)}","usage":{"input_tokens":1}}}`

test("each way a frame fails to be one closed object has its own reason", () => {
  const cases: [string, string][] = [
    ["", "empty"],
    ["   \n ", "empty"],
    ['["response.completed"]', "not-object"],
    [FRAME.slice(0, -2), "unclosed"],
    [FRAME.slice(0, FRAME.indexOf("iii")), "in-string"],
    [`${FRAME}{}`, "trailing-bytes"],
    [`${FRAME}\n${FRAME}`, "trailing-bytes"],
    [`${FRAME.slice(0, -1)}] and more`, "mismatched-close"],
  ]
  for (const [text, loss] of cases) {
    expect({ text: text.slice(0, 40), ...scan(text) }).toMatchObject({
      text: text.slice(0, 40),
      body: null,
      loss,
      scanned: encoder.encode(text).length,
    })
  }
})

test("evidence that outgrows the retained-byte bound reads as over-budget", () => {
  // Two error objects at depth 1 fill the budget with slots no lower-priority capture can free.
  const text = `{"error":{"message":"${"m".repeat(64)}"},"usage":{"input_tokens":${"1".repeat(64)}}}`
  expect(scan(text, 16)).toMatchObject({ body: null, loss: "over-budget" })
})

test("a closed frame whose kept usage slot is not JSON reads as slot-unparseable", () => {
  // `01` is a lexically plausible primitive the scanner keeps, and `JSON.parse` refuses.
  const text = `{"type":"response.completed","usage":{"input_tokens":01},"pad":"${"p".repeat(500)}"}`
  expect(scan(text)).toMatchObject({ body: null, loss: "slot-unparseable", scanned: text.length })
})

test("a root closed by ] with nothing after it is still read, as before", () => {
  expect(scan(`${FRAME.slice(0, -1)}]`)).toMatchObject({
    body: { response: { usage: { input_tokens: 1 } } },
    loss: null,
  })
})

test("a frame that is read leaves no reason; whitespace after it is not trailing bytes", () => {
  expect(scan(`${FRAME}\n  `)).toMatchObject({
    body: { response: { usage: { input_tokens: 1 } } },
    loss: null,
  })
})

test("byte-by-byte and chunked pushes count the same length", () => {
  const scanner = measuredSalvage(createResponseSalvage(4096))
  for (const byte of encoder.encode(FRAME.slice(0, -1))) scanner.push(byte)
  expect(scanner.finish()).toBeNull()
  expect(scanner).toMatchObject({ loss: "unclosed", scannedBytes: FRAME.length - 1 })
})

test("the observer carries the first lost frame's reason and data length, never its bytes", () => {
  const observer = createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 256,
    descriptor: { terminalPolicy: "evidence-only" },
  })
  const data = `${FRAME}{}`
  observer.observe(encoder.encode(`event: response.completed\ndata: ${data}\n\n`))
  // A later, different loss must not overwrite the detail the first loss set.
  observer.observe(encoder.encode(`data: ${FRAME.slice(0, -1)}\n\n`))
  const facts = observer.finish()
  expect(facts).toMatchObject({
    evidenceUnavailable: true,
    unavailableReason: "salvage",
    unavailableSalvage: { loss: "trailing-bytes", frameBytes: data.length },
  })
  expect(JSON.stringify(facts)).not.toContain("iii")
})

test("a small unparseable frame carries no salvage detail", () => {
  const observer = createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 4096,
    descriptor: { terminalPolicy: "evidence-only" },
  })
  observer.observe(encoder.encode("data: {nope\n\n"))
  expect(observer.finish()).toMatchObject({ unavailableReason: "json", unavailableSalvage: null })
})
