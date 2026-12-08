/**
 * The 1.x declarative router API, on top of the installed @solidjs/router 2.x.
 * This is the legacy router adapter for component tests.
 *
 * Router 2 replaced the `<Router>{<Route/>}</Router>` tree with
 * `createRouter({ routes, history })` and ships no components at all. Ten
 * component suites still declare their tree as nested `<Route>` JSX, so the
 * test preload (`solid-plugin.ts`) rewrites those four names here instead of
 * each suite being rewritten by hand. Hooks (`useNavigate`, `useLocation`,
 * `useLinkState`, ...) stay on the real router and read the context it
 * provides, so navigation and the location the suite asserts on are the real
 * one.
 *
 * The tree is recovered by recording, not by rendering it twice: Solid 2
 * compiles `<Route …/>` to an eager `Route(props)` call, so each one records
 * itself into the collector its parent opened. Reading a `Router`'s children
 * is what forces those calls.
 *
 * Not shipped, and not a second routing implementation: the app's own tree is
 * `createRouter` directly, in `src/lib/routes.ts`.
 */

import { createRouter, defineRoutes, memoryHistory, useLinkState } from "@solidjs/router"
import type { JSX } from "@solidjs/web"

/** Router 2's route definition, as far as this adapter produces it. */
interface LegacyRouteNode {
  path?: string
  component?: unknown
  children: LegacyRouteNode[]
}

interface LegacyRouteProps {
  path?: string
  component?: unknown
  children?: JSX.Element
}

/** The collector the innermost open `Router` or `Route` is appending to. */
const collectors: LegacyRouteNode[][] = []

function recordChildren(value: JSX.Element | undefined): void {
  // Reading the compiled `children` getter is what runs the `<Route>` calls
  // inside it; each one records itself into the collector open right now.
  void value
}

/**
 * A v1 `<Route>`: records path and component, and opens a collector of its own
 * so nested routes become its children rather than its siblings.
 */
export function Route(props: LegacyRouteProps): JSX.Element | null {
  const node: LegacyRouteNode = {
    ...(props.path === undefined ? {} : { path: props.path }),
    ...(props.component === undefined ? {} : { component: props.component }),
    children: [],
  }
  collectors[collectors.length - 1]?.push(node)
  if (props.children !== undefined) {
    collectors.push(node.children)
    try {
      recordChildren(props.children)
    } finally {
      collectors.pop()
    }
  }
  return null
}

/**
 * A v1 `<A>`, built on router 2's own link state rather than stubbed out: the
 * suite that exercises it asserts the active class and `aria-current`, so a
 * component that rendered its children and dropped `href` would pass an
 * interaction that navigated nowhere. `end` passes straight through; a link to
 * the router root is exact in v2 either way.
 */
export function A(props: {
  href: string
  end?: boolean
  class?: string
  activeClass?: string
  children?: JSX.Element
}): JSX.Element {
  const link = useLinkState(() => props.href, { end: props.end === true })
  const className = (): string | undefined => {
    const active = props.activeClass !== undefined && link.active()
    return (
      [props.class, active ? props.activeClass : undefined].filter(Boolean).join(" ") || undefined
    )
  }
  return (
    <a aria-current={link.current() ? "page" : undefined} class={className()} href={props.href}>
      {props.children}
    </a>
  )
}

interface LegacyRouterProps {
  children?: JSX.Element
  history?: unknown
  root?: (props: { children?: JSX.Element }) => JSX.Element
}

function renderLegacyRouter(props: LegacyRouterProps, memory: boolean): JSX.Element {
  const routes: LegacyRouteNode[] = []
  collectors.push(routes)
  try {
    recordChildren(props.children)
  } finally {
    collectors.pop()
  }
  // The v1 tree is absolute-path JSX; router 2's `defineRoutes` takes the same
  // nesting, and an absolute child path joins to itself.
  const Router = createRouter({
    routes: defineRoutes(routes as never),
    ...(memory ? { history: (props.history ?? memoryHistory("/")) as never } : {}),
  })
  const rendered = Router({}) as JSX.Element
  return props.root === undefined ? rendered : props.root({ children: rendered })
}

/** The v1 `<Router>`: browser history, the tree from the JSX children. */
export function Router(props: LegacyRouterProps): JSX.Element {
  return renderLegacyRouter(props, false)
}

/** The v1 `<MemoryRouter>`: the history the suite drives. */
export function MemoryRouter(props: LegacyRouterProps): JSX.Element {
  return renderLegacyRouter(props, true)
}

/**
 * The v1 `createMemoryHistory()`. Router 2's memory adapter has the same
 * surface the suites drive (`set({ value })`, `back`, `forward`, `listen`).
 */
export function createMemoryHistory(): ReturnType<typeof memoryHistory> {
  return memoryHistory("/")
}
