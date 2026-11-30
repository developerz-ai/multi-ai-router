import { For, Match, Switch } from "solid-js"
import { Badge } from "../../components/Badge"
import type { KeyScopeView } from "../../lib/api/types"
import styles from "./KeyCardScope.module.scss"

export interface KeyCardScopeProps {
  readonly scope: KeyScopeView
  /** Pool id → name, built once per list. `undefined` while the pools load: a count, not ids. */
  readonly poolNames: ReadonlyMap<string, string> | undefined
}

/**
 * What a key may reach, as badges: one per pool by name, a single outlined "all accounts", or a
 * count for an explicit account list. Display only — the router enforces pool members ∩ key scope.
 * Its own component so the reach summary (#563) has a place to land beside it.
 */
export function KeyCardScope(props: KeyCardScopeProps) {
  const poolNames = (): readonly string[] | undefined => {
    const names = props.poolNames
    if (names === undefined) return undefined
    return props.scope.poolIds.map((id) => names.get(id) ?? "deleted pool")
  }

  return (
    <div class={styles.scope}>
      <Switch>
        <Match when={props.scope.kind === "all"}>
          <Badge title="Every account the router holds.">all accounts</Badge>
        </Match>
        <Match when={props.scope.kind === "accounts"}>
          <Badge title="An explicit account list.">
            {plural(props.scope.accountIds.length, "account")}
          </Badge>
        </Match>
        <Match when={poolNames()}>
          {(names) => (
            <For each={names()}>
              {(name) => (
                <Badge title={name} tone="accent">
                  {name}
                </Badge>
              )}
            </For>
          )}
        </Match>
        <Match when={props.scope.kind === "pools"}>
          <Badge tone="accent">{plural(props.scope.poolIds.length, "pool")}</Badge>
        </Match>
      </Switch>
    </div>
  )
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}
