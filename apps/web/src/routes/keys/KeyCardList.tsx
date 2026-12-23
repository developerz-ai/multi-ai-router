import { createMemo, For, Show } from "solid-js"
import type { AccountView, ApiKeyView, PoolView } from "../../lib/api/types"
import { scopeReachCounts } from "../../lib/key-scope"
import { groupKeysByState, KEY_STATES, type KeyState } from "../../lib/key-state"
import { usageUnknown } from "../../lib/queries/table-usage"
import type { Accessor } from "../../lib/solid-compat"
import { type UsageRowSummary, usageFor } from "../../lib/usage-index"
import { KeyCard, type KeyCardActions } from "./KeyCard"
import styles from "./KeyCardList.module.scss"

export interface KeyCardListProps extends KeyCardActions {
  readonly keys: readonly ApiKeyView[]
  readonly nowMs: number
  readonly pools: readonly PoolView[] | undefined
  /** Fleet used only to describe reach, never to reroute. Undefined until loaded. */
  readonly accounts: readonly AccountView[] | undefined
  /** Per-key usage for the selected window, indexed by key id. */
  readonly usage: ReadonlyMap<string, UsageRowSummary>
  readonly usageBucket: "hour" | "day"
  readonly usageLoading: boolean
  readonly usageTruncated: boolean
  /** The key whose snippet dialog is being revealed into, if any. */
  readonly snippetKeyId: string | null
}

const HEADING: Readonly<Record<KeyState, string>> = {
  active: "Active",
  expired: "Expired",
  revoked: "Revoked",
}

/**
 * The keys as cards, grouped Active / Expired / Revoked.
 *
 * Keyed by id, not by object: a refetch replaces every key object, and a card rebuilt from scratch
 * would drop an open menu, a revealed value or focus mid-poll. Each card reads its key through
 * `latestKey`, so its text still follows the data. The groups are the fixed three, never a list
 * derived from the data, so a section is not recreated either.
 */
export function KeyCardList(props: KeyCardListProps) {
  const byId = createMemo(() => new Map(props.keys.map((key) => [key.id, key])))
  const groups = createMemo(() => groupKeysByState(props.keys, props.nowMs))
  const poolNames = createMemo(() =>
    props.pools === undefined
      ? undefined
      : new Map(props.pools.map((pool) => [pool.id, pool.name])),
  )
  // Cache by scope for the lifetime of each fleet snapshot, across key polls.
  const countForScope = createMemo(() => {
    const accounts = props.accounts
    const pools = props.pools
    if (accounts === undefined || pools === undefined) return undefined
    const cache = new Map<string, ReturnType<typeof scopeReachCounts>>()
    return (scope: ApiKeyView["scope"]) => {
      const ids =
        scope.kind === "pools" ? scope.poolIds : scope.kind === "accounts" ? scope.accountIds : []
      const key = JSON.stringify([scope.kind, [...new Set(ids)].sort()])
      let count = cache.get(key)
      if (count === undefined) {
        count = scopeReachCounts(scope, pools, accounts)
        cache.set(key, count)
      }
      return count
    }
  })
  const reach = createMemo(() => {
    const count = countForScope()
    if (count === undefined) return undefined
    return new Map(props.keys.map((key) => [key.id, count(key.scope)]))
  })
  const ids = (state: KeyState) => groups()[state].map((key) => key.id)

  return (
    <div class={styles.groups}>
      <For each={KEY_STATES}>
        {(state) => (
          <Show when={ids(state).length > 0}>
            <section aria-labelledby={`keys-group-${state}`} class={styles.group}>
              <h2 class={styles.heading} id={`keys-group-${state}`}>
                {HEADING[state]} <span class={styles.count}>{ids(state).length}</span>
              </h2>
              <div class={styles.grid}>
                <For each={ids(state)}>
                  {(id) => {
                    const key = latestKey(id, byId)
                    return (
                      <KeyCard
                        apiKey={key()}
                        claimCopy={props.claimCopy}
                        fetchValue={props.fetchValue}
                        nowMs={props.nowMs}
                        onCopySnippet={props.onCopySnippet}
                        onDelete={props.onDelete}
                        onEdit={props.onEdit}
                        onMintSuccessor={props.onMintSuccessor}
                        onOpenUsage={props.onOpenUsage}
                        onRevoke={props.onRevoke}
                        poolNames={poolNames()}
                        reach={reach()?.get(id)}
                        snippetBusy={props.snippetKeyId === id}
                        usage={usageFor(props.usage, id)}
                        usageBucket={props.usageBucket}
                        usageLoading={usageUnknown(props, id)}
                      />
                    )
                  }}
                </For>
              </div>
            </section>
          </Show>
        )}
      </For>
    </div>
  )
}

/** The current object for one key id; the last one seen while its card is being removed. */
function latestKey(id: string, byId: Accessor<ReadonlyMap<string, ApiKeyView>>) {
  let last: ApiKeyView | undefined
  return (): ApiKeyView => {
    const current = byId().get(id)
    if (current !== undefined) last = current
    if (last === undefined) throw new Error(`Key card ${id} has no data`)
    return last
  }
}
