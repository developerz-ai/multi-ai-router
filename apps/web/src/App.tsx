import { Router } from "./lib/routes"

/**
 * The route shell. `/login` sits outside `AppShell`; every console surface
 * nests inside it, so the nav is defined once and derived from the same table.
 *
 * The tree itself lives in `lib/routes.ts` as a router 2 config: the instance is
 * the provider, and it renders its own outlet, so this component mounts it with
 * no children. The shell is a layout route in that tree rather than a root
 * wrapper, which is what keeps the nav off the login screen.
 */
export function App() {
  return <Router />
}
