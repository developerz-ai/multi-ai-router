import { createEffect, createMemo, For, Show } from "solid-js"
import { accountLeft } from "../../lib/account-left"
import type { AccountView } from "../../lib/api/types"
import { type ConnectAccountGroup, tickedOf, toggleAll, toggleOne } from "../../lib/connect-access"
import { KeyScopeTargets } from "../keys/KeyScopeTargets"
import styles from "./ConnectAccountPicker.module.scss"

export interface ConnectAccountPickerProps {
  readonly groups: readonly ConnectAccountGroup[]
  readonly selected: readonly string[]
  readonly nowMs: number
  readonly onChange: (ids: readonly string[]) => void
}

/**
 * Accounts by provider: a provider's checkbox ticks all it has now, and the accounts under it can
 * be ticked one by one. Keyed by provider, so a poll never rebuilds the row under the focus.
 */
export function ConnectAccountPicker(props: ConnectAccountPickerProps) {
  const order = createMemo(() => props.groups.map((group) => group.provider))
  const groupFor = (provider: string) => props.groups.find((group) => group.provider === provider)

  return (
    <Show
      fallback={<p class={styles.empty}>This router has no account yet.</p>}
      when={order().length > 0}
    >
      <div class={styles.groups}>
        <For each={order()}>
          {(provider) => (
            <Show when={groupFor(provider)}>
              {(group) => <ProviderAccounts {...props} group={group()} />}
            </Show>
          )}
        </For>
      </div>
    </Show>
  )
}

function ProviderAccounts(
  props: ConnectAccountPickerProps & { readonly group: ConnectAccountGroup },
) {
  const ids = () => props.group.accounts.map((account) => account.id)
  const ticked = createMemo(() => tickedOf(ids(), props.selected))
  const count = () => ids().filter((id) => props.selected.includes(id)).length
  let box: HTMLInputElement | undefined

  // `indeterminate` is a property with no attribute, so nothing in the markup can say it.
  createEffect(ticked, (state) => {
    if (box !== undefined) box.indeterminate = state === "some"
  })

  return (
    <fieldset aria-label={props.group.name} class={styles.group}>
      <label class={styles.provider}>
        <input
          checked={ticked() === "all"}
          class={styles.checkbox}
          data-provider={props.group.provider}
          onChange={() => props.onChange(toggleAll(props.selected, ids()))}
          ref={box}
          type="checkbox"
        />
        <span class={styles.name}>{props.group.name}</span>
        <span class={styles.count}>
          {count()} of {ids().length}
        </span>
      </label>
      <KeyScopeTargets
        detail={(option) => accountLeft(option as AccountView, props.nowMs)}
        fullLength
        onToggle={(id) => props.onChange(toggleOne(props.selected, id))}
        options={props.group.accounts}
        selected={props.selected}
      />
    </fieldset>
  )
}
