import { For, Match, Show, Switch } from "solid-js"
import { Badge } from "../../components/Badge"
import type { KeyScopeView } from "../../lib/api/types"
import type { ScopeReachCounts } from "../../lib/key-scope"
import styles from "./KeyCardScope.module.scss"

export interface KeyCardScopeProps {
  readonly scope: KeyScopeView
  /** Pool id → name, built once per list. `undefined` while the pools load: a count, not ids. */
  readonly poolNames: ReadonlyMap<string, string> | undefined
  /** Deduplicated reach. `undefined` while accounts load, never guessed from the badges. */
  readonly reach?: ScopeReachCounts
}

/**
 * What a key may reach, as badges: one per pool by name, a single outlined "all accounts", or a
 * count for an explicit account list. The reach line adds the kind and the deduplicated total and
 * routable-now counts from the same pure set the router intersects; it never widens what the badges
 * say. Display only — the router enforces pool members ∩ key scope.
 */
export function KeyCardScope(props: KeyCardScopeProps) {
  const kind = (): string => {
    if (props.scope.kind === "all") return "all accounts"
    if (props.scope.kind === "pools") return "pool-scoped"
    return "explicit accounts"
  }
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
      <Show when={props.reach}>
        {(reach) => (
          <p class={styles.reach} data-geometry="key-scope-reach">
            <span class={styles.kind}>{kind()}</span>
            <span>
              {reach().total} total · {reach().routable} routable
            </span>
            <Show when={reach().total > 0 && reach().routable === 0}>
              <span class={styles.warning} title="No reachable account can serve the next request.">
                No account routable
              </span>
            </Show>
          </p>
        )}
      </Show>
    </div>
  )
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}
