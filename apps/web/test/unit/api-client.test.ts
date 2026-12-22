import { describe, expect, test } from "bun:test"
import { fetchSession, logout } from "../../src/lib/api/auth"
import { buildInit, buildPath, CSRF_HEADER, isMutating, request } from "../../src/lib/api/client"
import { clearSession, sessionLost, startSession, takenOverBy } from "../../src/lib/api/session"
import type { SessionView } from "../../src/lib/api/types"

// Transport rules, asserted without a network. The load-bearing one is the CSRF
// header: the admin guard rejects a mutation that arrives without it, so a
// regression here breaks every write in the console at once.

describe("buildPath", () => {
  test("prefixes the admin base the API actually mounts", () => {
    expect(buildPath("/accounts")).toBe("/api/admin/accounts")
  })

  test("drops absent filters rather than serialising them", () => {
    expect(buildPath("/accounts", { status: undefined, provider: undefined })).toBe(
      "/api/admin/accounts",
    )
    expect(buildPath("/accounts", { status: "exhausted", provider: undefined })).toBe(
      "/api/admin/accounts?status=exhausted",
    )
  })

  test("encodes values", () => {
    expect(buildPath("/accounts", { provider: "openai-compatible" })).toBe(
      "/api/admin/accounts?provider=openai-compatible",
    )
  })
})

describe("buildPath repeated params", () => {
  test("an array is appended once per value, never joined", () => {
    expect(buildPath("/usage", { owner: ["alice", "bob"] })).toBe(
      "/api/admin/usage?owner=alice&owner=bob",
    )
  })

  test("empty values and empty lists are dropped", () => {
    expect(buildPath("/usage", { owner: ["alice", ""], tool: [], model: undefined })).toBe(
      "/api/admin/usage?owner=alice",
    )
    expect(buildPath("/usage", { owner: [""] })).toBe("/api/admin/usage")
  })

  test("scalars and lists mix", () => {
    expect(buildPath("/usage", { window: "7d", model: ["a b", "c"] })).toBe(
      "/api/admin/usage?window=7d&model=a+b&model=c",
    )
  })
})

describe("isMutating", () => {
  test("GET is the only read", () => {
    expect(isMutating("GET")).toBe(false)
    for (const method of ["POST", "PATCH", "DELETE"] as const) {
      expect(isMutating(method)).toBe(true)
    }
  })
})

describe("buildInit", () => {
  test("every mutating method carries the CSRF token", () => {
    for (const method of ["POST", "PATCH", "DELETE"] as const) {
      const headers = buildInit(method, undefined, "token-abc").headers as Record<string, string>
      expect(headers[CSRF_HEADER]).toBe("token-abc")
    }
  })

  test("a read does not", () => {
    const headers = buildInit("GET", undefined, "token-abc").headers as Record<string, string>
    expect(headers[CSRF_HEADER]).toBeUndefined()
  })

  test("the session cookie rides along — same origin, no CORS layer", () => {
    expect(buildInit("GET", undefined, null).credentials).toBe("same-origin")
  })

  test("a body is JSON and declares itself as such", () => {
    const init = buildInit("POST", { label: "claude-max-01" }, "t")
    expect(init.body).toBe('{"label":"claude-max-01"}')
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json")
  })

  test("no body means no content-type", () => {
    const init = buildInit("POST", undefined, "t")
    expect(init.body).toBeUndefined()
    expect((init.headers as Record<string, string>)["content-type"]).toBeUndefined()
  })
})

describe("request before the session read has landed", () => {
  test("a mutation waits for the session's CSRF token instead of going out without one", async () => {
    const originalFetch = globalThis.fetch
    clearSession()
    const sent: { method: string; path: string; csrf: string | null }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      sent.push({ method: init?.method ?? "GET", path, csrf: headers[CSRF_HEADER] ?? null })
      if (path.endsWith("/auth/session")) {
        return Response.json({ username: "admin", csrfToken: "token-1" })
      }
      return Response.json({ ok: true })
    }) as typeof fetch
    try {
      await request({ method: "POST", path: "/accounts/acc-1/recheck" })
      expect(sent.map((call) => `${call.method} ${call.path}`)).toEqual([
        "GET /api/admin/auth/session",
        "POST /api/admin/accounts/acc-1/recheck",
      ])
      expect(sent[1]?.csrf).toBe("token-1")
    } finally {
      globalThis.fetch = originalFetch
      clearSession()
    }
  })

  test("login is the one mutation that never waits — it is what issues the session", async () => {
    const originalFetch = globalThis.fetch
    clearSession()
    const paths: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      paths.push(String(input))
      return Response.json({ username: "admin", csrfToken: "token-2" })
    }) as typeof fetch
    try {
      await request({ method: "POST", path: "/auth/login", body: { password: "x" } })
      expect(paths).toEqual(["/api/admin/auth/login"])
    } finally {
      globalThis.fetch = originalFetch
      clearSession()
    }
  })
})

describe("a mutation refused for a stale CSRF token", () => {
  /** Whose session the shared cookie names. */
  let signedInNow = "admin"

  /** A router whose session was re-minted elsewhere: only `current` passes the guard. */
  async function refusedOnce(
    current: string,
    code: string,
    run: (calls: string[]) => Promise<void>,
    cookieOf = "admin",
  ): Promise<void> {
    signedInNow = cookieOf
    const originalFetch = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get(CSRF_HEADER)
      calls.push(`${init?.method} ${String(input).replace("/api/admin", "")} ${token}`)
      if (String(input).endsWith("/auth/session")) {
        return Response.json({ username: signedInNow, csrfToken: current })
      }
      return token === "fresh"
        ? Response.json({ ok: true })
        : Response.json({ error: { message: "refused", type: "t", code } }, { status: 403 })
    }) as typeof fetch
    startSession({ username: "admin", csrfToken: "stale" } as SessionView)
    try {
      await run(calls)
    } finally {
      globalThis.fetch = originalFetch
      clearSession()
    }
  }
  const recheck = () => request({ method: "POST", path: "/accounts/recheck" })

  test("re-reads the session and is sent again under the fresh token", async () => {
    await refusedOnce("fresh", "csrf_token_invalid", async (calls) => {
      expect(await recheck()).toEqual({ ok: true })
      expect(calls).toEqual([
        "POST /accounts/recheck stale",
        "GET /auth/session null",
        "POST /accounts/recheck fresh",
      ])
    })
  })

  test("two at once share one session read", async () => {
    await refusedOnce("fresh", "csrf_token_invalid", async (calls) => {
      await Promise.all([recheck(), recheck()])
      expect(calls.filter((call) => call.startsWith("GET"))).toHaveLength(1)
      expect(calls.filter((call) => call.endsWith("fresh"))).toHaveLength(2)
    })
  })

  test("is sent at most twice, however the second one is answered", async () => {
    await refusedOnce("also-refused", "csrf_token_invalid", async (calls) => {
      await expect(recheck()).rejects.toThrow("refused")
      expect(calls.filter((call) => call.startsWith("POST"))).toHaveLength(2)
    })
  })

  test("is not resent as somebody else: another operator signed in behind this tab", async () => {
    await refusedOnce(
      "fresh",
      "csrf_token_invalid",
      async (calls) => {
        const changes = () => calls.filter((call) => call.startsWith("POST"))
        await expect(recheck()).rejects.toThrow("now signed in as second.operator")
        expect(calls).toEqual(["POST /accounts/recheck stale", "GET /auth/session null"])
        // The view is still the first operator's: nothing it reads or presses next may adopt the
        // other session, not even the shell's own session read.
        await request({ method: "GET", path: "/pools" }).catch(() => {})
        await expect(recheck()).rejects.toThrow("now signed in as second.operator")
        expect((await fetchSession()).username).toBe("second.operator")
        await expect(recheck()).rejects.toThrow("now signed in as second.operator")
        expect(changes()).toEqual(["POST /accounts/recheck stale"])
      },
      "second.operator",
    )
  })

  test("a session read alone finds the other operator, before any change is pressed", async () => {
    await refusedOnce(
      "fresh",
      "csrf_token_invalid",
      async (calls) => {
        await fetchSession()
        await expect(recheck()).rejects.toThrow("now signed in as second.operator")
        expect(calls.filter((call) => call.startsWith("POST"))).toEqual([])
      },
      "second.operator",
    )
  })

  test("a refused sign out does not forget whose tab it is", async () => {
    await refusedOnce(
      "fresh",
      "csrf_token_invalid",
      async (calls) => {
        await expect(logout()).rejects.toThrow("now signed in as second.operator")
        await expect(recheck()).rejects.toThrow("now signed in as second.operator")
        expect(calls.filter((call) => call.startsWith("POST"))).toEqual(["POST /auth/logout stale"])
      },
      "second.operator",
    )
  })

  test("the first operator signing in again lifts it; so does a sign-in on this tab", async () => {
    const other = "second.operator"
    await refusedOnce("fresh", "csrf_token_invalid", async () => {
      signedInNow = other
      await expect(recheck()).rejects.toThrow(`now signed in as ${other}`)
      signedInNow = "admin"
      expect(await recheck()).toEqual({ ok: true })
    })
    await refusedOnce("fresh", "csrf_token_invalid", async () => {
      signedInNow = other
      await expect(recheck()).rejects.toThrow(`now signed in as ${other}`)
      startSession({ username: other, csrfToken: "fresh" } as SessionView)
      expect(await recheck()).toEqual({ ok: true })
    })
  })

  test("any other 403 is final: only this code proves the write did not run", async () => {
    await refusedOnce("fresh", "scope_violation", async (calls) => {
      await expect(recheck()).rejects.toThrow("refused")
      expect(calls).toEqual(["POST /accounts/recheck stale"])
    })
  })
})

describe("an answer asked for before somebody signed out and in on this tab", () => {
  const ALICE = { username: "alice", csrfToken: "alices" } as SessionView
  const BOB = { username: "bob", csrfToken: "bobs" } as SessionView

  /** Alice asks, she signs out and Bob signs in here, and only then does her answer arrive. */
  async function answeredLate(
    ask: () => Promise<unknown>,
    answer: () => Response,
    then: (calls: string[], asked: Promise<unknown>) => Promise<void>,
  ): Promise<void> {
    const originalFetch = globalThis.fetch
    const calls: string[] = []
    let land = () => {}
    const held = new Promise<void>((resolve) => {
      land = resolve
    })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const token = new Headers(init?.headers).get(CSRF_HEADER)
      calls.push(`${init?.method} ${String(input).replace("/api/admin", "")} ${token}`)
      if (calls.length > 1) {
        return Response.json(String(input).endsWith("/auth/session") ? BOB : { ok: true })
      }
      await held
      return answer()
    }) as typeof fetch
    startSession(ALICE)
    try {
      const asked = ask()
      asked.catch(() => {})
      await Promise.resolve()
      clearSession()
      startSession(BOB)
      land()
      await then(calls, asked)
    } finally {
      globalThis.fetch = originalFetch
      clearSession()
    }
  }
  const write = () => request({ method: "POST", path: "/accounts/recheck" })
  const refusal = (status: number, code: string) => () =>
    Response.json({ error: { message: "refused", type: "t", code } }, { status })

  test("a refused change is not resent under the new session", () =>
    answeredLate(write, refusal(403, "csrf_token_invalid"), async (calls, asked) => {
      await expect(asked).rejects.toThrow("so it was not made")
      expect(calls).toEqual(["POST /accounts/recheck alices"])
      expect(await write()).toEqual({ ok: true })
      expect(calls.at(-1)).toBe("POST /accounts/recheck bobs")
    }))

  test("a change pressed just before the sign-in is not sent with the new token", async () => {
    const originalFetch = globalThis.fetch
    let sent = 0
    globalThis.fetch = (async () => {
      sent += 1
      return Response.json({ ok: true })
    }) as unknown as typeof fetch
    startSession(ALICE)
    try {
      const asked = write()
      startSession(BOB)
      await expect(asked).rejects.toThrow("so it was not made")
      expect(sent).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
      clearSession()
    }
  })

  test("a session read neither closes the new console nor takes its token", () =>
    answeredLate(
      fetchSession,
      () => Response.json(ALICE),
      async (calls, asked) => {
        await asked
        expect(takenOverBy()).toBeNull()
        expect(await write()).toEqual({ ok: true })
        expect(calls).toEqual(["GET /auth/session null", "POST /accounts/recheck bobs"])
      },
    ))

  test("a 401 does not sign the new operator out", () =>
    answeredLate(
      () => request({ method: "GET", path: "/pools" }),
      refusal(401, "unauthorized"),
      async (_calls, asked) => {
        await expect(asked).rejects.toThrow("refused")
        await Promise.resolve()
        expect(sessionLost()).toBe(false)
      },
    ))
})
