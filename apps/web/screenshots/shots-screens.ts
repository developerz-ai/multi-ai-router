// What bin/shots photographs: one entry per screen, plus the states that only exist after a press
// (a dialog, the phone drawer). A new screen or dialog earns a line here.
import type { Page } from "playwright"
import { ACCOUNT_VIEW_STORAGE_KEY } from "../src/lib/account-view"
import { CONNECT_CODE, EXPIRED_CODE } from "./demo-connect"

export const VIEWPORTS = [
  { name: "phone", width: 390, height: 844 },
  { name: "laptop", width: 1024, height: 768 },
  { name: "desktop", width: 1440, height: 900 },
] as const

export type Viewport = (typeof VIEWPORTS)[number]

export interface Screen {
  readonly name: string
  readonly path: string
  /** What proves the data rendered; per viewport where the layout itself differs. */
  readonly ready: string | Readonly<Record<Viewport["name"], string>>
  /** Shoot at one viewport only: the state does not exist at the others. */
  readonly only?: Viewport["name"]
  readonly storage?: Readonly<Record<string, string>>
  readonly signedIn?: boolean
  readonly largeFleet?: boolean
  readonly failing?: string
  /** The screen is about a refusal the router gives (`DemoPage.refused`). */
  readonly refused?: boolean
  /** Presses that reach the state. With one, the viewport is shot, not the whole page. */
  readonly act?: (page: Page) => Promise<void>
  /** The whole page, also after presses, and with what sticks to the screen's bottom at its end. */
  readonly fullPage?: boolean
}

const CARDS = '[data-geometry="account-cost"][data-loaded="true"]'
const ACCOUNTS = {
  phone: '[data-geometry="accounts-phone"] [data-geometry="account-lane"]',
  laptop: CARDS,
  desktop: CARDS,
} as const
// Its own selector: a cost line alone is also on every card, so it would accept the wrong view.
const ROWS = '[data-geometry="account-row"] [data-geometry="account-cost"][data-loaded="true"]'

async function openDialog(page: Page, button: string): Promise<void> {
  await page.getByRole("button", { name: button }).first().click()
  await page.getByRole("dialog").waitFor()
}

const CONNECT = `/connect?code=${CONNECT_CODE}`
const ASKED = 'input[name="access"]'

/** Tick a whole provider, one account of another, and leave the rest: every checkbox state. */
async function chooseAccounts(page: Page): Promise<void> {
  await page.getByRole("radio", { name: /^Accounts/ }).check()
  await page.getByRole("checkbox", { name: /^OpenRouter/ }).check()
  await page.getByRole("button", { name: /claude-max-1/ }).click()
}

export const SCREENS: readonly Screen[] = [
  { name: "login", path: "/login", ready: "form, main button, main a", signedIn: false },
  {
    name: "login-for-connect",
    path: `/login?next=${encodeURIComponent(CONNECT)}`,
    ready: "form, main button, main a",
    signedIn: false,
  },
  { name: "connect-code", path: "/connect", ready: 'input[name="code"]' },
  { name: "connect", path: CONNECT, ready: ASKED, fullPage: true },
  { name: "connect-accounts", path: CONNECT, ready: ASKED, act: chooseAccounts, fullPage: true },
  // As the screen shows it mid-list: what is granted, and the buttons, stay in reach.
  { name: "connect-scrolled", path: CONNECT, ready: ASKED, act: chooseAccounts },
  {
    name: "connect-pools",
    path: CONNECT,
    ready: ASKED,
    act: async (page) => {
      await page.getByRole("radio", { name: /^Pools/ }).check()
      await page.getByRole("button", { name: /claude-subs/ }).click()
    },
    fullPage: true,
  },
  {
    name: "connect-done",
    path: CONNECT,
    ready: ASKED,
    act: async (page) => {
      await chooseAccounts(page)
      await page.getByRole("button", { name: "Approve" }).click()
      await page.getByRole("heading", { name: /^Done/ }).waitFor()
    },
    fullPage: true,
  },
  {
    name: "connect-expired",
    path: `/connect?code=${EXPIRED_CODE}`,
    ready: 'input[name="code"]',
    refused: true,
  },
  { name: "overview", path: "/", ready: "text=Re-check all" },
  {
    name: "nav-drawer",
    path: "/",
    ready: "text=Re-check all",
    only: "phone",
    act: async (page) => {
      await page.getByRole("button", { name: "Open navigation" }).click()
      await page.locator('#app-nav[data-open="true"]').waitFor()
    },
  },
  { name: "accounts", path: "/accounts", ready: ACCOUNTS },
  {
    name: "accounts-list",
    path: "/accounts",
    ready: { ...ACCOUNTS, laptop: ROWS, desktop: ROWS },
    storage: { [ACCOUNT_VIEW_STORAGE_KEY]: "list" },
  },
  {
    name: "account-add",
    path: "/accounts",
    ready: ACCOUNTS,
    act: (page) => openDialog(page, "Add account"),
  },
  {
    name: "account-reconnect-unknown",
    path: "/accounts",
    ready: ACCOUNTS,
    failing: "/api/admin/providers",
    refused: true,
    act: async (page) => {
      await openDialog(page, "Reconnect all")
      await page.getByText("The provider list could not be loaded").waitFor()
    },
  },
  // Production size: whether what needs a person still stands out among 36 accounts.
  { name: "fleet-overview", path: "/", ready: "text=Re-check all", largeFleet: true },
  { name: "fleet-accounts", path: "/accounts", ready: ACCOUNTS, largeFleet: true },
  {
    name: "fleet-accounts-list",
    path: "/accounts",
    ready: { ...ACCOUNTS, laptop: ROWS, desktop: ROWS },
    storage: { [ACCOUNT_VIEW_STORAGE_KEY]: "list" },
    largeFleet: true,
  },
  { name: "fleet-pools", path: "/pools", ready: "text=review-bots", largeFleet: true },
  { name: "pools", path: "/pools", ready: "text=api-failover" },
  {
    name: "pool-add",
    path: "/pools",
    ready: "text=api-failover",
    act: (page) => openDialog(page, "pool"),
  },
  {
    name: "pool-edit",
    path: "/pools",
    ready: "text=api-failover",
    act: (page) => openDialog(page, "Edit"),
  },
  { name: "keys", path: "/keys", ready: '[data-geometry="key-cost"][data-loaded="true"]' },
  {
    name: "key-add",
    path: "/keys",
    ready: '[data-geometry="key-cost"][data-loaded="true"]',
    act: (page) => openDialog(page, "key"),
  },
  { name: "usage", path: "/usage?window=30d", ready: 'section[aria-label="Daily heatmaps"]' },
  {
    name: "usage-custom",
    path: "/usage?from=2026-10-20T12:00:00Z&to=2026-11-18T14:20:00Z",
    ready: 'section[aria-label="Daily heatmaps"]',
  },
  { name: "settings", path: "/settings", ready: "main h2" },
  { name: "not-found", path: "/no-such-page", ready: "main h1" },
]
