import { describe, expect, test } from "bun:test"
import type { FastCredential } from "../../../src/providers/claude-fast/credential"
import { createFastCredentialCache } from "../../../src/providers/claude-fast/credential-cache"

/**
 * One fenced read serves every request that waits for it. Each spawns a guardian that queues on the
 * Account's lock, so a read per request is a queue as long as the requests that arrived together.
 */
function cache() {
  let stamp = "first"
  const reads: PromiseWithResolvers<FastCredential | null>[] = []
  const credentials = createFastCredentialCache({
    stamp: async () => stamp,
    read: () => {
      const read = Promise.withResolvers<FastCredential | null>()
      reads.push(read)
      return read.promise
    },
  })
  return {
    reads,
    credentials,
    read: () => credentials.read("account", "/config/account"),
    rewrite: () => {
      stamp = "second"
    },
  }
}
const credential = (accessToken: string): FastCredential => ({
  accessToken,
  expiresAt: Date.now() + 3_600_000,
  deviceId: "a".repeat(64),
  accountUuid: "11111111-1111-4111-8111-111111111111",
})
/** Past the file's stamp, where a request joins a read or starts one. */
const settled = () => Bun.sleep(0)

describe("requests that need the same credential read", () => {
  test("share one, and the next finds it kept", async () => {
    const c = cache()
    const waiting = Array.from({ length: 80 }, c.read)
    await settled()
    expect(c.reads).toHaveLength(1)
    c.reads[0]?.resolve(credential("one"))
    for (const token of await Promise.all(waiting)) expect(token?.accessToken).toBe("one")
    expect((await c.read())?.accessToken).toBe("one")
    expect(c.reads).toHaveLength(1)
  })

  test("share its refusal, and the next one reads again", async () => {
    const c = cache()
    const waiting = Promise.allSettled([c.read(), c.read()])
    await settled()
    c.reads[0]?.reject(new Error("refused"))
    expect((await waiting).map((one) => one.status)).toEqual(["rejected", "rejected"])
    const next = c.read()
    await settled()
    expect(c.reads).toHaveLength(2)
    c.reads[1]?.resolve(credential("two"))
    expect((await next)?.accessToken).toBe("two")
  })

  test("never join or keep one that began before the file changed or the login was refused", async () => {
    for (const outdate of ["rewrite", "forget"] as const) {
      const c = cache()
      const early = c.read()
      await settled()
      if (outdate === "rewrite") c.rewrite()
      else c.credentials.forget("account")
      const late = c.read()
      await settled()
      expect(c.reads).toHaveLength(2)
      c.reads[1]?.resolve(credential("new"))
      expect((await late)?.accessToken).toBe("new")
      c.reads[0]?.resolve(credential("old"))
      expect((await early)?.accessToken).toBe("old")
      expect((await c.read())?.accessToken).toBe("new")
    }
  })
})
