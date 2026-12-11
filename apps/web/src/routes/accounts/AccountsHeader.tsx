import { useMutation, useQueryClient } from "@tanstack/solid-query"
import { Button } from "../../components/Button"
import { PageHeader } from "../../components/PageHeader"
import { queryKeys } from "../../lib/queries/query-keys"
import { TABLE_USAGE_WINDOW } from "../../lib/queries/table-usage"

export interface AccountsHeaderProps {
  readonly recheckingAll: boolean
  readonly onRecheckAll: () => void
  readonly onAdd: () => void
}

/** Refresh reads the page's data without running a provider re-check. */
export function AccountsHeader(props: AccountsHeaderProps) {
  const client = useQueryClient()
  const refresh = useMutation(() => ({
    mutationFn: () =>
      Promise.all(
        [
          queryKeys.accounts.list({}),
          queryKeys.pools.list(),
          queryKeys.providers.list(),
          queryKeys.usage.summary(TABLE_USAGE_WINDOW),
        ].map((queryKey) =>
          client.refetchQueries(
            { queryKey, exact: true, type: "active" },
            { cancelRefetch: false },
          ),
        ),
      ),
  }))
  return (
    <PageHeader
      actions={
        <>
          <Button busy={refresh.isPending} onClick={() => void refresh.mutate()} tone="ghost">
            Refresh
          </Button>
          <Button busy={props.recheckingAll} onClick={props.onRecheckAll} tone="neutral">
            Re-check all
          </Button>
          <Button onClick={props.onAdd} tone="primary">
            Add account
          </Button>
        </>
      }
      subtitle="Upstream subscriptions and API keys, grouped by provider. Many accounts of the same provider is the normal case."
      title="Accounts"
    />
  )
}
