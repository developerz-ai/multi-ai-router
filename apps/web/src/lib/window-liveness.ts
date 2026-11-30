import type { QuotaWindowView } from "./api/types"
import { parseInstant } from "./quota-windows"

/**
 * The quota windows still describing the present at `nowMs`. Pure: windows and a clock in.
 *
 * A reading whose known reset has passed describes a window that is over — its 90% belongs to a
 * span that has since refilled — so it must not decide a headline, a tone or a forecast. Kept:
 * a window with no known reset (unknown source, absent or unparseable instant: not elapsed, just
 * unknown), and a server-reported `spent` window, which keeps blocking routing until a fresh
 * snapshot clears it. Shared by the account cards and the Overview runway so both screens agree.
 */
export function liveWindows(
  windows: readonly QuotaWindowView[],
  nowMs: number,
): readonly QuotaWindowView[] {
  return windows.filter((window) => {
    if (window.spent || window.resetSource === "unknown") return true
    const resetsAtMs = parseInstant(window.resetsAt)
    return resetsAtMs === null || resetsAtMs > nowMs
  })
}
