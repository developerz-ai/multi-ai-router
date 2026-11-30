import { afterEach, describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { ApiKeyView } from "../../src/lib/api/types"
import { KeyCardValue } from "../../src/routes/keys/KeyCardValue"

/**
 * The value on a key card (#559): masked until Reveal, copyable at any time, through the same
 * audited reveal as the dialog. Never shown-once; a refused clipboard says so and shows the value.
 */
const SECRET = "mar_live_abcd_SECRET"
const apiKey = { id: "key-1", name: "laptop", prefix: "mar_live_abcd" } as ApiKeyView
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")

afterEach(() => {
  if (originalClipboard === undefined) Reflect.deleteProperty(navigator, "clipboard")
  else Object.defineProperty(navigator, "clipboard", originalClipboard)
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function withValue(
  run: (container: HTMLElement, calls: readonly string[]) => Promise<void>,
): Promise<void> {
  const calls: string[] = []
  const container = document.createElement("div")
  document.body.appendChild(container)
  const fetchValue = async (key: ApiKeyView) => {
    calls.push(key.id)
    return SECRET
  }
  const dispose = render(
    () => <KeyCardValue apiKey={apiKey} claimCopy={() => () => true} fetchValue={fetchValue} />,
    container,
  )
  try {
    await run(container, calls)
  } finally {
    dispose()
    container.remove()
  }
}

function button(scope: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll("button")).find(
    (element) => element.textContent?.trim() === label,
  )
  if (!(found instanceof HTMLButtonElement)) throw new Error(`no button "${label}"`)
  return found
}

describe("KeyCardValue", () => {
  test("masked by default; Reveal shows the value, Hide drops it", () =>
    withValue(async (container) => {
      expect(container.textContent).toContain("mar_live_abcd…••••")
      expect(container.textContent).not.toContain(SECRET)

      button(container, "Reveal").click()
      await settle()
      expect(container.textContent).toContain(SECRET)

      button(container, "Hide").click()
      expect(container.textContent).not.toContain(SECRET)
    }))

  test("Copy from the masked state copies and forgets", () => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    })
    return withValue(async (container) => {
      button(container, "Copy").click()
      await settle()
      await settle()
      expect(written).toEqual([SECRET])
      expect(container.textContent).toContain("Copied to clipboard.")
      expect(container.textContent).not.toContain(SECRET)
    })
  })

  test("Hide during a pending copy wins: a late clipboard refusal does not unmask the key", () => {
    let refuse: (reason: Error) => void = () => {}
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () =>
          new Promise<void>((_, reject) => {
            refuse = reject
          }),
      },
    })
    return withValue(async (container) => {
      button(container, "Reveal").click()
      await settle()
      button(container, "Copy").click()
      await settle()
      button(container, "Hide").click()
      refuse(new Error("denied"))
      await settle()
      await settle()
      expect(container.textContent).not.toContain(SECRET)
      expect(container.textContent).toContain("Could not copy")
    })
  })

  test("a card unmounted mid-copy never writes to the clipboard", async () => {
    const written: string[] = []
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    })
    let release: (value: string) => void = () => {}
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <KeyCardValue
          apiKey={apiKey}
          claimCopy={() => () => true}
          fetchValue={() => new Promise((resolve) => (release = resolve))}
        />
      ),
      container,
    )
    button(container, "Copy").click()
    dispose()
    container.remove()
    release(SECRET)
    await settle()
    await settle()
    expect(written).toEqual([])
  })

  test("a refused clipboard says so and shows the value for a manual copy", () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("denied")
        },
      },
    })
    return withValue(async (container, calls) => {
      button(container, "Copy").click()
      await settle()
      await settle()
      expect(container.textContent).toContain("Could not copy")
      expect(container.textContent).toContain(SECRET)
      expect(calls).toEqual(["key-1"])
    })
  })
})
