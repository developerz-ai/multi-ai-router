import { type JSX, Show } from "solid-js"
import { InfoTip } from "./InfoTip"
import styles from "./PageHeader.module.scss"

export interface PageHeaderProps {
  readonly title: string
  /** A visible line under the title. For a page whose one job is that sentence (Not found). */
  readonly subtitle?: string
  /** What the page is for, behind a `?` beside the title rather than printed under it. */
  readonly about?: string
  /** Page-level actions — "Add account", "Mint key", window pickers. */
  readonly actions?: JSX.Element
}

export function PageHeader(props: PageHeaderProps) {
  return (
    <header class={styles.root}>
      <div>
        <div class={styles.heading}>
          <h1 class={styles.title}>{props.title}</h1>
          <Show when={props.about}>
            {(about) => <InfoTip label={`About ${props.title}`}>{about()}</InfoTip>}
          </Show>
        </div>
        <Show when={props.subtitle}>
          {(subtitle) => <p class={styles.subtitle}>{subtitle()}</p>}
        </Show>
      </div>
      <Show when={props.actions !== undefined}>
        <div class={styles.actions}>{props.actions}</div>
      </Show>
    </header>
  )
}
