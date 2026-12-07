import { Show } from "solid-js"
import type { AccountView } from "../../lib/api/types"
import { type UsageRowSummary, usageFor } from "../../lib/usage-index"
import { AccountDetail, type AccountDetailProps } from "./AccountDetail"
import { isLoginLost } from "./account-cells"

interface SelectedAccountDetailProps
  extends Omit<AccountDetailProps, "account" | "usage" | "loginLost"> {
  readonly account: AccountView | undefined
  readonly usage: ReadonlyMap<string, UsageRowSummary>
}

export function SelectedAccountDetail(props: SelectedAccountDetailProps) {
  return (
    <Show when={props.account}>
      {(account) => (
        <AccountDetail
          account={account()}
          discoveringIds={props.discoveringIds}
          loginLost={isLoginLost(account(), props.provider, props.nowMs)}
          nowMs={props.nowMs}
          onClose={props.onClose}
          onConnect={props.onConnect}
          onDiscoverModels={props.onDiscoverModels}
          onRecheck={props.onRecheck}
          onTest={props.onTest}
          provider={props.provider}
          recheckingIds={props.recheckingIds}
          testingIds={props.testingIds}
          usage={usageFor(props.usage, account().id)}
          usageBucket={props.usageBucket}
          usageLoading={props.usageLoading}
        />
      )}
    </Show>
  )
}
