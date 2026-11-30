import { expect, test } from "bun:test"
import { initials } from "../../src/lib/initials"

test("two words give their first letters, one word its first two", () => {
  expect(initials("local-admin")).toBe("LA")
  expect(initials("sam")).toBe("SA")
  expect(initials("ops@example.com")).toBe("OE")
  expect(initials("")).toBe("")
})
