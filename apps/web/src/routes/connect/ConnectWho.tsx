import { Show } from "solid-js"
import type { ConnectRequestView } from "../../lib/api/client-connect"
import { formatRelative } from "../../lib/format"
import { parseInstant } from "../../lib/quota-windows"
import { formatDuration } from "../../lib/reset-countdown"
import styles from "./ConnectWho.module.scss"

export interface ConnectWhoProps {
  readonly request: ConnectRequestView
  readonly nowMs: number
}

/**
 * Who asks, and the code to compare. The heading is written from the client's id, a slug the router
 * checked: the longer name is free text from whoever started this, so it is only ever a fact in the
 * list, never this page's own sentence.
 */
export function ConnectWho(props: ConnectWhoProps) {
  const client = () => {
    const { clientId, clientName } = props.request
    return clientName === null || clientName === clientId ? clientId : `${clientName} (${clientId})`
  }
  // A browser clock behind the router's would put the request in the future.
  const asked = () =>
    formatRelative(
      props.request.requestedAt,
      Math.max(props.nowMs, parseInstant(props.request.requestedAt) ?? 0),
    )
  const left = () => {
    const ms = (parseInstant(props.request.expiresAt) ?? 0) - props.nowMs
    return ms > 0 ? formatDuration(ms) : "a moment"
  }

  return (
    <section class={styles.root}>
      <h1 class={styles.title}>Let {props.request.clientId} use this router?</h1>
      <div class={styles.check}>
        <p class={styles.code}>
          <span aria-hidden="true">{props.request.userCode}</span>
          {/* Read as letters: a screen reader makes a word of it otherwise. */}
          <span class={styles.srOnly}>Code {[...props.request.userCode].join(" ")}</span>
        </p>
        <p class={styles.rule}>
          Approve only if you started this yourself. Check that your terminal shows this same code.
        </p>
      </div>
      <dl class={styles.facts}>
        <dt>Client</dt>
        <dd>{client()}</dd>
        <dt>Machine</dt>
        <dd>{props.request.deviceName ?? "It did not say"}</dd>
        <Show when={props.request.profile}>
          {(profile) => (
            <>
              <dt>Saves this router as</dt>
              <dd>{profile()}</dd>
            </>
          )}
        </Show>
        <dt>Address</dt>
        <dd>{props.request.address ?? "Not known"}</dd>
        <dt>Asked</dt>
        <dd>{asked()}</dd>
        <dt>Code valid for</dt>
        <dd class={styles.left}>{left()}</dd>
      </dl>
      <Show when={props.request.deviceName ?? props.request.clientName ?? props.request.profile}>
        <p class={styles.hint}>The names above are what the program says about itself.</p>
      </Show>
    </section>
  )
}
