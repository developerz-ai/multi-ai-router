import { type JSX, Show } from "solid-js"
import { HelpTip } from "./HelpTip"
import styles from "./PageHeader.module.scss"

export interface PageHeaderProps {
  readonly title: string
  /**
   * A sentence-case explanation of the page, reachable as a labeled help affordance beside the
   * title. Explanations do not belong in a paragraph repeating the heading.
   */
  readonly help?: string
  /** @deprecated Kept for callers not yet migrated; accepted but never printed. Use `help`. */
  readonly subtitle?: string
  /** @deprecated Kept for callers not yet migrated; accepted but never printed. Use `help`. */
  readonly about?: string
  /** Page-level actions — "Add account", "Mint key", window pickers. */
  readonly actions?: JSX.Element
}

export function PageHeader(props: PageHeaderProps) {
  return (
    <header class={styles.root}>
      <div class={styles.identity}>
        <h1 class={styles.title}>{props.title}</h1>
        <Show when={props.help}>
          {(help) => <HelpTip label={`About ${props.title}`}>{help()}</HelpTip>}
        </Show>
      </div>
      <Show when={props.actions !== undefined}>
        <div class={styles.actions}>{props.actions}</div>
      </Show>
    </header>
  )
}
