import { useQuery } from "@tanstack/solid-query"
import { getVendStatus, listLeases, RECENT_LEASES_LIMIT } from "../api/vend"
import { LIVE_POLL_MS } from "../query"
import { queryKeys } from "./query-keys"

// Key vending reads, one pair per vend pool. Both live under the pools root, so a pool write's
// invalidation refreshes them too. Apps report and release on their own clock, so both poll — see
// `LIVE_POLL_MS`.

export function useVendStatus(poolId: () => string) {
  return useQuery(() => ({
    queryKey: queryKeys.pools.vendStatus(poolId()),
    queryFn: () => getVendStatus(poolId()),
    refetchInterval: LIVE_POLL_MS,
  }))
}

export function useLeases(poolId: () => string) {
  return useQuery(() => ({
    queryKey: queryKeys.pools.leases(poolId(), RECENT_LEASES_LIMIT),
    queryFn: () => listLeases(poolId()),
    refetchInterval: LIVE_POLL_MS,
  }))
}
