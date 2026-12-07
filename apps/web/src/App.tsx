import { createRouter, intentPreload } from "@solidjs/router"
import { AppShell, CONSOLE_ROUTES, LOGIN_PATH, LoginScreen, NotFoundScreen } from "./lib/routes"

/**
 * The route shell. `/login` sits outside `AppShell`; every console surface
 * nests inside it, so the nav is defined once and derived from the same table.
 * One module-scope instance: Solid Router 2 takes its route tree as data.
 */
export const appRouter = createRouter({
  routes: [
    { path: LOGIN_PATH, component: LoginScreen },
    {
      path: "/",
      component: AppShell,
      children: [
        // Static configuration: the router walks this array once at setup.
        ...CONSOLE_ROUTES.map((route) => ({ path: route.path, component: route.component })),
        { path: "*", component: NotFoundScreen },
      ],
    },
  ],
  preloadLinks: intentPreload(),
})
