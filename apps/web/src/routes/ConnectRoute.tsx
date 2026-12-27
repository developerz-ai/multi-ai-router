import { useSearchParams } from "@solidjs/router"
import { Show, untrack } from "solid-js"
import { ErrorState } from "../components/ErrorState"
import { Skeleton } from "../components/Skeleton"
import { OperatorGate } from "../layout/OperatorGate"
import { readConnectCode } from "../lib/connect-code"
import { loadedData } from "../lib/loaded"
import { useSession } from "../lib/queries/session"
import { routerName } from "../lib/router-name"
import { createSessionRedirect } from "../lib/session-redirect"
import { onMount } from "../lib/solid-compat"
import styles from "./ConnectRoute.module.scss"
import { ConnectCodeForm } from "./connect/ConnectCodeForm"
import { ConnectRequest } from "./connect/ConnectRequest"

/**
 * `/connect?code=WDJB-MJHT`: a client in a terminal asked for a router key, and a signed-in person
 * says yes or no here (the OAuth device grant's own page). It stands outside the console's shell:
 * whoever follows the link came to answer one question, often on a phone, and goes back to the
 * terminal after it.
 *
 * Signed out, it goes to the login page and comes back with its code, like any other screen.
 */
export default function ConnectRoute() {
  return (
    <OperatorGate class={styles.main}>
      <SignedIn />
    </OperatorGate>
  )
}

function SignedIn() {
  const session = useSession()
  createSessionRedirect()
  const [params] = useSearchParams()
  const code = () => readConnectCode(params.code)
  /** The link's own code. Any other was typed here, into a field that is gone once it is read. */
  const opened = untrack(code)
  /** What the link carried where a code should be, for the field to show and correct. */
  const misread = () => (typeof params.code === "string" ? params.code : "")

  return (
    <div class={styles.screen}>
      <header class={styles.top}>
        <span class={styles.brand}>{routerName()}</span>
        <Show when={loadedData(session)}>
          {(current) => <span class={styles.who}>Signed in as {current().username}</span>}
        </Show>
      </header>
      <main class={styles.main}>
        {/* Nothing is asked before the session is known: signed out, the redirect is on its way. */}
        <Show
          fallback={
            <Show
              fallback={
                <div aria-busy="true" class={styles.loading}>
                  <Skeleton height="2rem" width="60%" />
                  <Skeleton height="10rem" />
                </div>
              }
              when={session.isError && session.error}
            >
              {(error) => (
                <ErrorState
                  error={error()}
                  onRetry={() => void session.refetch()}
                  retrying={session.isFetching}
                  title="The router did not answer"
                />
              )}
            </Show>
          }
          when={loadedData(session) !== undefined}
        >
          <Show fallback={<EnterCode misread={misread()} />} keyed when={code()}>
            {(current) => <ConnectRequest code={current} typed={current !== opened} />}
          </Show>
        </Show>
      </main>
    </div>
  )
}

function EnterCode(props: { readonly misread: string }) {
  let root: HTMLDivElement | undefined
  // The field is all there is to do here.
  onMount(() => root?.querySelector("input")?.focus())

  return (
    <div class={styles.enter} ref={root}>
      <h1 class={styles.title}>Connect a client</h1>
      <p class={styles.lead}>Enter the code that your terminal shows.</p>
      <ConnectCodeForm misread={props.misread} />
    </div>
  )
}
