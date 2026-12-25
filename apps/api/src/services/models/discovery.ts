import { describeError } from "@multi-ai-router/core"
import type {
  AccountRow,
  ModelCatalogRepository,
  ModelCatalogRow,
  ModelTryRepository,
  ModelTryRow,
  ModelVerdict,
} from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import { providerModelFamily } from "../../providers/registry"
import { describeProvider } from "../accounts/providers"
import { MODEL_REFUSED_CLASS } from "../dataplane/chain-failed-attempt"
import { inModelFamily } from "../routing/model-family"
import {
  type NeighbourListing,
  type ReleaseCheck,
  translatedCandidates,
  untagged,
} from "./discovery-candidates"
import { catalogEntry } from "./entries"
import { releaseCheck } from "./model-line"
import { shippedSubscriptionModels } from "./subscription"

/**
 * How a model newer than this image gets onto the listing of an account whose provider has no
 * listing endpoint. Run at the end of each `model_catalog_refresh` tick; nothing here is on a
 * request's path, and nothing here moves a request: the client still names the model.
 *
 * **A model is listed because the account answered for it**, never because something said it exists:
 *
 * 1. *Learned.* A client asked for it and got tokens back. Read from the usage rows, so it costs no
 *    request.
 * 2. *Asked.* The provider's own client resolves an alias to it, or another account's endpoint lists
 *    it (`discovery-candidates.ts`). It is asked for once, with "Test now"'s smallest request. A
 *    failure of any kind leaves it unlisted and waits: a day, then twice as long each time.
 *
 * An answer proves the id: a name the account does not serve is refused, not answered by another
 * model. Seen on 2026-12-25 with a made-up id on a real subscription, asked by "Test now" and by a
 * client's request; the account stayed active.
 *
 * It leaves again when the provider refuses it by name to anyone.
 *
 * Only for providers with no listing: one that has a listing has already said what it serves, and an
 * endpoint an operator pointed at may answer any name at all, so an answer from it proves nothing.
 */

export interface ModelDiscoveryPorts {
  readonly catalog: Pick<
    ModelCatalogRepository,
    "listForAccount" | "addAnswered" | "removeAnswered"
  >
  readonly tries: ModelTryRepository
  /**
   * One smallest real request. `tested: false`: nothing was sent, because the account is cooling
   * down, spent, recovering or signed out, and the turn is not counted.
   */
  readonly ask: (
    account: AccountRow,
    model: string,
  ) => Promise<{ readonly tested: boolean; readonly outcome?: "ok" | "failed" }>
  /** Rows changed: this replica's warm catalog reloads now, the others within their own refresh. */
  readonly onChanged: () => Promise<void>
  readonly now: () => Date
}

export interface ModelDiscoveryLimits {
  /** Requests a rolling day may spend over every account. Zero asks for nothing; learning goes on. */
  readonly triesPerDay: number
  /** Requests one tick may spend. */
  readonly triesPerTick: number
  readonly retryFirstMs: number
  readonly retryMaxMs: number
  /** How far back the usage rows are read: no less than the longest gap between two ticks. */
  readonly trafficWindowMs: number
}

export interface ModelDiscoveryInput {
  readonly accounts: readonly AccountRow[]
  /** What the HTTP listings of this tick named. */
  readonly listings: readonly NeighbourListing[]
  readonly signal: AbortSignal
  readonly logger: Pick<Logger, "info" | "warn">
}

export type ModelDiscovery = (input: ModelDiscoveryInput) => Promise<void>

interface Subject {
  readonly account: AccountRow
  readonly check: ReleaseCheck
}

const DAY_MS = 86_400_000

export function createModelDiscovery(
  ports: ModelDiscoveryPorts,
  limits: ModelDiscoveryLimits,
): ModelDiscovery {
  const { catalog, tries, now } = ports
  const shipped = shippedSubscriptionModels().map((model) => model.id)

  /** What the account's traffic and the tick's listings say. Spends nothing. */
  async function read(
    account: AccountRow,
    verdicts: ReadonlyMap<string, ModelVerdict>,
    { listings, logger }: ModelDiscoveryInput,
  ): Promise<{ readonly subject: Subject; readonly changed: boolean }> {
    const fields = { accountId: account.id, provider: account.provider }
    const rows = await catalog.listForAccount(account.id)

    const refused = rows
      .filter((row) => isRefused(row, verdicts.get(row.modelId)))
      .map((row) => row.modelId)
    if (refused.length > 0) {
      // Its wait is set first: the reverse, interrupted, would ask for it again on the next tick.
      const again = new Date(now().getTime() + limits.retryFirstMs)
      for (const modelId of refused) await tries.defer({ accountId: account.id, modelId }, again)
      await catalog.removeAnswered(account.id, refused, now())
      logger.info("model no longer served", { ...fields, models: refused })
    }

    const listed = rows.map((row) => row.modelId).filter((id) => !refused.includes(id))
    const check = releaseCheck(shipped, listed)
    const family = providerModelFamily(account.provider)
    const serves = (id: string) => family !== undefined && inModelFamily(family, id)
    const isNews = (id: string) => check(id) !== null && serves(id)

    const learned = [...verdicts.values()]
      .filter(({ answeredAt, refusedAt }) => answeredAt !== null && !isLater(refusedAt, answeredAt))
      .map((verdict) => verdict.modelId)
      .filter(isNews)
    for (const id of learned) await catalog.addAnswered(account.id, answered(account, id), now())
    if (learned.length > 0)
      logger.info("models learned from traffic", { ...fields, models: learned })

    const known = new Set([...shipped, ...listed, ...learned])
    const candidates = new Set([
      ...rows
        .flatMap((row) => (row.resolvedModel === null ? [] : [untagged(row.resolvedModel)]))
        .filter(isNews),
      ...listings.flatMap((listing) => translatedCandidates(listing, known, serves, check)),
    ])
    await tries.propose(
      [...candidates]
        .filter((id) => !known.has(id))
        .map((modelId) => ({ accountId: account.id, modelId })),
      now(),
    )
    return {
      subject: { account, check: releaseCheck(shipped, [...listed, ...learned]) },
      changed: refused.length + learned.length > 0,
    }
  }

  /** Spend one request on one due row. True when the model is now listed. */
  async function ask(
    { account, check }: Subject,
    row: ModelTryRow,
    logger: ModelDiscoveryInput["logger"],
  ): Promise<boolean> {
    // Listed since it was proposed, or overtaken by an image that ships something newer.
    if (check(row.modelId) === null) {
      await tries.settle(row)
      return false
    }
    const at = now()
    const wait = Math.min(limits.retryFirstMs * 2 ** row.tries, limits.retryMaxMs)
    if (!(await tries.claim(row, at, new Date(at.getTime() + wait)))) return false

    const fields = { accountId: account.id, provider: account.provider, model: row.modelId }
    const answer = await ports.ask(account, row.modelId).catch((error: unknown) => {
      logger.warn("model try threw", {
        ...fields,
        error: describeError(error, Number.POSITIVE_INFINITY),
      })
      return { tested: true, outcome: "failed" as const }
    })
    if (!answer.tested) {
      await tries.release(row, now())
      return false
    }
    if (answer.outcome !== "ok") {
      logger.info("new model not served", { ...fields, retryInMs: wait })
      return false
    }
    await catalog.addAnswered(account.id, answered(account, row.modelId), now())
    await tries.settle(row)
    logger.info("new model answered and is listed", fields)
    return true
  }

  return async (input) => {
    const accounts = input.accounts.filter(isDiscoverable)
    if (accounts.length === 0) return
    const verdicts = await tries.verdictsSince({
      accountIds: accounts.map((account) => account.id),
      since: new Date(now().getTime() - limits.trafficWindowMs),
      refusedClass: MODEL_REFUSED_CLASS,
    })

    const subjects = new Map<string, Subject>()
    let changed = false
    for (const account of accounts) {
      if (input.signal.aborted) break
      const own = byModel(verdicts.filter((verdict) => verdict.accountId === account.id))
      const result = await read(account, own, input)
      subjects.set(account.id, result.subject)
      changed ||= result.changed
    }

    const spent = await tries.sentSince(new Date(now().getTime() - DAY_MS))
    const room = Math.min(limits.triesPerTick, limits.triesPerDay - spent)
    for (const row of await tries.due([...subjects.keys()], now(), room)) {
      const subject = subjects.get(row.accountId)
      if (input.signal.aborted || subject === undefined) break
      changed = (await ask(subject, row, input.logger)) || changed
    }
    if (changed) await ports.onChanged()
  }
}

/**
 * No listing endpoint, a finished login, not switched off, and no `supportedModels`: an operator who
 * named the models of an account has said what it lists, and nothing is spent to find another.
 */
function isDiscoverable(account: AccountRow): boolean {
  return (
    describeProvider(account.provider).transport === "agent-sdk" &&
    account.configDir !== null &&
    account.status !== "disabled" &&
    (account.supportedModels ?? []).length === 0
  )
}

/**
 * One account's verdicts by model. `x[1m]` is the model `x`: the tag is the client's word to the CLI
 * about the context window, so the newest answer and the newest refusal of either name hold for both.
 */
function byModel(verdicts: readonly ModelVerdict[]): ReadonlyMap<string, ModelVerdict> {
  const merged = new Map<string, ModelVerdict>()
  for (const { accountId, modelId: name, answeredAt, refusedAt } of verdicts) {
    const modelId = untagged(name)
    const held = merged.get(modelId)
    merged.set(modelId, {
      accountId,
      modelId,
      answeredAt: later(answeredAt, held?.answeredAt ?? null),
      refusedAt: later(refusedAt, held?.refusedAt ?? null),
    })
  }
  return merged
}

/** Refused by name after it was listed, and not answered since. */
function isRefused(row: ModelCatalogRow, verdict: ModelVerdict | undefined): boolean {
  return (
    row.listingSource === "answered" &&
    verdict !== undefined &&
    isLater(verdict.refusedAt, row.refreshedAt) &&
    isLater(verdict.refusedAt, verdict.answeredAt)
  )
}

function isLater(at: Date | null, than: Date | null): boolean {
  return at !== null && (than === null || at.getTime() > than.getTime())
}

function later(a: Date | null, b: Date | null): Date | null {
  return isLater(a, b) ? a : b
}

/** Sized from the shipped table where it knows the model, unknown where it does not. */
function answered(account: AccountRow, id: string) {
  const entry = catalogEntry(account.provider, { id, contextTokens: null, maxOutputTokens: null })
  return { ...entry, listingSource: "answered" as const }
}
