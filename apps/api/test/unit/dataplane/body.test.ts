import { describe, expect, test } from "bun:test"
import {
  InvalidRequestError,
  RequestTooLargeError,
  UnsupportedContentEncodingError,
} from "@multi-ai-router/core"
import {
  createRoutingScanner,
  declaredBodyBytes,
  MODEL_NAME_MAX_BYTES,
  missingModelError,
  modelTooLongError,
  type RequestBodySource,
  readRequestBody,
  refuseEncodedBody,
  requestContentEncoding,
  resolveSessionKey,
  rewriteModel,
} from "../../../src/services/dataplane"
import { admitRoutingModel } from "../../../src/services/dataplane/body/preflight"

/**
 * The passthrough body is opaque: two fields come out of it incrementally and the bytes go
 * upstream untouched. These tests pin both halves — what is extracted, and that nothing else moved.
 */

const encoder = new TextEncoder()

function stream(body: string, chunkSize: number): ReadableStream<Uint8Array> {
  const bytes = encoder.encode(body)
  return new ReadableStream({
    start(controller) {
      for (let at = 0; at < bytes.length; at += chunkSize) {
        controller.enqueue(bytes.subarray(at, at + chunkSize))
      }
      controller.close()
    },
  })
}

/** A request as the reader sees one: the bytes, plus whatever the client claimed about them. */
function sent(body: string | null, chunkSize = 32, headers: Record<string, string> = {}) {
  return {
    body: body === null ? null : stream(body, chunkSize),
    headers: new Headers(headers),
  } satisfies RequestBodySource
}

/** A body that reports whether anyone actually pulled a byte out of it. */
function watched(declared: string): {
  readonly source: RequestBodySource
  readonly pulled: () => boolean
} {
  let pulled = false
  // `highWaterMark: 0` so the stream does not pull a chunk before anyone reads it — otherwise the
  // flag says "read" the moment this function returns and proves nothing.
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled = true
        controller.enqueue(encoder.encode('{"model":"m"}'))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  return {
    source: { body, headers: new Headers({ "content-length": declared }) },
    pulled: () => pulled,
  }
}

describe("reading a request body", () => {
  test("returns the exact bytes the client sent, however they arrived", async () => {
    const body = '{"model":"claude-opus-5","messages":[{"role":"user","content":"hi"}]}'
    const read = await readRequestBody(sent(body, 5))

    expect(new TextDecoder().decode(read.bytes)).toBe(body)
    expect(read.fields.model).toBe("claude-opus-5")
  })

  test("refuses a body past the configured ceiling as 413, not as a malformed request", async () => {
    const body = `{"model":"m","padding":"${"x".repeat(400)}"}`
    const read = readRequestBody(sent(body), { maxBytes: 64 })

    await expect(read).rejects.toThrow(RequestTooLargeError)
    await expect(read).rejects.toMatchObject({ status: 413, code: "request_too_large" })
  })

  test("serves a body exactly at the ceiling", async () => {
    const body = '{"model":"m"}'
    const read = await readRequestBody(sent(body, 4), { maxBytes: body.length })

    expect(read.bytes.length).toBe(body.length)
    expect(read.fields.model).toBe("m")
  })

  test("handles an absent body", async () => {
    const read = await readRequestBody(sent(null))
    expect(read.bytes.length).toBe(0)
    expect(read.fields.model).toBeNull()
  })

  test("refuses a declared length over the ceiling without reading a byte of it", async () => {
    const { source, pulled } = watched("999999999")

    await expect(readRequestBody(source, { maxBytes: 64 })).rejects.toThrow(RequestTooLargeError)
    // The whole point of the short-circuit: a hostile body is not streamed and buffered to the
    // limit before being rejected.
    expect(pulled()).toBe(false)
  })

  test("reads a body whose declared length fits", async () => {
    const { source, pulled } = watched("13")
    const read = await readRequestBody(source, { maxBytes: 64 })

    expect(read.fields.model).toBe("m")
    expect(pulled()).toBe(true)
  })

  test("still catches a body that lied about its length", async () => {
    const body = `{"model":"m","padding":"${"x".repeat(400)}"}`
    // Under-declared on purpose: the header short-circuit passes and the streaming ceiling holds.
    const source = sent(body, 32, { "content-length": "8" })

    await expect(readRequestBody(source, { maxBytes: 64 })).rejects.toThrow(RequestTooLargeError)
  })
})

describe("the length a client declared", () => {
  const declared = (value: string | null) =>
    declaredBodyBytes(new Headers(value === null ? {} : { "content-length": value }))

  test("is the number when the header is one", () => {
    expect(declared("0")).toBe(0)
    expect(declared("33554432")).toBe(33_554_432)
  })

  test("is absent when the client sent no header", () => {
    expect(declared(null)).toBeNull()
  })

  // Surrounding whitespace is absent from the list because `Headers` trims it before this ever
  // sees the value — a case that tests the platform, not this function.
  test.each(["-1", "1.5", "+12", "1e6", "0x10", "twelve", "", "12, 12"])(
    "ignores %p rather than refusing over a header it cannot trust",
    (value) => {
      expect(declared(value)).toBeNull()
    },
  )
})

describe("model rewriting", () => {
  test("replaces only the model's own bytes", () => {
    const body = '{"model":"sonnet","messages":[],"temperature":0.5}'
    const read = createRoutingScanner()
    read.push(encoder.encode(body))
    const span = read.finish().modelSpan

    if (span === null) throw new Error("expected a model span")
    const out = new TextDecoder().decode(rewriteModel(encoder.encode(body), span, "glm-4.7"))

    expect(out).toBe('{"model":"glm-4.7","messages":[],"temperature":0.5}')
  })
})

describe("session key", () => {
  const prefix = encoder.encode('[{"role":"user","content":"first turn"}]')

  test("prefers a client-supplied session header — the client knows its own boundaries", () => {
    const headers = new Headers({ "x-session-id": "conversation-7" })
    expect(resolveSessionKey(headers, "key-1", prefix)).toEqual({
      key: "conversation-7",
      source: "header",
      clientToolLoop: false,
    })
  })

  test("fingerprints the conversation's opening bytes when no header is sent", () => {
    const resolved = resolveSessionKey(new Headers(), "key-1", prefix)
    expect(resolved.source).toBe("fingerprint")
    expect(resolved.key).toStartWith("fp_")
  })

  test("the fingerprint is stable across turns and distinct between conversations", () => {
    const turnOne = resolveSessionKey(new Headers(), "key-1", prefix).key
    const turnTwo = resolveSessionKey(new Headers(), "key-1", prefix).key
    const other = resolveSessionKey(
      new Headers(),
      "key-1",
      encoder.encode('[{"role":"user","content":"different"}]'),
    ).key

    expect(turnTwo).toBe(turnOne)
    expect(other).not.toBe(turnOne)
  })

  test("Claude Code's session id marks a client tool loop and separates the fingerprint", () => {
    const cli = (id: string) => new Headers({ "x-claude-code-session-id": id })
    const plain = resolveSessionKey(new Headers(), "key-1", prefix)
    const first = resolveSessionKey(cli("cli-a"), "key-1", prefix)
    const again = resolveSessionKey(cli("cli-a"), "key-1", prefix)
    const other = resolveSessionKey(cli("cli-b"), "key-1", prefix)

    // Still a fingerprint, never the header alone: the CLI reuses the id on its one-shots.
    expect(first.source).toBe("fingerprint")
    expect(first.clientToolLoop).toBe(true)
    expect(plain.clientToolLoop).toBe(false)
    expect(again.key).toBe(first.key)
    expect(other.key).not.toBe(first.key)
    expect(plain.key).not.toBe(first.key)
  })

  test("two keys never share a session, even on identical bytes", () => {
    const first = resolveSessionKey(new Headers(), "key-1", prefix).key
    const second = resolveSessionKey(new Headers(), "key-2", prefix).key
    expect(second).not.toBe(first)
  })
})

/**
 * The refusals a body earns before it names a model. Production logged 66 identical
 * "must name a model" 400s from one key in fourteen hours, under `translation_failed`, with no way
 * to tell an empty body from a compressed one — so each case now says which it is.
 */
describe("preflight refusals", () => {
  const encoded = (value: string) => new Headers({ "content-encoding": value })

  test("a compressed body is a 415 that names the encoding, not a missing model", () => {
    const refuse = () => refuseEncodedBody(encoded("gzip"))

    expect(refuse).toThrow(UnsupportedContentEncodingError)
    try {
      refuse()
    } catch (error) {
      expect(error).toMatchObject({ status: 415, code: "unsupported_content_encoding" })
      expect(String((error as Error).message)).toContain("Content-Encoding: gzip")
    }
  })

  test("every coding in a list is refused, whatever its case", () => {
    expect(requestContentEncoding(encoded("GZIP, br"))).toBe("gzip, br")
    expect(() => refuseEncodedBody(encoded("Zstd"))).toThrow(UnsupportedContentEncodingError)
  })

  test("a hostile header value cannot become an unbounded error body", () => {
    try {
      refuseEncodedBody(encoded("x".repeat(5_000)))
      throw new Error("expected a refusal")
    } catch (error) {
      expect((error as Error).message.length).toBeLessThan(200)
    }
  })

  test("an unencoded body passes: no header, an empty one, or an explicit identity", () => {
    expect(() => refuseEncodedBody(new Headers())).not.toThrow()
    expect(() => refuseEncodedBody(encoded(""))).not.toThrow()
    expect(() => refuseEncodedBody(encoded("identity"))).not.toThrow()
    expect(requestContentEncoding(encoded(" Identity "))).toBeNull()
  })

  test("an empty body says it is empty", () => {
    const error = missingModelError(0)

    expect(error).toBeInstanceOf(InvalidRequestError)
    expect(error).toMatchObject({ status: 400, code: "invalid_request" })
    expect(error.message).toContain("empty")
  })

  test("a body with bytes but no model keeps the name-a-model sentence", () => {
    const error = missingModelError(17)

    expect(error).toMatchObject({ status: 400, code: "invalid_request" })
    expect(error.message).toContain("must name a model")
    expect(error.message).not.toContain("empty")
  })

  test("the scanner finds no model in the bodies that used to share one sentence", async () => {
    for (const body of ["", "null", "not json", '[{"model":"m"}]', '{"model":42}']) {
      const read = await readRequestBody(sent(body))
      expect(read.fields.model).toBeNull()
      expect(missingModelError(read.bytes.length).message).toContain(
        body.length === 0 ? "empty" : "must name a model",
      )
    }
  })

  test("an empty model names no model", async () => {
    const read = await readRequestBody(sent('{"model":""}'))

    expect(() => admitRoutingModel(read.fields, read.bytes.length)).toThrow("must name a model")
  })

  test("a control character is refused: no model id holds one, and Postgres cannot store a NUL", async () => {
    for (const escaped of ["\\u0000", "\\n", "\\u007f", "\\u0085"]) {
      const read = await readRequestBody(sent(`{"model":"a${escaped}b"}`))
      const admit = () => admitRoutingModel(read.fields, read.bytes.length)
      expect(admit).toThrow(InvalidRequestError)
      expect(admit).toThrow("control character")
    }
    const plain = await readRequestBody(sent('{"model":"通义/qwen 3:free"}'))
    expect(admitRoutingModel(plain.fields, plain.bytes.length)).toBe("通义/qwen 3:free")
  })

  test("a model name past the ceiling is an invalid request that names the ceiling", () => {
    const error = modelTooLongError()

    expect(error).toMatchObject({ status: 400, code: "invalid_request" })
    expect(error.message).toContain(`${MODEL_NAME_MAX_BYTES} bytes`)
  })
})
