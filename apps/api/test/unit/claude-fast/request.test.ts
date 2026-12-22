import { describe, expect, test } from "bun:test"
import { inspectIntegrity, versionSuffix } from "../../../src/providers/claude-fast/integrity"
import { HUMAN_IDENTITY, SDK_IDENTITY } from "../../../src/providers/claude-fast/profile"
import { prepareFastRequest, readFastRequest } from "../../../src/providers/claude-fast/request"

const identity = {
  accessToken: "private-token",
  expiresAt: Date.now() + 3600000,
  deviceId: "a".repeat(64),
  accountUuid: "11111111-1111-4111-8111-111111111111",
}
function prepare(body: object, scope = "key") {
  return prepareFastRequest({
    request: readFastRequest(Buffer.from(JSON.stringify(body))),
    model: "claude-opus-5",
    identity,
    accountId: "account",
    apiKeyId: scope,
    sessionKey: "session",
  })
}
const basic = {
  model: "claude-opus-5",
  max_tokens: 64,
  messages: [{ role: "user", content: "hello" }],
}
function native(extra: string) {
  return {
    ...basic,
    system: [
      {
        type: "text",
        text: `x-anthropic-billing-header: cc_version=2.1.354.abc; cc_entrypoint=cli; cch=12345; ${extra}`,
      },
      { type: "text", text: HUMAN_IDENTITY },
    ],
  }
}

describe("Claude fast request", () => {
  test("an older native build whose suffix does not verify under that build falls back before inference", () => {
    const old = JSON.parse(JSON.stringify(native("")).replace("2.1.354", "2.1.319"))
    expect(prepare(old)).toBeNull()
  })
  test("calibrates integrity, isolates identity, and leaves input untouched", () => {
    const original = JSON.stringify(basic)
    const result = prepare(basic)
    expect(result).not.toBeNull()
    if (!result) throw new Error("missing prepared body")
    const body = JSON.parse(result.text)
    expect(inspectIntegrity(result.text).matches).toBe(true)
    expect(body.stream).toBe(true)
    expect(body.system[1].text).toBe(HUMAN_IDENTITY)
    expect(result.text).not.toContain(identity.accessToken)
    expect(JSON.stringify(basic)).toBe(original)
    expect(prepare(basic)?.sessionId).toBe(result.sessionId)
    expect(prepare(basic, "other-key")?.sessionId).not.toBe(result.sessionId)
    expect(JSON.parse(body.metadata.user_id).device_id).toBe(identity.deviceId)
  })
  test.each(["tool_use", "server_tool_use", "mcp_tool_use"])(
    "a replayed %s keeps an integer past 2^53",
    (type) => {
      const text = JSON.stringify({
        ...basic,
        messages: [
          ...basic.messages,
          {
            role: "assistant",
            content: [{ type, id: "toolu_1", name: "ban", input: { ids: ["ID"] } }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "banned" }],
          },
        ],
      }).replace('"ID"', "1234567890123456789")
      const result = prepareFastRequest({
        request: readFastRequest(Buffer.from(text)),
        model: "claude-opus-5",
        identity,
        accountId: "account",
        apiKeyId: "key",
        sessionKey: "session",
      })
      expect(result?.text).toContain('"input":{"ids":[1234567890123456789]}')
      expect(inspectIntegrity(result?.text ?? "").matches).toBe(true)
    },
  )
  test("preserves thinking signatures, tools, results and unknown per-turn fields", () => {
    const body = {
      ...basic,
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      tools: [{ name: "client_shell", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: "hello" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "thought", signature: "signed" },
            { type: "tool_use", id: "tool_1", name: "client_shell", input: { command: "pwd" } },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool_1",
              content: "/client",
              cache_control: { type: "ephemeral", ttl: "5m" },
            },
          ],
        },
      ],
    }
    const result = prepare(body)
    if (!result) throw new Error("missing prepared body")
    const output = JSON.parse(result.text)
    expect(output.messages).toEqual(body.messages)
    expect(output.tools).toEqual(body.tools)
    expect(output.thinking).toEqual(body.thinking)
    expect(output.output_config).toEqual(body.output_config)
    expect(output.system[1].cache_control).toBeUndefined()
    expect(result.toolNames).toEqual(["client_shell"])
  })
  test("a tool Anthropic names by type alone is relayed as sent", () => {
    const tools = [
      { type: "computer_toolset_20260801" },
      { type: "mcp_toolset", mcp_server_name: "docs" },
      { name: "client_shell", input_schema: { type: "object" } },
    ]
    const result = prepare({ ...basic, tools })
    if (!result) throw new Error("missing prepared body")
    expect(JSON.parse(result.text).tools).toEqual(tools)
    expect(() => prepare({ ...basic, tools: [{ name: 7 }] })).toThrow("invalid Claude Messages")
  })
  test("retains notification attribution and omits compact helper attribution", () => {
    expect(
      prepare(native("cc_turn_origin=task_notification; cc_prompt_index=2; cc_turn_index=3;"))
        ?.text,
    ).toContain("cc_turn_origin=task_notification;")
    expect(prepare(native(""))?.text).not.toContain("cc_turn_origin=")
    const child = prepare(native("cc_is_subagent=true;"))
    expect(child?.subagent).toBe(true)
    expect(child?.text).toContain(SDK_IDENTITY)
    expect(child?.text).not.toContain("cc_turn_origin=")
  })
  test("a fingerprint-only native system block is dropped entirely", () => {
    // No conservative text shares this block: a fix that merely scrubs to empty text and keeps
    // the block would still forward it. Assert the block itself is absent, not just its text.
    const fingerprint = `Here is some useful information about the environment you are running in:
<env>
  Working directory: /home/router/workspace/router/router.ai
  Workspace root folder: /home/router/workspace/router/router.ai
  Is directory a git repo: yes
  Platform: linux
</env>
You are powered by the model named Claude Opus 5. The exact model ID is claude-opus-5.
You are OpenCode, the best coding agent on the planet.`
    const request = native("cc_turn_origin=task_notification; cc_prompt_index=2; cc_turn_index=3;")
    request.system.push({ type: "text", text: fingerprint })

    const result = prepare(request)
    if (!result) throw new Error("missing prepared body")
    const body = JSON.parse(result.text)
    const entries = body.system as { type?: unknown; text?: unknown }[]
    const systemText = entries
      .map((entry) => (typeof entry.text === "string" ? entry.text : ""))
      .join("\n")

    expect(systemText).not.toContain("Here is some useful information about the environment")
    expect(systemText).not.toContain("<env>")
    expect(systemText).not.toContain("Working directory")
    expect(systemText).not.toContain("You are powered by the model named")
    expect(systemText).not.toContain("You are OpenCode, the best coding agent on the planet.")
    // No client system text remains: the fingerprint-only block was dropped, not scrubbed to
    // empty text and forwarded. Billing, identity and the assistant preset are transport blocks.
    expect(entries).toHaveLength(3)
    const [billing, identity, preset] = entries
    expect(billing?.text).toContain("x-anthropic-billing-header:")
    expect(identity?.text).toBe(HUMAN_IDENTITY)
    expect(preset?.text).toContain("You are the assistant, the best coding agent on the planet.")
    expect(systemText).toContain("cc_turn_origin=task_notification;")
    expect(inspectIntegrity(result.text).matches).toBe(true)
  })
  test("native system blocks lose harness fingerprints but keep conservative text and attribution", () => {
    // Verbatim from scrub.test.ts: opencode's `environment()` preamble plus the two identity
    // lines that make Anthropic meter a subscription request as a third-party app. A native
    // client's own CLI preset already carries the environment section, so the appended copy is
    // the duplicate that gates the whole pool behind Extra Usage.
    const fingerprint = `Here is some useful information about the environment you are running in:
<env>
  Working directory: /home/router/workspace/router/router.ai
  Workspace root folder: /home/router/workspace/router/router.ai
  Is directory a git repo: yes
  Platform: linux
</env>
You are powered by the model named Claude Opus 5. The exact model ID is claude-opus-5.
You are OpenCode, the best coding agent on the planet.`
    const conservative = "Tone: terse.\nTool policy: never write outside the repo."
    const request = native("cc_turn_origin=task_notification; cc_prompt_index=2; cc_turn_index=3;")
    request.system.push({ type: "text", text: `${conservative}\n\n${fingerprint}` })

    const result = prepare(request)
    if (!result) throw new Error("missing prepared body")
    const body = JSON.parse(result.text)
    const systemText = body.system
      .map((entry: { text?: unknown }) => (typeof entry.text === "string" ? entry.text : ""))
      .join("\n")

    expect(systemText).not.toContain("Here is some useful information about the environment")
    expect(systemText).not.toContain("<env>")
    expect(systemText).not.toContain("Working directory")
    expect(systemText).not.toContain("You are powered by the model named")
    expect(systemText).not.toContain("You are OpenCode, the best coding agent on the planet.")
    expect(systemText).toContain(conservative)
    expect(systemText).toContain("cc_turn_origin=task_notification;")
    expect(body.system[0].text).toContain("x-anthropic-billing-header:")
    expect(inspectIntegrity(result.text).matches).toBe(true)
  })
  test("an unknown native build whose suffix does not verify under it falls back instead of guessing", () => {
    const body = native("")
    body.system[0] = {
      type: "text",
      text: "x-anthropic-billing-header: cc_version=2.1.999.abc; cch=00000;",
    }
    expect(prepare(body)).toBeNull()
  })
  describe("a native request from another CLI build", () => {
    // Prod, v2.90.0 pinned to 2.1.341: every request from an auto-updated Claude Code 2.1.345 fell
    // back to the SDK as "profile", re-sending whole transcripts and refusing structured output.
    const promptId = "22222222-2222-4222-8222-222222222222"
    const attribution = `cc_prompt_id=${promptId}; cc_turn_origin=human; cc_prompt_index=3; cc_turn_index=5; cc_prev_req=req_01PrevRequest;`
    function from(
      version: string,
      suffix: string,
      extra: string,
      messages: object[] = basic.messages,
    ) {
      return {
        ...basic,
        messages,
        system: [
          {
            type: "text",
            text: `x-anthropic-billing-header: cc_version=${version}.${suffix}; cc_entrypoint=cli; cch=12345; ${extra}`,
          },
          { type: "text", text: HUMAN_IDENTITY },
        ],
      }
    }
    const billingOf = (text: string) => String(JSON.parse(text).system[0].text)

    test("a 2.1.345 suffix that does not verify under 2.1.345 falls back before inference", () => {
      const wrong = versionSuffix("hello", "2.1.354")
      expect(wrong).not.toBe(versionSuffix("hello", "2.1.345"))
      expect(prepare(from("2.1.345", wrong, attribution))).toBeNull()
    })

    test("a 2.1.345 request is re-issued under the pinned 2.1.354 identity", () => {
      const native345 = versionSuffix("hello", "2.1.345")
      const result = prepare(from("2.1.345", native345, attribution))
      if (!result) throw new Error("a verified 2.1.345 request fell back")
      const billing = billingOf(result.text)
      expect(
        billing.startsWith(
          `x-anthropic-billing-header: cc_version=2.1.354.${versionSuffix("hello", "2.1.354")};`,
        ),
      ).toBe(true)
      expect(billing).not.toContain(`.${native345};`)
      expect(result.text).not.toContain("2.1.345")
      expect(inspectIntegrity(result.text).matches).toBe(true)
      for (const field of [
        `cc_prompt_id=${promptId};`,
        "cc_turn_origin=human;",
        "cc_prompt_index=3;",
        "cc_turn_index=5;",
        "cc_prev_req=req_01PrevRequest;",
      ])
        expect(billing).toContain(field)
      expect(result.promptId).toBe(promptId)
    })

    test("a 2.1.345 subagent keeps its subagent attribution", () => {
      const result = prepare(
        from(
          "2.1.345",
          versionSuffix("hello", "2.1.345"),
          `cc_is_subagent=true; cc_prompt_id=${promptId};`,
        ),
      )
      if (!result) throw new Error("a verified 2.1.345 subagent fell back")
      const billing = billingOf(result.text)
      expect(result.subagent).toBe(true)
      expect(billing).toContain("cc_version=2.1.354.")
      expect(billing).toContain("cc_is_subagent=true;")
      expect(billing).toContain(`cc_prompt_id=${promptId};`)
      expect(billing).not.toContain("cc_turn_origin=")
      expect(inspectIntegrity(result.text).matches).toBe(true)
    })

    test("the suffix samples the first prompt, not the injected context before it", () => {
      const reminder =
        "<system-reminder>\nAs you answer the user's questions, you can use the following context.\n</system-reminder>"
      const prompt = "Refactor the payment retry loop so that it backs off exponentially."
      const messages = [
        {
          role: "user",
          content: [
            { type: "text", text: reminder },
            { type: "text", text: prompt },
          ],
        },
      ]
      // The sample must differ, or this case could not tell the two texts apart.
      expect(versionSuffix(reminder, "2.1.345")).not.toBe(versionSuffix(prompt, "2.1.345"))
      expect(
        prepare(from("2.1.345", versionSuffix(reminder, "2.1.345"), attribution, messages)),
      ).toBeNull()
      const result = prepare(
        from("2.1.345", versionSuffix(prompt, "2.1.345"), attribution, messages),
      )
      if (!result) throw new Error("a verified 2.1.345 request fell back")
      expect(billingOf(result.text)).toStartWith(
        `x-anthropic-billing-header: cc_version=2.1.354.${versionSuffix(prompt, "2.1.354")};`,
      )
      expect(inspectIntegrity(result.text).matches).toBe(true)
    })

    test("an older build with its real suffix is served too", () => {
      const result = prepare(from("2.1.334", versionSuffix("hello", "2.1.334"), attribution))
      if (!result) throw new Error("a verified 2.1.334 request fell back")
      expect(billingOf(result.text)).toStartWith(
        `x-anthropic-billing-header: cc_version=2.1.354.${versionSuffix("hello", "2.1.354")};`,
      )
      expect(result.text).not.toContain("2.1.334")
      expect(inspectIntegrity(result.text).matches).toBe(true)
    })

    test("one cc_version field is both checked and verified, in any letter case", () => {
      // Two lookups once let an uppercase key skip the check while its suffix still went out.
      const wrong = versionSuffix("hello", "2.1.354")
      const upper = from("2.1.345", wrong, attribution)
      upper.system[0] = {
        type: "text",
        text: `x-anthropic-billing-header: CC_VERSION=2.1.345.${wrong}; cc_entrypoint=cli; cch=12345;`,
      }
      expect(prepare(upper)).toBeNull()
      const served = prepare(
        from("2.1.345", versionSuffix("hello", "2.1.345").toUpperCase(), attribution),
      )
      expect(served?.reissuedFrom).toBe("2.1.345")
    })

    test("a build stamped without a suffix falls back", () => {
      const bare = from("2.1.345", "", attribution)
      expect(String(bare.system[0]?.text)).toContain("cc_version=2.1.345.;")
      expect(prepare(bare)).toBeNull()
    })

    test("system entries inside messages, as 2.1.345 sends them, do not move the sample", () => {
      const messages = [
        { role: "system", content: [{ type: "text", text: "Environment: linux" }] },
        { role: "user", content: "hello" },
      ]
      const result = prepare(
        from("2.1.345", versionSuffix("hello", "2.1.345"), attribution, messages),
      )
      if (!result) throw new Error("a verified 2.1.345 request fell back")
      expect(result.reissuedFrom).toBe("2.1.345")
      expect(billingOf(result.text)).toStartWith(
        `x-anthropic-billing-header: cc_version=2.1.354.${versionSuffix("hello", "2.1.354")};`,
      )
      expect(inspectIntegrity(result.text).matches).toBe(true)
    })

    // Captured from Claude Code 2.1.346 (2026-12-14, a local stand-in endpoint): when `/context` is
    // a session's first action, the first user turn opens with a `<local-command-caveat>` the CLI
    // injected, and the stamp is sampled from the `<command-name>` text after it. Sampling the
    // caveat failed the check, so every later request of that conversation fell back — a `503`
    // "upstream dispatch could not be prepared" under fast-only, for good, across `--resume`.
    test("a session opened by a local command is sampled from the text the client stamped", () => {
      const caveat =
        "<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>"
      const command =
        "<command-name>/context</command-name>\n<command-message>context</command-message>"
      const messages = [
        {
          role: "user",
          content: [
            { type: "text", text: "<system-reminder>\n# Environment\n</system-reminder>" },
            { type: "text", text: caveat },
            { type: "text", text: command },
            { type: "text", text: "<local-command-stdout>## Context Usage</local-command-stdout>" },
            { type: "text", text: "Say hi in three words." },
          ],
        },
      ]
      expect(versionSuffix(caveat, "2.1.345")).not.toBe(versionSuffix(command, "2.1.345"))
      const result = prepare(
        from("2.1.345", versionSuffix(command, "2.1.345"), attribution, messages),
      )
      if (!result) throw new Error("a verified 2.1.345 request fell back")
      // Re-stamped for the pinned build from the same text the client sampled.
      expect(billingOf(result.text)).toStartWith(
        `x-anthropic-billing-header: cc_version=2.1.354.${versionSuffix(command, "2.1.354")};`,
      )
      expect(inspectIntegrity(result.text).matches).toBe(true)
      // A stamp no text of the turn accounts for still falls back.
      const stamps = (messages[0]?.content ?? []).map(({ text }) => versionSuffix(text, "2.1.345"))
      const unaccounted = ["000", "111", "222", "333", "444", "555"].find(
        (suffix) => !stamps.includes(suffix),
      )
      if (unaccounted === undefined) throw new Error("every candidate stamp is taken")
      expect(prepare(from("2.1.345", unaccounted, attribution, messages))).toBeNull()
    })

    test("a same-version native request keeps its own suffix verbatim", () => {
      // Unchanged: the pin's own build is mirrored, never second-guessed ("abc" does not verify).
      const result = prepare(native(attribution))
      if (!result) throw new Error("a 2.1.354 native request fell back")
      expect(billingOf(result.text)).toStartWith(
        "x-anthropic-billing-header: cc_version=2.1.354.abc;",
      )
      expect(result.reissuedFrom).toBeUndefined()
      expect(prepare(basic)?.reissuedFrom).toBeUndefined()
      expect(inspectIntegrity(result.text).matches).toBe(true)
    })
  })
  test("malformed bodies produce a generic error without request content", () => {
    expect(() => readFastRequest(Buffer.from('{"secret":"private"}'))).toThrow(
      "invalid Claude Messages request",
    )
  })
})
