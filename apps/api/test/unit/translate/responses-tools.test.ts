/**
 * Responses tool declarations off the Responses dialect (06.9, 06.14).
 *
 * A hosted built-in (`web_search`) is dropped and reported, as an Anthropic server tool already is:
 * a Codex-style client ships its whole toolkit every turn, and a `400` over a tool nobody on the
 * other side runs served nothing. A client-executed `custom` tool keeps its `400`, named for what
 * it is. `strict` survives between the two OpenAI dialects, which both state it.
 */

import { describe, expect, test } from "bun:test"
import { TranslationError } from "@multi-ai-router/core"
import {
  anthropicToOpenAiResponsesRequest,
  dropSignature,
  openAiChatToOpenAiResponsesRequest,
  openAiResponsesToAnthropicRequest,
  openAiResponsesToOpenAiChatRequest,
  type TranslationDrop,
} from "../../../src/services/translate"

const fn = { type: "function", name: "f", parameters: { type: "object" } }

function toChat(extra: Record<string, unknown>) {
  const drops: TranslationDrop[] = []
  const out = openAiResponsesToOpenAiChatRequest(
    { model: "m", input: "hi", ...extra },
    { onDrop: (drop) => drops.push(drop) },
  )
  return { out, drops }
}

describe("hosted built-ins are dropped and reported", () => {
  test("function + web_search → one tool emitted, one drop reported", () => {
    const { out, drops } = toChat({ tools: [fn, { type: "web_search" }] })
    expect(out.tools?.map((tool) => tool.function.name)).toEqual(["f"])
    expect(drops).toEqual([{ field: "tools[1]", reason: expect.stringContaining("web_search") }])
  })

  test("toward anthropic too", () => {
    const drops: TranslationDrop[] = []
    const out = openAiResponsesToAnthropicRequest(
      { model: "m", input: "hi", tools: [fn, { type: "file_search" }] },
      { onDrop: (drop) => drops.push(drop) },
    )
    expect(out.tools?.map((tool) => tool.name)).toEqual(["f"])
    expect(drops.map((drop) => drop.field)).toEqual(["tools[1]"])
  })

  test("a choice forcing a dropped built-in goes with it", () => {
    const { out, drops } = toChat({
      tools: [fn, { type: "web_search_preview" }],
      tool_choice: { type: "web_search_preview" },
    })
    expect(out.tool_choice).toBeUndefined()
    expect(drops.map((drop) => drop.field)).toEqual(["tools[1]", "tool_choice"])
  })

  test("only built-ins: no tools, no `required`, no parallel policy reach the upstream", () => {
    const { out, drops } = toChat({
      tools: [{ type: "web_search" }],
      tool_choice: "required",
      parallel_tool_calls: false,
    })
    expect(out.tools).toBeUndefined()
    expect(out.tool_choice).toBeUndefined()
    expect(out.parallel_tool_calls).toBeUndefined()
    expect(drops.map((drop) => drop.field)).toEqual(["tools[0]", "tool_choice"])
  })
})

describe("client-executed tools keep their 400", () => {
  test("`custom` is refused, named as a client-executed tool", () => {
    expect(() => toChat({ tools: [fn, { type: "custom", name: "apply_patch" }] })).toThrow(
      /tools\[1\].*client-executed/,
    )
    expect(() => toChat({ tools: [fn, { type: "custom", name: "apply_patch" }] })).toThrow(
      TranslationError,
    )
  })

  test("a choice naming a client-executed built-in is refused", () => {
    expect(() => toChat({ tools: [fn], tool_choice: { type: "local_shell" } })).toThrow(
      /tool_choice\.type/,
    )
  })
})

describe("`strict` between the OpenAI dialects", () => {
  test("responses → chat carries it", () => {
    const { out } = toChat({ tools: [{ ...fn, strict: true }] })
    expect(out.tools?.[0]?.function.strict).toBe(true)
  })

  // A Responses request that omits `strict` is normalized into strict mode when the schema allows:
  // every property required, an omitted optional one answered `null`. Neither ingress dialect
  // defaults that way, and Claude Code refuses the `null`. Codex itself always sends `false`.
  test("chat → responses carries it, and absent is stated as the chat default, false", () => {
    const out = openAiChatToOpenAiResponsesRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { type: "function", function: { name: "a", parameters: { type: "object" }, strict: true } },
        { type: "function", function: { name: "b", parameters: { type: "object" } } },
      ],
    })
    expect(out.tools?.[0]?.strict).toBe(true)
    expect(out.tools?.[1]?.strict).toBe(false)
  })

  // Live, Claude Code 2.1.346 on gpt-6.3-astra against 2.92.0 (2026-12-14): with no `strict` on
  // the wire the model filled every optional parameter — each Agent call carried a `model`,
  // `isolation: "worktree"` and `run_in_background`, so subagents ran elsewhere than asked.
  test("anthropic → responses states `strict: false` on the wire, whatever the caller said", () => {
    const schema = {
      type: "object",
      properties: { file_path: { type: "string" }, limit: { type: "number" } },
      required: ["file_path"],
      additionalProperties: false,
    }
    const out = anthropicToOpenAiResponsesRequest({
      model: "m",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { name: "Unstated", input_schema: schema },
        { name: "False", strict: false, input_schema: schema },
        // Anthropic's strict mode has its own schema rules; OpenAI's would refuse this schema.
        { name: "True", strict: true, input_schema: schema },
        // A tool the client defers behind tool search is sent up front, and is no exception.
        { name: "mcp__db__query", defer_loading: true, input_schema: schema },
      ],
    })
    const wire = JSON.parse(JSON.stringify(out)) as { tools: Record<string, unknown>[] }
    expect(wire.tools.map((tool) => [tool.name, tool.strict])).toEqual([
      ["Unstated", false],
      ["False", false],
      ["True", false],
      ["mcp__db__query", false],
    ])
    expect(wire.tools.every((tool) => !("defer_loading" in tool))).toBe(true)
  })

  test("chat → responses states it on the wire for unstated, false, null and true", () => {
    const tool = (name: string, strict?: boolean | null) => ({
      type: "function",
      function: {
        name,
        parameters: { type: "object" },
        ...(strict === undefined ? {} : { strict }),
      },
    })
    const out = openAiChatToOpenAiResponsesRequest({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      tools: [tool("unstated"), tool("false", false), tool("null", null), tool("true", true)],
    })
    const wire = JSON.parse(JSON.stringify(out)) as { tools: Record<string, unknown>[] }
    expect(wire.tools.map((item) => item.strict)).toEqual([false, false, false, true])
  })

  test("toward anthropic it is not carried", () => {
    const out = openAiResponsesToAnthropicRequest({
      model: "m",
      input: "hi",
      tools: [{ ...fn, strict: true }],
    })
    expect(out.tools?.[0] && "strict" in out.tools[0]).toBe(false)
  })
})

describe("dropSignature (12.15)", () => {
  test("the same drops in any order give one signature; different drops differ", () => {
    const a = { field: "tools[1]", reason: "x" }
    const b = { field: "tool_choice", reason: "y" }
    expect(dropSignature([a, b])).toBe(dropSignature([b, a]))
    expect(dropSignature([a])).not.toBe(dropSignature([b]))
  })
})
