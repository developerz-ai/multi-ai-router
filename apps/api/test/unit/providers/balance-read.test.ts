import { describe, expect, test } from "bun:test"
import { httpDriver } from "../../../src/providers"
import { deepSeekBalanceRead } from "../../../src/providers/drivers/deepseek-balance"
import { openRouterKeyRead } from "../../../src/providers/drivers/openrouter-key"
import { zaiQuotaRead } from "../../../src/providers/drivers/zai-quota"
import { pinnedReadUrl } from "../../../src/providers/quota-read"
import type { DriverAccount } from "../../../src/providers/types"

/**
 * The balance parsers and the endpoint guard every provider-owned read shares. Fixtures are the
 * response examples of each provider's own reference page, read 2026-12-05.
 */

const account = (provider: DriverAccount["provider"], baseUrl: string | null): DriverAccount => ({
  id: "acc-1",
  provider,
  baseUrl,
})

describe("which accounts a provider-owned read may be sent for, failures first", () => {
  test("z.ai's own documented base as an override still reads the coding-plan quota", () => {
    // The base z.ai's Claude Code guide exports, and the one its glm-plan-usage plugin derives the
    // quota URL from. Any override at all used to drop the read, so the gauge never showed.
    const url = zaiQuotaRead.url(account("zai", "https://api.z.ai/api/anthropic"))
    expect(url?.href).toBe("https://api.z.ai/api/monitor/usage/quota/limit")
  })

  test("an override on another origin is never sent the credential", () => {
    expect(zaiQuotaRead.url(account("zai", "https://proxy.example/api/anthropic"))).toBeNull()
    expect(deepSeekBalanceRead.url(account("deepseek", "https://proxy.example/v1"))).toBeNull()
  })

  test("an override that is not a URL reads as another origin", () => {
    expect(pinnedReadUrl(account("deepseek", "not a url"), "https://api.deepseek.com/x")).toBeNull()
  })

  test("no override reads the pinned endpoint; a blank one counts as none", () => {
    expect(deepSeekBalanceRead.url(account("deepseek", null))?.href).toBe(
      "https://api.deepseek.com/user/balance",
    )
    expect(openRouterKeyRead.url(account("openrouter", "  "))?.href).toBe(
      "https://openrouter.ai/api/v1/key",
    )
  })
})

describe("the DeepSeek balance", () => {
  test("a balance that is not a decimal string is unreadable, never a zero", () => {
    expect(
      deepSeekBalanceRead.read({
        is_available: true,
        balance_infos: [{ currency: "CNY", total_balance: "lots" }],
      }),
    ).toBeNull()
  })

  test("a currency that is not an ISO 4217 code is unreadable: an echoed key is never stored", () => {
    const echoed = "Bearer sk-test-echoed-credential"
    expect(
      deepSeekBalanceRead.read({ balance_infos: [{ currency: echoed, total_balance: "1.00" }] }),
    ).toBeNull()
    expect(
      deepSeekBalanceRead.read({ balance_infos: [{ currency: "usd", total_balance: "1.00" }] }),
    ).toBeNull()
  })

  test("a balance too large for a finite number is unreadable, never Infinity", () => {
    expect(
      deepSeekBalanceRead.read({
        balance_infos: [{ currency: "USD", total_balance: "9".repeat(309) }],
      }),
    ).toBeNull()
  })

  test("a currency stated twice is unreadable, not a key collision in the store", () => {
    expect(
      deepSeekBalanceRead.read({
        balance_infos: [
          { currency: "USD", total_balance: "1.00" },
          { currency: "USD", total_balance: "2.00" },
        ],
      }),
    ).toBeNull()
  })

  test("the documented example reads one amount per currency", () => {
    expect(
      deepSeekBalanceRead.read({
        is_available: true,
        balance_infos: [
          {
            currency: "CNY",
            total_balance: "110.00",
            granted_balance: "10.00",
            topped_up_balance: "100.00",
          },
          { currency: "USD", total_balance: "-1.50", granted_balance: "0", topped_up_balance: "0" },
        ],
      }),
    ).toEqual([
      { currency: "CNY", available: 110 },
      { currency: "USD", available: -1.5 },
    ])
  })

  test("the driver carries it, and a provider with no balance API has none", () => {
    expect(httpDriver("deepseek")?.balanceRead).toBe(deepSeekBalanceRead)
    expect(httpDriver("anthropic-api")?.balanceRead).toBeUndefined()
    expect(httpDriver("openai-api")?.balanceRead).toBeUndefined()
    // OpenRouter's `/credits` takes a management key, which cannot serve inference: an Account
    // never holds one, so the driver declares no balance read rather than one that always 403s.
    expect(httpDriver("openrouter")?.balanceRead).toBeUndefined()
    expect(httpDriver("zai")?.balanceRead).toBeUndefined()
  })
})
