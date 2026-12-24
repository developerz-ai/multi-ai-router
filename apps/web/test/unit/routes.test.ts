import { describe, expect, test } from "bun:test"
import {
  CONNECT_PATH,
  CONSOLE_ROUTES,
  LOGIN_PATH,
  loginPathFor,
  safeNextPath,
} from "../../src/lib/routes"

// The route table drives both the router and the navigation, so a mistake here
// is a mistake in two places at once. These are pure structural checks — the
// lazy import thunks are never called.

describe("CONSOLE_ROUTES", () => {
  test("covers the documented console surfaces", () => {
    expect(CONSOLE_ROUTES.map((route) => route.path)).toEqual([
      "/",
      "/accounts",
      "/pools",
      "/keys",
      "/usage",
      "/settings",
    ])
  })

  test("has no duplicate paths", () => {
    const paths = CONSOLE_ROUTES.map((route) => route.path)
    expect(new Set(paths).size).toBe(paths.length)
  })

  test("every route is navigable: absolute path, label, icon", () => {
    for (const route of CONSOLE_ROUTES) {
      expect(route.path.startsWith("/")).toBe(true)
      expect(route.label.length).toBeGreaterThan(0)
      expect(route.icon.length).toBeGreaterThan(0)
    }
  })

  test("each route has its own icon", () => {
    const icons = CONSOLE_ROUTES.map((route) => route.icon)
    expect(new Set(icons).size).toBe(icons.length)
  })

  // Without `end`, the root route prefix-matches every path and the sidebar
  // marks Overview as current on every screen. It is the only route that needs
  // it, and it is the one most easily forgotten.
  test("only the root route opts out of prefix matching", () => {
    const exact = CONSOLE_ROUTES.filter((route) => route.end === true).map((route) => route.path)
    expect(exact).toEqual(["/"])
  })

  test("login lives outside the console shell", () => {
    expect(CONSOLE_ROUTES.map((route) => route.path)).not.toContain(LOGIN_PATH)
  })

  // The nav is this table, so being in it is what would put a client's request there.
  test("a client's request is a page, and never a nav item", () => {
    expect(CONSOLE_ROUTES.map((route) => route.path)).not.toContain(CONNECT_PATH)
  })
})

// The redirect a lost session performs. Two failure modes are worth a test each:
// a loop back onto the login screen, and an open redirect off this origin.
describe("loginPathFor", () => {
  test("carries the surface the operator was on", () => {
    expect(loginPathFor("/keys")).toBe("/login?next=%2Fkeys")
  })

  test("keeps the query the view was linked with", () => {
    expect(loginPathFor("/usage", "?window=30d&owner=marta")).toBe(
      "/login?next=%2Fusage%3Fwindow%3D30d%26owner%3Dmarta",
    )
    expect(loginPathFor(LOGIN_PATH, "?next=%2Fkeys")).toBe(LOGIN_PATH)
  })

  test("a client's code survives the way to the login page and back", () => {
    const login = loginPathFor(CONNECT_PATH, "?code=WDJB-MJHT")
    expect(login).toBe("/login?next=%2Fconnect%3Fcode%3DWDJB-MJHT")
    const next = new URLSearchParams(login.split("?")[1]).get("next")
    expect(safeNextPath(next ?? undefined)).toBe("/connect?code=WDJB-MJHT")
  })

  test("never points back at itself, and never at the default surface", () => {
    expect(loginPathFor(LOGIN_PATH)).toBe(LOGIN_PATH)
    expect(loginPathFor("/")).toBe(LOGIN_PATH)
  })
})

describe("safeNextPath", () => {
  test("round-trips a console path", () => {
    expect(safeNextPath("/accounts")).toBe("/accounts")
  })

  test("refuses anything that leaves this origin", () => {
    expect(safeNextPath("//evil.example/steal")).toBe("/")
    expect(safeNextPath("https://evil.example")).toBe("/")
    expect(safeNextPath("javascript:alert(1)")).toBe("/")
  })

  test("refuses a backslash or control-character spelling of a protocol-relative URL", () => {
    // Browsers read `/\evil.example` as `//evil.example` and drop a tab inside a URL.
    expect(safeNextPath("/\\evil.example")).toBe("/")
    expect(safeNextPath("/\t/evil.example")).toBe("/")
    expect(safeNextPath("/\n/evil.example")).toBe("/")
  })

  test("keeps the query and fragment of a console path", () => {
    expect(safeNextPath("/usage?window=7d#feed")).toBe("/usage?window=7d#feed")
  })

  test("a missing or repeated parameter falls back to the overview", () => {
    expect(safeNextPath(undefined)).toBe("/")
    expect(safeNextPath(["/keys", "/pools"])).toBe("/")
  })
})
