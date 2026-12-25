import { createSignal, Match, Switch } from "solid-js"
import { ErrorState } from "../../components/ErrorState"
import { Skeleton } from "../../components/Skeleton"
import { isConnectRequestGone } from "../../lib/api/client-connect"
import { accessSummary } from "../../lib/connect-access"
import { lifetimeSummary } from "../../lib/key-lifetime"
import { loadedData } from "../../lib/loaded"
import {
  useApproveConnect,
  useConnectRequest,
  useDenyConnect,
} from "../../lib/queries/client-connect"
import { type ConnectAnswer, ConnectForm } from "./ConnectForm"
import styles from "./ConnectForm.module.scss"
import { ConnectApproved, ConnectDenied, ConnectGone } from "./ConnectOutcome"

type Outcome =
  | { readonly kind: "denied"; readonly client: string }
  | {
      readonly kind: "approved"
      readonly client: string
      readonly keyName: string
      readonly summary: string
    }

export interface ConnectRequestProps {
  readonly code: string
  /** Typed on this page rather than opened from a link. */
  readonly typed: boolean
}

/** One code, from the question to its answer. */
export function ConnectRequest(props: ConnectRequestProps) {
  const [outcome, setOutcome] = createSignal<Outcome | null>(null)
  const request = useConnectRequest(
    () => props.code,
    () => outcome() === null,
  )
  const approve = useApproveConnect()
  const deny = useDenyConnect()

  // Whoever learns it first: the read, or the answer that came a second too late.
  const gone = () => [request.error, approve.error, deny.error].some(isConnectRequestGone)
  const approved = () => {
    const current = outcome()
    return current?.kind === "approved" ? current : undefined
  }
  const denied = () => {
    const current = outcome()
    return current?.kind === "denied" ? current : undefined
  }

  const answerYes = (client: string, answer: ConnectAnswer) => {
    void approve
      .mutate({ code: props.code, input: answer })
      .then((key) =>
        setOutcome({
          kind: "approved",
          client,
          keyName: key.name,
          summary: `${accessSummary(answer.scope)} ${lifetimeSummary(answer.lifetimeDays)}`,
        }),
      )
      .catch(() => {}) // Rendered from the mutation's own `error`.
  }
  const answerNo = (client: string) => {
    void deny
      .mutate(props.code)
      .then(() => setOutcome({ kind: "denied", client }))
      .catch(() => {}) // Rendered from the mutation's own `error`.
  }

  return (
    <Switch
      fallback={
        <div aria-busy="true" class={styles.loading}>
          <Skeleton height="2rem" width="60%" />
          <Skeleton height="10rem" />
          <Skeleton height="12rem" />
        </div>
      }
    >
      <Match when={approved()}>
        {(done) => (
          <ConnectApproved
            client={done().client}
            keyName={done().keyName}
            summary={done().summary}
          />
        )}
      </Match>
      <Match when={denied()}>{(done) => <ConnectDenied client={done().client} />}</Match>
      <Match when={gone()}>
        <ConnectGone
          code={props.code}
          interrupts={props.typed || loadedData(request) !== undefined}
        />
      </Match>
      <Match when={loadedData(request)}>
        {(pending) => (
          <ConnectForm
            approveError={approve.error}
            approving={approve.isPending}
            denyError={deny.error}
            denying={deny.isPending}
            onApprove={(answer) => answerYes(pending().clientId, answer)}
            onDeny={() => answerNo(pending().clientId)}
            onNameEdit={() => approve.reset()}
            request={pending()}
          />
        )}
      </Match>
      <Match when={request.isError}>
        <ErrorState
          error={request.error}
          onRetry={() => void request.refetch()}
          retrying={request.isFetching}
          title="This request could not be read"
        />
      </Match>
    </Switch>
  )
}
