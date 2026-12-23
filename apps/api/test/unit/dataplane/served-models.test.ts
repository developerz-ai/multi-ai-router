import { describe, expect, test } from "bun:test"
import { createDispatcher, createHealthStore } from "../../../src/services/dataplane"
import type { VerifiedKey } from "../../../src/services/dataplane/auth/verifier"
import { createAnsweredNames } from "../../../src/services/dataplane/served-models"
import type { ModelCatalogStore } from "../../../src/services/models/store"
import { account, catalog, cipher, usageSink } from "./fixtures"

/** `modelMetadata` that lists one id, and ignores case as the catalog store does. */
const listing = (accountId: string, id: string): Pick<ModelCatalogStore, "describe"> => ({
  describe: (asked, model) =>
    asked === accountId && model.toLowerCase() === id.toLowerCase()
      ? {
          id,
          contextTokens: null,
          maxOutputTokens: null,
          contextSource: null,
          listingSource: "upstream",
          resolvedModel: null,
        }
      : null,
})

const answer = () => Response.json({ type: "message", content: [], stop_reason: "end_turn" })
const refusal = () =>
  Response.json(
    { type: "error", error: { type: "not_found_error", message: "no" } },
    { status: 404 },
  )

const key: VerifiedKey = {
  id: "key",
  name: "test",
  prefix: "test",
  scope: { kind: "all" },
  rateLimitRequests: null,
  rateLimitWindowSeconds: null,
  expiresAt: null,
}

/** Sends one request for a name and returns the `modelKnown` it was reported with. */
function router(
  options: Parameters<typeof account>[1],
  modelMetadata?: Pick<ModelCatalogStore, "describe">,
) {
  const cryptor = cipher()
  let known: boolean | undefined
  let respond = refusal
  const dispatcher = createDispatcher({
    catalog: catalog([account("acct", { ...options, cipher: cryptor })]),
    cipher: cryptor,
    health: createHealthStore({ jitter: () => 0 }),
    usage: usageSink(),
    fetch: async () => respond(),
    onRequest: (sample) => {
      known = sample.modelKnown
    },
    options: { failover: { maxAttempts: 1 } },
    ...(modelMetadata === undefined ? {} : { modelMetadata }),
  })
  return async (
    model: string,
    upstream: () => Response = refusal,
  ): Promise<boolean | undefined> => {
    respond = upstream
    const body = { model, max_tokens: 8, messages: [{ role: "user", content: "hi" }] }
    const request = new Request("http://router.test/v1/messages", {
      method: "POST",
      body: JSON.stringify(body),
    })
    await dispatcher
      .dispatch({ key, requestId: crypto.randomUUID(), ingress: "anthropic", request })
      .then((response) => response.text())
      // A name no account serves is refused by throwing; the sample is what is asked about.
      .catch(() => undefined)
    return known
  }
}

describe("which requested names are models this deployment serves", () => {
  test("an account that declares nothing admits every name; only the real ones count", async () => {
    const ask = router(
      { modelAliases: { fast: "claude-haiku-5-5" } },
      listing("acct", "claude-opus-5-6"),
    )
    expect(await ask("invented")).toBe(false)
    // Listed by the upstream, or renamed by the operator: known before any answer.
    expect(await ask("claude-opus-5-6")).toBe(true)
    expect(await ask("fast")).toBe(true)
    // Neither: known from its first answer on, failures after it included.
    expect(await ask("unlisted")).toBe(false)
    expect(await ask("unlisted", answer)).toBe(true)
    expect(await ask("unlisted")).toBe(true)
  })

  test("a declared list counts, and what a client can append to a name does not", async () => {
    const ask = router({ snapshot: { supportedModels: ["glm-5.2"] } })
    expect(await ask("glm-5.2")).toBe(true)
    expect(await ask("glm-5.3")).toBe(false)
    expect(await ask("glm-5.2[1m]")).toBe(false)
    expect(await ask("glm-5.2[1m]", answer)).toBe(true)
  })

  test("a listed name in another case is not a second label", async () => {
    const ask = router({}, listing("acct", "MiniMax-M2"))
    expect(await ask("MiniMax-M2")).toBe(true)
    expect(await ask("minimax-m2")).toBe(false)
  })

  test("`free` is always a name of its own", async () => {
    expect(await router({})("free")).toBe(true)
  })

  test("only an upstream's own answer is remembered, and not without bound", () => {
    const answered = createAnsweredNames()
    const success = { accountId: "acct", outcome: "success", tokensOut: null } as const
    // The router's own token estimate answers for any name, from no account.
    expect(answered("estimated", { ...success, accountId: null })).toBe(false)
    expect(answered("broke", { ...success, outcome: "upstream_error" })).toBe(false)
    // A stream that broke after it had produced output was still that model.
    expect(answered("broke", { ...success, outcome: "upstream_error", tokensOut: 5 })).toBe(true)

    for (let i = 1; i < 4_096; i++) expect(answered(`m-${i}`, success)).toBe(true)
    expect(answered("one-more", success)).toBe(false)
    expect(answered("m-1", { ...success, outcome: "upstream_error" })).toBe(true)
  })
})
