import { afterEach, describe, expect, test } from "bun:test"
import { clearSession } from "../../src/lib/api/session"
import {
  ACCOUNTS,
  button,
  type Call,
  CODE,
  connectAccount,
  field,
  gone,
  REQUEST,
  settle,
  stubAdmin,
  type Visit,
  visit,
} from "../support/connect-page"
import { fire, typeInto } from "../support/dom"

/**
 * `/connect`: a client asked for a key, and a person decides. What must hold: the page says what
 * Approve grants before it is pressed, what it says is what is sent, and every end says what to do
 * next.
 */

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  sessionStorage.clear()
  clearSession()
})

const LINK = `/connect?code=${CODE}`

const choose = async (root: HTMLElement, value: "all" | "pools" | "accounts") => {
  root.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)?.click()
  await settle()
}

const provider = (root: HTMLElement, id: string): HTMLInputElement => {
  const box = root.querySelector<HTMLInputElement>(`input[data-provider="${id}"]`)
  if (box === null) throw new Error(`no provider "${id}"`)
  return box
}

const target = (root: HTMLElement, label: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find(
    (tile) => tile.textContent?.includes(label) === true,
  )
  if (found === undefined) throw new Error(`no target "${label}"`)
  return found
}

const lifetime = (root: HTMLElement): HTMLSelectElement => {
  const select = root.querySelector<HTMLSelectElement>('select[name="lifetime"]')
  if (select === null) throw new Error("no lifetime")
  return select
}

const answer = (root: HTMLElement) =>
  root.querySelector("[data-connect-answer]")?.textContent?.replace(/\s+/g, " ") ?? ""

const approve = async (root: HTMLElement) => {
  const form = root.querySelector("form")
  if (form !== null) fire(form, "submit")
  await settle()
}

const sent = (calls: readonly Call[], verb: string) =>
  calls.filter((call) => call.method === "POST" && call.path.endsWith(`/${verb}`))

describe("the question", () => {
  test("shows who asks and the code, says what one click grants, and sends nothing by itself", async () => {
    const calls = stubAdmin()
    await visit(LINK, ({ root }) => {
      expect(root.querySelector("h1")?.textContent).toBe("Let lol use this router?")
      for (const fact of [CODE, "lol 1.7 (lol)", "dev@buildbox", "team", "203.0.113.7", "2m ago"]) {
        expect(root.textContent).toContain(fact)
      }
      expect(root.textContent).toContain("Signed in as dev")
      expect(root.textContent).toContain(
        "Approve only if you started this yourself. Check that your terminal shows this same code.",
      )
      expect(root.querySelectorAll('input[type="radio"]')).toHaveLength(3)
      const checked = root.querySelectorAll<HTMLInputElement>('input[type="radio"]:checked')
      expect([...checked].map((radio) => radio.value)).toEqual(["all"])
      expect(lifetime(root).value).toBe("90")
      expect(answer(root)).toContain(
        "lol will be able to use every account on this router for 90 days.",
      )
      expect(button(root, "Approve").disabled).toBe(false)
      expect(calls.filter((call) => call.method === "POST")).toEqual([])
      expect(field(root, "name").value).toBe("dev/lol@buildbox")
    })
  })

  test("approving as it opens is one click, and Everything says whose accounts that is", async () => {
    const calls = stubAdmin()
    await visit(LINK, async ({ root }) => {
      expect(root.textContent).toContain(
        "Every account on this router: other people's too, and accounts added later. Not the API keys it holds to hand out",
      )
      await approve(root)
      expect(sent(calls, "approve")).toEqual([
        {
          method: "POST",
          path: `/connect/${CODE}/approve`,
          body: { name: "dev/lol@buildbox", scope: { kind: "all" }, lifetimeDays: 90 },
        },
      ])
      expect(root.querySelector("h1")?.textContent).toBe("Done. Go back to your terminal.")
      expect(document.activeElement).toBe(root.querySelector("h1"))
      expect(root.textContent).toContain(
        "lol can now use every account on this router for 90 days.",
      )
      expect(root.textContent).toContain("dev/lol@buildbox")
    })
  })

  test("the key ends when the person says, or never", async () => {
    const calls = stubAdmin()
    await visit(LINK, async ({ root }) => {
      expect([...lifetime(root).options].map((option) => option.text)).toEqual([
        "30 days",
        "90 days",
        "1 year",
        "Never",
      ])
      lifetime(root).value = "never"
      fire(lifetime(root), "change")
      await settle()
      expect(answer(root)).toContain("every account on this router until you revoke it.")
      await approve(root)
      expect(sent(calls, "approve")[0]?.body).toMatchObject({ lifetimeDays: null })
    })
  })

  test("a provider's checkbox ticks its accounts, and shows when only some are", async () => {
    const calls = stubAdmin()
    await visit(LINK, async ({ root }) => {
      await choose(root, "accounts")
      expect(answer(root)).toContain("Choose at least one account.")
      expect(root.textContent).toContain("ChatGPT / Codex subscriptions")
      expect(root.textContent).toContain("OpenRouter")
      // Only a pool can hand out a leased key, so naming its account would grant nothing.
      expect(root.textContent).not.toContain("leased")

      const box = provider(root, "openai-oauth")
      box.click()
      await settle()
      expect(target(root, "gpt-1").getAttribute("aria-pressed")).toBe("true")
      expect(target(root, "gpt-2").getAttribute("aria-pressed")).toBe("true")
      expect([box.checked, box.indeterminate]).toEqual([true, false])

      target(root, "gpt-2").click()
      await settle()
      expect([box.checked, box.indeterminate]).toEqual([false, true])
      expect(answer(root)).toContain("lol will be able to use 1 account for 90 days.")

      target(root, "router-key").click()
      await settle()
      await approve(root)
      expect(sent(calls, "approve")[0]?.body).toEqual({
        name: "dev/lol@buildbox",
        scope: { kind: "accounts", accountIds: ["gpt-1", "router-key"] },
        lifetimeDays: 90,
      })
      expect(root.textContent).toContain("lol can now use 2 accounts for 90 days.")
    })
  })

  test("pools are chosen by name, and one that hands out raw keys says so", async () => {
    const calls = stubAdmin()
    await visit(LINK, async ({ root }) => {
      await choose(root, "pools")
      expect(target(root, "keys-to-lease").textContent).toContain("the client can read those keys")
      expect(target(root, "team").textContent).not.toContain("can read those keys")

      target(root, "empty").click()
      await settle()
      expect(answer(root)).toContain("There is no account in what you chose")
      expect(button(root, "Approve").disabled).toBe(true)

      target(root, "empty").click()
      target(root, "team").click()
      await settle()
      await approve(root)
      expect(sent(calls, "approve")[0]?.body).toMatchObject({
        scope: { kind: "pools", poolIds: ["team"] },
      })
    })
  })

  test("looking at another choice keeps the ticks, and sends only the one that is chosen", async () => {
    const calls = stubAdmin()
    await visit(LINK, async ({ root }) => {
      await choose(root, "accounts")
      target(root, "gpt-1").click()
      await choose(root, "pools")
      expect(button(root, "Approve").disabled).toBe(true)
      await choose(root, "accounts")
      expect(target(root, "gpt-1").getAttribute("aria-pressed")).toBe("true")
      await approve(root)
      expect(sent(calls, "approve")[0]?.body).toMatchObject({
        scope: { kind: "accounts", accountIds: ["gpt-1"] },
      })
    })
  })

  test("more accounts than one key can name is refused before it is sent", async () => {
    const many = Array.from({ length: 101 }, (_, index) => connectAccount(`g-${index}`, "groq"))
    const calls = stubAdmin({ "GET /accounts": () => Response.json(many) })
    await visit(LINK, async ({ root }) => {
      await choose(root, "accounts")
      provider(root, "groq").click()
      await settle()
      expect(answer(root)).toContain("at most 100 accounts, and this is 101")
      expect(button(root, "Approve").disabled).toBe(true)
      await approve(root)
      expect(sent(calls, "approve")).toEqual([])
    })
  })

  test("a choice that cannot answer now is said, and still allowed", async () => {
    stubAdmin()
    await visit(LINK, async ({ root }) => {
      await choose(root, "accounts")
      target(root, "gpt-2").click()
      await settle()
      expect(answer(root)).toContain("None of these accounts can answer right now")
      expect(button(root, "Approve").disabled).toBe(false)
    })
  })

  test("a taken name is said at the field, keeps every choice, and the next name goes through", async () => {
    const calls = stubAdmin({
      [`POST /connect/${CODE}/approve`]: ({ body }) => {
        const { name } = body as { name: string }
        return name === "dev/lol@buildbox"
          ? Response.json(
              { error: { message: `a key named "${name}" already exists`, code: "conflict" } },
              { status: 409 },
            )
          : Response.json({ id: "key-1", name })
      },
    })
    await visit(LINK, async ({ root }) => {
      await choose(root, "accounts")
      target(root, "gpt-1").click()
      await settle()
      await approve(root)

      const name = field(root, "name")
      const error = document.getElementById(name.getAttribute("aria-describedby") ?? "")
      expect(error?.textContent).toContain("already exists")
      expect(name.getAttribute("aria-invalid")).toBe("true")
      expect(document.activeElement).toBe(name)
      expect(target(root, "gpt-1").getAttribute("aria-pressed")).toBe("true")

      typeInto(name, "dev/lol@buildbox-2")
      await settle()
      expect(name.getAttribute("aria-invalid")).toBeNull()
      await approve(root)
      expect(sent(calls, "approve")[1]?.body).toEqual({
        name: "dev/lol@buildbox-2",
        scope: { kind: "accounts", accountIds: ["gpt-1"] },
        lifetimeDays: 90,
      })
      expect(root.querySelector("h1")?.textContent).toBe("Done. Go back to your terminal.")
    })
  })

  test("an account deleted meanwhile is not the name's fault, and is not sent again", async () => {
    let fleet = ACCOUNTS
    const calls = stubAdmin({
      "GET /accounts": () => Response.json(fleet),
      [`POST /connect/${CODE}/approve`]: () => {
        fleet = ACCOUNTS.filter((account) => account.id !== "gpt-1")
        return Response.json(
          { error: { message: "gpt-1 was deleted", code: "reference_deleted" } },
          { status: 409 },
        )
      },
    })
    await visit(LINK, async ({ root }) => {
      await choose(root, "accounts")
      provider(root, "openai-oauth").click()
      await settle()
      await approve(root)
      await settle()
      expect(answer(root)).toContain("gpt-1 was deleted")
      expect(field(root, "name").getAttribute("aria-invalid")).toBeNull()
      expect(answer(root)).toContain("lol will be able to use 1 account for 90 days.")
      await approve(root)
      expect(sent(calls, "approve")[1]?.body).toMatchObject({
        scope: { kind: "accounts", accountIds: ["gpt-2"] },
      })
    })
  })

  test("Deny makes no key and says so", async () => {
    const calls = stubAdmin()
    await visit(LINK, async ({ root }) => {
      button(root, "Deny").click()
      await settle()
      expect(sent(calls, "deny")).toHaveLength(1)
      expect(sent(calls, "approve")).toEqual([])
      expect(root.querySelector("h1")?.textContent).toBe("Denied. No key was made.")
    })
  })
})

describe("the code", () => {
  const enter = async ({ root }: Visit, typed: string) => {
    typeInto(field(root, "code"), typed)
    await approve(root)
  }

  test("without one there is a field for it, and any spelling opens the same page", async () => {
    stubAdmin()
    await visit("/connect", async (page) => {
      expect(page.root.querySelector("h1")?.textContent).toBe("Connect a client")
      expect(document.activeElement).toBe(field(page.root, "code"))
      await enter(page, "wdjb mjht")
      expect(page.where()).toBe(LINK)
      expect(page.root.querySelector("h1")?.textContent).toBe("Let lol use this router?")
    })
  })

  test("one that cannot be a code is refused at the field, and the router is not asked", async () => {
    const calls = stubAdmin()
    await visit("/connect", async (page) => {
      await enter(page, "hello")
      expect(page.root.querySelector('[role="alert"]')?.textContent).toContain("8 letters")
      expect(calls.some((call) => call.path.startsWith("/connect"))).toBe(false)
    })
  })

  test("a link with a broken code shows it in the field to correct", async () => {
    stubAdmin()
    await visit("/connect?code=WDJB-MJH", ({ root }) => {
      expect(field(root, "code").value).toBe("WDJB-MJH")
      expect(root.querySelector('[role="alert"]')?.textContent).toContain("not a code")
    })
  })

  test("a code that is over says what happened and what to do, and takes a new one", async () => {
    stubAdmin({ "GET /connect/BCDF-GHJK": gone })
    await visit("/connect?code=BCDF-GHJK", async (page) => {
      expect(page.root.querySelector("h1")?.textContent).toBe("This code does not work any more")
      expect(page.root.textContent).toContain("Run the same command again in your terminal")
      expect(document.activeElement).not.toBe(page.root.querySelector("h1"))
      await enter(page, "bcdf-ghjk")
      expect(page.root.querySelector('[role="alert"]')?.textContent).toContain("Start again")
      await enter(page, CODE)
      expect(page.root.querySelector("h1")?.textContent).toBe("Let lol use this router?")
    })
  })

  test("a code that ran out while choosing is over too, not an error to retry", async () => {
    stubAdmin({ [`POST /connect/${CODE}/approve`]: gone })
    await visit(LINK, async ({ root }) => {
      await choose(root, "all")
      await approve(root)
      expect(root.querySelector("h1")?.textContent).toBe("This code does not work any more")
      expect(document.activeElement).toBe(root.querySelector("h1"))
    })
  })

  test("at its deadline the router is asked, and its word ends the question", async () => {
    let over = false
    const last = { ...REQUEST, expiresAt: new Date(Date.now() + 100).toISOString() }
    const path = `GET /connect/${CODE}`
    const calls = stubAdmin({ [path]: () => (over ? gone() : Response.json(last)) })
    await visit(LINK, async ({ root }) => {
      await settle(200)
      // Past the deadline by this clock alone, which may be wrong: the question stays.
      expect(root.querySelector("h1")?.textContent).toBe("Let lol use this router?")
      over = true
      await settle(1_100)
      expect(calls.filter((call) => `${call.method} ${call.path}` === path)).toHaveLength(2)
      expect(root.querySelector("h1")?.textContent).toBe("This code does not work any more")
    })
  })

  test("a router that fails to answer is an error to retry, not a dead code", async () => {
    let broken = true
    stubAdmin({
      [`GET /connect/${CODE}`]: () =>
        broken ? new Response("{}", { status: 500 }) : Response.json(REQUEST),
    })
    await visit(LINK, async ({ root }) => {
      expect(root.querySelector('[role="alert"]')?.textContent).toContain("could not be read")
      broken = false
      button(root, "Try again").click()
      await settle()
      expect(root.querySelector("h1")?.textContent).toBe("Let lol use this router?")
    })
  })
})

describe("signed out", () => {
  /** A cookie that is not there until somebody signs in. */
  const signedOut = () => {
    let session = false
    const body = { username: "dev", csrfToken: "t", issuedAt: "", expiresAt: null }
    const calls = stubAdmin({
      "GET /auth/session": () =>
        session ? Response.json(body) : new Response("{}", { status: 401 }),
      "POST /auth/login": () => {
        session = true
        return Response.json(body)
      },
    })
    const signIn = () => {
      session = true
    }
    return { calls, signIn }
  }

  test("goes to the login page with its code, and a password brings it back", async () => {
    const { calls } = signedOut()
    await visit(LINK, async ({ root, where }) => {
      expect(where()).toBe(`/login?next=${encodeURIComponent(LINK)}`)
      expect(root.textContent).toContain("Sign in to answer the request from your terminal.")
      expect(calls.some((call) => call.path.startsWith("/connect"))).toBe(false)
      typeInto(field(root, "password"), "correct horse")
      await approve(root)
      expect(where()).toBe(LINK)
      expect(root.querySelector("h1")?.textContent).toBe("Let lol use this router?")
    })
  })

  test("single sign-on brings it back too, through the callback's `/`", async () => {
    const { signIn } = signedOut()
    const originalAssign = window.location.assign
    const left: string[] = []
    window.location.assign = (url: string | URL) => void left.push(String(url))
    try {
      await visit(LINK, ({ root }) => button(root, "Sign in with SSO").click())
    } finally {
      window.location.assign = originalAssign
    }
    expect(left).toEqual(["/api/admin/auth/oidc/start"])

    signIn()
    clearSession() // The provider's round trip is a new page.
    await visit("/", ({ root, where }) => {
      expect(where()).toBe(LINK)
      expect(root.querySelector("h1")?.textContent).toBe("Let lol use this router?")
    })
  })
})
