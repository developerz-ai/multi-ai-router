import { describe, expect, test } from "bun:test"
import { suggestKeyName } from "../../../src/services/device-grant/key-name"
import { createKeyBody } from "../../../src/services/keys"

const suggest = (over: Partial<Parameters<typeof suggestKeyName>[0]> = {}): string =>
  suggestKeyName({
    username: "sebastian@example.test",
    clientId: "lol",
    deviceName: "seb@devbox",
    profile: null,
    taken: new Set(),
    ...over,
  })

describe("suggestKeyName", () => {
  test("a taken name gets the first free suffix, revoked keys' names included by the caller", () => {
    const taken = new Set(["sebastian/lol@devbox", "sebastian/lol@devbox-2"])
    expect(suggest({ taken })).toBe("sebastian/lol@devbox-3")
  })

  test("the longest parts still make a name the key rules accept, suffix and all", () => {
    const long = {
      username: `${"p".repeat(200)}@example.test`,
      clientId: "c".repeat(64),
      deviceName: "d".repeat(80),
      profile: "r".repeat(80),
    }
    const first = suggest(long)
    const second = suggest({ ...long, taken: new Set([first]) })
    expect(second).not.toBe(first)
    expect(second).toEndWith("-2")
    for (const name of [first, second])
      expect(createKeyBody.safeParse({ name })).toMatchObject({ success: true, data: { name } })
  })

  test("the person, the tool and the machine", () => {
    expect(suggest()).toBe("sebastian/lol@devbox")
    expect(suggest({ deviceName: "devbox" })).toBe("sebastian/lol@devbox")
  })

  test("the profile the client files this router under tells one machine's logins apart", () => {
    expect(suggest({ profile: "work" })).toBe("sebastian/lol/work@devbox")
    expect(suggest({ profile: "work", deviceName: null })).toBe("sebastian/lol/work")
  })

  test("a caller with no email is admin, and a client that named no machine gets no @", () => {
    expect(suggest({ username: "admin-api-token" })).toBe("admin/lol@devbox")
    expect(suggest({ username: "local-admin", deviceName: null })).toBe("admin/lol")
    expect(suggest({ deviceName: "seb@" })).toBe("sebastian/lol")
  })
})
