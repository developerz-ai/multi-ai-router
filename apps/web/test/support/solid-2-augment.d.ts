/**
 * Additive type surface for the Solid 2 migration's test compatibility layer.
 *
 * This file is a module (it has imports), so its `declare module` blocks
 * augment the real `solid-js` and `@solidjs/router` declarations instead of
 * replacing them. The runtime counterparts live in `solid-plugin.ts` and
 * `src/lib/solid-compat.ts`.
 *
 * The router block exists because the preload rewrites the 1.x component
 * imports of every component suite onto `test/support/router-v1-compat` — the
 * names below are that adapter's exports, which is where those imports land at
 * runtime. TypeScript resolves the original specifier first, so without this
 * the suites would not type-check after router 2 removed the components.
 *
 * Every member below is router 2's own type where router 2 has one:
 * `component` is `RouteDefinition["component"]` (its `RouteSectionComponent`
 * union) rather than `Component<object>`, and the history is the real
 * `MemoryHistoryAdapter`. Both are wider than a hand-written stand-in, so a
 * section component that reads `params`, `location` and `children` off
 * `RouteSectionProps` drops into a route without a cast, while a component
 * with an incompatible prop contract is still rejected.
 */
import type { MemoryHistoryAdapter, RouteDefinition } from "@solidjs/router"
import type { JSX } from "@solidjs/web"
import type { Component } from "solid-js"

declare module "solid-js" {
  namespace JSX {
    type Element = import("@solidjs/web").JSX.Element
    type IntrinsicElements = import("@solidjs/web").JSX.IntrinsicElements
  }
  /** Solid 2 has no one-shot mount effect; `src/lib/solid-compat.ts` supplies one. */
  function onMount(fn: () => void): void
}

declare module "@solidjs/router" {
  /** Rewritten to `test/support/router-v1-compat` by the test preload. */
  function Router(props: {
    children?: JSX.Element
    root?: Component<{ children?: JSX.Element }>
  }): JSX.Element
  function Route(props: {
    path?: string
    component?: RouteDefinition["component"]
    children?: JSX.Element
  }): JSX.Element
  function MemoryRouter(props: {
    history?: MemoryHistoryAdapter
    children?: JSX.Element
    root?: Component<{ children?: JSX.Element }>
  }): JSX.Element
  function createMemoryHistory(): MemoryHistoryAdapter
  /** The v1 `<A>`, which `router-v1-compat` renders as a real anchor. */
  const A: Component<{
    href: string
    end?: boolean
    activeClass?: string
    children?: JSX.Element
    [key: string]: unknown
  }>
}
