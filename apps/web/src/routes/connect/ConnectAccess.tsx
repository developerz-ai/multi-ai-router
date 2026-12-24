import type { KeyScope } from "@multi-ai-router/core"
import type { UseQueryResult } from "@tanstack/solid-query"
import { Show } from "solid-js"
import { QueryBoundary } from "../../components/QueryBoundary"
import { Skeleton } from "../../components/Skeleton"
import type { AccountView, PoolView } from "../../lib/api/types"
import { type ConnectAccountGroup, toggleOne } from "../../lib/connect-access"
import { cx } from "../../lib/cx"
import type { JSX } from "../../lib/solid-compat"
import { isVendPool } from "../../lib/vend-status"
import { KeyScopeTargets } from "../keys/KeyScopeTargets"
import styles from "./ConnectAccess.module.scss"
import { ConnectAccountPicker } from "./ConnectAccountPicker"

export interface ConnectAccessProps {
  /** Null until the person chooses: nothing here widens access by itself. */
  readonly kind: KeyScope | null
  readonly pools: UseQueryResult<readonly PoolView[], Error>
  readonly accounts: UseQueryResult<readonly AccountView[], Error>
  readonly groups: readonly ConnectAccountGroup[]
  readonly poolIds: readonly string[]
  readonly accountIds: readonly string[]
  readonly nowMs: number
  readonly onKind: (kind: KeyScope) => void
  readonly onPools: (ids: readonly string[]) => void
  readonly onAccounts: (ids: readonly string[]) => void
}

/** What the key may use: one of three choices, and under the chosen one what to tick. */
export function ConnectAccess(props: ConnectAccessProps) {
  return (
    <fieldset class={styles.root}>
      <legend class={styles.legend}>What it may use</legend>

      <Choice
        {...props}
        detail="Every account on this router: other people's too, and accounts added later."
        title="Everything"
        value="all"
      />

      <Choice
        {...props}
        detail="The accounts of the pools you choose, also when a pool changes later."
        title="Pools"
        value="pools"
      >
        <QueryBoundary
          errorTitle="Pools could not be loaded"
          loading={<Loading />}
          query={props.pools}
        >
          {(pools) => (
            <Show
              fallback={<p class={styles.empty}>This router has no pool yet.</p>}
              when={pools().length > 0}
            >
              <KeyScopeTargets
                detail={(option) =>
                  "members" in option && isVendPool(option)
                    ? "Holds API keys to hand out: the client can read those keys."
                    : null
                }
                fullLength
                onToggle={(id) => props.onPools(toggleOne(props.poolIds, id))}
                options={pools()}
                selected={props.poolIds}
              />
            </Show>
          )}
        </QueryBoundary>
      </Choice>

      <Choice
        {...props}
        detail="Only the accounts you tick, and no others later."
        title="Accounts"
        value="accounts"
      >
        <QueryBoundary
          errorTitle="Accounts could not be loaded"
          loading={<Loading />}
          query={props.accounts}
        >
          {() => (
            <ConnectAccountPicker
              groups={props.groups}
              nowMs={props.nowMs}
              onChange={props.onAccounts}
              selected={props.accountIds}
            />
          )}
        </QueryBoundary>
      </Choice>
    </fieldset>
  )
}

function Choice(props: {
  readonly value: KeyScope
  readonly title: string
  readonly detail: string
  readonly kind: KeyScope | null
  readonly onKind: (kind: KeyScope) => void
  /** Shown only while this is the choice. */
  readonly children?: JSX.Element
}) {
  const current = () => props.kind === props.value
  return (
    <div class={cx(styles.choice, current() && styles.chosen)}>
      <label class={styles.option}>
        <input
          checked={current()}
          class={styles.radio}
          name="access"
          onChange={() => props.onKind(props.value)}
          type="radio"
          value={props.value}
        />
        <span class={styles.words}>
          <span class={styles.title}>{props.title}</span>
          <span class={styles.detail}>{props.detail}</span>
        </span>
      </label>
      <Show when={current() && props.value !== "all"}>
        <div class={styles.picker}>{props.children}</div>
      </Show>
    </div>
  )
}

function Loading() {
  return (
    <div aria-busy="true" class={styles.loading}>
      <Skeleton height="2.5rem" />
      <Skeleton height="2.5rem" />
    </div>
  )
}
