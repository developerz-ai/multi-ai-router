import { statSync } from "node:fs"
import { join } from "node:path"

/**
 * The CLI's own lock, held from before it spends a refresh token until the new login is saved. The
 * guardian holds a signal back while it is there (`native/config-owner-protocol.h`), but cannot
 * outlive the container, so the process that ends the container has to look as well.
 */
const RENEWAL_LOCK = ".oauth_refresh.lock"
/** The guardian's own bound. An older lock was left by a CLI that is gone. */
const RENEWAL_HOLD_MS = 35_000
const POLL_MS = 50

function renewing(configDirs: readonly string[]): boolean {
  return configDirs.some((configDir) => {
    try {
      return Date.now() - statSync(join(configDir, RENEWAL_LOCK)).mtimeMs <= RENEWAL_HOLD_MS
    } catch {
      return false
    }
  })
}

/** Resolves once no login under `configDirs` is being renewed; undefined when none is now. */
export function renewalsInProgress(configDirs: readonly string[]): Promise<void> | undefined {
  if (!renewing(configDirs)) return undefined
  const until = performance.now() + RENEWAL_HOLD_MS
  return (async () => {
    while (renewing(configDirs) && performance.now() < until) await Bun.sleep(POLL_MS)
  })()
}
