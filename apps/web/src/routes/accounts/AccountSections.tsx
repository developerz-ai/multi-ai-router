import type { Accessor } from "solid-js"
import type { AccountView } from "../../lib/api/types"
import { AccountCards, type AccountCardsProps } from "./AccountCards"
import { AccountRows } from "./AccountRows"

type Live = "selectedId" | "nowMs" | "discoveringIds" | "recheckingIds" | "testingIds"
type UsageProps = Pick<
  AccountCardsProps,
  "usage" | "usageBucket" | "usageLoading" | "usageTruncated"
>

export interface SectionDeps {
  /** The live values, as accessors: each card or row reads only the one it needs. */
  readonly live: { readonly [K in Live]: Accessor<AccountCardsProps[K]> }
  readonly usage: Accessor<UsageProps>
  /** Every press, handed straight to each card and row. */
  readonly handlers: Omit<
    AccountCardsProps,
    Live | keyof UsageProps | "accounts" | "label" | "onOpenDetail"
  >
  readonly openDetail: (account: AccountView, opener: HTMLElement | null) => void
}

interface Section {
  readonly accounts: readonly AccountView[]
  readonly label: string
}

/**
 * One provider group's accounts as cards or as rows, from the same live values and handlers.
 * Components, not calls: a poll hands new account objects, and the grid or list must update in
 * place (focus, open menus, typed input) rather than be rebuilt.
 */
export function createAccountSections(deps: SectionDeps) {
  const shared = {
    ...deps.handlers,
    get selectedId() {
      return deps.live.selectedId()
    },
    get nowMs() {
      return deps.live.nowMs()
    },
    get discoveringIds() {
      return deps.live.discoveringIds()
    },
    get recheckingIds() {
      return deps.live.recheckingIds()
    },
    get testingIds() {
      return deps.live.testingIds()
    },
  }
  // A card's Details press keeps focus on itself; the pane hands focus back there on close.
  const focused = () =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null

  const Cards = (props: Section) => (
    <AccountCards
      {...shared}
      {...deps.usage()}
      accounts={props.accounts}
      label={props.label}
      onOpenDetail={(account) => deps.openDetail(account, focused())}
    />
  )
  const Rows = (props: Section) => (
    <AccountRows
      {...shared}
      {...deps.usage()}
      accounts={props.accounts}
      label={props.label}
      onOpenDetail={deps.openDetail}
    />
  )
  return { Cards, Rows }
}
