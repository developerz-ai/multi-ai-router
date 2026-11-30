import { Button } from "../../components/Button"
import { PageHeader } from "../../components/PageHeader"

export interface AccountsHeaderProps {
  readonly recheckingAll: boolean
  readonly onRecheckAll: () => void
  readonly onAdd: () => void
}

/** The page's title, what it holds, and its two page-wide presses. */
export function AccountsHeader(props: AccountsHeaderProps) {
  return (
    <PageHeader
      actions={
        <>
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
