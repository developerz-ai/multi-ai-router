import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { AccountView, PoolView } from "../../src/lib/api/types"
import { AccountDeleteDialog } from "../../src/routes/accounts/AccountDeleteDialog"
import type { PoolMembership } from "../../src/routes/accounts/account-cells"

const ACCOUNT = { id: "a", label: "claude-1", status: "active" } as AccountView

function mount(
  pools: PoolMembership,
  onConfirm: () => void,
  onRetryPools: () => void = () => {},
): () => void {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(
    () => (
      <AccountDeleteDialog
        account={ACCOUNT}
        busy={false}
        error={null}
        onClose={() => {}}
        onConfirm={onConfirm}
        onRetryPools={onRetryPools}
        pools={pools}
      />
    ),
    container,
  )
  return () => {
    dispose()
    container.remove()
  }
}

const confirm = () =>
  [...document.body.querySelectorAll("button")].find((b) => b.textContent === "Delete account")

describe("AccountDeleteDialog", () => {
  test("confirm does nothing until pool membership is known", () => {
    let confirmed = 0
    const unmount = mount("loading", () => (confirmed += 1))
    try {
      expect(confirm()?.disabled).toBe(true)
      confirm()?.click()
      expect(confirmed).toBe(0)
      expect(document.body.textContent).toContain("Reading pool membership")
    } finally {
      unmount()
    }
  })

  test("a failed pools read keeps the confirm locked and offers Retry", () => {
    let confirmed = 0
    let retried = 0
    const unmount = mount(
      "failed",
      () => (confirmed += 1),
      () => (retried += 1),
    )
    try {
      expect(confirm()?.disabled).toBe(true)
      confirm()?.click()
      expect(confirmed).toBe(0)
      const retry = [...document.body.querySelectorAll("button")].find(
        (b) => b.textContent === "Retry loading pools",
      )
      retry?.click()
      expect(retried).toBe(1)
    } finally {
      unmount()
    }
  })

  test("once known, the confirm names the pool and goes through", () => {
    let confirmed = 0
    const pools = [
      { name: "claude-max", members: [{ accountId: "a" }, { accountId: "b" }] },
    ] as unknown as readonly PoolView[]
    const unmount = mount(pools, () => (confirmed += 1))
    try {
      expect(document.body.textContent).toContain("claude-max (drops to 1 of 2 members)")
      confirm()?.click()
      expect(confirmed).toBe(1)
    } finally {
      unmount()
    }
  })
})
