// The /connect page for bin/ui-geometry: a client's request for a key, answered from a phone or a
// laptop. A browser, because what it holds is only true in one: the code fits its line, a provider's
// checkbox is really indeterminate, the answer stays on screen over a long list, and the keyboard
// alone can approve.
import type { Page } from "playwright"
import type { ApproveConnectInput, ConnectRequestView } from "../src/lib/api/client-connect"
import { keys } from "./fixture"
import { ID } from "./fixture-ids"
import { iso } from "./fixture-time"
import { type Checker, EPS } from "./geometry"
import { FONT_PIN_PATH } from "./server"

export const CONNECT_CODE = "WDJB-MJHT"

/** The longest names the API lets a client give, and an IPv6 address: nothing here may widen the page. */
export const connectRequest: ConnectRequestView = {
  userCode: CONNECT_CODE,
  clientId: "a-client-with-a-slug-as-long-as-the-router-allows-it-to-be-64-ch",
  clientName: "a client that uses every one of the eighty characters it has for its own name ok",
  deviceName: "a-user-with-a-long-name@a-build-host-with-a-longer-name.internal.example.com-ok!",
  profile: "a-name-for-this-router-that-uses-every-one-of-the-eighty-characters-it-has-for-i",
  address: "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
  requestedAt: iso(-60_000),
  expiresAt: iso(540_000),
  suggestedName: "a-user/a-client@a-build-host-with-a-longer-name.internal",
  defaultLifetimeDays: 90,
}

export async function assertConnect(
  page: Page,
  checker: Checker,
  origin: string,
  width: number,
): Promise<void> {
  const where = `connect @${width}`
  let sent: ApproveConnectInput | undefined
  await page.route(`**/api/admin/connect/${CONNECT_CODE}/approve`, async (route) => {
    sent = route.request().postDataJSON()
    await route.fulfill({ json: keys[0] })
  })

  await page.goto(`${origin}/connect?code=${CONNECT_CODE}`)
  const asked = await page
    .getByRole("radio", { name: /^Accounts/ })
    .waitFor({ timeout: 15_000 })
    .then(() => true)
    .catch(() => false)
  checker.check(asked, `${where}: the question never rendered`)
  if (!asked) return
  await page.addStyleTag({ url: FONT_PIN_PATH })
  await page.evaluate(async () => {
    await document.fonts.ready
  })

  const approve = page.getByRole("button", { name: "Approve" })
  checker.check(await approve.isEnabled(), `${where}: approving as it opens is not one click`)
  checker.check(
    (await page
      .locator("input:checked")
      .evaluateAll((all) => all.map((box) => box.getAttribute("value")).join())) === "all",
    `${where}: it does not open on Everything alone`,
  )

  // The keyboard alone from here on: the radio, a provider, one of its accounts, the name, Enter.
  await page.getByRole("radio", { name: /^Accounts/ }).focus()
  await page.keyboard.press("Space")
  const provider = page.locator('input[data-provider="anthropic-api"]')
  await provider.focus()
  await page.keyboard.press("Space")
  checker.check(await provider.isChecked(), `${where}: Space did not tick the whole provider`)
  await page.getByRole("button", { name: /anthropic-burst-api/ }).focus()
  await page.keyboard.press("Space")
  checker.check(
    await provider.evaluate((box: HTMLInputElement) => box.indeterminate && !box.checked),
    `${where}: a provider with some of its accounts ticked does not show it`,
  )

  const layout = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect()
    const answer = box("[data-connect-answer]")
    return {
      scrollWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      viewportHeight: window.innerHeight,
      answerBottom: answer?.bottom ?? Number.NaN,
      answerHeight: answer?.height ?? Number.NaN,
      pageHeight: document.documentElement.scrollHeight,
    }
  })
  checker.check(
    layout.scrollWidth <= layout.viewportWidth + EPS,
    `${where}: the page scrolls sideways (${layout.scrollWidth}px in ${layout.viewportWidth}px)`,
  )
  checker.check(
    layout.pageHeight > layout.viewportHeight && layout.answerBottom <= layout.viewportHeight + EPS,
    `${where}: Approve is not on screen beside a long list`,
  )
  checker.check(
    layout.answerHeight <= layout.viewportHeight / 3,
    `${where}: the answer covers ${layout.answerHeight}px of a ${layout.viewportHeight}px screen`,
  )

  await page.getByRole("textbox", { name: "Key name" }).focus()
  await page.keyboard.press("Enter")
  const done = await page
    .getByRole("heading", { name: /^Done/ })
    .waitFor({ timeout: 5_000 })
    .then(() => true)
    .catch(() => false)
  checker.check(done, `${where}: Enter did not approve`)
  checker.check(
    JSON.stringify(sent) ===
      JSON.stringify({
        name: connectRequest.suggestedName,
        scope: {
          kind: "accounts",
          accountIds: [ID.accApiKey, ID.accLongLabel, ID.accExhausted],
        },
        lifetimeDays: connectRequest.defaultLifetimeDays,
      }),
    `${where}: approving sent ${JSON.stringify(sent)}`,
  )
}
