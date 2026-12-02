import { Show } from "solid-js"
import { Button } from "../../components/Button"
import type { AccountView } from "../../lib/api/types"

export interface ReconnectQueueButtonsProps {
  /** Logins already gone: they are failing requests, so this press is the primary one. */
  readonly reconnectable: readonly AccountView[]
  /** Logins still working inside the warn window. */
  readonly expiring: readonly AccountView[]
  /** Starts the guided reconnect sequence over one queue. */
  readonly onReconnectAll: (accounts: readonly AccountView[]) => void
  readonly class?: string
}

/**
 * "Reconnect all (N)" and "Reconnect expiring (N)": the guided reconnect over a queue. One pair per
 * provider group on the desktop grid, one pair over the whole list on a phone. Renders nothing
 * when both queues are empty.
 */
export function ReconnectQueueButtons(props: ReconnectQueueButtonsProps) {
  return (
    <Show when={props.reconnectable.length + props.expiring.length > 0}>
      <div class={props.class} data-reconnect-queues>
        <Show when={props.reconnectable.length > 0}>
          <Button
            onClick={() => props.onReconnectAll(props.reconnectable)}
            size="sm"
            tone="primary"
          >
            Reconnect all ({props.reconnectable.length})
          </Button>
        </Show>
        <Show when={props.expiring.length > 0}>
          <Button onClick={() => props.onReconnectAll(props.expiring)} size="sm">
            Reconnect expiring ({props.expiring.length})
          </Button>
        </Show>
      </div>
    </Show>
  )
}
