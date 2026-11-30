/**
 * Latest-press-wins ordering for async actions that share one destination — the clipboard, the
 * value dialog. Each press claims a ticket; when its response lands, it acts only if no later press
 * claimed one since. A slow early response is dropped instead of overwriting a faster later one,
 * so the outcome is always the last thing the operator pressed.
 */
export interface LatestGate {
  /** Takes a ticket; the returned check is true while no later claim has been made. */
  readonly claim: () => () => boolean
}

export function createLatestGate(): LatestGate {
  let latest = 0
  return {
    claim: () => {
      latest += 1
      const mine = latest
      return () => mine === latest
    },
  }
}
