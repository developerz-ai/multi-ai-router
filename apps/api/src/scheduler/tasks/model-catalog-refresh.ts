import { describeError } from "@multi-ai-router/core"
import type { AccountRepository, AccountRow, ModelCatalogRepository } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import type { ModelAutoAdder } from "../../services/accounts/auto-add-models"
import {
  type CatalogRefreshOutcome,
  type ListedAt,
  type ModelDiscovery,
  type NeighbourListing,
  selectForRefresh,
} from "../../services/models"
import type { ScheduledTask } from "../types"

/**
 * Keeps the model catalog current — and, **add-only**, the routing list it feeds.
 *
 * It writes `model_catalog`, which nothing in selection reads: an upstream retiring a model
 * changes what the console and the public listing *say*, and nothing about where a request lands.
 * Then, owner decision 2026-11-30, it **extends** an Account's non-empty `supported_models` with
 * the ids the provider newly lists (`services/accounts/auto-add-models.ts`), so a new model is
 * routable without anyone pressing "Discover models". It never removes an id, never brings back
 * one an operator removed, never writes onto an empty (passthrough) list, gives an aggregator's
 * Account only newer versions of the models it names, and skips an Account whose `auto_add_models` is
 * off — the old "a timer must not change routing" rule existed because a self-refreshing list would
 * *drop* names, which an add-only one cannot.
 *
 * Hourly, because that is the cadence at which a catalog is worth having: model ids and context
 * windows move on the order of weeks, and a listing costs no tokens and spends no quota window, so
 * the sweep is nearly free. Contrast the idle-account keepalive next door, which bills a real turn
 * and therefore runs daily against a seven-day threshold.
 *
 * Last, it looks for models newer than this image on the Accounts that have no listing to read
 * (`services/models/discovery.ts`). That step alone can spend: a few smallest requests a day, only
 * when a new model is named somewhere.
 *
 * **Bounded, idempotent, resumable**, like every task here: one batch per tick, abort checked
 * between accounts, each Account's catalog replaced in its own transaction so a shutdown halfway
 * through leaves whole rows rather than half a listing. Running twice writes the same thing twice.
 */

export interface ModelCatalogRefreshDeps {
  readonly accounts: Pick<AccountRepository, "list">
  /**
   * Reads the staleness ordering — `refreshed_at` for the last write, `model_catalog_attempts`
   * for the last ask in vain — and owns those attempt rows' bookkeeping: the sweep records one
   * when it asks without a write and clears it when a write answers. The catalog writes
   * themselves still go only through {@link refresh}.
   */
  readonly catalog: Pick<
    ModelCatalogRepository,
    "lastRefreshedAt" | "lastAttemptedAt" | "recordAttempt" | "clearAttempt"
  >
  /**
   * One Account's refresh, handed in rather than rebuilt, so the sweep and the admin plane's
   * discover button ask an upstream through exactly one parser.
   */
  readonly refresh: (account: AccountRow, now: Date) => Promise<CatalogRefreshOutcome>
  /**
   * The add-only extension of `supported_models` from a fresh listing, through the one writer.
   * Absent: the sweep describes and never touches routing (a test, or a runtime built without it).
   */
  readonly autoAdd?: ModelAutoAdder
  /** New models on Accounts with no listing. Absent: they list what the image and the CLI name. */
  readonly discover?: ModelDiscovery
  /** `MODEL_CATALOG_REFRESH_INTERVAL_MINUTES`, in milliseconds. The runner jitters it. */
  readonly intervalMs: number
  /**
   * Accounts refreshed per tick. The loop below asks them one after another, so this bounds how
   * long a tick holds its lock (one outbound GET each), not concurrency against a provider.
   */
  readonly batchSize: number
  /**
   * How long after boot the first sweep runs, before jitter (`MODEL_CATALOG_REFRESH_STARTUP_DELAY_SECONDS`,
   * in ms). Clamped to `intervalMs`.
   *
   * The only task here that does not wait a full interval for its first tick, and the reason is
   * that its output is visible: `GET /v1/catalog` reads what this writes, so an hour of `data: []`
   * after a fresh deploy looks like a broken endpoint rather than a sweep that has not come round
   * yet. The warm store reloads from Postgres at boot, so this matters on the *first* deploy rather
   * than every restart — but the first deploy is exactly when someone is looking.
   */
  readonly startupDelayMs: number
}

export function createModelCatalogRefreshTask(deps: ModelCatalogRefreshDeps): ScheduledTask {
  return {
    name: "model_catalog_refresh",
    intervalMs: deps.intervalMs,
    // Never longer than the interval itself: a deployment that configured a one-minute refresh
    // must not have its first run pushed out to thirty seconds *later* than its own cadence.
    startupDelayMs: Math.min(deps.startupDelayMs, deps.intervalMs),

    run: async ({ now, logger, signal }) => {
      const [accounts, ages, attempts] = await Promise.all([
        deps.accounts.list(),
        deps.catalog.lastRefreshedAt(),
        deps.catalog.lastAttemptedAt(),
      ])
      // When each account was last asked *in vain*. `refreshed_at` only moves on a write, so
      // without this an endpoint that never lists sorts first on every tick and, a batch's worth
      // of them later, is all the sweep ever asks (`select.ts`). The stamps live in Postgres —
      // one row per account — because the advisory lock lets one replica run a tick, so the next
      // tick usually runs in a different process and an in-memory map would forget on every
      // hand-off.
      const attemptsById = new Map(attempts.map((row) => [row.accountId, row.attemptedAt]))
      // Most stale first, capped at the batch, non-refreshable accounts already dropped. The
      // ordering is what makes the cap a rate limit rather than a horizon — see `select.ts`.
      // Selection walks the accounts, so a stamp whose account has since been deleted is never
      // consulted — and the row itself goes with the account, the FK cascade seeing to it.
      const due = selectForRefresh(accounts, ages, deps.batchSize, attemptsById)
      const tally = { refreshed: 0, models: 0, skipped: 0, failed: 0, autoAdded: 0 }
      const listings: NeighbourListing[] = []

      for (const account of due) {
        if (signal.aborted) {
          logger.info("model catalog refresh", { outcome: "partial", ...tally })
          return { outcome: "partial", itemsProcessed: tally.refreshed }
        }

        // One account's throw (a database error in its catalog write) must cost that account and
        // nothing else: uncaught, it ended the tick before the stamp below, so the same account
        // sorted first on every later tick and the ones behind it were never asked.
        const outcome = await deps.refresh(account, now).catch(
          (error: unknown): CatalogRefreshOutcome => ({
            kind: "failed",
            reason: "refresh_threw",
            detail: describeError(error, Number.POSITIVE_INFINITY),
          }),
        )
        if (outcome.kind === "refreshed") {
          // The write moved `refreshed_at`, which orders this account by itself again — the
          // attempt row has answered its last question and is cleared rather than left to age.
          // A stale row left behind by a failed clear only orders this account a little later.
          await deps.catalog.clearAttempt(account.id).catch(() => undefined)
          tally.refreshed += 1
          tally.models += outcome.models
          const { listed, listedAt } = outcome
          if (listed !== undefined)
            listings.push({ listed, ...(listedAt === undefined ? {} : { listedAt }) })
          if (deps.autoAdd !== undefined && listed !== undefined)
            tally.autoAdded += await autoAdd(deps.autoAdd, account, { listed, listedAt }, logger)
          // A truncated listing still refreshed, but the operator should know rows may be missing.
          if (outcome.detail !== undefined)
            logger.info("model catalog refreshed with a note", {
              accountId: account.id,
              provider: account.provider,
              models: outcome.models,
              detail: outcome.detail,
            })
          continue
        }
        // Asked without a write: stamp it durably, or the next tick — usually a different
        // process — would sort this account first all over again.
        // The stamp failing must not end the tick either: the rest of the batch is still owed.
        await deps.catalog.recordAttempt(account.id, now).catch((error: unknown) => {
          logger.warn("model catalog attempt could not be stamped", {
            accountId: account.id,
            error: describeError(error, Number.POSITIVE_INFINITY),
          })
        })
        if (outcome.kind === "skipped") {
          tally.skipped += 1
          // Info, not warn: a skip is the refresh declining to ask — a subscription with no config
          // directory, a runtime with no SDK — and the reason is the whole message.
          logger.info("model catalog refresh skipped an account", {
            accountId: account.id,
            provider: account.provider,
            reason: outcome.reason,
            detail: outcome.detail,
          })
          continue
        }

        tally.failed += 1
        // The listing failed, and the Account keeps the catalog it had. A stale description is a
        // better answer than an empty one, and this task writes no status of its own — a `401` here
        // is the credential's problem, which the health path already owns.
        logger.warn("model catalog refresh failed for an account", {
          accountId: account.id,
          provider: account.provider,
          reason: outcome.reason,
          // The stable code groups; this is what tells a dead credential from a wrong base URL.
          detail: outcome.detail,
        })
      }

      // Every Account, not the batch: what one listing names is news for all of them. Its failure
      // is a warn line: the catalogs above are written, and the next tick looks again.
      await deps.discover?.({ accounts, listings, signal, logger }).catch((error: unknown) => {
        logger.warn("model discovery failed", {
          error: describeError(error, Number.POSITIVE_INFINITY),
        })
      })

      const outcome = tally.failed > 0 ? "partial" : "success"
      // `due` beside `accounts` so a batch that is capping every tick is visible rather than
      // inferred: a deployment where `due` is always `batchSize` is one whose catalog lags.
      logger.info("model catalog refresh", {
        outcome,
        ...tally,
        due: due.length,
        accounts: accounts.length,
      })
      return { outcome, itemsProcessed: tally.refreshed }
    },
  }
}

/**
 * One Account's add-only extension. Its failure costs this Account's new ids for one tick and
 * nothing else: the catalog is already written, and the next tick asks again.
 */
async function autoAdd(
  adder: ModelAutoAdder,
  account: AccountRow,
  { listed, listedAt }: { listed: readonly string[]; listedAt: ListedAt | undefined },
  logger: Pick<Logger, "info" | "warn">,
): Promise<number> {
  const result = await adder(account, listed, listedAt).catch((error: unknown) => ({
    ok: false as const,
    failure: { code: "auto_add_threw", message: describeError(error, Number.POSITIVE_INFINITY) },
  }))
  if (!result.ok) {
    logger.warn("account models auto-add failed", {
      accountId: account.id,
      code: result.failure.code,
      detail: result.failure.message,
    })
    return 0
  }
  if (result.value.length > 0)
    logger.info("account models auto-added", { accountId: account.id, count: result.value.length })
  return result.value.length
}
