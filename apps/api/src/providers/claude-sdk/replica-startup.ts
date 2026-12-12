import type { StartupOwnership } from "./replica-lease-types"

/** Readiness's ownership half: opens once every account known at startup has been owned. */
export function createStartupLatch(owned: (accountId: string) => boolean) {
  let expected: readonly string[] = []
  let complete = false
  return {
    /** Which config-dir accounts startup must own before this replica takes traffic. */
    track(ids: readonly string[]) {
      if (!complete) expected = [...ids]
    },
    /**
     * Never rewinds. A replica with no config-dir accounts is immediately ready; one that has
     * owned every account it knows about is ready even while it is handing them to a successor.
     */
    ownership(): StartupOwnership {
      if (complete) return "acquired"
      if (expected.length === 0) {
        complete = true
        return "none"
      }
      if (!expected.every(owned)) return "pending"
      complete = true
      expected = []
      return "acquired"
    },
  }
}
