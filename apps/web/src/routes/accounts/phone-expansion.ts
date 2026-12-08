import { createSignal } from "solid-js"
import { type Accessor } from "../../lib/solid-compat"

export interface PhoneExpansion {
  /** Which accounts have their full card open under their lane on the phone list. */
  readonly expanded: Accessor<ReadonlySet<string>>
  readonly expand: (id: string, open: boolean) => void
  readonly toggle: (id: string) => void
  /**
   * The last card a link opened from outside the list (an Overview `?recheck=`). A fresh object
   * per reveal, so the same id revealed twice still reaches the list.
   */
  readonly revealed: Accessor<{ readonly id: string } | null>
  readonly reveal: (id: string) => void
}

/** The phone list's open cards, by account id: a poll hands new objects, the ids stay. */
export function createPhoneExpansion(): PhoneExpansion {
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [revealed, setRevealed] = createSignal<{ readonly id: string } | null>(null)
  const expand = (id: string, open: boolean) =>
    setExpanded((current) => {
      const next = new Set(current)
      if (open) next.add(id)
      else next.delete(id)
      return next
    })
  return {
    expanded,
    expand,
    toggle: (id) => expand(id, !expanded().has(id)),
    revealed,
    reveal: (id) => {
      expand(id, true)
      setRevealed({ id })
    },
  }
}
