import type { JSX } from "@solidjs/web"
import { type Accessor, createMemo, For, Show } from "solid-js"
import type { ProviderGroup as Group } from "../../lib/account-groups"
import type { AccountView } from "../../lib/api/types"
import styles from "./AccountsGroups.module.scss"
import { ProviderGroup } from "./ProviderGroup"

export interface AccountsGroupsProps {
  readonly groups: readonly Group[]
  readonly nowMs: number
  /** Names of the pools any of these accounts belongs to, for a group's header. */
  readonly poolsFor: (accounts: readonly AccountView[]) => readonly string[]
  readonly onReconnectAll: (accounts: readonly AccountView[]) => void
  /** Cards or rows: the same groups, headers, filters and order either way. */
  readonly list: boolean
  readonly children: (group: Accessor<Group>) => JSX.Element
}

/**
 * The wide Accounts page: one section per provider, keyed by provider so a regroup on a poll moves
 * sections instead of rebuilding them (and the cards or rows inside, with their focus and menus).
 */
export function AccountsGroups(props: AccountsGroupsProps) {
  const order = createMemo(() => props.groups.map((group) => group.provider))
  const groupFor = (provider: string) => props.groups.find((group) => group.provider === provider)

  return (
    <div class={styles.groups} data-view={props.list ? "list" : "cards"}>
      <For each={order()}>
        {(provider) => (
          <Show when={groupFor(provider)}>
            {(group) => (
              <ProviderGroup
                group={group()}
                nowMs={props.nowMs}
                onReconnectAll={props.onReconnectAll}
                pools={props.poolsFor(group().accounts)}
              >
                {props.children(group)}
              </ProviderGroup>
            )}
          </Show>
        )}
      </For>
    </div>
  )
}
