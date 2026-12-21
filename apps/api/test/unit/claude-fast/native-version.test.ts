import { describe, expect, test } from "bun:test"
import type { Logger } from "../../../src/logging/logger"
import { versionSuffix } from "../../../src/providers/claude-fast/integrity"
import { createFastInvoker } from "../../../src/providers/claude-fast/invoker"
import { HUMAN_IDENTITY } from "../../../src/providers/claude-fast/profile"
import { createSdkConcurrency } from "../../../src/providers/claude-sdk/concurrency"
import type { SdkInvocation } from "../../../src/providers/claude-sdk/invoke"

/**
 * Prod, v2.90.0 pinned to CLI 2.1.341: Claude Code auto-updated to 2.1.345 and every native
 * request fell back to the SDK as "profile" (~415 in 3 h). The SDK re-sent whole transcripts and
 * refuses `output_config.format`, so Haiku 5.5 structured output failed ~96%. A native request
 * from another build whose suffix verifies under that build stays on the direct transport.
 */

const credential = {
  accessToken: "selected-account-secret",
  expiresAt: Date.now() + 3_600_000,
  deviceId: "a".repeat(64),
  accountUuid: "11111111-1111-4111-8111-111111111111",
}
const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`
const wire = (model: string) =>
  [
    event({
      type: "message_start",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model,
        content: [],
      },
    }),
    event({ type: "message_stop" }),
  ].join("")
const prompt = "Classify this commit message as feat, fix or chore."
const format = {
  type: "json_schema",
  schema: {
    type: "object",
    properties: { kind: { type: "string", enum: ["feat", "fix", "chore"] } },
    required: ["kind"],
    additionalProperties: false,
  },
}

function native(suffix: string, model = "claude-haiku-5-5", version = "2.1.345"): SdkInvocation {
  return {
    accountId: "account",
    configDir: "/isolated/account",
    apiKeyId: "key",
    sessionKey: "session",
    model,
    body: Buffer.from(
      JSON.stringify({
        model,
        max_tokens: 64,
        stream: true,
        system: [
          {
            type: "text",
            text: `x-anthropic-billing-header: cc_version=${version}.${suffix}; cc_entrypoint=cli; cch=12345;`,
          },
          { type: "text", text: HUMAN_IDENTITY },
        ],
        messages: [{ role: "user", content: prompt }],
        output_config: { format },
      }),
    ),
    signal: new AbortController().signal,
    session: { kind: "fresh", reason: "no-session" },
  }
}

function setup(responseModel = "claude-haiku-5-5") {
  const requests: Request[] = []
  const fallbacks: string[] = []
  const infos: { msg: string; fields: Record<string, unknown> | undefined }[] = []
  const logger: Logger = {
    debug: () => {},
    info: (msg, fields) => infos.push({ msg, fields }),
    warn: () => {},
    error: () => {},
    child: () => logger,
  }
  let sdk = 0
  const invoke = createFastInvoker({
    logger,
    concurrency: createSdkConcurrency({ global: 1, perAccount: 1 }),
    errorMaxBytes: 4096,
    credential: async () => credential,
    resolveModel: (_, model) => model,
    sdk: async () => {
      sdk++
      return new Response("sdk")
    },
    fetch: async (request) => {
      requests.push(request)
      return new Response(wire(responseModel), { headers: { "content-type": "text/event-stream" } })
    },
    onFallback: (reason) => fallbacks.push(reason),
  })
  return {
    invoke,
    requests,
    fallbacks,
    infos,
    get sdk() {
      return sdk
    },
  }
}

describe("native Claude Code requests on the 2.1.354 pin", () => {
  test("a suffix that does not verify under 2.1.345 falls back once as profile, with no HTTP", async () => {
    const h = setup()
    expect(await (await h.invoke(native(versionSuffix(prompt, "2.1.354")))).text()).toBe("sdk")
    expect(h.requests).toHaveLength(0)
    expect(h.sdk).toBe(1)
    expect(h.fallbacks).toEqual(["profile"])
  })

  test("a verified suffix is served direct as 2.1.354, structured output intact", async () => {
    const h = setup()
    const response = await h.invoke(native(versionSuffix(prompt, "2.1.345")))
    expect(await response.text()).toBe(wire("claude-haiku-5-5"))
    expect(h.requests).toHaveLength(1)
    expect(h.sdk).toBe(0)
    expect(h.fallbacks).toEqual([])
    const request = h.requests[0]
    if (!request) throw new Error("missing direct request")
    expect(request.headers.get("user-agent")).toStartWith("claude-cli/2.1.354 ")
    const sent = JSON.parse(await request.text())
    expect(sent.model).toBe("claude-haiku-5-5")
    expect(sent.output_config.format).toEqual(format)
    expect(sent.system[0].text).toStartWith(
      `x-anthropic-billing-header: cc_version=2.1.354.${versionSuffix(prompt, "2.1.354")};`,
    )
  })

  test("explicit Opus 5.6 stays on direct HTTP with its model id intact", async () => {
    const model = "claude-opus-5-6"
    const version = "2.1.354"
    const h = setup(model)
    const input = native(versionSuffix(prompt, version), model, version)
    if (!input.body) throw new Error("missing native request body")
    const beta = "thinking-display-updates-2026-08-18"
    const thinking = { type: "adaptive", display: "updates" }
    const response = await h.invoke({
      ...input,
      clientHeaders: new Headers({ "anthropic-beta": beta }),
      body: Buffer.from(JSON.stringify({ ...JSON.parse(input.body.toString()), thinking })),
    })
    expect(await response.text()).toBe(wire(model))
    expect(h.sdk).toBe(0)
    expect(h.requests).toHaveLength(1)
    const request = h.requests[0]
    if (!request) throw new Error("missing Opus request")
    expect(request.headers.get("user-agent")).toBe("claude-cli/2.1.354 (external, cli)")
    expect(request.headers.get("anthropic-beta")?.split(",")).toContain(beta)
    expect(await request.json()).toMatchObject({ model, thinking })
  })

  test("the re-issued build is announced once, not per request", async () => {
    const h = setup()
    for (let turn = 0; turn < 3; turn++)
      await (await h.invoke(native(versionSuffix(prompt, "2.1.345")))).text()
    expect(h.requests).toHaveLength(3)
    expect(h.infos).toEqual([
      {
        msg: "Claude fast mode re-issues another CLI build under its calibrated profile",
        fields: {
          component: "claude-fast",
          accountId: "account",
          nativeVersion: "2.1.345",
          calibratedVersion: "2.1.354",
        },
      },
    ])
  })
})
