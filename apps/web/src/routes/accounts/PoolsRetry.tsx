import { Show } from "solid-js"
import { Button } from "../../components/Button"
import type { PoolMembership } from "./account-cells"

export interface PoolsRetryProps {
  readonly pools: PoolMembership
  readonly onRetry: () => void
}

/** The exit from a locked confirm: after a failed pools read, one press reads them again. */
export function PoolsRetry(props: PoolsRetryProps) {
  return (
    <Show when={props.pools === "failed"}>
      <Button onClick={() => props.onRetry()} size="sm" tone="neutral">
        Retry loading pools
      </Button>
    </Show>
  )
}
