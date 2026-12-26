import { describe, expect, test } from "bun:test"
import { NoHealthyAccountError, QuotaExhaustedError } from "@multi-ai-router/core"
import { opaqueAccountRef } from "../../../src/errors/account-ref"
import { toErrorResponse } from "../../../src/errors/render"
import { noteRequestFacts, routerErrorObject } from "../../../src/errors/router-object"

/**
 * `error.router` leaves through the same scrub as the sentence beside it: a classifier signal, a
 * pool name or an account's label is router-held text, but an operator or an upstream can put a
 * credential in any of them.
 */
describe("routerErrorObject — what leaves is scrubbed", () => {
  const KEY = `sk-${"a".repeat(32)}`

  test("a credential in a signal or a pool name never reaches the body", () => {
    const error = new NoHealthyAccountError("x", {
      detail: { signal: `vendor:${KEY}`, pools: [`pool ${KEY}`] },
    })

    const rendered = JSON.stringify(routerErrorObject(error, null, null))

    expect(rendered).not.toContain(KEY)
    expect(rendered).toContain("[REDACTED]")
  })

  test("a credential in an account's label: scrubbed exactly as the sentence scrubs it", () => {
    const label = `team ${KEY}`
    const error = new NoHealthyAccountError(`no eligible account: ${label} disabled`, {
      detail: { accounts: [{ accountId: "id-a", label, state: "disabled" }] },
    })

    const { message, router } = toErrorResponse(error, "anthropic").body.error

    expect(JSON.stringify(router)).not.toContain(KEY)
    expect(router?.accounts[0]?.label).toBe("team [REDACTED]")
    expect(message).toBe(`no eligible account: ${router?.accounts[0]?.label} disabled`)
  })
})

describe("routerErrorObject — which account, by name", () => {
  test("an account the throw site named carries its label and provider", () => {
    const error = new QuotaExhaustedError("1 of 1 account is rate limited (team-a)", {
      detail: {
        accounts: [{ accountId: "id-a", label: "team-a", provider: "kimi", state: "cooling-down" }],
      },
    })
    expect(routerErrorObject(error, null, null).accounts).toEqual([
      {
        account: opaqueAccountRef("id-a"),
        label: "team-a",
        provider: "kimi",
        state: "cooling-down",
        reset_at: null,
      },
    ])
  })

  test("an account the sentence does not name has a null label, and what is unknown is null", () => {
    const error = new QuotaExhaustedError("upstream rate limited (http-status:429)")
    noteRequestFacts(error, {
      attempts: 2,
      accounts: [
        { accountId: "id-a", provider: "kimi", state: "quota_exhausted" },
        { accountId: "id-b", state: "quota_exhausted" },
      ],
      pools: [],
    })
    expect(routerErrorObject(error, null, null).accounts).toMatchObject([
      { account: opaqueAccountRef("id-a"), label: null, provider: "kimi" },
      { account: opaqueAccountRef("id-b"), label: null, provider: null },
    ])
  })

  test("an attempted account named only by the closing reconnect clause is labelled as it is there", () => {
    const error = new QuotaExhaustedError("recovering accounts are awaiting a recovery permit")
    noteRequestFacts(error, {
      attempts: 1,
      accounts: [{ accountId: "id-a", provider: "openai-oauth", state: "auth_error" }],
      pools: [],
      reconnect: [{ accountId: "id-a", label: "team-a", provider: "openai-oauth" }],
    })

    const { message, router } = toErrorResponse(error, "anthropic").body.error

    expect(message).toContain("Reconnect needed: account team-a (openai-oauth) lost its login")
    expect(router?.accounts[0]?.label).toBe("team-a")
  })
})
