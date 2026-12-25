import {
  type ModelContextSource,
  type ModelDescriptor,
  ModelListingSource,
  ModelReasoning,
} from "@multi-ai-router/core"
import type { AccountCatalogAge, ModelCatalogRow } from "@multi-ai-router/db"
import { createSnapshotRefresh } from "../snapshots/refresh"
import { createJitteredRefreshTimer } from "../snapshots/timer"

/**
 * The warm model catalog: what each Account's upstream last said it serves, held in memory and
 * refreshed off the request path.
 *
 * `describe` is **synchronous by design**, the same reason `PriceBook.lookup` is. The catalog
 * listing renders one row per reachable model and would otherwise issue a query per model or hold a
 * whole table read open while it serialized — and while a listing is not the inference critical
 * path, "the endpoint that enumerates the router" is exactly the one an operator hits in a loop.
 * Everything that can be slow is a `refresh`.
 *
 * Refreshed the three ways the price book is: awaited at boot, on a jittered timer so an hourly
 * sweep run by *another* replica lands here without a broker, and after discovery writes such as
 * a newly completed subscription login. Post-write refreshes wait for a new read; they never join
 * a query that could have started before the discovery committed.
 *
 * **A refresh reads only what changed**: the age of every Account's rows, then the rows of the
 * Accounts whose age moved, one Account at a time. The timer fires every `CATALOG_REFRESH_SECONDS`
 * and the sweep writes hourly, so re-reading the table each time was nearly always for nothing, and
 * not free: 14 aggregator accounts of 459 rows held the event loop for 10 to 80 ms per tick, against
 * a 5 ms budget for the requests beside it.
 *
 * A failed refresh keeps the previous snapshot: a slightly stale catalog beats an empty one, and an
 * empty one reads as "this router serves nothing". On the timer the failure goes to
 * `onRefreshError`, so a stale catalog is a log line, never a silence.
 */

export interface ModelCatalogStore {
  /**
   * What is known about one Account's model, or null. Keyed by **upstream-side** id — the side the
   * provider's listing returns and the side an alias map points at.
   */
  describe(accountId: string, upstreamModel: string): ModelDescriptor | null
  /**
   * Every model this Account's upstream last listed, in the order the sweep stored them.
   *
   * The half of this store that {@link ModelCatalogStore.describe} cannot answer: an Account
   * declaring no `supported_models` is a passthrough and therefore advertises nothing enumerable,
   * yet its upstream told us exactly what it serves. Without this the catalog listing for a freshly
   * connected provider would be empty while the table behind it was full.
   */
  modelsOf(accountId: string): readonly ModelDescriptor[]
  /** Re-reads the table. Rejects on failure, leaving the last good snapshot in place. */
  refresh(): Promise<void>
  /** A discovery just wrote new rows; do not join an older read. */
  refreshAfterMutation(): Promise<void>
  /** Begins periodic refresh. Idempotent. */
  start(): void
  stop(): void
  /** When the held rows were last replaced. `null` before the first successful load. */
  loadedAt(): Date | null
}

export interface ModelCatalogStoreDeps {
  /** Per Account that has rows, when they were written. Every write of an Account's rows moves it. */
  readonly ages: () => Promise<readonly AccountCatalogAge[]>
  readonly load: (accountId: string) => Promise<readonly ModelCatalogRow[]>
  /** Staleness bound for a sweep run by another replica. Config, never a constant. */
  readonly refreshIntervalMs: number
  readonly now?: () => Date
  /** Injected so a test is deterministic; production leaves it alone. */
  readonly jitter?: (intervalMs: number) => number
  /** A timer tick's refresh failed; the previous rows stay and the next tick retries. */
  readonly onRefreshError?: (error: unknown) => void
}

interface AccountModels {
  /** The age these rows were read under, in epoch ms. */
  readonly refreshedAt: number
  /** Upstream model, lower-cased -> what is known. */
  readonly byModel: ReadonlyMap<string, ModelDescriptor>
  /** The same rows in sweep order, built once per load: `modelsOf` allocates nothing per call. */
  readonly list: readonly ModelDescriptor[]
}

/** `accountId -> its models`. Empty until the first successful load. */
type Snapshot = ReadonlyMap<string, AccountModels>

const EMPTY: Snapshot = new Map()
const NONE: readonly ModelDescriptor[] = Object.freeze([])

export function createModelCatalogStore(deps: ModelCatalogStoreDeps): ModelCatalogStore {
  const now = deps.now ?? (() => new Date())
  let snapshot: Snapshot = EMPTY
  let loadedAt: Date | null = null
  const read = async (): Promise<Snapshot> => {
    const held = snapshot
    const next = new Map<string, AccountModels>()
    for (const { accountId, refreshedAt } of await deps.ages()) {
      const at = refreshedAt.getTime()
      const same = held.get(accountId)
      next.set(accountId, same?.refreshedAt === at ? same : index(await deps.load(accountId), at))
    }
    return next
  }
  const { refresh, refreshAfterMutation } = createSnapshotRefresh(read, (next) => {
    snapshot = next
    loadedAt = now()
  })

  const timer = createJitteredRefreshTimer({
    intervalMs: deps.refreshIntervalMs,
    refresh,
    ...(deps.onRefreshError === undefined ? {} : { onError: deps.onRefreshError }),
    ...(deps.jitter === undefined ? {} : { jitter: deps.jitter }),
  })

  return {
    describe: (accountId, upstreamModel) =>
      snapshot.get(accountId)?.byModel.get(upstreamModel.trim().toLowerCase()) ?? null,
    modelsOf: (accountId) => snapshot.get(accountId)?.list ?? NONE,
    refresh,
    refreshAfterMutation,
    start: timer.start,
    stop: timer.stop,
    loadedAt: () => loadedAt,
  }
}

/**
 * Indexed case-insensitively, because the two sides of this lookup come from different places: the
 * key is written by whatever the provider's listing said, and the question is asked with whatever a
 * client sent through an alias map. `MiniMax-M2` and `minimax-m2` are one model, and a catalog that
 * rendered an unknown window for the second spelling would look like a gap in the sweep.
 */
function index(rows: readonly ModelCatalogRow[], refreshedAt: number): AccountModels {
  const byModel = new Map<string, ModelDescriptor>()
  for (const row of rows) {
    byModel.set(row.modelId.trim().toLowerCase(), {
      id: row.modelId,
      contextTokens: row.contextTokens,
      maxOutputTokens: row.maxOutputTokens,
      contextSource: normalizeSource(row.contextSource),
      listingSource: normalizeListingSource(row.listingSource),
      resolvedModel: row.resolvedModel,
      ...normalizeReasoning(row.reasoning),
    })
  }
  return { refreshedAt, byModel, list: Object.freeze([...byModel.values()]) }
}

/**
 * The column is `text` rather than a Postgres enum, by the rule that a label only *describing* a
 * reading should not need a migration to learn a new value. The cost of that choice is exactly here:
 * a row written by a future build with a source this one has never heard of is read as an unlabelled
 * number rather than as a `ModelContextSource` it cannot honour.
 */
function normalizeSource(value: string | null): ModelContextSource | null {
  return value === "upstream" || value === "shipped" ? value : null
}

/**
 * Same rule as above, with one difference: a row has to have come from *somewhere*, so an
 * unrecognised label reads as the column's own default rather than as nothing.
 */
function normalizeListingSource(value: string): ModelListingSource {
  const parsed = ModelListingSource.safeParse(value)
  return parsed.success ? parsed.data : "upstream"
}

/** `jsonb` carries no shape of its own: a row a future build wrote reads as nothing stated. */
function normalizeReasoning(value: unknown): Pick<ModelDescriptor, "reasoning"> {
  const parsed = ModelReasoning.safeParse(value)
  return parsed.success ? { reasoning: parsed.data } : {}
}
