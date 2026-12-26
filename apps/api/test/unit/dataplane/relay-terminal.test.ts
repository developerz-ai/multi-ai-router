import { expect, test } from "bun:test"
import { ClientCancelledError } from "../../../src/services/dataplane/relay-cancellation"
import {
  createRelayTerminal,
  UpstreamTruncatedError,
} from "../../../src/services/dataplane/relay-terminal"
import { createResponseObserver } from "../../../src/services/usage/response-observer"

function observer(maximumObservationBytes = 1024) {
  return createResponseObserver({
    dialect: "anthropic",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes,
    descriptor: { terminalPolicy: "require-completion" },
  })
}

test("strict missing completion is validated at EOF, not before", () => {
  const response = observer()
  response.observe(
    new TextEncoder().encode('event: message_start\ndata: {"type":"message_start"}\n\n'),
  )
  expect(createRelayTerminal().finish(response.snapshot()).outcome).toBe("success")
  expect(createRelayTerminal().finish(response.finish())).toMatchObject({
    outcome: "upstream_error",
    errorClass: "upstream_incomplete",
    recovery: "failed",
  })
})

test("unavailable observation is not proof of missing protocol completion", () => {
  const response = observer(10)
  response.observe(
    new TextEncoder().encode('data: {"type":"message_start","content":"too large"}\n\n'),
  )
  const facts = response.finish()
  expect(facts.evidenceUnavailable).toBe(true)
  expect(createRelayTerminal().finish(facts)).toMatchObject({ outcome: "success", failure: null })
})

test("intentional Responses output limit is incomplete without an account strike", () => {
  const response = createResponseObserver({
    dialect: "openai-responses",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 1024,
  })
  response.observe(
    new TextEncoder().encode(
      'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
    ),
  )
  expect(createRelayTerminal().finish(response.finish())).toMatchObject({
    outcome: "upstream_error",
    errorClass: "upstream_incomplete",
    failure: null,
    recovery: "uncertain",
  })
})

test("client cancel settles recovery by whether the model already produced output", () => {
  const before = createRelayTerminal()
  before.error(new ClientCancelledError())
  expect(before.finish(observer().snapshot())).toMatchObject({
    outcome: "client_error",
    failure: null,
    recovery: "abandoned",
  })
  const after = createRelayTerminal()
  after.error(new ClientCancelledError(), true)
  expect(after.finish(observer().snapshot())).toMatchObject({
    outcome: "client_error",
    errorClass: "client_cancelled",
    failure: null,
    recovery: "succeeded",
  })
})

test("an observed upstream failure outranks a later cancel after output", () => {
  const response = observer()
  response.observe(
    new TextEncoder().encode(
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n',
    ),
  )
  const terminal = createRelayTerminal()
  terminal.observe(response.snapshot())
  terminal.error(new ClientCancelledError(), true)
  expect(terminal.finish(response.snapshot()).recovery).not.toBe("succeeded")
})

test("a stream with no ending of its own is incomplete, never a success", () => {
  const response = observer()
  response.observe(
    new TextEncoder().encode('event: message_start\ndata: {"type":"message_start"}\n\n'),
  )
  const terminal = createRelayTerminal()
  terminal.error(new UpstreamTruncatedError())
  expect(terminal.finish(response.snapshot())).toMatchObject({
    outcome: "upstream_error",
    errorClass: "upstream_incomplete",
    failure: null,
    recovery: "uncertain",
  })
})

// The same reading `chain-recovery.ts` gives these kinds before a byte: the provider's shared backend
// says nothing about the account, and a refusal of the request proves the account answered.
for (const [kind, recovery] of [
  ["overloaded", "uncertain"],
  ["invalid-request", "succeeded"],
  ["model-unsupported", "succeeded"],
  ["rate-limited", "failed"],
  ["server-error", "failed"],
] as const)
  test(`an in-stream ${kind} settles recovery ${recovery}`, () => {
    const facts = observer().snapshot()
    expect(
      createRelayTerminal().finish({
        ...facts,
        terminal: "explicit_error",
        failure: { kind, status: 200, retryable: true, signal: "x", rateLimit: null },
      }).recovery,
    ).toBe(recovery)
  })

// Before the first byte the same refusal cools until the provider's own reset; met after it, that
// time was dropped and the account or model came back on the router's guess.
test("a refusal met mid-stream keeps the reset the provider stated", () => {
  const resetsAt = new Date("2026-12-26T06:00:00Z")
  const response = createResponseObserver({
    dialect: "openai-chat",
    operation: "messages",
    contentType: "text/event-stream",
    maximumObservationBytes: 1024,
    classifyError: () => ({
      kind: "rate-limited",
      status: 429,
      retryable: true,
      signal: "zai:1308",
      rateLimit: {
        limited: true,
        resetsAt,
        retryAfterSeconds: 90,
        resetSource: "provider-reported",
        windows: [],
      },
    }),
  })
  response.observe(
    new TextEncoder().encode('data: {"error":{"code":429,"message":"spent"},"choices":[]}\n\n'),
  )

  expect(createRelayTerminal().finish(response.finish())).toMatchObject({
    errorClass: "zai:1308",
    failure: { resetsAt, retryAfterSeconds: 90, resetSource: "provider-reported" },
  })
})
