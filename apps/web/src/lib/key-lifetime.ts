import type { SelectOption } from "../components/Field"

// How long a key from /connect lives, and the words for it. Pure: days in, options and sentences out.

/** In days. `null` never expires. */
export type KeyLifetime = number | null

const OFFERED: readonly number[] = [30, 90, 365]
const NEVER = "never"

/** The choices, shortest first, `Never` last. The router's own default is always one of them. */
export function lifetimeOptions(defaultDays: number): readonly SelectOption[] {
  const days = [...new Set([...OFFERED, defaultDays])].sort((a, b) => a - b)
  return [
    ...days.map((count) => ({ value: String(count), label: lengthOf(count) })),
    { value: NEVER, label: "Never" },
  ]
}

export function lifetimeValue(lifetime: KeyLifetime): string {
  return lifetime === null ? NEVER : String(lifetime)
}

export function readLifetime(value: string): KeyLifetime {
  return value === NEVER ? null : Number(value)
}

/** The end of "lol can use every account on this router …". */
export function lifetimeSummary(lifetime: KeyLifetime): string {
  return lifetime === null ? "until you revoke it" : `for ${lengthOf(lifetime)}`
}

function lengthOf(days: number): string {
  if (days === 365) return "1 year"
  return `${days} day${days === 1 ? "" : "s"}`
}
