import type { AdminMutationRepository, ApiKeyRepository, ApiKeyRow } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import { AUDIT_KINDS, AUDIT_SUBJECTS, type AuditRecorder } from "../admin/audit"
import { type AdminResult, conflict, notFound, ok } from "../admin/result"
import { createKeyMutations, type KeyMutationKind } from "./mutations"
import type { CreateKeyBody, KeyListQuery, UpdateKeyBody } from "./schemas"
import { readKeyTargets } from "./snapshot"
import { type ApiKeyView, type DeliveredKey, type RevealedKey, toKeyView } from "./view"

/**
 * Router key CRUD for the admin plane.
 *
 * Keys are **encrypted, not hashed, and retrievable**: the mint returns the
 * value, `reveal` returns it again on demand, and neither rotates anything.
 * There is no shown-once flow here to add later — the storage choice is what
 * makes one unnecessary (CLAUDE.md non-negotiable 5).
 *
 * `generate` is injected so a test can mint a known value; production always
 * gets core's `generateRouterKey`, which is the only source of key values.
 */

/**
 * The client a key was minted for, when one asked for it and an operator approved. The names are for
 * the audit row; that there is one at all marks the key (`api_keys.via_connect`).
 */
export interface KeyRequester {
  readonly clientName: string | null
  readonly profile: string | null
  readonly deviceName: string | null
  readonly address: string | null
}

export interface KeysService {
  /** Attribution filters are exact matches and may combine; no filter lists everything. */
  list(query?: KeyListQuery): Promise<AdminResult<readonly ApiKeyView[]>>
  get(id: string): Promise<AdminResult<ApiKeyView>>
  /** The one response that carries the value alongside the view. */
  create(
    body: CreateKeyBody,
    requestedBy?: KeyRequester,
  ): Promise<AdminResult<ApiKeyView & { readonly value: string }>>
  update(id: string, body: UpdateKeyBody): Promise<AdminResult<ApiKeyView>>
  /** An audited read. Decrypts and returns the value; changes nothing. */
  reveal(id: string): Promise<AdminResult<RevealedKey>>
  /**
   * Hands a key to the client it was minted for (`services/device-grant`), audited as that and not
   * as a person's reveal. A key revoked or deleted since the approval is not handed over.
   */
  deliver(id: string): Promise<AdminResult<DeliveredKey>>
  revoke(id: string): Promise<AdminResult<ApiKeyView>>
  remove(id: string): Promise<AdminResult<{ readonly id: string; readonly deleted: true }>>
}

export interface KeysServiceDeps {
  readonly keys: Pick<
    ApiKeyRepository,
    "listSummaries" | "findById" | "listPoolTargets" | "listAccountTargets" | "listTargetsForKeys"
  >
  readonly mutations: AdminMutationRepository
  /** Runs immediately after commit, before rendering a response. */
  readonly onCommitted: (id: string, kind: KeyMutationKind) => void
  readonly cipher: { encrypt(plaintext: string): string; decrypt(envelope: string): string }
  readonly audit: AuditRecorder
  readonly now: () => Date
  /** Where the in-transaction audit recorder reports a row written with no caller in context. */
  readonly logger: Pick<Logger, "error">
  /** Defaults to `generateRouterKey`. Injected only so a test can pin a value. */
  readonly generate?: () => string
}

export function createKeysService(deps: KeysServiceDeps): KeysService {
  const load = async (id: string): Promise<AdminResult<ApiKeyRow>> => {
    const row = await deps.keys.findById(id)
    return row === undefined ? notFound(`no key with id "${id}"`) : ok(row)
  }

  return {
    list: async (query) => {
      const rows = await deps.keys.listSummaries(query)
      const targets = await deps.keys.listTargetsForKeys(rows.map((row) => row.id))
      // Grouped once: a scan of every target per key was quadratic in the keys screen (01.11).
      const poolIds = groupBy(
        targets.pools,
        (t) => t.apiKeyId,
        (t) => t.poolId,
      )
      const accountIds = groupBy(
        targets.accounts,
        (t) => t.apiKeyId,
        (t) => t.accountId,
      )
      return ok(
        rows.map((row) =>
          toKeyView(row, {
            poolIds: poolIds.get(row.id) ?? [],
            accountIds: accountIds.get(row.id) ?? [],
          }),
        ),
      )
    },

    get: async (id) => {
      const found = await load(id)
      return found.ok ? ok(toKeyView(found.value, await readKeyTargets(deps.keys, id))) : found
    },

    reveal: async (id) => {
      const found = await load(id)
      if (!found.ok) return found

      // Audited *before* the value is handed over, so a reveal is recorded even
      // if the response never reaches the browser.
      await deps.audit.record({
        kind: AUDIT_KINDS.keyRevealed,
        subjectType: AUDIT_SUBJECTS.key,
        subjectId: id,
        detail: { name: found.value.name },
      })

      return ok({
        id: found.value.id,
        name: found.value.name,
        value: deps.cipher.decrypt(found.value.value),
      })
    },

    deliver: async (id) => {
      const found = await load(id)
      if (!found.ok) return found
      const { name, scope, revoked, expiresAt } = found.value
      if (revoked) return conflict(`key "${name}" is revoked`, "already_revoked")

      // Decrypted first: a value that cannot be read was not delivered, and its row must not say so.
      const value = deps.cipher.decrypt(found.value.value)
      await deps.audit.record({
        kind: AUDIT_KINDS.keyDelivered,
        subjectType: AUDIT_SUBJECTS.key,
        subjectId: id,
        detail: { name },
      })
      return ok({ id, name, scope, value, expiresAt })
    },

    ...createKeyMutations(deps),
  }
}

/** Order-preserving grouping of `rows` by `key`, keeping `value` of each. */
function groupBy<T>(
  rows: readonly T[],
  key: (row: T) => string,
  value: (row: T) => string,
): ReadonlyMap<string, string[]> {
  const groups = new Map<string, string[]>()
  for (const row of rows) {
    const group = groups.get(key(row))
    if (group === undefined) groups.set(key(row), [value(row)])
    else group.push(value(row))
  }
  return groups
}
