import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { ApiError } from "../../src/lib/api/errors"
import type { CreatePoolInput, UpdatePoolInput } from "../../src/lib/api/pools"
import type { AccountView, PoolView } from "../../src/lib/api/types"
import { PoolFormDialog } from "../../src/routes/pools/PoolFormDialog"
import { fire, typeInto } from "../support/dom"

/**
 * The overflow is one of the pool's **members**, held back from the policy — never a way out of
 * the pool. Candidates are `pool_members ∩ key_scope` and nothing widens that, so a form that
 * offers a non-member as the overflow is offering the operator a scope leak the API will refuse
 * (`overflow_not_member`, `400`). These assert the form cannot compose that request at all.
 *
 * Mounted through the real `Modal`/`Portal` stack; `dispose` always runs, because `Portal`
 * content lives under a `document.body` shared by every test in this process.
 */
function withMount(props: Parameters<typeof PoolFormDialog>[0], run: () => void): void {
  const container = document.createElement("div")
  document.body.appendChild(container)
  const dispose = render(() => <PoolFormDialog {...props} />, container)
  try {
    run()
  } finally {
    dispose()
    container.remove()
  }
}

function account(
  id: string,
  label: string,
  tuning: { readonly weight: number; readonly priority: number } = { weight: 100, priority: 0 },
): AccountView {
  return {
    id,
    label,
    provider: "zai",
    status: "active",
    hasCredential: true,
    configDir: null,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: tuning.weight,
    priority: tuning.priority,
    billing: "metered",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-07-24T12:00:00.000Z",
    updatedAt: "2026-07-24T12:00:00.000Z",
  }
}

const SUB = account("11111111-1111-4111-8111-111111111111", "claude-sub")
const PAID = account("22222222-2222-4222-8222-222222222222", "paid-api-key")
const CORP = account("33333333-3333-4333-8333-333333333333", "corp-key", {
  weight: 7,
  priority: 3,
})

/** Whatever the pool stores for a member, which is not what the account itself carries. */
const TUNED: Readonly<Record<string, { readonly weight: number; readonly priority: number }>> = {
  [SUB.id]: { weight: 300, priority: 1 },
  [PAID.id]: { weight: 25, priority: 2 },
}

function pool(members: readonly AccountView[], overflowAccountId: string | null): PoolView {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    name: "team",
    policy: "sticky",
    overflowAccountId,
    members: members.map((member) => ({
      accountId: member.id,
      label: member.label,
      provider: member.provider,
      status: member.status,
      weight: TUNED[member.id]?.weight ?? 100,
      priority: TUNED[member.id]?.priority ?? 0,
    })),
    createdAt: "2026-07-24T12:00:00.000Z",
    updatedAt: "2026-07-24T12:00:00.000Z",
    revision: "2026-07-24T12:00:00.000Z",
  }
}

function base(overrides: Partial<Parameters<typeof PoolFormDialog>[0]> = {}) {
  return {
    open: true,
    pool: null,
    accounts: [SUB, PAID, CORP],
    busy: false,
    error: null,
    onSubmit: () => {},
    onClose: () => {},
    ...overrides,
  }
}

const selectWhoseOptionsInclude = (needle: string): HTMLSelectElement => {
  const select = Array.from(document.body.querySelectorAll("select")).find((candidate) =>
    Array.from(candidate.options).some((option) => option.textContent?.startsWith(needle)),
  )
  if (select === undefined) throw new Error(`no select offering "${needle}"`)
  return select
}

const overflowSelect = (): HTMLSelectElement => selectWhoseOptionsInclude("None")
const policySelect = (): HTMLSelectElement => selectWhoseOptionsInclude("round-robin")

const optionLabels = (): readonly string[] =>
  Array.from(overflowSelect().options).map((option) => option.textContent ?? "")

const memberCheckbox = (label: string): HTMLInputElement => {
  const found = Array.from(document.body.querySelectorAll<HTMLLabelElement>("label")).find(
    (element) => element.textContent?.includes(label),
  )
  const input = found?.querySelector("input[type=checkbox]")
  if (!(input instanceof HTMLInputElement)) throw new Error(`no member checkbox for ${label}`)
  return input
}

const tuningInput = (field: "weight" | "priority", label: string): HTMLInputElement => {
  const input = document.body.querySelector(`input[aria-label="${field} for ${label}"]`)
  if (!(input instanceof HTMLInputElement)) throw new Error(`no ${field} input for ${label}`)
  return input
}

const hasTuningInput = (field: "weight" | "priority", label: string): boolean =>
  document.body.querySelector(`input[aria-label="${field} for ${label}"]`) !== null

const nameInput = (): HTMLInputElement => {
  const label = Array.from(document.body.querySelectorAll("label")).find(
    (element) => element.textContent?.trim().startsWith("Name") === true,
  )
  const input = label === null ? null : document.getElementById(label?.htmlFor ?? "")
  if (!(input instanceof HTMLInputElement)) throw new Error("no name input")
  return input
}

function submitForm(): void {
  const form = document.body.querySelector("form")
  if (!(form instanceof HTMLFormElement)) throw new Error("form not rendered")
  fire(form, "submit")
}

describe("PoolFormDialog overflow", () => {
  test("offers only the pool's members — a non-member is not a choice at all", () => {
    withMount(base({ pool: pool([SUB, PAID], PAID.id) }), () => {
      expect(optionLabels()).toEqual(["None", "claude-sub", "paid-api-key"])
      expect(optionLabels()).not.toContain("corp-key")
    })
  })

  test("says to add a member first when the pool holds none", () => {
    withMount(base(), () => {
      expect(optionLabels()).toEqual(["None — add a member first"])
    })
  })

  test("checking an account makes it eligible; unchecking it withdraws the designation", () => {
    let submitted: CreatePoolInput | undefined
    withMount(
      base({ pool: pool([SUB, PAID], PAID.id), onSubmit: (input) => (submitted = input) }),
      () => {
        expect(overflowSelect().value).toBe(PAID.id)

        memberCheckbox("paid-api-key").click()
        expect(optionLabels()).toEqual(["None", "claude-sub"])
        expect(overflowSelect().value).toBe("")

        submitForm()
        expect(submitted?.overflowAccountId).toBeNull()
        expect(submitted?.members).toEqual([{ accountId: SUB.id, weight: 300, priority: 1 }])
      },
    )
  })

  test("a pool's stored overflow is the one shown, not the first option", () => {
    // Solid spreads `value` onto the `<select>` before its options exist, so this is only true
    // because `SelectField` re-applies it — without that the operator reads "None" off a pool
    // that has an overflow, and reads "sticky" off a `round-robin` pool.
    withMount(base({ pool: pool([SUB, PAID], PAID.id) }), () => {
      expect(overflowSelect().value).toBe(PAID.id)
      expect(policySelect().value).toBe("sticky")
    })
    withMount(base({ pool: { ...pool([SUB, PAID], PAID.id), policy: "round-robin" } }), () => {
      expect(policySelect().value).toBe("round-robin")
    })
  })

  test("a stored overflow the pool no longer holds is never re-sent", () => {
    // The shape migration 0010 backfills. Until an operator saves, the form must not offer it
    // back as if it were valid.
    let submitted: CreatePoolInput | undefined
    withMount(
      base({ pool: pool([SUB], CORP.id), onSubmit: (input) => (submitted = input) }),
      () => {
        expect(optionLabels()).toEqual(["None", "claude-sub"])
        expect(overflowSelect().value).toBe("")

        submitForm()
        expect(submitted?.overflowAccountId).toBeNull()
      },
    )
  })

  test("a member kept as the overflow round-trips unchanged", () => {
    let submitted: CreatePoolInput | undefined
    withMount(
      base({ pool: pool([SUB, PAID], PAID.id), onSubmit: (input) => (submitted = input) }),
      () => {
        submitForm()
        expect(submitted?.overflowAccountId).toBe(PAID.id)
        expect(submitted?.members).toEqual([
          { accountId: SUB.id, weight: 300, priority: 1 },
          { accountId: PAID.id, weight: 25, priority: 2 },
        ])
      },
    )
  })
})

/**
 * `members` **replaces** the whole set, so every save restates every member's weight and
 * priority. A form that sent only ids would hand the API a half-stated membership, and renaming
 * a pool would silently re-flatten a `weighted` one and re-order a `priority-failover` one —
 * routing changing because someone fixed a typo in a name.
 */
describe("PoolFormDialog membership tuning", () => {
  test("renaming a pool round-trips every member's weight and priority untouched", () => {
    let submitted: CreatePoolInput | undefined
    withMount(
      base({ pool: pool([SUB, PAID], null), onSubmit: (input) => (submitted = input) }),
      () => {
        typeInto(nameInput(), "team-eu")

        submitForm()
        expect(submitted?.name).toBe("team-eu")
        expect(submitted?.members).toEqual([
          { accountId: SUB.id, weight: 300, priority: 1 },
          { accountId: PAID.id, weight: 25, priority: 2 },
        ])
      },
    )
  })

  test("shows each member's stored numbers, not the account's own", () => {
    withMount(base({ pool: pool([SUB, PAID], null) }), () => {
      expect(tuningInput("weight", "claude-sub").value).toBe("300")
      expect(tuningInput("priority", "claude-sub").value).toBe("1")
      expect(tuningInput("weight", "paid-api-key").value).toBe("25")
      expect(tuningInput("priority", "paid-api-key").value).toBe("2")
    })
  })

  test("a number belongs to a membership, so a non-member has none to set", () => {
    withMount(base({ pool: pool([SUB], null) }), () => {
      expect(hasTuningInput("weight", "claude-sub")).toBe(true)
      expect(hasTuningInput("weight", "corp-key")).toBe(false)

      memberCheckbox("corp-key").click()
      expect(hasTuningInput("weight", "corp-key")).toBe(true)

      memberCheckbox("corp-key").click()
      expect(hasTuningInput("weight", "corp-key")).toBe(false)
    })
  })

  test("a newly added member starts from the account's own numbers, not from 100/0", () => {
    // The same value the API resolves an omitted field to, so the number on screen is the
    // number that gets stored.
    let submitted: CreatePoolInput | undefined
    withMount(base({ onSubmit: (input) => (submitted = input) }), () => {
      memberCheckbox("corp-key").click()
      expect(tuningInput("weight", "corp-key").value).toBe("7")
      expect(tuningInput("priority", "corp-key").value).toBe("3")

      submitForm()
      expect(submitted?.members).toEqual([{ accountId: CORP.id, weight: 7, priority: 3 }])
    })
  })

  test("editing one member's weight leaves every other member alone", () => {
    let submitted: CreatePoolInput | undefined
    withMount(
      base({ pool: pool([SUB, PAID], null), onSubmit: (input) => (submitted = input) }),
      () => {
        typeInto(tuningInput("weight", "claude-sub"), "450")
        typeInto(tuningInput("priority", "paid-api-key"), "9")

        submitForm()
        expect(submitted?.members).toEqual([
          { accountId: SUB.id, weight: 450, priority: 1 },
          { accountId: PAID.id, weight: 25, priority: 9 },
        ])
      },
    )
  })

  test("an emptied box holds its last value rather than collapsing to zero", () => {
    // `weight: 0` drops a member out of the weighted policy entirely. Clearing a field to retype
    // it must not mean that, so the draft is left alone until a real number arrives.
    let submitted: CreatePoolInput | undefined
    withMount(base({ pool: pool([SUB], null), onSubmit: (input) => (submitted = input) }), () => {
      typeInto(tuningInput("weight", "claude-sub"), "")
      submitForm()
      expect(submitted?.members).toEqual([{ accountId: SUB.id, weight: 300, priority: 1 }])
    })
  })

  test("names the number the chosen policy actually reads", () => {
    withMount(base({ pool: { ...pool([SUB], null), policy: "weighted" } }), () => {
      expect(document.body.textContent).toContain("weighted reads weight")
    })
    withMount(base({ pool: { ...pool([SUB], null), policy: "priority-failover" } }), () => {
      expect(document.body.textContent).toContain("priority-failover reads priority")
    })
    withMount(base({ pool: pool([SUB], null) }), () => {
      expect(document.body.textContent).toContain("This policy reads neither number")
    })
  })
})

describe("PoolFormDialog revision (#580)", () => {
  type Submitted = CreatePoolInput & Pick<UpdatePoolInput, "revision">
  const STALE = new ApiError(409, {
    message: 'pool "team" changed after this edit was loaded.',
    type: null,
    code: "pool_revision_conflict",
  })

  test("an edit sends back the revision it was seeded from; a create sends none", () => {
    let submitted: Submitted | undefined
    withMount(base({ pool: pool([SUB], null), onSubmit: (input) => (submitted = input) }), () => {
      submitForm()
      expect(submitted?.revision).toBe("2026-07-24T12:00:00.000Z")
    })
    withMount(base({ onSubmit: (input) => (submitted = input) }), () => {
      typeInto(nameInput(), "fresh")
      submitForm()
      expect(submitted).not.toHaveProperty("revision")
    })
  })

  const FRESH = { ...pool([SUB, PAID], null), revision: "2026-07-24T12:05:00.000Z" }

  /** A dialog whose pool and error move like the route's do: by poll, and by the mutation. */
  async function withLive(
    onReload: (live: {
      setPool: (next: PoolView) => void
      setError: (next: unknown) => void
    }) => Promise<void>,
    run: (
      submitted: () => Submitted | undefined,
      live: { setPool: (next: PoolView) => void },
    ) => Promise<void>,
  ): Promise<void> {
    const [current, setPool] = createSignal<PoolView>(pool([SUB], null))
    const [error, setError] = createSignal<unknown>(STALE)
    let submitted: Submitted | undefined
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <PoolFormDialog
          {...base({ onSubmit: (input) => (submitted = input) })}
          error={error()}
          onReload={() => onReload({ setPool, setError })}
          pool={current()}
        />
      ),
      container,
    )
    try {
      await run(() => submitted, { setPool })
    } finally {
      dispose()
      container.remove()
    }
  }

  const alertText = () => document.body.querySelector("[role=alert]")?.textContent ?? ""
  async function clickReload(): Promise<void> {
    const reload = Array.from(document.body.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Reload",
    )
    if (reload === undefined) throw new Error("no Reload action")
    reload.click()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  test("a stale save says the pool changed, and Reload re-seeds from the current pool", async () => {
    let reloads = 0
    await withLive(
      async ({ setPool, setError }) => {
        reloads += 1
        setPool(FRESH)
        setError(null)
      },
      async (submitted) => {
        expect(alertText()).toContain("This pool changed while you were editing it")
        await clickReload()

        expect(reloads).toBe(1)
        expect(document.body.querySelector("[role=alert]")).toBeNull()
        expect(memberCheckbox("paid-api-key").checked).toBe(true)
        submitForm()
        expect(submitted()?.revision).toBe("2026-07-24T12:05:00.000Z")
      },
    )
  })

  test("a poll bringing a newer copy mid-edit keeps the draft and the revision it was built on", async () => {
    await withLive(
      async () => {},
      async (submitted, { setPool }) => {
        typeInto(nameInput(), "renamed-by-me")
        setPool(FRESH)

        expect(nameInput().value).toBe("renamed-by-me")
        expect(memberCheckbox("paid-api-key").checked).toBe(false)
        submitForm()
        // The original revision goes back, so the server refuses the draft instead of letting it
        // overwrite the change it never saw.
        expect(submitted()?.revision).toBe("2026-07-24T12:00:00.000Z")
        expect(submitted()?.name).toBe("renamed-by-me")
      },
    )
  })

  test("a failed reload keeps the draft and the conflict, and says why", async () => {
    await withLive(
      async () => {
        throw new Error("network down")
      },
      async (submitted) => {
        typeInto(nameInput(), "renamed-by-me")
        await clickReload()

        expect(alertText()).toContain("This pool changed while you were editing it")
        expect(alertText()).toContain("The reload failed: network down")
        expect(nameInput().value).toBe("renamed-by-me")
        submitForm()
        expect(submitted()?.revision).toBe("2026-07-24T12:00:00.000Z")
      },
    )
  })

  test("any other refusal still reads the server's own sentence", () => {
    const clash = new ApiError(409, {
      message: 'a pool named "team" exists',
      type: null,
      code: null,
    })
    withMount(base({ pool: pool([SUB], null), error: clash }), () => {
      expect(document.body.querySelector("[role=alert]")?.textContent).toBe(
        'a pool named "team" exists',
      )
    })
  })
})

describe("PoolFormDialog without the accounts list", () => {
  test("says the accounts did not load, and never that there are none", () => {
    withMount(base({ accounts: [], accountsLoaded: false, pool: pool([SUB], null) }), () => {
      const text = document.body.textContent
      expect(text).toContain("Accounts have not loaded")
      expect(text).not.toContain("No accounts exist yet")
    })
    withMount(base({ accounts: [], accountsLoaded: true }), () => {
      expect(document.body.textContent).toContain("No accounts exist yet")
    })
  })
})
