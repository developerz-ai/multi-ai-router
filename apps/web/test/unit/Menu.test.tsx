import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { Menu, type MenuItem } from "../../src/components/Menu"

function withMount(items: readonly MenuItem[], run: (container: HTMLElement) => void): void {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => <Menu items={items} label="More actions for claude-max-1" />,
    container,
  )
  try {
    run(container)
  } finally {
    dispose()
    container.remove()
  }
}

const trigger = (container: HTMLElement): HTMLButtonElement => {
  const button = container.querySelector<HTMLButtonElement>("button[aria-haspopup=menu]")
  if (button === null) throw new Error("menu trigger missing")
  return button
}
const menu = (container: HTMLElement) => container.querySelector<HTMLElement>("[role=menu]")
const items = (container: HTMLElement) => [
  ...container.querySelectorAll<HTMLButtonElement>("[role=menuitem]"),
]
const key = (target: Element, name: string) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }))

describe("Menu", () => {
  test("the trigger names the menu, is collapsed until pressed, and opens onto the first item", () => {
    withMount(
      [
        { id: "edit", label: "Edit", onSelect: () => {} },
        { id: "delete", label: "Delete…", tone: "danger", onSelect: () => {} },
      ],
      (container) => {
        const button = trigger(container)
        expect(button.getAttribute("aria-label")).toBe("More actions for claude-max-1")
        expect(button.getAttribute("aria-expanded")).toBe("false")
        expect(menu(container)).toBeNull()

        button.click()
        expect(button.getAttribute("aria-expanded")).toBe("true")
        expect(button.getAttribute("aria-controls")).toBe(menu(container)?.id ?? "missing")
        expect(items(container).map((item) => item.textContent)).toEqual(["Edit", "Delete…"])
        expect(document.activeElement === items(container)[0]).toBe(true)
        expect(items(container)[1]?.dataset.tone).toBe("danger")
      },
    )
  })

  test("arrows rove and wrap, Home and End jump, and a disabled item is skipped", () => {
    withMount(
      [
        { id: "a", label: "A", onSelect: () => {} },
        { id: "b", label: "B", disabled: true },
        { id: "c", label: "C", onSelect: () => {} },
      ],
      (container) => {
        trigger(container).click()
        const [a, b, c] = items(container)
        expect(b?.getAttribute("aria-disabled")).toBe("true")

        key(a as Element, "ArrowDown")
        expect(document.activeElement === c).toBe(true)
        key(c as Element, "ArrowDown")
        expect(document.activeElement === a).toBe(true)
        key(a as Element, "ArrowUp")
        expect(document.activeElement === c).toBe(true)
        key(c as Element, "Home")
        expect(document.activeElement === a).toBe(true)
        key(a as Element, "End")
        expect(document.activeElement === c).toBe(true)
        // Only the focused item is in the tab order: roving focus, one stop.
        expect(items(container).map((item) => item.tabIndex)).toEqual([-1, -1, 0])
      },
    )
  })

  test("ArrowUp on the closed trigger opens onto the last item", () => {
    withMount(
      [
        { id: "a", label: "A", onSelect: () => {} },
        { id: "z", label: "Z", onSelect: () => {} },
      ],
      (container) => {
        key(trigger(container), "ArrowUp")
        expect(document.activeElement === items(container)[1]).toBe(true)
      },
    )
  })

  test("Escape closes and returns focus to the trigger", () => {
    withMount([{ id: "a", label: "A", onSelect: () => {} }], (container) => {
      trigger(container).click()
      key(items(container)[0] as Element, "Escape")
      expect(menu(container)).toBeNull()
      expect(trigger(container).getAttribute("aria-expanded")).toBe("false")
      expect(document.activeElement === trigger(container)).toBe(true)
    })
  })

  test("selecting runs the item once, closes, and hands focus back before the action runs", () => {
    const seen: string[] = []
    let focusAtSelect: Element | null = null
    withMount(
      [
        {
          id: "edit",
          label: "Edit",
          onSelect: () => {
            seen.push("edit")
            focusAtSelect = document.activeElement
          },
        },
      ],
      (container) => {
        trigger(container).click()
        items(container)[0]?.click()
        expect(seen).toEqual(["edit"])
        expect(menu(container)).toBeNull()
        // A dialog the action opens takes focus from the trigger, and returns it there on close.
        expect(focusAtSelect === trigger(container)).toBe(true)
      },
    )
  })

  test("a disabled item does nothing when pressed and leaves the menu open", () => {
    let ran = false
    withMount(
      [
        { id: "a", label: "A", onSelect: () => {} },
        { id: "x", label: "X", disabled: true, onSelect: () => (ran = true) },
      ],
      (container) => {
        trigger(container).click()
        items(container)[1]?.click()
        expect(ran).toBe(false)
        expect(menu(container)).not.toBeNull()
      },
    )
  })

  test("a press outside closes it without stealing focus back", () => {
    withMount([{ id: "a", label: "A", onSelect: () => {} }], (container) => {
      trigger(container).click()
      document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }))
      expect(menu(container)).toBeNull()
    })
  })

  test("a mouse press on an item survives the focused one blurring first", async () => {
    let ran = 0
    const items: readonly MenuItem[] = [
      { id: "a", label: "A", onSelect: () => {} },
      { id: "b", label: "B", onSelect: () => ran++ },
    ]
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(() => <Menu items={items} label="More" />, container)
    try {
      trigger(container).click()
      // A browser blurs A on mousedown, and focus is nowhere until after the event's microtasks.
      ;(document.activeElement as HTMLElement).blur()
      await Promise.resolve()
      container.querySelector<HTMLButtonElement>('[data-item-id="b"]')?.click()
      expect(ran).toBe(1)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a press inside the menu does not count as outside", () => {
    withMount([{ id: "a", label: "A", onSelect: () => {} }], (container) => {
      trigger(container).click()
      menu(container)?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }))
      expect(menu(container)).not.toBeNull()
    })
  })

  test("pressing the trigger again closes it", () => {
    withMount([{ id: "a", label: "A", onSelect: () => {} }], (container) => {
      trigger(container).click()
      trigger(container).click()
      expect(menu(container)).toBeNull()
    })
  })
})

describe("Menu across a poll", () => {
  function mountLive(initial: readonly MenuItem[]) {
    const [list, setList] = createSignal<readonly MenuItem[]>(initial)
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(() => <Menu items={list()} label="More actions" />, container)
    return {
      container,
      setList,
      done: () => {
        dispose()
        container.remove()
      },
    }
  }

  test("fresh item objects with the same ids keep the focused button, and arrows still rove", () => {
    const build = (suffix: string): readonly MenuItem[] => [
      { id: "a", label: `A${suffix}`, onSelect: () => {} },
      { id: "b", label: `B${suffix}`, onSelect: () => {} },
    ]
    const live = mountLive(build(""))
    try {
      trigger(live.container).click()
      const first = items(live.container)[0]
      live.setList(build(" renamed"))
      expect(items(live.container)[0] === first).toBe(true)
      expect(document.activeElement === first).toBe(true)
      expect(first?.textContent).toBe("A renamed")
      key(first as Element, "ArrowDown")
      expect(document.activeElement === items(live.container)[1]).toBe(true)
    } finally {
      live.done()
    }
  })

  test("disabled is reactive: an item disabled by a poll is skipped", () => {
    const live = mountLive([
      { id: "a", label: "A", onSelect: () => {} },
      { id: "b", label: "B", onSelect: () => {} },
      { id: "c", label: "C", onSelect: () => {} },
    ])
    try {
      trigger(live.container).click()
      live.setList([
        { id: "a", label: "A", onSelect: () => {} },
        { id: "b", label: "B", disabled: true },
        { id: "c", label: "C", onSelect: () => {} },
      ])
      key(items(live.container)[0] as Element, "ArrowDown")
      expect(document.activeElement === items(live.container)[2]).toBe(true)
    } finally {
      live.done()
    }
  })

  test("an item prepended while open still lets End reach the last one", () => {
    const a: MenuItem = { id: "a", label: "A", onSelect: () => {} }
    const z: MenuItem = { id: "z", label: "Z", onSelect: () => {} }
    const live = mountLive([a, z])
    try {
      trigger(live.container).click()
      live.setList([{ id: "new", label: "New", onSelect: () => {} }, a, z])
      key(items(live.container)[1] as Element, "End")
      const all = items(live.container)
      expect(document.activeElement === all[all.length - 1]).toBe(true)
      key(all[2] as Element, "Home")
      expect(document.activeElement === all[0]).toBe(true)
    } finally {
      live.done()
    }
  })
})

describe("Menu when the focused item disappears", () => {
  test("focus moves to the nearest remaining enabled item", () => {
    const [list, setList] = createSignal<readonly MenuItem[]>([
      { id: "a", label: "A", onSelect: () => {} },
      { id: "b", label: "B", onSelect: () => {} },
      { id: "c", label: "C", onSelect: () => {} },
    ])
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(() => <Menu items={list()} label="More" />, container)
    try {
      trigger(container).click()
      key(items(container)[0] as Element, "ArrowDown")
      // B is focused; B goes away, A and C remain — the next one down takes focus.
      setList([
        { id: "a", label: "A", onSelect: () => {} },
        { id: "c", label: "C", onSelect: () => {} },
      ])
      expect((document.activeElement as HTMLElement | null)?.dataset.itemId).toBe("c")
      // C goes too, and nothing after it: the one before it takes focus.
      setList([{ id: "a", label: "A", onSelect: () => {} }])
      expect((document.activeElement as HTMLElement | null)?.dataset.itemId).toBe("a")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a poll that disables the focused item in place (same ids) moves focus off it at once", () => {
    const [list, setList] = createSignal<readonly MenuItem[]>([
      { id: "a", label: "A", onSelect: () => {} },
      { id: "b", label: "B", onSelect: () => {} },
      { id: "c", label: "C", onSelect: () => {} },
    ])
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(() => <Menu items={list()} label="More" />, container)
    try {
      trigger(container).click()
      key(items(container)[0] as Element, "ArrowDown")
      expect((document.activeElement as HTMLElement | null)?.dataset.itemId).toBe("b")
      setList([
        { id: "a", label: "A", onSelect: () => {} },
        { id: "b", label: "B", disabled: true },
        { id: "c", label: "C", onSelect: () => {} },
      ])
      // The ids never changed, and B's button is still mounted — focus must not stay on it.
      expect((document.activeElement as HTMLElement | null)?.dataset.itemId).toBe("c")
      expect(items(container)[1]?.tabIndex).toBe(-1)
      // Disabled in place with nothing below it: the one above takes focus.
      setList([
        { id: "a", label: "A", onSelect: () => {} },
        { id: "b", label: "B", disabled: true },
        { id: "c", label: "C", disabled: true },
      ])
      expect((document.activeElement as HTMLElement | null)?.dataset.itemId).toBe("a")
      // And every item disabled in place closes onto the trigger.
      setList([
        { id: "a", label: "A", disabled: true },
        { id: "b", label: "B", disabled: true },
        { id: "c", label: "C", disabled: true },
      ])
      expect(menu(container)).toBeNull()
      expect(document.activeElement === trigger(container)).toBe(true)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("with nothing pressable left, the menu closes onto its trigger", () => {
    const [list, setList] = createSignal<readonly MenuItem[]>([
      { id: "a", label: "A", onSelect: () => {} },
    ])
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(() => <Menu items={list()} label="More" />, container)
    try {
      trigger(container).click()
      setList([{ id: "x", label: "X", disabled: true }])
      expect(menu(container)).toBeNull()
      expect(document.activeElement === trigger(container)).toBe(true)
    } finally {
      dispose()
      container.remove()
    }
  })
})

describe("Menu with nothing pressable", () => {
  const allDisabled: readonly MenuItem[] = [{ id: "x", label: "X", disabled: true }]

  test("Escape on the open trigger closes it", () => {
    withMount(allDisabled, (container) => {
      trigger(container).click()
      expect(menu(container)).not.toBeNull()
      key(trigger(container), "Escape")
      expect(menu(container)).toBeNull()
      expect(document.activeElement === trigger(container)).toBe(true)
    })
  })

  test("focus leaving the menu closes it", async () => {
    const outside = document.createElement("button")
    document.body.appendChild(outside)
    try {
      const container = document.createElement("div")
      document.body.appendChild(container)
      const dispose = render(() => <Menu items={allDisabled} label="More" />, container)
      trigger(container).focus()
      trigger(container).click()
      outside.focus()
      await Promise.resolve()
      expect(menu(container)).toBeNull()
      dispose()
      container.remove()
    } finally {
      outside.remove()
    }
  })
})
