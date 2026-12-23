import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post } from "./harness"

/**
 * A reset past `ROUTING_MAX_REPORTED_RESET_SECONDS` is a misread, not a window: the account is held to
 * the ceiling, never to a `Retry-After` that is really a Unix timestamp. The client whose request
 * drew it was still told the raw value (56 years), and the next one the ceiling.
 */
describe("a reset past the reported ceiling, failure case first", () => {
  for (const [what, retryAfter] of [
    ["a Unix timestamp", "1767268800"],
    ["a monthly cap", String(30 * 86_400)],
  ] as const)
    test(`${what}: the client that drew it hears the wait the router itself takes`, async () => {
      const { app, upstream, clock } = harness({
        accounts: [account("a", { cipher: CRYPTOR })],
        responses: [
          () =>
            Response.json(
              { type: "error", error: { type: "rate_limit_error", message: "slow down" } },
              { status: 429, headers: { "retry-after": retryAfter } },
            ),
        ],
      })
      const ceiling = {
        reset_at: new Date(clock.now().getTime() + 691_200_000).toISOString(),
        reset_source: "estimated",
        retry_after_s: 691_200,
      }
      for (const answer of [
        await app.request("/v1/messages", post(undefined, bearer())),
        await app.request("/v1/messages", post(undefined, bearer())),
      ]) {
        expect(answer.status).toBe(429)
        expect(answer.headers.get("retry-after")).toBe("691200")
        expect(await answer.json()).toMatchObject({ error: { router: ceiling } })
      }
      // The second was refused on the hold the first took.
      expect(upstream.calls).toHaveLength(1)
    })

  test("a reset inside the ceiling is the provider's own, unchanged", async () => {
    const { app } = harness({
      accounts: [account("a", { cipher: CRYPTOR })],
      responses: [
        () =>
          Response.json(
            { type: "error", error: { type: "rate_limit_error", message: "slow down" } },
            { status: 429, headers: { "retry-after": "7" } },
          ),
      ],
    })
    const answer = await app.request("/v1/messages", post(undefined, bearer()))
    expect(answer.headers.get("retry-after")).toBe("7")
    expect(await answer.json()).toMatchObject({
      error: { router: { reset_source: "provider-reported" } },
    })
  })
})
