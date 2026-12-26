import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { fastProfileState } from "../../src/providers/claude-fast/availability"
import { startBalancer } from "../support/release-rig/balancer"
import type { RouterProcess } from "../support/release-rig/processes"
import { TOKENS_IN, TOKENS_OUT } from "../support/release-rig/provider"
import { type ReleaseStage, releaseStage } from "../support/release-rig/stage"
import { KINDS, traffic } from "../support/release-rig/traffic"

/**
 * A release under constant traffic, with the two real processes, one database and one Claude volume:
 * the new process starts beside the old one, becomes ready, takes over, and the old one ends. The
 * order is an orchestrator's with `maxSurge: 1, maxUnavailable: 0` — the old process hears SIGTERM
 * only once the new one answered `/readyz`, and new connections still reach it for a moment after.
 *
 * What must hold: no request is lost, short or streaming; the rotating login is refreshed by one
 * process at a time; and every request is accounted once.
 */
setDefaultTimeout(110_000)
const fixture = ownDatabaseFixture("release_hand_over", 4)

/** The endpoint list is stale this long after SIGTERM: new connections still reach the old process. */
const ENDPOINT_LAG_MS = 700
const READY_GRACE_MS = 2_000

let stage: ReleaseStage
beforeAll(async () => {
  if (ownDatabaseUrl !== "") stage = await releaseStage(fixture)
}, 60_000)
afterAll(() => stage?.close())

const router = (overrides: Record<string, string> = {}): RouterProcess =>
  stage.router({ SHUTDOWN_READY_GRACE_MS: String(READY_GRACE_MS), ...overrides })

describe.skipIf(!ownDatabaseUrl)("a release under constant traffic", () => {
  test("loses no request, refreshes a login once, and counts every request once", async () => {
    const claudeServed = fastProfileState(null) === "verified"
    const kinds = KINDS.filter((kind) => kind.name !== "claude" || claudeServed)
    const balancer = await startBalancer()
    const old = router()
    let next: RouterProcess | undefined
    try {
      await old.ready()
      const oldPort = await old.port
      balancer.set([oldPort])
      const key = await stage.createKey(`http://127.0.0.1:${oldPort}`)
      const load = traffic(balancer.port, key, kinds)
      await Bun.sleep(3_000)

      // The release: the new process beside the old one, both on the same volume.
      next = router()
      const first = await next.ready()
      expect(first.checks.ownership).toBe("waiting")
      const nextPort = await next.port
      balancer.set([oldPort, nextPort])
      await Bun.sleep(300)
      // Accepted by either process now, whole only after the old one has closed its listener.
      load.slowUploads(READY_GRACE_MS + 1_000)
      load.slowUploads(READY_GRACE_MS + 1_000)
      const terminatedAt = Date.now()
      old.terminate()
      setTimeout(() => {
        balancer.set([nextPort])
        // Enough streams are open across the release; the ones the new process gets need not be as long.
        load.shortenStreams(10)
      }, ENDPOINT_LAG_MS)
      expect(await old.exited).toBe(0)
      await Bun.sleep(2_000)
      await load.finish()

      const across = load.sent.filter(
        (one) => one.stream && one.startedAt < terminatedAt - 1_000 && one.tookMs > 5_000,
      )
      expect(across.length).toBeGreaterThan(3)
      const lost = load.sent.filter((one) => one.lost !== undefined)
      expect(lost.slice(0, 10)).toEqual([])

      // Claude moved while the old process was still streaming, not when it ended.
      expect((await next.readiness()).checks?.ownership).toBe("acquired")
      const moved = old.logged("claude accounts handed over; open responses go on")
      const drained = old.logged("in-flight requests drained")
      expect(Date.parse(String(moved?.ts))).toBeLessThan(Date.parse(String(drained?.ts)) - 2_000)

      expect(stage.provider.login.refreshes()).toBeGreaterThan(3)
      expect(stage.provider.login.reused()).toBe(0)
      expect(stage.provider.strayTokens()).toBe(0)

      // Its shutdown writes every queued row, so what the table holds then is all there will be.
      next.terminate()
      expect(await next.exited).toBe(0)
      const unwritten = [...old.lines, ...next.lines].filter((line) =>
        /^usage /.test(String(line.msg)),
      )
      expect(unwritten).toEqual([])
      const [ledger] = await fixture.sql()<
        { rows: number; requests: number; tokens_in: number; tokens_out: number }[]
      >`select count(*)::int as rows, count(distinct client_request_id)::int as requests,
          sum(tokens_in)::int as tokens_in, sum(tokens_out)::int as tokens_out
        from usage_records where client_request_id like 'rig-%'`
      expect(ledger).toEqual({
        rows: load.sent.length,
        requests: load.sent.length,
        tokens_in: load.sent.length * TOKENS_IN,
        tokens_out: load.sent.length * TOKENS_OUT,
      })
    } finally {
      balancer.stop()
      old.kill()
      next?.kill()
    }
  })

  test("a stream longer than the drain is cut at its end, and accounted as the router's doing", async () => {
    const only = router({ SHUTDOWN_READY_GRACE_MS: "0", SHUTDOWN_DRAIN_MS: "1000" })
    try {
      await only.ready()
      const port = await only.port
      const key = await stage.createKey(`http://127.0.0.1:${port}`, "rig-cut")
      const load = traffic(port, key, KINDS.slice(0, 1), "cut")
      await Bun.sleep(1_500)
      only.terminate()
      const code = await only.exited
      await load.finish()
      expect(code).toBe(0)
      const [cut] = load.sent
        .filter((one) => one.stream)
        .toSorted((a, b) => a.startedAt - b.startedAt)
      // Never a silent end: the last frames say who ended it.
      expect(cut?.lost).toContain('"signal":"router_shutdown"')
      const rows = await fixture.sql()<Record<string, unknown>[]>`
        select outcome, error_class, response_status
        from usage_records where client_request_id = ${cut?.id ?? ""}`
      expect([...rows]).toEqual([
        { outcome: "router_error", error_class: "router_shutdown", response_status: 200 },
      ])
    } finally {
      only.kill()
    }
  })
})
