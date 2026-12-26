/**
 * Every path the console has a screen on, and so every path the router answers with its page.
 *
 * The browser's router owns the screens (`apps/web/src/lib/routes.ts`); this names them for a
 * process that cannot load it. `apps/web/test/unit/routes.test.ts` holds the two equal, so a screen
 * that a reload would answer `404` fails the build.
 */
export const CONSOLE_PATHS = [
  "/",
  "/accounts",
  "/pools",
  "/keys",
  "/usage",
  "/settings",
  "/login",
  "/connect",
] as const
