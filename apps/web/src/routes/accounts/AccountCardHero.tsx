import { Show } from "solid-js"
import { Badge } from "../../components/Badge"
import type { AccountHero } from "../../lib/account-card"
import styles from "./AccountCardHero.module.scss"

export interface AccountCardHeroProps {
  readonly hero: AccountHero
}

const TRUST_HINT = {
  estimated: "Estimated: derived from observed behaviour, not stated by the provider.",
  unknown: "No reset instant is known. The router retries with backoff.",
} as const

/**
 * The card's answer to "when does capacity come back": the next event, big — a countdown, or
 * words when it needs a person. The words come from `describeHero`, which is where "an exhausted account never counts
 * down" is decided and tested; this only chooses the treatment per kind.
 */
export function AccountCardHero(props: AccountCardHeroProps) {
  return (
    <div
      class={styles.hero}
      data-kind={props.hero.kind}
      data-tight={props.hero.tight ? "true" : undefined}
    >
      <p class={styles.headline} data-countdown={props.hero.countdown ? "true" : undefined}>
        {/* An estimate reads "~2h 9m", quietly; the hover and a screen reader say why. */}
        <Show when={props.hero.trust === "estimated"}>
          <span aria-hidden="true" title={TRUST_HINT.estimated}>
            ~
          </span>
        </Show>
        {props.hero.headline}
        <Show when={props.hero.trust === "unknown"}>
          {" "}
          <Badge title={TRUST_HINT.unknown} tone="warn">
            unknown
          </Badge>
        </Show>
        <Show when={props.hero.trust === "estimated"}>
          <span class={styles.srOnly}> (estimated)</span>
        </Show>
      </p>
      <p class={styles.detail}>{props.hero.detail}</p>
    </div>
  )
}
