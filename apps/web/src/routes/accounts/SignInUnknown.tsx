import { Show } from "solid-js"
import { ErrorState } from "../../components/ErrorState"
import { useProviders } from "../../lib/queries/providers"

/**
 * Stands where a sign-in would, while the providers list that says which one to offer is on its way
 * or could not be read. The retry is the way out: once the list answers, the dialog goes on by itself.
 */
export function SignInUnknown() {
  const providers = useProviders()
  return (
    <Show fallback={<p role="status">Loading this provider's sign-in…</p>} when={providers.isError}>
      <ErrorState
        error={providers.error}
        onRetry={() => void providers.refetch()}
        retrying={providers.isFetching}
        title="The provider list could not be loaded"
      />
    </Show>
  )
}
