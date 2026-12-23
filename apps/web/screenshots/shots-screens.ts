// What bin/shots photographs: one entry per screen, plus the states that only exist after a press
// (a dialog, the phone drawer). A new screen or dialog earns a line here.
import type { Page } from "playwright"
import { ACCOUNT_VIEW_STORAGE_KEY } from "../src/lib/account-view"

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
  /** Presses that reach the state. With one, the viewport is shot, not the whole page. */
  readonly act?: (page: Page) => Promise<void>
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

export const SCREENS: readonly Screen[] = [
  { name: "login", path: "/login", ready: "form, main button, main a", signedIn: false },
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
  { name: "settings", path: "/settings", ready: "main h2" },
  { name: "not-found", path: "/no-such-page", ready: "main h1" },
]
