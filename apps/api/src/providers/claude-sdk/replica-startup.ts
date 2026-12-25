import type { StartupOwnership } from "./replica-lease-types"

/**
 * What still keeps this process's accounts from it. `volume`: another live process on this node
 * holds the storage. `lease`: this process holds the storage, and a process that left it still has
 * an account's row. Either way that process is the one this one replaces, and it lets go by itself.
 */
export type Predecessor = "volume" | "lease" | undefined

/**
 * Readiness's ownership half: opens once every account known at startup has been owned, or once the
 * only thing missing is a predecessor that keeps them until it is told to stop.
 */
export function createStartupLatch(
  owned: (accountId: string) => boolean,
  predecessor: () => Predecessor = () => undefined,
  /** How long a hand-over can take (`ownerWaitMs`), and the clock that measures it. */
  arrival: { readonly withinMs: number; readonly clock: () => number } = {
    withinMs: 0,
    clock: () => 0,
  },
) {
  let expected: readonly string[] = []
  let complete = false
  let phase: Predecessor
  let since = 0
  const look = () => {
    if (complete || expected.length === 0) return
    if (expected.every(owned)) {
      complete = true
      expected = []
      return
    }
    const now = predecessor()
    if (now === undefined || now === phase) return
    phase = now
    since = arrival.clock()
  }
  return {
    /** Which config-dir accounts startup must own before this replica takes traffic. */
    track(ids: readonly string[]) {
      if (!complete) expected = [...ids]
    },
    /**
     * Never rewinds. A replica with no config-dir accounts is immediately ready; one that has
     * owned every account it knows about is ready even while it is handing them to a successor; and
     * one that said `waiting` stays there until it owns them, or readiness would flap in the moment
     * between the volume and the first lease.
     */
    ownership(): StartupOwnership {
      if (!complete && expected.length === 0) {
        complete = true
        return "none"
      }
      look()
      if (complete) return "acquired"
      return phase === undefined ? "pending" : "waiting"
    },
    /**
     * Whether the missing accounts are on their way: a request for one does better to wait than to
     * go elsewhere. Only for as long as a hand-over takes, counted again from the moment the volume
     * is here: an account still away after that has work left with the predecessor.
     */
    arriving(): boolean {
      look()
      return !complete && phase !== undefined && arrival.clock() - since < arrival.withinMs
    },
  }
}
