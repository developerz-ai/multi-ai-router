import { afterEach, expect, test } from "bun:test"
import {
  ACCOUNT_VIEW_STORAGE_KEY,
  loadAccountView,
  parseAccountView,
  storeAccountView,
} from "../../src/lib/account-view"

// The Accounts page's Cards | List choice (#665): remembered per browser, Cards whenever the
// store has nothing usable or cannot be read at all.

const realStorage = Object.getOwnPropertyDescriptor(window, "localStorage")
afterEach(() => {
  if (realStorage !== undefined) Object.defineProperty(window, "localStorage", realStorage)
  localStorage.removeItem(ACCOUNT_VIEW_STORAGE_KEY)
})

const throwingStorage = () =>
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("blocked", "SecurityError")
    },
  })

test("anything but a known view parses to Cards", () => {
  expect(parseAccountView("list")).toBe("list")
  expect(parseAccountView("cards")).toBe("cards")
  expect(parseAccountView(null)).toBe("cards")
  expect(parseAccountView("table")).toBe("cards")
  expect(parseAccountView("LIST")).toBe("cards")
})

test("a stored choice survives a reload", () => {
  expect(loadAccountView()).toBe("cards")
  storeAccountView("list")
  expect(localStorage.getItem(ACCOUNT_VIEW_STORAGE_KEY)).toBe("list")
  expect(loadAccountView()).toBe("list")
  storeAccountView("cards")
  expect(loadAccountView()).toBe("cards")
})

test("a store that throws reads as Cards and swallows the write", () => {
  throwingStorage()
  expect(loadAccountView()).toBe("cards")
  expect(() => storeAccountView("list")).not.toThrow()
})
