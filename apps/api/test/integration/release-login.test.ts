import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { startBalancer } from "../support/release-rig/balancer"
import type { RouterProcess } from "../support/release-rig/processes"
import { CLAUDE_LOGIN_MS } from "../support/release-rig/provider"
import { type ReleaseStage, releaseStage } from "../support/release-rig/stage"
import { KINDS, traffic } from "../support/release-rig/traffic"

/**
 * A Claude login that is renewed while one process hands over to the next. The provider takes a
 * refresh token once and answers slowly; the CLI is a stand-in that behaves as the real one does
 * when it is told to end in between. The login on the volume afterwards must be the provider's last.
 */
setDefaultTimeout(110_000)
const fixture = ownDatabaseFixture("release_login", 4)
const SECOND = 1_000
/** Three to four seconds a stream: longer than the grace. Only the login must outlast a process here. */
const PAST_THE_GRACE = (): number => 30 + Math.floor(Math.random() * 10)

let stage: ReleaseStage
const processes: RouterProcess[] = []
beforeEach(async () => {
  if (ownDatabaseUrl !== "") stage = await releaseStage(fixture)
}, 60_000)
afterEach(async () => {
  for (const one of processes.splice(0)) one.kill()
  await stage?.close()
  if (ownDatabaseUrl !== "") await fixture.sql()`truncate accounts cascade`
})

const claude = KINDS.filter((kind) => kind.name === "claude")
const router = (overrides: Record<string, string> = {}): RouterProcess => {
  const one = stage.router({ ...stage.overSdk, ...overrides })
  processes.push(one)
  return one
}
const owned = (one: RouterProcess) =>
  one.until("the Claude account", async () =>
    (await one.readiness()).checks?.ownership === "acquired" ? true : undefined,
  )

describe.skipIf(!ownDatabaseUrl)("a Claude login renewed during a release", () => {
  // No request is open, so nothing holds the drain up: only the hand-over waits for the renewal.
  test("by a background turn, with no traffic at all", async () => {
    const settings = {
      CLAUDE_SDK_CREDENTIAL_KEEPALIVE_INTERVAL_SECONDS: "1",
      ACCOUNT_TEST_NOW_COOLDOWN_SECONDS: "0",
      SHUTDOWN_READY_GRACE_MS: "0",
    }
    const old = router(settings)
    await old.ready()
    const next = router(settings)
    expect((await next.ready()).checks.ownership).toBe("waiting")

    const asked = stage.provider.claude.asked()
    await stage.claudeLogin(60 * SECOND)
    await asked
    const terminatedAt = Date.now()
    old.terminate()
    expect(await old.exited).toBe(0)
    expect(Date.now() - terminatedAt).toBeGreaterThan(CLAUDE_LOGIN_MS - SECOND)
    expect(await stage.savedClaudeLogin()).toBe(stage.provider.claude.current())
    // And the turn that renewed it was let finish, not merely spared until the login was saved.
    expect(old.logged("claude credential refreshed by keepalive")).toBeDefined()

    await owned(next)
    const base = await next.port
    const load = traffic(
      base,
      await stage.createKey(`http://127.0.0.1:${base}`),
      claude,
      "quiet",
      1,
      () => 10,
    )
    await Bun.sleep(SECOND)
    await load.finish()
    expect(load.sent.filter((one) => one.lost !== undefined)).toEqual([])
    const { spent } = stage.provider.claude
    expect(new Set(spent).size).toBe(spent.length)
    expect(stage.provider.strayTokens()).toBe(0)
  })

  test("while somebody signals twice: the exit waits for the login and for nothing else", async () => {
    const only = router({
      CLAUDE_SDK_CREDENTIAL_KEEPALIVE_INTERVAL_SECONDS: "1",
      SHUTDOWN_READY_GRACE_MS: "0",
    })
    await only.ready()
    const asked = stage.provider.claude.asked()
    await stage.claudeLogin(60 * SECOND)
    await asked
    only.terminate()
    await Bun.sleep(200)
    only.terminate()
    expect(await only.exited).toBe(1)
    expect(await stage.savedClaudeLogin()).toBe(stage.provider.claude.current())
  })

  test("again and again under traffic, by whichever process has the account", async () => {
    const balancer = await startBalancer()
    try {
      const settings = { SHUTDOWN_READY_GRACE_MS: "2000" }
      await stage.claudeLogin(302 * SECOND)
      const old = router(settings)
      await old.ready()
      const oldPort = await old.port
      balancer.set([oldPort])
      const key = await stage.createKey(`http://127.0.0.1:${oldPort}`, "rig-sdk")
      const load = traffic(balancer.port, key, claude, "sdk", 3, PAST_THE_GRACE)
      await stage.provider.claude.asked()

      const next = router(settings)
      expect((await next.ready()).checks.ownership).toBe("waiting")
      const nextPort = await next.port
      balancer.set([oldPort, nextPort])
      // In the middle of one: the old process leaves while its CLI waits for the provider.
      await stage.provider.claude.asked()
      const before = stage.provider.claude.spent.length
      old.terminate()
      setTimeout(() => balancer.set([nextPort]), 700)
      expect(await old.exited).toBe(0)
      await owned(next)
      await stage.provider.claude.asked()
      await Bun.sleep(CLAUDE_LOGIN_MS)
      await load.finish()

      expect(load.sent.filter((one) => one.lost !== undefined).slice(0, 5)).toEqual([])
      const { spent } = stage.provider.claude
      expect(before).toBeGreaterThan(1)
      expect(spent.length).toBeGreaterThan(before)
      expect(new Set(spent).size).toBe(spent.length)
      expect(stage.provider.strayTokens()).toBe(0)
      next.terminate()
      expect(await next.exited).toBe(0)
      expect(await stage.savedClaudeLogin()).toBe(stage.provider.claude.current())
    } finally {
      balancer.stop()
    }
  })
})
