import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { KeyScopeView } from "../../src/lib/api/types"
import type { ScopeReachCounts } from "../../src/lib/key-scope"
import { KeyCardScope } from "../../src/routes/keys/KeyCardScope"

describe("KeyCardScope reach line", () => {
  const all: KeyScopeView = { kind: "all", poolIds: [], accountIds: [] }
  const pool: KeyScopeView = {
    kind: "pools",
    poolIds: ["pool-a", "pool-b"],
    accountIds: [],
  }
  const explicit: KeyScopeView = {
    kind: "accounts",
    poolIds: [],
    accountIds: ["11111111-1111-4111-8111-111111111111"],
  }
  const poolNames = new Map([
    ["pool-a", "Claude subs"],
    ["pool-b", "GPT pool"],
  ])

  function withReach(scope: KeyScopeView, reach: ScopeReachCounts, run: (text: string) => void) {
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => <KeyCardScope scope={scope} poolNames={poolNames} reach={reach} />,
      container,
    )
    try {
      const line = container.querySelector('[data-geometry="key-scope-reach"]')
      run(line?.textContent ?? "")
    } finally {
      dispose()
      container.remove()
    }
  }

  test("all scope shows the kind and deduplicated total and routable counts", () => {
    withReach(all, { total: 5, routable: 4 }, (text) => {
      expect(text).toContain("all accounts")
      expect(text).toContain("5 total")
      expect(text).toContain("4 routable")
      expect(text).not.toContain("No account routable")
    })
  })

  test("pool scope shows distinct counts, not the sum of overlapping pools", () => {
    withReach(pool, { total: 3, routable: 2 }, (text) => {
      expect(text).toContain("pool-scoped")
      expect(text).toContain("3 total")
      expect(text).toContain("2 routable")
    })
  })

  test("explicit account scope shows the kind and counts", () => {
    withReach(explicit, { total: 1, routable: 1 }, (text) => {
      expect(text).toContain("explicit accounts")
      expect(text).toContain("1 total")
      expect(text).toContain("1 routable")
    })
  })

  test("warns only when something is reachable but nothing is routable", () => {
    withReach(pool, { total: 2, routable: 0 }, (text) => {
      expect(text).toContain("No account routable")
      expect(text).toContain("2 total")
    })
    withReach(pool, { total: 0, routable: 0 }, (text) => {
      expect(text).not.toContain("No account routable")
    })
    withReach(pool, { total: 2, routable: 1 }, (text) => {
      expect(text).not.toContain("No account routable")
    })
  })
})
