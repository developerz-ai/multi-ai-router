// The price table under a real keyboard, for bin/ui-geometry. A browser, because the fault it holds
// lives in the box itself: a decimal passes through text a number input reports as another value,
// and writing that value back moves the caret. happy-dom has neither.
import type { Page } from "playwright"
import type { AuditPage } from "../src/lib/api/audit"
import type { EgressOverview } from "../src/lib/api/egress"
import type { SettingsView } from "../src/lib/api/settings"
import { settings } from "./fixture"
import type { Checker } from "./geometry"

const PRICED = {
  ...settings,
  prices: {
    ...settings.prices,
    shipped: [
      {
        provider: "anthropic-api",
        model: "claude-priced",
        inputPerMtok: 5,
        outputPerMtok: 25,
        cacheReadPerMtok: 0.5,
        cacheWritePerMtok: 6.25,
      },
    ],
  },
} satisfies SettingsView

/** Every read the Settings page makes besides the ones the shared mock already answers. */
const READS: Readonly<Record<string, unknown>> = {
  settings: PRICED,
  "egress-proxies": {
    configured: false,
    vendors: [],
    proxies: [],
    assigned: [],
  } satisfies EgressOverview,
  tasks: { tasks: [] },
  audit: { limit: 50, events: [] } satisfies AuditPage,
}

/** Type a decimal, save it, and read the number the PATCH carries. */
export async function assertPriceTyping(
  page: Page,
  checker: Checker,
  origin: string,
): Promise<void> {
  const saved: unknown[] = []
  for (const [path, body] of Object.entries(READS)) {
    await page.route(`**/api/admin/${path}*`, async (route) => {
      if (route.request().method() === "PATCH") saved.push(route.request().postDataJSON())
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(body),
      })
    })
  }
  await page.goto(`${origin}/settings`)
  const rate = page.getByLabel(/^Input rate for anthropic-api claude-priced/)
  const save = page.getByRole("button", { name: "Save price overrides" })
  const type = async (text: string) => {
    await rate.click()
    await page.keyboard.press("ControlOrMeta+a")
    await page.keyboard.type(text)
  }

  await type("1,25")
  checker.check(
    (await save.isDisabled()) &&
      (await page.getByText(/claude-priced has a rate that is not a number/).isVisible()),
    `settings: "1,25" was not refused as a price`,
  )

  await type("1.25")
  const shown = await rate.inputValue()
  checker.check(shown === "1.25", `settings: typing 1.25 into a rate shows "${shown}"`)
  await save.click()
  await page.waitForTimeout(100)
  const sent = JSON.stringify(saved)
  checker.check(
    sent.includes('"inputPerMtok":1.25,'),
    `settings: typing 1.25 into a rate saved ${sent}`,
  )
}
