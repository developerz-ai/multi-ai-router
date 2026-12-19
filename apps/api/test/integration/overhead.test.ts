import { describe, expect, test } from "bun:test"
import { BODY_SIZE_BUCKETS, type BodySizeBucket } from "../../src/observability/body-size-bucket"
import { account, jsonResponse, slowStream } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, MESSAGE, post, STREAMED_MESSAGE, settle } from "./harness"

/**
 * `router_overhead_seconds` and its per-row twin `routerOverheadMs` measure **time in the router,
 * excluding upstream** — the number CLAUDE.md non-negotiable 8 budgets at under 5 ms p99 and calls
 * a bug when it regresses. Everything here is about the one way that number can lie: by quietly
 * containing upstream time and reporting a fast router as a slow one (or, on a long stream, as a
 * catastrophically slow one).
 *
 * These read as timing tests but nothing here waits on a clock. The harness's clock is driven by
 * hand, and the stub upstream advances it — so "the upstream took 400 ms" is a fact the test states,
 * not one it hopes the scheduler will produce. `bin/bench` is the counterpart that runs against a
 * real clock and reports distributions; this file is what fails the build.
 */

const UPSTREAM_MS = 400
const DRAIN_MS = 250

/** A response factory that charges the harness clock for the upstream's own time first. */
function afterUpstream(advance: () => void, make: () => Response): () => Response {
  return () => {
    advance()
    return make()
  }
}

describe("router overhead excludes upstream time", () => {
  test("a successful non-streamed attempt charges its upstream wait to the upstream", async () => {
    let advance: (ms: number) => void = () => undefined
    const bench = harness({
      responses: [
        afterUpstream(
          () => advance(UPSTREAM_MS),
          () => jsonResponse(200, { content: [] }),
        ),
      ],
    })
    advance = bench.clock.advance

    await (await bench.app.request("/v1/messages", post(MESSAGE, bearer()))).text()
    await settle()

    const row = bench.usage.rows[0]
    expect(row?.outcome).toBe("success")
    expect(row?.latencyMs).toBeGreaterThanOrEqual(UPSTREAM_MS)
    // The whole request took at least UPSTREAM_MS; none of it was the router's.
    expect(row?.routerOverheadMs).toBe(0)
  })

  test("a streamed reply's drain is upstream time, not router time", async () => {
    let advance: (ms: number) => void = () => undefined
    const slow = slowStream(["event: a\ndata: {}\n\n", "event: b\ndata: {}\n\n"])
    // The head waits for the first upstream byte (`success-wall.ts`).
    slow.release(0)
    const bench = harness({
      responses: [
        afterUpstream(
          () => advance(UPSTREAM_MS),
          () => slow.response,
        ),
      ],
    })
    advance = bench.clock.advance

    // The first event decides the wall peek (`success-wall.ts`), so it is out before the answer.
    const answered = bench.app.request("/v1/messages", post(STREAMED_MESSAGE, bearer()))
    const response = await answered
    // The client is reading while the upstream is still generating — the long tail of every real
    // stream, and the part that would swamp the budget if it were counted as router time.
    bench.clock.advance(DRAIN_MS)
    slow.release(1)
    slow.finish()
    await response.text()
    await settle()

    const row = bench.usage.rows[0]
    expect(row?.streamed).toBe(true)
    expect(row?.latencyMs).toBeGreaterThanOrEqual(UPSTREAM_MS + DRAIN_MS)
    expect(row?.routerOverheadMs).toBe(0)
  })

  test("a translated reply is measured the same way — the path label changes, the rule does not", async () => {
    let advance: (ms: number) => void = () => undefined
    const bench = harness({
      accounts: [account("or-1", { provider: "openrouter", apiKey: "sk-or", cipher: CRYPTOR })],
      responses: [
        afterUpstream(
          () => advance(UPSTREAM_MS),
          () =>
            jsonResponse(200, {
              id: "chatcmpl-1",
              model: "gpt-4o",
              choices: [{ index: 0, message: { role: "assistant", content: "hi" } }],
              usage: { prompt_tokens: 3, completion_tokens: 4 },
            }),
        ),
      ],
    })
    advance = bench.clock.advance

    await (await bench.app.request("/v1/messages", post(MESSAGE, bearer()))).text()
    await settle()

    const row = bench.usage.rows[0]
    expect(row?.egressMode).toBe("translate")
    expect(row?.routerOverheadMs).toBe(0)
  })

  test("a failover charges every attempt's wait upstream, not just the one that answered", async () => {
    let advance: (ms: number) => void = () => undefined
    const bench = harness({
      accounts: [
        account("acct-1", { apiKey: "sk-one", cipher: CRYPTOR }),
        account("acct-2", { apiKey: "sk-two", cipher: CRYPTOR }),
      ],
      responses: [
        afterUpstream(
          () => advance(UPSTREAM_MS),
          () => jsonResponse(500, { error: "nope" }),
        ),
        afterUpstream(
          () => advance(UPSTREAM_MS),
          () => jsonResponse(200, {}),
        ),
      ],
    })
    advance = bench.clock.advance

    await (await bench.app.request("/v1/messages", post(MESSAGE, bearer()))).text()
    await settle()

    expect(bench.usage.rows).toHaveLength(2)
    for (const row of bench.usage.rows) expect(row.routerOverheadMs).toBe(0)
  })

  test("the overhead histogram sees the same number the row does", async () => {
    let advance: (ms: number) => void = () => undefined
    const bench = harness({
      responses: [
        afterUpstream(
          () => advance(UPSTREAM_MS),
          () => jsonResponse(200, {}),
        ),
      ],
    })
    advance = bench.clock.advance

    await (await bench.app.request("/v1/messages", post(MESSAGE, bearer()))).text()
    await settle()

    const exposition = await (await bench.app.request("/metrics")).text()
    // One sample, and it is in the smallest bucket — not in the one a 400 ms upstream would fill.
    expect(exposition).toContain(
      'router_overhead_seconds_bucket{ingress_dialect="anthropic",path="passthrough",le="0.0005"} 1',
    )
    expect(exposition).toContain(
      'router_overhead_seconds_sum{ingress_dialect="anthropic",path="passthrough"} 0',
    )
    // The original series keeps its exact two-label shape; the size dimension must not fragment it.
    expect(exposition).not.toContain(
      'router_overhead_seconds_bucket{ingress_dialect="anthropic",path="passthrough",body_size_bucket=',
    )
  })

  test("size-bucketed overhead separates a translated transcript from the passthrough control", async () => {
    // Two registries: the translate account forces a conversion, the default one is byte
    // passthrough. Each gets its own /metrics scrape, so each row's label set can be read cleanly.
    const translating = harness({
      accounts: [account("or-1", { provider: "openrouter", apiKey: "sk-or", cipher: CRYPTOR })],
      responses: [
        () =>
          jsonResponse(200, {
            id: "chatcmpl-1",
            model: "gpt-4o",
            choices: [{ index: 0, message: { role: "assistant", content: "hi" } }],
            usage: { prompt_tokens: 3, completion_tokens: 4 },
          }),
      ],
    })
    const passing = harness({ responses: [() => jsonResponse(200, {})] })

    // Pad a system block so the body lands well inside the 32k-128k bucket. The content is inert
    // text, never a credential; only its length is meant to be observed.
    const padded = JSON.stringify({
      ...JSON.parse(MESSAGE),
      system: "x".repeat(64 * 1024),
    })
    await (await translating.app.request("/v1/messages", post(padded, bearer()))).text()
    await (await passing.app.request("/v1/messages", post(MESSAGE, bearer()))).text()
    await settle()

    expect(translating.usage.rows[0]?.egressMode).toBe("translate")
    expect(passing.usage.rows[0]?.egressMode).toBe("passthrough")
    // The byte count rides on the record as a number only. No body text, session or key material.
    expect(typeof translating.usage.rows[0]?.bodyBytes).toBe("number")
    expect(typeof passing.usage.rows[0]?.bodyBytes).toBe("number")

    const translated = await (await translating.app.request("/metrics")).text()
    const passed = await (await passing.app.request("/metrics")).text()
    expect(translated).toContain(
      'router_overhead_by_size_seconds_bucket{ingress_dialect="anthropic",path="translate",body_size_bucket="32k-128k",le="0.0005"} 1',
    )
    expect(passed).toContain(
      'router_overhead_by_size_seconds_bucket{ingress_dialect="anthropic",path="passthrough",body_size_bucket="<32k",le="0.0005"} 1',
    )
    // Every bucket value is finite and closed; no content-derived label can appear.
    for (const exposition of [translated, passed]) {
      const buckets: BodySizeBucket[] = exposition
        .split("\n")
        .filter((line) => line.startsWith("router_overhead_by_size_seconds_bucket{"))
        .map((line) => {
          const found = /body_size_bucket="([^"]+)"/.exec(line)?.[1]
          if (!found || !(BODY_SIZE_BUCKETS as readonly string[]).includes(found)) {
            throw new Error(`unexpected body_size_bucket label: ${found}`)
          }
          return found as BodySizeBucket
        })
      for (const bucket of buckets) {
        expect(BODY_SIZE_BUCKETS).toContain(bucket)
        expect(bucket).not.toContain("xxxx")
      }
    }
  })
})
