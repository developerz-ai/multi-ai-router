import type { AccountStatus } from "@multi-ai-router/core"
import { Show } from "solid-js"
import { Badge } from "../../components/Badge"
import { StatusDot } from "../../components/StatusDot"
import type { AccountHero } from "../../lib/account-card"
import styles from "./AccountCardHero.module.scss"

export interface AccountCardHeroProps {
  readonly hero: AccountHero
  readonly status: AccountStatus
}

const TRUST_HINT = {
  estimated: "Derived from observed behaviour — not stated by the provider.",
  unknown: "No reset instant is known. The router retries with backoff.",
} as const

/**
 * The card's answer to "does it serve right now, and if not, when": the status pill and one big
 * line. The words come from `describeHero`, which is where "an exhausted account never counts
 * down" is decided and tested; this only chooses the treatment per kind.
 */
export function AccountCardHero(props: AccountCardHeroProps) {
  return (
    <div class={styles.hero} data-kind={props.hero.kind}>
      <StatusDot status={props.status} />
      <p class={styles.headline} data-countdown={props.hero.countdown ? "true" : undefined}>
        {props.hero.headline}
        <Show when={props.hero.trust}>
          {(trust) => (
            <>
              {" "}
              <Badge title={TRUST_HINT[trust()]} tone="warn">
                {trust()}
              </Badge>
            </>
          )}
        </Show>
      </p>
      <p class={styles.detail}>{props.hero.detail}</p>
    </div>
  )
}
