import { describe, expect, test } from "bun:test"
import {
  describeVendAuth,
  describeVendBalanceProbe,
  draftFromPreset,
  draftFromProfile,
  EMPTY_VEND_DRAFT,
  profileFromDraft,
} from "../../src/lib/vend-profile"

describe("vend profile draft", () => {
  test("a preset round-trips into the profile the API stores", () => {
    const profile = {
      service: "kubeez",
      authHeader: "X-API-Key",
      authScheme: "raw",
      balance: { path: "/v1/balance", field: "credits" },
    } as const
    const draft = draftFromPreset({
      id: "kubeez",
      name: "Kubeez",
      baseUrl: "https://api.kubeez.com",
      profile,
    })
    expect(profileFromDraft(draft)).toEqual(profile)
  })

  test("a half-filled balance probe is left off rather than sent malformed", () => {
    expect(
      profileFromDraft({ ...EMPTY_VEND_DRAFT, service: " acme ", balancePath: "/balance" }),
    ).toEqual({ service: "acme", authHeader: "Authorization", authScheme: "bearer" })
  })
})

describe("vend profile presentation", () => {
  test("names how an app sends the key, never the key", () => {
    const raw = { service: "k", authHeader: "X-API-Key", authScheme: "raw" } as const
    expect(describeVendAuth(raw)).toBe("X-API-Key: <key>")
    expect(describeVendAuth({ ...raw, authHeader: "Authorization", authScheme: "bearer" })).toBe(
      "Authorization: Bearer <key>",
    )
    expect(describeVendBalanceProbe(raw)).toBe("none — refills by re-test only")
  })

  test("an account with no stored profile edits from the Custom defaults", () => {
    expect(draftFromProfile(null)).toEqual(EMPTY_VEND_DRAFT)
  })
})
