import { describe, expect, test } from "bun:test"
import { egressHarness, listed, vendorProxy } from "./egress-fixtures"

/**
 * A nudge (`egress/nudge.ts`) only changes *when* an account is checked: the nudged account heads
 * the next run even when it is not due, and every repair rule after the probe stays as it was.
 */

const D1 = vendorProxy("d-1")
const D2 = vendorProxy("d-2")
const D3 = vendorProxy("d-3")

async function twoAccounts() {
  const h = egressHarness({
    listing: listed(D1, D2, D3),
    alive: [D2.address, D3.address],
    batchSize: 1,
  })
  const first = await h.add()
  const second = await h.add()
  await h.service.set(first.id, { vendor: "webshare", id: "d-2" })
  await h.service.set(second.id, { vendor: "webshare", id: "d-1", replace: "on-failure" })
  return { ...h, first, second }
}

const probed = (h: Awaited<ReturnType<typeof twoAccounts>>, from: number) =>
  h.world.probes.slice(from).map((probe) => probe.address)

describe("a nudged account", () => {
  test("is checked in the next run even when another account is due", async () => {
    const h = await twoAccounts()
    expect(await h.sweep()).toMatchObject({ checked: 1, partial: true })
    expect(await h.sweep()).toMatchObject({ checked: 1 })
    // Both checked once; `first` is due next. The nudge puts `second` ahead of it.
    const before = h.world.probes.length
    expect(await h.sweep(5, [h.second.id])).toMatchObject({ checked: 1, partial: true })
    expect(probed(h, before)[0]).toBe(D1.address)
    expect(h.egress.health.get(h.first.id)?.lastCheckedAt).not.toEqual(h.clock.now)
    expect(h.egress.health.get(h.second.id)?.lastCheckedAt).toEqual(h.clock.now)
  })

  test("checked within the gap is not checked again early; the due account runs instead", async () => {
    const h = await twoAccounts()
    await h.sweep()
    await h.sweep()
    // `second` was checked 30 seconds ago, inside the 60 second gap.
    const before = h.world.probes.length
    await h.sweep(0.5, [h.second.id])
    expect(probed(h, before)).toEqual([D2.address])
  })

  test("still needs the failure threshold and the probe's verdict to move", async () => {
    const h = await twoAccounts()
    await h.sweep(5, [h.second.id])
    await h.sweep(1.5, [h.second.id])
    expect((await h.proxyOf(h.second.id))?.vendorId).toBe("d-1")
    expect(await h.sweep(1.5, [h.second.id])).toMatchObject({ swaps: 1 })
    expect((await h.proxyOf(h.second.id))?.vendorId).toBe("d-3")
  })

  test("a nudge for a proxy that answers moves nothing, however many arrive", async () => {
    const h = await twoAccounts()
    h.world.alive.add(D1.address)
    for (let i = 0; i < 10; i++) await h.sweep(1.5, [h.second.id])
    expect((await h.proxyOf(h.second.id))?.vendorId).toBe("d-1")
    expect(h.egress.health.get(h.second.id)).toMatchObject({ consecutiveFailures: 0, swaps: 0 })
  })

  test("a manual account is only checked, never moved", async () => {
    const h = await twoAccounts()
    await h.service.setReplace(h.second.id, { replace: "manual" })
    for (let i = 0; i < 6; i++) await h.sweep(1.5, [h.second.id])
    expect((await h.proxyOf(h.second.id))?.vendorId).toBe("d-1")
    expect(h.egress.health.get(h.second.id)?.consecutiveFailures).toBeGreaterThanOrEqual(3)
  })

  test("an unknown, unproxied or disabled id is ignored", async () => {
    const h = await twoAccounts()
    const direct = await h.add()
    expect(await h.sweep(5, ["no-such-account", direct.id])).toMatchObject({ checked: 1 })
  })
})
