import type {
  ModelCatalogEntry,
  ModelCatalogRow,
  ModelTryKey,
  ModelTryRow,
  ModelVerdict,
} from "@multi-ai-router/db"
import type { ModelDiscoveryPorts } from "../../src/services/models"

/**
 * `model_catalog`, `model_tries` and the usage read behind them, in memory, with the rules the real
 * statements keep (`packages/db/test/integration/model-tries.test.ts` holds those to Postgres).
 * One instance is one database: two services over it are two replicas.
 */
export function modelDiscoveryStore() {
  const catalogRows = new Map<string, ModelCatalogRow>()
  const tryRows = new Map<string, ModelTryRow>()
  const verdicts: (ModelVerdict & { readonly at: Date })[] = []
  const key = ({ accountId, modelId }: ModelTryKey) => `${accountId} ${modelId}`
  const toRow = (accountId: string, row: ModelCatalogEntry, refreshedAt: Date) => ({
    accountId,
    ...row,
    reasoning: row.reasoning ?? null,
    refreshedAt,
  })
  const rowsOf = (accountId: string) =>
    [...catalogRows.values()].filter((row) => row.accountId === accountId)

  const catalog = {
    listForAccount: async (accountId: string) => rowsOf(accountId),
    replaceForAccount: async (
      accountId: string,
      rows: readonly ModelCatalogEntry[],
      at: Date,
      options?: { readonly keepAnswered?: boolean },
    ) => {
      for (const row of rowsOf(accountId))
        if (options?.keepAnswered !== true || row.listingSource !== "answered")
          catalogRows.delete(key(row))
      for (const row of rows) catalogRows.set(key({ accountId, ...row }), toRow(accountId, row, at))
    },
    addAnswered: async (accountId: string, row: ModelCatalogEntry, at: Date) => {
      const id = key({ accountId, ...row })
      if (!catalogRows.has(id)) catalogRows.set(id, toRow(accountId, row, at))
    },
    removeAnswered: async (accountId: string, modelIds: readonly string[], at: Date) => {
      const gone = rowsOf(accountId).filter(
        (row) => row.listingSource === "answered" && modelIds.includes(row.modelId),
      )
      for (const row of gone) catalogRows.delete(key(row))
      if (gone.length > 0)
        for (const row of rowsOf(accountId))
          if (row.listingSource !== "answered") row.refreshedAt = at
      return gone.map((row) => row.modelId)
    },
  }

  const tries: ModelDiscoveryPorts["tries"] = {
    verdictsSince: async ({ accountIds, since }) =>
      verdicts.filter((row) => accountIds.includes(row.accountId) && row.at > since),
    propose: async (keys, now) => {
      for (const it of keys) {
        const held = tryRows.get(key(it))
        if (held === undefined)
          tryRows.set(key(it), { ...it, tries: 0, triedAt: null, nextTryAt: now })
        else if (held.nextTryAt === null) tryRows.set(key(it), { ...held, nextTryAt: now })
      }
    },
    due: async (accountIds, now, limit) =>
      [...tryRows.values()]
        .filter((row) => accountIds.includes(row.accountId))
        .filter((row) => row.nextTryAt !== null && row.nextTryAt <= now)
        .sort((a, b) => (a.nextTryAt?.getTime() ?? 0) - (b.nextTryAt?.getTime() ?? 0))
        .slice(0, Math.max(0, limit)),
    claim: async (row, now, nextTryAt) => {
      const held = tryRows.get(key(row))
      if (held === undefined || held.tries !== row.tries) return false
      if (held.nextTryAt === null || held.nextTryAt > now) return false
      tryRows.set(key(row), { ...held, tries: row.tries + 1, triedAt: now, nextTryAt })
      return true
    },
    release: async (row, now) => {
      tryRows.set(key(row), { ...row, nextTryAt: now })
    },
    settle: async (it) => {
      const held = tryRows.get(key(it))
      if (held !== undefined) tryRows.set(key(it), { ...held, nextTryAt: null })
    },
    defer: async (it, nextTryAt) => {
      const held = tryRows.get(key(it)) ?? { ...it, tries: 0, triedAt: null }
      tryRows.set(key(it), { ...held, nextTryAt })
    },
    sentSince: async (since) =>
      [...tryRows.values()].filter((row) => row.triedAt !== null && row.triedAt > since).length,
  }

  const verdict = (
    accountId: string,
    modelId: string,
    at: Date,
    kind: "answeredAt" | "refusedAt",
  ) => {
    const row = verdicts.find((it) => it.accountId === accountId && it.modelId === modelId)
    const next = { accountId, modelId, answeredAt: null, refusedAt: null, ...row, [kind]: at, at }
    if (row !== undefined) verdicts.splice(verdicts.indexOf(row), 1)
    verdicts.push(next)
  }

  return {
    catalog,
    tries,
    rows: () => [...catalogRows.values()],
    /** The models `accountId` lists because it answered for them. */
    answered: (accountId: string) =>
      rowsOf(accountId)
        .filter((row) => row.listingSource === "answered")
        .map((row) => row.modelId),
    tried: (accountId: string, modelId: string) => tryRows.get(key({ accountId, modelId })),
    /** A client's request reached this account and got tokens back. */
    clientAnswered: (accountId: string, modelId: string, at: Date) =>
      verdict(accountId, modelId, at, "answeredAt"),
    /** The provider refused the model by name. */
    clientRefused: (accountId: string, modelId: string, at: Date) =>
      verdict(accountId, modelId, at, "refusedAt"),
  }
}
