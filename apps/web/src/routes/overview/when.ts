// How Overview spells an instant in the viewer's own zone: "09:29" within today, "Fri 04:34"
// beyond it. One formatter each, built once: the timeline renders dozens of them per tick.

const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" })
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" })

export function clockTime(ms: number): string {
  return time.format(ms)
}

export function dayName(ms: number): string {
  return weekday.format(ms)
}

/** Time alone on the same local day as `nowMs`, weekday and time after it. */
export function dayTime(ms: number, nowMs: number): string {
  return sameLocalDay(ms, nowMs) ? clockTime(ms) : `${dayName(ms)} ${clockTime(ms)}`
}

function sameLocalDay(a: number, b: number): boolean {
  const one = new Date(a)
  const two = new Date(b)
  return (
    one.getFullYear() === two.getFullYear() &&
    one.getMonth() === two.getMonth() &&
    one.getDate() === two.getDate()
  )
}
