import { z } from "zod"
import { mayHold, memberValue, topLevelMembers } from "./members"
import { MODEL_NAME_MAX_BYTES } from "./scanner-types"

/**
 * What a body makes OpenRouter run **beside** its `model`: the fallbacks in `models`, and the models
 * its server tools call. Read only for the billing rule (`../billing-rule.ts`), which would otherwise
 * judge one name while another is billed.
 *
 * Provenance: openrouter.ai/docs/guides — `routing/model-fallbacks`, `features/presets`,
 * `features/server-tools/*` (read 2026-12-26). Blast radius: a request that uses one of these on an
 * account the rule covers; a body that uses none costs a few byte searches and is not walked.
 */
export interface NamedModels {
  /** `null`: more than {@link NAMES_MAX}, so they were not read. */
  readonly names: readonly string[] | null
  /** The part of the body that lets OpenRouter run a model nothing here names, or `null`. */
  readonly unnamed: string | null
}

const NONE: NamedModels = { names: [], unnamed: null }

const UNREAD: NamedModels = { names: null, unnamed: null }

/**
 * Names read from one body. A client chooses them, and each is held to every configured pattern on the
 * event loop all requests share, so the work needs an end the body does not set. Fallbacks are tried
 * one after the other and a request runs a few: more than this is nobody's list of fallbacks.
 */
export const NAMES_MAX = 64

/** What {@link NAMES_MAX} names can take. A longer `models` is not parsed to count them. */
const MODELS_MAX_BYTES = NAMES_MAX * MODEL_NAME_MAX_BYTES

const SERVER_TOOL = "openrouter:"

/** Server tools that run no model. One that appears later is refused until it is known here. */
const RUNS_NO_MODEL: ReadonlySet<string> = new Set([
  "web_search",
  "web_fetch",
  "datetime",
  "apply_patch",
  "shell",
  "bash",
  "tool_search",
  "files",
  "experimental__search_models",
])

const Tool = z.object({ type: z.string(), parameters: z.unknown().optional() })
const Parameters = z.object({ model: z.string().optional(), tools: z.unknown().optional() })

export function namedModels(bytes: Uint8Array): NamedModels {
  // Most bodies state tools and few state one of OpenRouter's, so its name is looked for instead.
  if (!mayHold(bytes, '"models"', '"preset"', "openrouter")) return NONE
  const values = topLevelMembers(bytes, ["models", "preset", "tools"])?.values
  if (values === undefined) return NONE

  const models = values.get("models")
  if (models !== undefined && models.end - models.start > MODELS_MAX_BYTES) return UNREAD
  const names = [memberValue(bytes, models)].flat().filter((name) => typeof name === "string")
  if (names.length > NAMES_MAX) return UNREAD
  const preset = (memberValue(bytes, values.get("preset")) ?? null) !== null ? "its preset" : null
  return withToolModels(names, preset, memberValue(bytes, values.get("tools")))
}

/** Adds what the server tools run. A subagent has tools of its own, so the lists are walked as found. */
function withToolModels(names: string[], preset: string | null, tools: unknown): NamedModels {
  let unnamed = preset
  let read = names.length
  const lists = [tools]
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      const tool = Tool.safeParse(entry).data
      if (tool === undefined || !tool.type.startsWith(SERVER_TOOL)) continue
      const kind = tool.type.slice(SERVER_TOOL.length)
      if (RUNS_NO_MODEL.has(kind)) continue
      read++
      if (read > NAMES_MAX) return UNREAD
      const parameters = Parameters.safeParse(tool.parameters ?? {}).data
      if (parameters === undefined || !namesItsModel(kind, parameters.model))
        unnamed ??= `its tool ${kind.length > 64 ? "openrouter:…" : tool.type}`
      if (parameters?.model !== undefined) names.push(parameters.model)
      lists.push(parameters?.tools)
    }
  }
  return { names, unnamed }
}

/**
 * Only these two run their model under the request's own `provider`, `max_price` included; `fusion`
 * and `image_generation` do not carry it, so no ceiling reaches theirs. A subagent that fixes no
 * model takes the request's; an advisor takes the one the running model asks for, which is any.
 */
function namesItsModel(kind: string, model: string | undefined): boolean {
  return kind === "subagent" || (kind === "advisor" && model !== undefined)
}
