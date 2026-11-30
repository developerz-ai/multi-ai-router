import { loadedData } from "../../lib/loaded"
import { usePools } from "../../lib/queries/pools"
import type { PoolMembership } from "./account-cells"

/**
 * The pools read, as the accounts page uses it: the plain list for group headers, the membership a
 * confirm needs (the list, or why there is none yet), and `retry` — the exit from a failed read.
 */
export function usePoolMembership() {
  const pools = usePools()
  return {
    list: () => loadedData(pools) ?? [],
    membership: (): PoolMembership => loadedData(pools) ?? (pools.isError ? "failed" : "loading"),
    retry: () => void pools.refetch(),
  }
}
