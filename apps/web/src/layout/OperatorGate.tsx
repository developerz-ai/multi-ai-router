import { Show } from "solid-js"
import { ErrorState } from "../components/ErrorState"
import { OperatorChangedError } from "../lib/api/errors"
import { takenOverBy } from "../lib/api/session"
import type { JSX } from "../lib/solid-compat"

export interface OperatorGateProps {
  /** The `<main>` that stands in for the screen while it is closed. */
  readonly class: string | undefined
  readonly children: JSX.Element
}

/**
 * An operator who signs in on another tab replaces the session under this one. The screen closes
 * over that, forms and dialogs included, and only a reload opens it again, as whoever is signed in
 * by then.
 */
export function OperatorGate(props: OperatorGateProps) {
  return (
    <Show fallback={props.children} when={takenOverBy()}>
      {(operator) => (
        <main class={props.class}>
          <ErrorState
            error={new OperatorChangedError(operator())}
            onRetry={() => window.location.reload()}
            retryLabel={`Continue as ${operator()}`}
            title="Another operator signed in"
          />
        </main>
      )}
    </Show>
  )
}
