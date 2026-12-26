import { describe, expect, test } from "bun:test"
import { namedModels } from "../../../src/services/dataplane/body/named-models"

/** What a body makes OpenRouter run beside its `model`. */

const read = (body: object | string) =>
  namedModels(new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)))
const tools = (...entries: object[]) => read({ model: "a/b", tools: entries })
const NONE = { names: [], unnamed: null }

describe("the models a body names beside its own", () => {
  test("none, for a body that states none", () => {
    expect(read({ model: "a/b", messages: [] })).toEqual(NONE)
    expect(tools({ type: "function", function: { name: "models" } })).toEqual(NONE)
    // The words inside a message are no member of the body.
    expect(read({ messages: [{ content: 'say "models" and openrouter:fusion' }] })).toEqual(NONE)
  })

  test("the fallbacks, also under an escaped key", () => {
    expect(read({ models: ["a/b", "c/d", 7] }).names).toEqual(["a/b", "c/d"])
    expect(read('{"model":"a/b","mode\\u006cs":["c/d"]}').names).toEqual(["c/d"])
  })

  test("a preset names nothing here, and null states none", () => {
    expect(read({ preset: "cheap" }).unnamed).toBe("its preset")
    expect(read({ preset: null })).toEqual(NONE)
  })
})

describe("OpenRouter's server tools", () => {
  test("one that runs no model is none of ours", () => {
    expect(tools({ type: "openrouter:web_search" }, { type: "openrouter:datetime" })).toEqual(NONE)
  })

  test("an advisor's and a subagent's fixed model is named", () => {
    expect(
      tools(
        { type: "openrouter:advisor", parameters: { model: "a/dear" } },
        { type: "openrouter:subagent", parameters: { model: "c/dear" } },
      ).names,
    ).toEqual(["a/dear", "c/dear"])
  })

  test.each(["\\u003a", "\\u003A"])("ATTACK: its type with the colon written %s", (colon) => {
    const tool = `{"type":"openrouter${colon}advisor","parameters":{"model":"a/dear"}}`
    expect(read(`{"model":"a/b","tools":[${tool}]}`).names).toEqual(["a/dear"])
  })

  test("a subagent that fixes none runs the request's own model", () => {
    expect(tools({ type: "openrouter:subagent" })).toEqual(NONE)
  })

  test("a subagent's own tools are read too", () => {
    const inner = { type: "openrouter:advisor", parameters: { model: "a/dear" } }
    expect(tools({ type: "openrouter:subagent", parameters: { tools: [inner] } }).names).toEqual([
      "a/dear",
    ])
  })

  test.each([
    ["an advisor that fixes no model", { type: "openrouter:advisor" }],
    ["a tool the ceiling does not reach", { type: "openrouter:fusion" }],
    ["a tool nobody here knows yet", { type: "openrouter:not_released_yet" }],
    ["parameters nobody can read", { type: "openrouter:subagent", parameters: { model: 7 } }],
  ])("%s runs a model nobody named", (_name, tool) => {
    expect(tools(tool).unnamed).toBe(`its tool ${tool.type}`)
  })

  test("one nobody can name does not hide the models beside it", () => {
    // Another gateway is not refused for OpenRouter's tools, and still has to judge every name.
    const read = tools(
      { type: "openrouter:fusion" },
      { type: "openrouter:advisor", parameters: { model: "a/dear" } },
    )
    expect(read).toEqual({ names: ["a/dear"], unnamed: "its tool openrouter:fusion" })
  })
})
