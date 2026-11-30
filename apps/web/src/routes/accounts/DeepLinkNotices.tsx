import { Show } from "solid-js"
import { Banner } from "../../components/Banner"
import { Button } from "../../components/Button"
import type { DeepLinkState } from "./deep-link"

/** What a link from Overview could not do: the account is gone, or the reconnect is waiting. */
export function DeepLinkNotices(props: { link: DeepLinkState; onRetryProviders: () => void }) {
  return (
    <>
      <Show when={props.link.providersFailed()}>
        <Banner
          title="Providers could not be loaded"
          tone="warn"
          action={
            <Button onClick={props.onRetryProviders} tone="neutral">
              Retry
            </Button>
          }
        >
          The reconnect link is waiting: which sign-in it opens depends on the provider. Nothing was
          changed.
        </Banner>
      </Show>
      <Show when={props.link.missing()}>
        <Banner
          title="That account no longer exists"
          action={
            <Button onClick={props.link.dismiss} tone="neutral">
              Dismiss
            </Button>
          }
        >
          The link pointed at an account that has since been deleted. Nothing was changed.
        </Banner>
      </Show>
    </>
  )
}
