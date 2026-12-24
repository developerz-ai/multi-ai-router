import { MutationObserver, useMutation, useQuery, useQueryClient } from "@tanstack/solid-query"
import { createSignal, onCleanup } from "solid-js"
import {
  type CreateKeyInput,
  createKey,
  deleteKey,
  listKeys,
  revealKey,
  revokeKey,
  type UpdateKeyInput,
  updateKey,
} from "../api/router-keys"
import { queryKeys } from "./query-keys"

// Server state for router keys.
//
// **The two calls that return a live credential do not leave it lying around.**
// Reveal and mint are audited server-side and answer with the value in the
// clear. Nothing writes that into the query cache, but being a mutation is not
// the same as being cache-free: TanStack parks a mutation's result in the
// client's *mutation* cache, and the default `gcTime` keeps it there for five
// minutes after the last observer detaches — long after the dialog showing it
// closed, readable by anything that can reach the client.
//
// So both carry `gcTime: 0`. That alone is not a lifecycle: Solid Query 6
// unobserves a mutation at settlement and would evict the result before the
// dialog can show it. `useCredentialMutation` therefore keeps the value in one
// explicitly-owned mutation-cache entry while the dialog is open, and removes
// it (plus the observed entry) on close/unmount. `KeysRoute` owns the close;
// this hook owns the unmount. Neither half works alone.
//
// The same `gcTime: 0` is on every mutation whose *variables* hold a secret: account create and
// update (the upstream credential), the local login (the admin password) and the connect
// completion (the pasted authorization code).
//
// Keys stay retrievable through all of this — pressing reveal again is one more
// audited call, which is exactly the intended cost.
//
// Every one of these — reveal included — is an audited action, so each also
// invalidates the audit root: the log must show a write (or a view) without a
// reload of the settings screen. On settle, not success: a refusal means the list on
// screen is wrong, and nothing else refetches it, because keys are never polled.

export function useKeys() {
  return useQuery(() => ({
    queryKey: queryKeys.keys.list(),
    queryFn: () => listKeys(),
  }))
}

/** Carries the minted value; see the credential lifecycle note above. */
export function useCreateKey() {
  const client = useQueryClient()
  return useCredentialMutation(client, ["credential", "create-key"], {
    mutationFn: (input: CreateKeyInput) => createKey(input),
    onSettled: () => invalidateKeyReaders(client),
  })
}

export function useUpdateKey() {
  const client = useQueryClient()
  return useMutation(() => ({
    mutationFn: (args: { readonly id: string; readonly patch: UpdateKeyInput }) => updateKey(args),
    onSettled: () => invalidateKeyReaders(client),
  }))
}

/**
 * The other one that carries a value. Same `gcTime` rule — and it still touches
 * the audit root, because a reveal changes no key but does append a `key.viewed`
 * row the log must show.
 */
export function useRevealKey() {
  const client = useQueryClient()
  return useCredentialMutation(client, ["credential", "reveal-key"], {
    mutationFn: (id: string) => revealKey(id),
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.audit.root() }),
  })
}

/**
 * Mint and reveal are the two calls whose *result* carries a live credential.
 *
 * A plain `useMutation` is not enough across Solid Query versions: v5 keeps the
 * settled result while mounted, v6 detaches at settlement and `gcTime: 0` then
 * evicts it before the dialog can read it. So the value shown to the operator
 * also lives in one explicitly-owned mutation-cache entry, written on success
 * and removed on close/unmount. An observer keeps that entry alive across
 * garbage collection until explicit cleanup.
 *
 * Ownership: every request takes a ticket. Its result is stored only if no
 * later request started and the dialog has not been closed since. A stale or
 * late response therefore cannot write a credential into the cache after the
 * owning dialog moved on or cleaned up.
 *
 * The observer exposes its promise-returning `mutate`, `reset`, `isPending`,
 * and `error` to the route.
 */
function useCredentialMutation<TData, TVariables>(
  client: ReturnType<typeof useQueryClient>,
  key: readonly string[],
  options: {
    mutationFn: (variables: TVariables) => Promise<TData>
    onSettled: () => Promise<void>
  },
) {
  let ticket = 0
  const mutation = new MutationObserver<TData, Error, TVariables>(client, {
    mutationFn: async (variables: TVariables) => {
      const mine = ++ticket
      const data = await options.mutationFn(variables)
      if (mine === ticket) holdCredential(client, key, data)
      return data
    },
    mutationKey: key,
    gcTime: 0,
    onSettled: options.onSettled,
  })
  const [result, setResult] = createSignal(mutation.getCurrentResult())
  const unsubscribe = mutation.subscribe((next) => setResult(() => next))

  // The real mutation's own observer-cache entry is cleared by `reset()`.
  // On v6 it also detaches at settlement; our separate held entry is what keeps
  // the plaintext readable while the dialog is open.
  const clearCredential = () => {
    ticket += 1 // invalidate any in-flight response
    clearHeldCredential(client, heldKey(key))
    clearHeldCredential(client, key) // the v5 observer's entry, which reset() leaves behind
    mutation.reset()
  }
  onCleanup(() => {
    ticket += 1
    clearHeldCredential(client, heldKey(key))
    clearHeldCredential(client, key)
    mutation.reset()
    unsubscribe()
  })

  return {
    get error() {
      return result().error
    },
    get isPending() {
      return result().isPending
    },
    reset: clearCredential,
    clearCredential,
    mutate: (variables: TVariables) => mutation.mutate(variables),
  }
}

/** The held entry uses its own key so it cannot collide with the real mutation. */
function heldKey(key: readonly string[]): readonly string[] {
  return ["credential-held", ...key]
}

/** One owned cache entry holds the credential while its dialog is open. */
function holdCredential<TData>(
  client: ReturnType<typeof useQueryClient>,
  key: readonly string[],
  data: TData,
): void {
  clearHeldCredential(client, heldKey(key))
  const held = client.getMutationCache().build(
    client,
    { mutationKey: heldKey(key), mutationFn: () => Promise.resolve(data), gcTime: 0 },
    {
      context: undefined,
      data,
      error: null,
      failureCount: 0,
      failureReason: null,
      isPaused: false,
      status: "success",
      submittedAt: Date.now(),
      variables: undefined,
    },
  )
  held.addObserver(new MutationObserver(client, {}))
}

/** Removes only the owned entry; other clients' mutations are never touched. */
function clearHeldCredential(
  client: ReturnType<typeof useQueryClient>,
  key: readonly string[],
): void {
  const cache = client.getMutationCache()
  for (const mutation of cache.getAll()) {
    if (mutation.options.mutationKey?.join("/") === key.join("/")) cache.remove(mutation)
  }
}

export function useRevokeKey() {
  const client = useQueryClient()
  return useMutation(() => ({
    mutationFn: (id: string) => revokeKey(id),
    onSettled: () => invalidateKeyReaders(client),
  }))
}

export function useDeleteKey() {
  const client = useQueryClient()
  return useMutation(() => ({
    mutationFn: (id: string) => deleteKey(id),
    onSettled: () => invalidateKeyReaders(client),
  }))
}

/** Everything that shows a key or the log of what was done to one. */
export async function invalidateKeyReaders(
  client: ReturnType<typeof useQueryClient>,
): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.keys.root() }),
    client.invalidateQueries({ queryKey: queryKeys.audit.root() }),
  ])
}
