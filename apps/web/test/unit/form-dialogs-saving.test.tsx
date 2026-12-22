import { describe, expect, test } from "bun:test"
import { flush } from "solid-js"
import { render } from "solid-js/web"
import { AccountEditDialog } from "../../src/routes/accounts/AccountEditDialog"
import { AccountFormDialog } from "../../src/routes/accounts/AccountFormDialog"
import { KeyFormDialog } from "../../src/routes/keys/KeyFormDialog"
import { PoolFormDialog } from "../../src/routes/pools/PoolFormDialog"
import { account, HTTP_PROVIDER } from "../support/account-edit"
import { DomEvent } from "../support/solid-plugin"

/**
 * A form dialog closes when its save settles. Dismissed before that, the save's answer closed
 * whatever form was open by then, and a refusal had no dialog left to say why.
 */
const DIALOGS = {
  AccountEditDialog: (busy: boolean, onClose: () => void) => (
    <AccountEditDialog
      account={account()}
      busy={busy}
      error={null}
      onClose={onClose}
      onSubmit={() => {}}
      open
      provider={HTTP_PROVIDER}
    />
  ),
  AccountFormDialog: (busy: boolean, onClose: () => void) => (
    <AccountFormDialog
      busy={busy}
      error={null}
      onClose={onClose}
      onSubmit={() => {}}
      open
      providers={[HTTP_PROVIDER]}
    />
  ),
  KeyFormDialog: (busy: boolean, onClose: () => void) => (
    <KeyFormDialog
      accounts={[account()]}
      apiKey={null}
      busy={busy}
      error={null}
      onClose={onClose}
      onSubmit={() => {}}
      open
      pools={[]}
      successorOf={null}
    />
  ),
  PoolFormDialog: (busy: boolean, onClose: () => void) => (
    <PoolFormDialog
      accounts={[account()]}
      busy={busy}
      error={null}
      onClose={onClose}
      onSubmit={() => {}}
      open
      pool={null}
    />
  ),
}

function dismissals(dialog: keyof typeof DIALOGS, busy: boolean): number {
  let closed = 0
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(() => DIALOGS[dialog](busy, () => (closed += 1)), container)
  try {
    flush()
    const escapeKey = new DomEvent("keydown", { bubbles: true, cancelable: true })
    Object.defineProperty(escapeKey, "key", { value: "Escape" })
    document.dispatchEvent(escapeKey)
    document.querySelector<HTMLElement>('[role="dialog"] [aria-label="Close"]')?.click()
    const buttons = [...document.querySelectorAll<HTMLElement>('[role="dialog"] button')]
    buttons.find((button) => button.textContent?.trim() === "Cancel")?.click()
    return closed
  } finally {
    dispose()
    container.remove()
  }
}

describe("a form dialog holds until its save settles", () => {
  for (const name of Object.keys(DIALOGS) as (keyof typeof DIALOGS)[]) {
    test(name, () => {
      expect(dismissals(name, false)).toBe(3)
      expect(dismissals(name, true)).toBe(0)
    })
  }
})
