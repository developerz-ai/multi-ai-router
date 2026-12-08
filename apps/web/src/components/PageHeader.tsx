import { Show } from "solid-js"
import { type JSX } from "../lib/solid-compat"
import styles from "./PageHeader.module.scss"

export interface PageHeaderProps {
  readonly title: string
  /** What the page is for, printed under the title. */
  readonly subtitle?: string
  /** @deprecated Printed as `subtitle`; kept only until every route passes `subtitle`. */
  readonly about?: string
  /** Page-level actions — "Add account", "Mint key", window pickers. */
  readonly actions?: JSX.Element
}

export function PageHeader(props: PageHeaderProps) {
  return (
    <header class={styles.root}>
      <div>
        <h1 class={styles.title}>{props.title}</h1>
        <Show when={props.subtitle ?? props.about}>
          {(subtitle) => <p class={styles.subtitle}>{subtitle()}</p>}
        </Show>
      </div>
      <Show when={props.actions !== undefined}>
        <div class={styles.actions}>{props.actions}</div>
      </Show>
    </header>
  )
}
