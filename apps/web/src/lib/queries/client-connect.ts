import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query"
import type { Accessor } from "../../lib/solid-compat"
import {
  type ApproveConnectInput,
  approveConnect,
  type ConnectRequestView,
  denyConnect,
  fetchConnectRequest,
  isConnectRequestGone,
} from "../api/client-connect"
import { queryKeys } from "./query-keys"
import { invalidateKeyReaders } from "./router-keys"

/** How soon to ask again about a request this browser's clock calls over and the router does not. */
const OVERDUE_POLL_MS = 15_000

/**
 * A client's pending request, read while the person decides (`undecided`). It is read once more at
 * its deadline: whether a code still works is the router's word, never this browser's clock.
 */
export function useConnectRequest(code: Accessor<string>, undecided: Accessor<boolean>) {
  return useQuery(() => ({
    queryKey: queryKeys.connectRequest(code()),
    queryFn: () => fetchConnectRequest(code()),
    enabled: undecided(),
    gcTime: 0,
    refetchInterval: (query: {
      state: { data: ConnectRequestView | undefined; error: Error | null }
    }) => {
      const { data, error } = query.state
      if (data === undefined || isConnectRequestGone(error)) return false
      const left = Date.parse(data.expiresAt) - Date.now()
      return left > 0 ? left + 1_000 : OVERDUE_POLL_MS
    },
  }))
}

export function useApproveConnect() {
  const client = useQueryClient()
  return useMutation(() => ({
    mutationFn: (args: { readonly code: string; readonly input: ApproveConnectInput }) =>
      approveConnect(args),
    // A refusal can mean the lists on screen are old: a chosen pool or account is gone.
    onError: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.pools.root() }),
        client.invalidateQueries({ queryKey: queryKeys.accounts.root() }),
      ]),
    onSettled: () => invalidateKeyReaders(client),
  }))
}

export function useDenyConnect() {
  const client = useQueryClient()
  return useMutation(() => ({
    mutationFn: (code: string) => denyConnect(code),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.audit.root() }),
  }))
}
