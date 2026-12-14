import { describe, expect, test } from "bun:test"
import type { ClientRelease } from "../../../src/providers/model-listing"
import { createClientReleaseLookup } from "../../../src/services/models"

/**
 * The release a listing is gated on, looked up rather than pinned. Production, 2026-12-14: the
 * Codex listing was asked with a hand-pinned `client_version=0.171.0`, so `gpt-6.3-astra`
 * (`minimal_client_version` `0.177.0`, shipped 2026-12-11) never reached either router's catalog
 * until someone bumped the pin and cut a release. Nothing here opens a socket.
 */

const RELEASE: ClientRelease = {
  name: "codex-cli",
  url: "https://registry.npmjs.org/@openai/codex/latest",
  read: (body) =>
    typeof body === "object" &&
    body !== null &&
    "version" in body &&
    typeof body.version === "string"
      ? body.version
      : null,
}

const START = Date.parse("2026-12-14T03:32:00.000Z")
const MINUTE = 60_000

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

interface Harness {
  readonly lookup: ReturnType<typeof createClientReleaseLookup>
  readonly asked: { url: string; init: RequestInit }[]
  readonly warnings: { msg: string; fields?: Record<string, unknown> }[]
  readonly observed: string[]
  answer(next: () => Promise<Response>): void
  advance(ms: number): void
}

function harness(): Harness {
  let clock = START
  let respond: () => Promise<Response> = async () => json(200, { version: "0.177.4" })
  const asked: Harness["asked"] = []
  const warnings: Harness["warnings"] = []
  const observed: string[] = []
  const lookup = createClientReleaseLookup({
    fetch: async (url, init) => {
      asked.push({ url, init })
      return respond()
    },
    timeoutMs: 5_000,
    maxResponseBytes: 1_000_000,
    refreshMs: 60 * MINUTE,
    reasonMaxChars: 200,
    now: () => new Date(clock),
    logger: {
      info: () => {},
      warn: (msg, fields) => void warnings.push({ msg, fields }),
    },
    observe: (release, outcome) => void observed.push(`${release}:${outcome}`),
  })
  return {
    lookup,
    asked,
    warnings,
    observed,
    answer: (next) => {
      respond = next
    },
    advance: (ms) => {
      clock += ms
    },
  }
}

describe("a failed release lookup", () => {
  test("is a failure naming the URL, the seam and the fix, warned and counted, never a pinned default", async () => {
    const h = harness()
    h.answer(async () => json(503, { error: "registry down" }))

    const result = await h.lookup.version(RELEASE)

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain(RELEASE.url)
    expect(result.message).toContain("503")
    expect(h.warnings).toHaveLength(1)
    expect(h.warnings[0]?.fields).toMatchObject({
      release: "codex-cli",
      url: RELEASE.url,
      seam: "client-release-lookup",
    })
    expect(String(h.warnings[0]?.fields?.fix)).toContain(RELEASE.url)
    expect(h.observed).toEqual(["codex-cli:failed"])
  })

  test("a transport failure and an unreadable body are failures too", async () => {
    const h = harness()
    h.answer(async () => {
      throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org")
    })
    const thrown = await h.lookup.version(RELEASE)
    expect(thrown.ok).toBe(false)
    if (!thrown.ok) expect(thrown.message).toContain("ENOTFOUND")

    h.answer(async () => {
      throw new Error(`fetch failed: ${"cause ".repeat(100)}`)
    })
    const long = await h.lookup.version(RELEASE)
    expect(long.ok).toBe(false)
    expect(String(h.warnings.at(-1)?.fields?.reason).length).toBeLessThanOrEqual(200)

    h.answer(async () => json(200, { name: "@openai/codex" }))
    const unreadable = await h.lookup.version(RELEASE)
    expect(unreadable.ok).toBe(false)
    if (!unreadable.ok) expect(unreadable.message).toContain("no release version")
    expect(h.observed).toEqual(["codex-cli:failed", "codex-cli:failed", "codex-cli:failed"])
  })

  test("is not remembered: the next ask goes upstream again and recovers", async () => {
    const h = harness()
    h.answer(async () => json(500, {}))
    expect((await h.lookup.version(RELEASE)).ok).toBe(false)

    h.answer(async () => json(200, { version: "0.177.4" }))
    expect(await h.lookup.version(RELEASE)).toEqual({ ok: true, version: "0.177.4" })
    expect(h.asked).toHaveLength(2)
  })

  test("past the refresh window, a failure is a failure even with an earlier version in hand", async () => {
    const h = harness()
    expect(await h.lookup.version(RELEASE)).toEqual({ ok: true, version: "0.177.4" })

    h.advance(61 * MINUTE)
    h.answer(async () => json(502, {}))
    const stale = await h.lookup.version(RELEASE)

    // The stale version is exactly the failure this replaced: a client version that silently
    // lists fewer models. The listing fails instead, which keeps every catalog as it was.
    expect(stale.ok).toBe(false)
  })
})

describe("a release lookup", () => {
  test("reads the release's version with one unauthenticated GET", async () => {
    const h = harness()
    expect(await h.lookup.version(RELEASE)).toEqual({ ok: true, version: "0.177.4" })
    expect(h.asked).toHaveLength(1)
    expect(h.asked[0]?.url).toBe(RELEASE.url)
    const headers = new Headers(h.asked[0]?.init.headers)
    expect(headers.get("authorization")).toBeNull()
    expect(h.asked[0]?.init.redirect).toBe("error")
    expect(h.observed).toEqual(["codex-cli:success"])
  })

  test("is cached for the refresh window, then asked again", async () => {
    const h = harness()
    await h.lookup.version(RELEASE)
    h.advance(59 * MINUTE)
    h.answer(async () => json(200, { version: "0.178.0" }))
    expect(await h.lookup.version(RELEASE)).toEqual({ ok: true, version: "0.177.4" })
    expect(h.asked).toHaveLength(1)

    h.advance(2 * MINUTE)
    expect(await h.lookup.version(RELEASE)).toEqual({ ok: true, version: "0.178.0" })
    expect(h.asked).toHaveLength(2)
  })

  test("concurrent asks share one GET", async () => {
    const h = harness()
    const [a, b] = await Promise.all([h.lookup.version(RELEASE), h.lookup.version(RELEASE)])
    expect(a).toEqual({ ok: true, version: "0.177.4" })
    expect(b).toEqual(a)
    expect(h.asked).toHaveLength(1)
  })
})
