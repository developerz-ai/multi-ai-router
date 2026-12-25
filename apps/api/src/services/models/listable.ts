import type { ModelDescriptor, ModelReasoning } from "@multi-ai-router/core"
import { PROVIDER_REGISTRY } from "../../providers"
import {
  type AccountSnapshot,
  advertisedModels,
  resolveModel,
  routingVariantBase,
} from "../routing"
import { shippedSubscriptionModels } from "./subscription"
import { lookupContextWindow } from "./windows"

/**
 * What one Account contributes to `GET /v1/models`, as a pure function over its routing snapshot
 * and its catalog rows.
 *
 * The routing half is unchanged and authoritative: `advertisedModels` publishes the requested-side
 * names a request is actually served under, and an alias row carries what it resolves to — the
 * operator wrote `sonnet -> glm-4.7`, so the listing says so.
 *
 * The catalog half applies to **flat-plan accounts only** (`listsCatalog`), and the asymmetry is
 * deliberate. A metered HTTP passthrough account's discovered models stay on `/v1/catalog` and off
 * `/v1/models` (docs/idea/06-protocol-translation.md): the operator has a discover button to
 * promote them into `supportedModels` if that is what they mean. A ChatGPT subscription lists what
 * its own listing names, live. A Claude subscription has no such button and no HTTP
 * listing; the Agent SDK's handshake is its only voice, and a wire listing that ignored it would
 * answer `data: []` for a pool of six working subscriptions — which is the production bug this
 * exists to fix. The handshake's rows are unioned with the shipped table — the handshake names
 * what it resolves today (`sonnet -> claude-sonnet-5`, `opus[1m]`), the shipped table names the
 * family aliases and canonical ids a client may type — and a subscription the sweep has not reached
 * yet contributes the shipped table alone, so a freshly connected account lists models before its
 * first tick.
 *
 * Every catalog id is still admitted through `resolveModel(...).supported`, the same check
 * selection runs: an operator who did declare `supportedModels` on a subscription narrows what it
 * advertises exactly as they would on any other account.
 *
 * Resolution is **information only**. The client's model string goes upstream unchanged
 * (non-negotiable 4); `resolvedModel` tells a picker what `sonnet` means today, nothing more.
 *
 * Each name also carries the size its account's catalog states for it, so a client can learn the
 * real window from the listing it already reads. Looked up by the **upstream** id the name is sent
 * as first — `sonnet -> glm-4.7` is as big as `glm-4.7` — then by the name, then by what it resolves
 * to. A number the row leaves unstated is the shipped table's (`withShipped`). Null is unknown,
 * never a default: a client reading a missing window as unlimited builds a request the upstream
 * rejects.
 *
 * Thinking modes are found the same way, and are the same kind of fact: what the upstream's listing
 * said, for a reader to use or ignore. A client's requested effort is never checked against them.
 */

export interface ListedModel {
  /** Requested-side name: what a client sends. */
  readonly id: string
  /** What the name resolves to, when it is an alias — the account's map or the SDK's own word. */
  readonly resolvedModel: string | null
  /** Context window in tokens, from the account's catalog. Null when nothing states one. */
  readonly contextTokens: number | null
  /** Output ceiling in tokens, from the same row. Null when nothing states one. */
  readonly maxOutputTokens: number | null
  /** Thinking modes, from the same catalog. Absent when nothing states them. */
  readonly reasoning?: ModelReasoning
}

/**
 * Memoized per account snapshot and catalog-rows array. Both are replaced wholesale on refresh,
 * never mutated (`services/catalog/store.ts`, `services/models/store.ts`), so identity is the
 * version: a steady state answers `GET /v1/models` without rebuilding a row (sweep 101, 04.7).
 */
const memo = new WeakMap<
  AccountSnapshot,
  { readonly rows: readonly ModelDescriptor[]; readonly listed: readonly ListedModel[] }
>()

export function listableModels(
  account: AccountSnapshot,
  catalogRows: readonly ModelDescriptor[],
): readonly ListedModel[] {
  const cached = memo.get(account)
  if (cached !== undefined && cached.rows === catalogRows) return cached.listed
  const listed = Object.freeze(buildListable(account, catalogRows))
  memo.set(account, { rows: catalogRows, listed })
  return listed
}

function buildListable(
  account: AccountSnapshot,
  catalogRows: readonly ModelDescriptor[],
): ListedModel[] {
  const names = advertisedModels(account)
  // A passthrough that names nothing: an aggregator's hundreds of rows are not indexed for no name.
  if (names.length === 0 && !listsCatalog(account)) return []
  const subscription = PROVIDER_REGISTRY[account.provider].transport === "agent-sdk"
  // Live rows first, so the subscription's own word on an alias wins; the shipped table then adds
  // the family aliases and canonical ids the handshake does not spell out (`opus`, `fable`,
  // `claude-opus-5`, …) — a client that types `--model opus` must find it listed, and a freshly
  // connected account lists models before its first sweep.
  const rows = subscription ? [...catalogRows, ...shippedSubscriptionModels()] : catalogRows
  const sizeOf = rowLookup(account, rows, sizeOfRow)
  const reasoningOf = rowLookup(account, rows, reasoningOfRow)
  const shippedFor = (name: string): Size | null => {
    const shipped = lookupContextWindow(account.provider, resolveModel(account, name).upstreamModel)
    return shipped === null
      ? null
      : { contextTokens: shipped.contextTokens, maxOutputTokens: shipped.maxOutputTokens ?? null }
  }
  const describe = (name: string, resolvedModel: string | null): ListedModel => ({
    id: name,
    resolvedModel,
    ...withShipped(sizeOf(name, resolvedModel), shippedFor(name), rows.length === 0),
    ...reasoningOf(name, resolvedModel),
  })
  const listed = new Map<string, ListedModel>()

  for (const name of names) {
    listed.set(name, describe(name, aliasTarget(account, name)))
  }

  if (!listsCatalog(account)) return [...listed.values()]

  for (const row of rows) {
    if (listed.has(row.id) || !resolveModel(account, row.id).supported) continue
    listed.set(row.id, describe(row.id, row.resolvedModel ?? aliasTarget(account, row.id)))
  }
  return [...listed.values()]
}

/**
 * Whether the account's catalog rows are listed, beyond the names routing advertises: a Claude
 * subscription (the handshake is its only voice) and any other **flat-plan** account, such as a
 * ChatGPT subscription. Its plan decides what it serves and its listing says so every sweep, so a
 * model the provider adds is offered without an operator promoting it (owner direction,
 * 2026-12-14) — still only through `resolveModel(...).supported`, so the provider's model family
 * and an operator's `supportedModels` narrow it as they narrow a request. A metered passthrough's
 * discovered models stay on `/v1/catalog`: its listing can name hundreds the operator never chose.
 */
function listsCatalog(account: AccountSnapshot): boolean {
  return (
    PROVIDER_REGISTRY[account.provider].transport === "agent-sdk" ||
    account.billing === "subscription"
  )
}

type Size = Pick<ListedModel, "contextTokens" | "maxOutputTokens">

const UNKNOWN: Size = { contextTokens: null, maxOutputTokens: null }

/**
 * The catalog's sizes, with what they leave unstated filled from the shipped table.
 *
 * A row is sourced whole from the listing when the listing states a window (`entries.ts`), so a
 * listing with no output field — the ChatGPT/Codex one — left `max_tokens` null for every model it
 * names. On the wire there is no source label to keep honest, so each number is the best known.
 * A name with no row at all takes the shipped sizes only on an account the sweep has not reached:
 * once an upstream has listed its models, one it left out is not described by this image's table.
 */
function withShipped(listed: Size | undefined, shipped: Size | null, unswept: boolean): Size {
  if (listed === undefined) return unswept && shipped !== null ? shipped : UNKNOWN
  if (shipped === null) return listed
  return {
    contextTokens: listed.contextTokens ?? shipped.contextTokens,
    maxOutputTokens: listed.maxOutputTokens ?? shipped.maxOutputTokens,
  }
}

function sizeOfRow(row: ModelDescriptor): Size | null {
  if (row.contextTokens === null && row.maxOutputTokens === null) return null
  return { contextTokens: row.contextTokens, maxOutputTokens: row.maxOutputTokens }
}

function reasoningOfRow(row: ModelDescriptor): Pick<ListedModel, "reasoning"> | null {
  return row.reasoning === undefined ? null : { reasoning: row.reasoning }
}

/**
 * Case-insensitive, first row wins — the same keying the warm store uses, because the listing and
 * an alias map are written by different hands (`MiniMax-M2` vs `minimax-m2`). A row that states
 * nothing for `pick` is not indexed, so it cannot shadow a later spelling that does.
 */
function rowLookup<T>(
  account: AccountSnapshot,
  rows: readonly ModelDescriptor[],
  pick: (row: ModelDescriptor) => T | null,
): (name: string, resolvedModel: string | null) => T | undefined {
  const byId = new Map<string, T>()
  for (const row of rows) {
    const key = normalize(row.id)
    const fact = pick(row)
    if (byId.has(key) || fact === null) continue
    byId.set(key, fact)
  }
  return (name, resolvedModel) => {
    const { upstreamModel } = resolveModel(account, name)
    // A routing variant (`x:floor`) is the base model, routed differently: the base's row sizes it.
    const base = routingVariantBase(account, upstreamModel)
    return (
      byId.get(normalize(upstreamModel)) ??
      (base === null ? undefined : byId.get(normalize(base))) ??
      byId.get(normalize(name)) ??
      (resolvedModel === null ? undefined : byId.get(normalize(resolvedModel)))
    )
  }
}

function normalize(id: string): string {
  return id.trim().toLowerCase()
}

/**
 * What a name resolves to under the presenting key: the first account's word wins, and a known
 * resolution beats an unknown one — two subscriptions agree on what `sonnet` is, and where one has
 * been swept and the other has not, the swept one is the one worth showing.
 */
export function mergeResolution(current: string | null, next: string | null): string | null {
  return current ?? next
}

function aliasTarget(account: AccountSnapshot, name: string): string | null {
  const resolution = resolveModel(account, name)
  return resolution.aliased ? resolution.upstreamModel : null
}
