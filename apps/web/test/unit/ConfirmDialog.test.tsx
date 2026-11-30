import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import { ConfirmDialog } from "../../src/components/ConfirmDialog"
import { ApiError } from "../../src/lib/api/errors"

/**
 * `dispose` always runs, even if the assertion throws — `Modal` renders
 * through a `Portal` directly under `document.body`, shared by every test in
 * this process, so a leaked mount would bleed into whichever test runs next.
 */
function withMount(props: Parameters<typeof ConfirmDialog>[0], run: () => void): void {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(() => <ConfirmDialog {...props} />, container)
  try {
    run()
  } finally {
    dispose()
    container.remove()
  }
}

describe("ConfirmDialog", () => {
  test("names exactly what breaks, one line per consequence — not a generic warning", () => {
    withMount(
      {
        open: true,
        title: "Delete account",
        subject: "prod-claude-1",
        consequences: [
          "Every key scoped only to this account stops routing.",
          "Usage history for this account is kept, not deleted.",
        ],
        confirmLabel: "Delete",
        onConfirm: () => {},
        onClose: () => {},
      },
      () => {
        const text = document.body.textContent ?? ""
        expect(text).toContain("Every key scoped only to this account stops routing.")
        expect(text).toContain("Usage history for this account is kept, not deleted.")
        expect(text.toLowerCase()).not.toContain("cannot be undone")
      },
    )
  })

  test("renders the server's own rejection sentence when a 409 comes back, not a bare status", () => {
    withMount(
      {
        open: true,
        title: "Delete pool",
        subject: "default-pool",
        consequences: ["Every key scoped to this pool would lose its candidates."],
        confirmLabel: "Delete",
        error: new ApiError(409, {
          message: "3 keys still scope to this pool: ci, staging, prod",
          type: "invalid_request_error",
          code: "pool_in_use",
        }),
        onConfirm: () => {},
        onClose: () => {},
      },
      () => {
        const text = document.body.textContent ?? ""
        expect(text).toContain("The router refused")
        expect(text).toContain("3 keys still scope to this pool: ci, staging, prod")
      },
    )
  })

  test("shows no rejection panel when there is no error", () => {
    withMount(
      {
        open: true,
        title: "Delete key",
        subject: "ci",
        consequences: ["Clients presenting this key are refused immediately."],
        confirmLabel: "Delete",
        onConfirm: () => {},
        onClose: () => {},
      },
      () => {
        expect(document.body.querySelector('[role="alert"]')).toBeNull()
      },
    )
  })

  test("while busy it cannot be dismissed — Escape, scrim, close and Cancel all hold it open", () => {
    // Dismissed mid-flight, the caller reset the pending mutation and the 409 sentence naming
    // what blocked the delete arrived at a dialog that no longer existed.
    let closes = 0
    withMount(
      {
        open: true,
        busy: true,
        title: "Delete account",
        subject: "prod-claude-1",
        consequences: ["Every key scoped only to this account stops routing."],
        confirmLabel: "Delete",
        onConfirm: () => {},
        onClose: () => closes++,
      },
      () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
        const close = document.body.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
        close?.click()
        const cancel = [...document.body.querySelectorAll("button")].find(
          (button) => button.textContent?.trim() === "Cancel",
        )
        cancel?.click()
        expect(close?.disabled).toBe(true)
        expect(cancel?.disabled).toBe(true)
        expect(closes).toBe(0)
      },
    )
  })

  test("confirmDisabled locks only the confirm: Cancel still closes, the press does nothing", () => {
    let confirms = 0
    let closes = 0
    withMount(
      {
        open: true,
        confirmDisabled: true,
        title: "Delete account",
        subject: "prod-claude-1",
        consequences: ["Pool membership could not be read."],
        confirmLabel: "Delete",
        onConfirm: () => confirms++,
        onClose: () => closes++,
      },
      () => {
        const buttons = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
        const confirm = buttons.find((button) => button.textContent?.trim() === "Delete")
        const cancel = buttons.find((button) => button.textContent?.trim() === "Cancel")
        expect(confirm?.disabled).toBe(true)
        confirm?.click()
        expect(confirms).toBe(0)
        expect(cancel?.disabled).toBe(false)
        cancel?.click()
        expect(closes).toBe(1)
      },
    )
  })

  test("once settled it closes on Escape again", () => {
    let closes = 0
    withMount(
      {
        open: true,
        busy: false,
        title: "Delete account",
        subject: "prod-claude-1",
        consequences: ["Every key scoped only to this account stops routing."],
        confirmLabel: "Delete",
        onConfirm: () => {},
        onClose: () => closes++,
      },
      () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
        expect(closes).toBe(1)
      },
    )
  })
})
