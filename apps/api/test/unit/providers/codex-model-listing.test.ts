import { describe, expect, test } from "bun:test"
import {
  CODEX_CLI_RELEASE,
  codexModelListing,
} from "../../../src/providers/drivers/openai-oauth-models"

/**
 * The ChatGPT/Codex model listing's effort facts. Each row of `GET /backend-api/codex/models`
 * states `default_reasoning_level` and `supported_reasoning_levels` (openai/codex
 * `codex-rs/protocol/src/openai_models.rs` `ModelInfo`); before 2.72.0 the router read only the
 * slug and the windows, so `/v1/catalog` stated no levels for any ChatGPT model and a client fell
 * back to its own id table — which stopped at `xhigh`. Row shapes below are the bundled
 * `codex-rs/models-manager/models.json` entries (openai/codex main, 2026-11-20), trimmed.
 */

const levels = (...efforts: string[]) =>
  efforts.map((effort) => ({ effort, description: `${effort} effort` }))

describe("the Codex client version", () => {
  // Production, 2026-12-14: a hand pin of `0.171.0` hid `gpt-6.3-astra` (`minimal_client_version`
  // `0.177.0`) from both routers. The version is now the latest published CLI, looked up.
  test("is looked up from the npm registry's latest @openai/codex, never pinned", () => {
    expect(codexModelListing.clientRelease).toBe(CODEX_CLI_RELEASE)
    expect(CODEX_CLI_RELEASE.url).toBe("https://registry.npmjs.org/@openai/codex/latest")
    expect(codexModelListing.query("0.177.4")).toEqual({ client_version: "0.177.4" })
  })

  test("reads a stable MAJOR.MINOR.PATCH and nothing else", () => {
    expect(CODEX_CLI_RELEASE.read({ name: "@openai/codex", version: "0.177.4" })).toBe("0.177.4")
    // `client_version_to_whole()` is the CLI's MAJOR.MINOR.PATCH; a prerelease is not a release.
    expect(CODEX_CLI_RELEASE.read({ version: "0.178.0-alpha.5" })).toBeNull()
    expect(CODEX_CLI_RELEASE.read({ version: "latest" })).toBeNull()
    expect(CODEX_CLI_RELEASE.read({ name: "@openai/codex" })).toBeNull()
    expect(CODEX_CLI_RELEASE.read("0.177.4")).toBeNull()
  })

  test("refuses to ask without a version rather than send the listing a 400", () => {
    expect(() => codexModelListing.query(null)).toThrow(/client version/)
  })
})

describe("the Codex listing's reasoning levels", () => {
  test("states the levels in the listing's own order, the default, and `max`", () => {
    const listed = codexModelListing.read({
      models: [
        {
          slug: "gpt-6.2-sol",
          context_window: 272_000,
          default_reasoning_level: "low",
          supported_reasoning_levels: levels("low", "medium", "high", "xhigh", "max", "ultra"),
        },
      ],
    })
    expect(listed).toEqual([
      {
        id: "gpt-6.2-sol",
        contextTokens: 272_000,
        maxOutputTokens: null,
        reasoning: {
          supported: true,
          effort: ["low", "medium", "high", "xhigh", "max"],
          default: "low",
        },
      },
    ])
  })

  test("`ultra` and `persistent` are Codex UI aliases, never wire efforts, so they are not stated", () => {
    const [model] =
      codexModelListing.read({
        models: [
          {
            slug: "gpt-6-luna",
            default_reasoning_level: "ultra",
            supported_reasoning_levels: levels("low", "persistent", "max", "ultra"),
          },
        ],
      }) ?? []
    expect(model?.reasoning).toEqual({ supported: true, effort: ["low", "max"] })
  })

  test("a model stating no levels says nothing about thinking, rather than `supported: false`", () => {
    const listed = codexModelListing.read({
      models: [
        { slug: "a", supported_reasoning_levels: [] },
        { slug: "b" },
        { slug: "c", default_reasoning_level: "low" },
      ],
    })
    expect(listed?.map((model) => model.reasoning)).toEqual([undefined, undefined, undefined])
  })

  test("a reshaped level block costs that one fact, never the row or the listing", () => {
    const listed = codexModelListing.read({
      models: [
        { slug: "a", supported_reasoning_levels: "low" },
        { slug: "b", supported_reasoning_levels: [{ effort: 3 }], default_reasoning_level: 7 },
        { slug: "c", supported_reasoning_levels: levels("high"), default_reasoning_level: 7 },
      ],
    })
    expect(listed?.map((model) => model.id)).toEqual(["a", "b", "c"])
    expect(listed?.map((model) => model.reasoning)).toEqual([
      undefined,
      undefined,
      { supported: true, effort: ["high"] },
    ])
  })
})
