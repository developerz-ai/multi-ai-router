/**
 * `disableThinkingForForcedTool` (`services/dataplane/body/forced-tool-thinking.ts`).
 *
 * Prod fingerprint, 2026-10-15: developerz.ai's structured-output probe (`@ai-sdk/anthropic`
 * `generateObject`) sends `tool_choice {type: "any", disable_parallel_tool_use: true}` and no
 * `thinking` to MiniMax-M3, which thinks by default, ignores the force and answers `end_turn` prose.
 *
 * Prod regression, 2026-10-15..16 (v2.37.3): the same client, now stating a `thinking` budget beside
 * the forced tool (`thinking {type: "enabled"|"adaptive", budget_tokens}` + `tool_choice {type:
 * "tool", name: "json"}` / `{type: "any"}`), was answered with 538 router-made `400`s. The force is
 * the caller's contract and thinking is a dial: the dial yields, rewritten to `disabled`, rather
 * than the router refusing a request the vendor can serve.
 */
import { describe, expect, test } from "bun:test"
import { miniMaxDriver } from "../../../src/providers/drivers/minimax"
import { opencodeGoDriver } from "../../../src/providers/drivers/opencode-go"
import {
  disableThinkingForForcedTool,
  keepThinkingForRequiredModel,
} from "../../../src/services/dataplane/body/forced-tool-thinking"

const enc = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const dec = (bytes: Uint8Array) =>
  JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
const base = { model: "MiniMax-M3", max_tokens: 9, messages: [], tools: [{ name: "json" }] }

describe("thinking enabled beside a forced tool is overridden to disabled, not refused", () => {
  // The prod regression, failure case first: the exact bytes that drew the 538 `400`s.
  for (const thinkingType of ["enabled", "adaptive"] as const) {
    test(`${thinkingType} + tool_choice {type: tool, name: json}`, () => {
      const out = disableThinkingForForcedTool(
        enc({
          ...base,
          thinking: { type: thinkingType, budget_tokens: 2048 },
          tool_choice: { type: "tool", name: "json" },
        }),
      )
      expect(dec(out).thinking).toEqual({ type: "disabled" })
      expect(dec(out).tool_choice).toEqual({ type: "tool", name: "json" })
      expect(dec(out).model).toBe("MiniMax-M3")
    })

    test(`${thinkingType} + tool_choice {type: any}`, () => {
      const out = disableThinkingForForcedTool(
        enc({
          ...base,
          thinking: { type: thinkingType, budget_tokens: 2048 },
          tool_choice: { type: "any" },
        }),
      )
      expect(dec(out).thinking).toEqual({ type: "disabled" })
      expect(dec(out).tool_choice).toEqual({ type: "any" })
    })
  }
})

describe("a forced tool choice with no thinking states thinking off", () => {
  test("any (the AI SDK generateObject shape)", () => {
    const out = disableThinkingForForcedTool(
      enc({ ...base, tool_choice: { type: "any", disable_parallel_tool_use: true } }),
    )
    expect(dec(out).thinking).toEqual({ type: "disabled" })
    expect(dec(out).tool_choice).toEqual({ type: "any", disable_parallel_tool_use: true })
    expect(dec(out).tools).toEqual(base.tools)
  })

  test("a named tool", () => {
    const out = disableThinkingForForcedTool(
      enc({ ...base, tool_choice: { type: "tool", name: "json" } }),
    )
    expect(dec(out).thinking).toEqual({ type: "disabled" })
  })

  test("a null thinking counts as absent", () => {
    const out = disableThinkingForForcedTool(
      enc({ ...base, thinking: null, tool_choice: { type: "any" } }),
    )
    expect(dec(out).thinking).toEqual({ type: "disabled" })
  })
})

describe("everything else is the client's own bytes", () => {
  const same = (body: unknown) => {
    const bytes = enc(body)
    expect(disableThinkingForForcedTool(bytes)).toBe(bytes)
  }

  test("auto, none and no tool_choice", () => {
    same({ ...base, tool_choice: { type: "auto" } })
    same({ ...base, tool_choice: { type: "none" } })
    same(base)
  })

  test("thinking already disabled", () => {
    same({ ...base, thinking: { type: "disabled" }, tool_choice: { type: "any" } })
  })

  test("a body that is not a JSON object is left for the upstream to judge", () => {
    const bytes = new TextEncoder().encode('"tool_choice" not json')
    expect(disableThinkingForForcedTool(bytes)).toBe(bytes)
    same([{ tool_choice: { type: "any" } }])
  })
})

describe("a model that requires thinking keeps it on (prod 2026-11-05, MiniMax 2013)", () => {
  const forced = { ...base, model: "MiniMax-M3.1-Flash", tool_choice: { type: "any" } }

  // Through 2.51.0 `disabled` was removed outright, so the vendor ran at its default effort (`max`
  // on MiniMax) on every forced-tool call, and a client's own effort beside it did not matter.
  test("a stated disabled becomes adaptive at the lowest effort; the force is kept", () => {
    expect(
      dec(keepThinkingForRequiredModel(enc({ ...forced, thinking: { type: "disabled" } }))),
    ).toEqual({ ...forced, thinking: { type: "adaptive" }, output_config: { effort: "low" } })
  })

  test("an effort the client stated beside disabled is kept, never replaced by the default", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      const body = { ...forced, thinking: { type: "disabled" }, output_config: { effort } }
      expect(dec(keepThinkingForRequiredModel(enc(body)))).toEqual({
        ...forced,
        thinking: { type: "adaptive" },
        output_config: { effort },
      })
    }
  })

  test("an effort the vendor does not name is replaced by the lowest; other config is kept", () => {
    const body = {
      ...forced,
      thinking: { type: "disabled" },
      output_config: { effort: "none", format: { type: "json_schema" } },
    }
    expect(dec(keepThinkingForRequiredModel(enc(body)))).toEqual({
      ...forced,
      thinking: { type: "adaptive" },
      output_config: { effort: "low", format: { type: "json_schema" } },
    })
  })

  test("OpenCode Go serves the same models under the same rule, on its anthropic surface", () => {
    const go = { id: "go", provider: "opencode-go" as const, dialect: "anthropic" as const }
    const requires = (model: string) => opencodeGoDriver.requiresThinking?.(go as never, model)
    expect(requires("minimax-m3.1-flash")).toBe(true)
    expect(requires("minimax-m4")).toBe(true)
    expect(requires("minimax-m3")).toBe(false)
    expect(requires("minimax-m2.7")).toBe(false)
    expect(requires("glm-5.3-flash")).toBe(false)
  })

  test("absent, adaptive or enabled thinking, and a body that is not an object, are the same bytes", () => {
    for (const body of [
      enc(forced),
      enc({ ...forced, thinking: { type: "adaptive" } }),
      enc({ ...forced, thinking: { type: "enabled", budget_tokens: 9 } }),
      new TextEncoder().encode('["disabled"]'),
    ])
      expect(keepThinkingForRequiredModel(body)).toBe(body)
  })

  test("a MiniMax model is taken to need thinking unless it is known to run without", () => {
    const account = { id: "mm", provider: "minimax" as const, dialect: "anthropic" as const }
    const requires = (model: string) => miniMaxDriver.requiresThinking?.(account as never, model)
    for (const model of ["MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash-Preview", "MiniMax-M4"])
      expect([model, requires(model)]).toEqual([model, true])
    // Not out yet: the next one must not fail the way M4 did.
    for (const model of ["MiniMax-M4.1", "MiniMax-M4-highspeed", "MiniMax-M5", "MiniMax-M10"])
      expect([model, requires(model)]).toEqual([model, true])
    const off = ["MiniMax-M1", "MiniMax-M2", "MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMax-M3"]
    for (const model of [...off, "MiniMax-M3-highspeed", "abab6.5s-chat", "MiniMax-Text-01"])
      expect([model, requires(model)]).toEqual([model, false])
    // No alias: the client's own spelling reaches the upstream (`routing/model.ts`).
    expect(requires("minimax-m4")).toBe(true)
    expect(requires("MINIMAX-M3.1-FLASH-PREVIEW")).toBe(true)
  })
})
