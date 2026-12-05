/**
 * The provider-stated prepaid balance from the router's last `balance_read`. `unsupported`: the
 * provider exposes none. `unknown`: it does, and has not answered for this account yet.
 */
export type AccountBalanceView =
  | { readonly kind: "unsupported" }
  | { readonly kind: "unknown" }
  | {
      readonly kind: "read"
      readonly amounts: readonly {
        readonly currency: string
        readonly available: number
      }[]
      readonly fetchedAt: string
      readonly stale: boolean
    }
