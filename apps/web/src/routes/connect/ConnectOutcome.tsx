import { untrack } from "solid-js"
import type { JSX } from "../../lib/solid-compat"
import { onMount } from "../../lib/solid-compat"
import { ConnectCodeForm } from "./ConnectCodeForm"
import styles from "./ConnectOutcome.module.scss"

/**
 * How it ended. The heading takes focus when this replaces a form (`interrupts`): the control that
 * had it is gone from the page, and a screen reader has to hear what came instead.
 */
function Outcome(props: {
  readonly title: string
  readonly interrupts: boolean
  readonly children: JSX.Element
}) {
  let heading: HTMLHeadingElement | undefined
  onMount(() => {
    if (untrack(() => props.interrupts)) heading?.focus()
  })

  return (
    <div class={styles.root}>
      <h1 class={styles.title} ref={heading} tabindex="-1">
        {props.title}
      </h1>
      {props.children}
    </div>
  )
}

export function ConnectApproved(props: {
  readonly client: string
  readonly keyName: string
  /** The end of "… can use": "3 accounts for 90 days". */
  readonly summary: string
}) {
  return (
    <Outcome interrupts title="Done. Go back to your terminal.">
      <p class={styles.text}>
        {props.client} can now use {props.summary}. It gets the key by itself, in a few seconds.
      </p>
      <p class={styles.text}>
        The key is named <strong class={styles.name}>{props.keyName}</strong>. You can change what
        it may use, or revoke it, on the <a href="/keys">Keys page</a>.
      </p>
    </Outcome>
  )
}

export function ConnectDenied(props: { readonly client: string }) {
  return (
    <Outcome interrupts title="Denied. No key was made.">
      <p class={styles.text}>{props.client} was told no. You can close this page.</p>
    </Outcome>
  )
}

/** Unknown, used and expired look the same from here, so all three are named. */
export function ConnectGone(props: { readonly code: string; readonly interrupts: boolean }) {
  return (
    <Outcome interrupts={props.interrupts} title="This code does not work any more">
      <p class={styles.text}>
        <strong class={styles.code}>{props.code}</strong> was used already, has expired, or was
        typed wrong. A code works once, and only for a few minutes.
      </p>
      <p class={styles.text}>
        Run the same command again in your terminal. Then open the new link, or enter the new code
        here.
      </p>
      <ConnectCodeForm refused={props.code} />
    </Outcome>
  )
}
