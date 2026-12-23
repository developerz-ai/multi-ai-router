import { type RouteSectionProps, useLinkState, useLocation, useNavigate } from "@solidjs/router"
import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js"
import { Button } from "../components/Button"
import { ErrorState } from "../components/ErrorState"
import { Icon } from "../components/Icon"
import { ScreenErrorBoundary } from "../components/ScreenErrorBoundary"
import { ThemeToggle } from "../components/ThemeToggle"
import { OperatorChangedError } from "../lib/api/errors"
import { sessionLost, takenOverBy } from "../lib/api/session"
import { cx } from "../lib/cx"
import { createFocusTrap } from "../lib/focus-trap"
import { initials } from "../lib/initials"
import { loadedData } from "../lib/loaded"
import { takeReturn } from "../lib/login-return"
import { createMediaQuery, SIDEBAR_QUERY } from "../lib/media"
import { attentionCount, countFor, countLabel } from "../lib/nav-counts"
import { useAllAccounts } from "../lib/queries/accounts"
import { useLogout, useSession } from "../lib/queries/session"
import { useSettings } from "../lib/queries/settings"
import { CONSOLE_ROUTES, type ConsoleRoute, loginPathFor } from "../lib/routes"
import { createScrollLock } from "../lib/scroll-lock"
import styles from "./AppLayout.module.scss"

/**
 * One nav entry. Router 2 has no link component: a plain `<a href>` is the link
 * vocabulary, and `useLinkState` is its programmatic view of the same state
 * (prefix match, or exact when `end` is set — the router treats a link to `/`
 * as exact either way). The active class comes from that state instead of a
 * link component's `activeClass`, so the drawer and the sidebar style it
 * identically.
 */
function NavLink(props: { route: ConsoleRoute; count: number | undefined }) {
  const link = useLinkState(() => props.route.path, { end: props.route.end === true })
  return (
    <a
      aria-current={link.current() ? "page" : undefined}
      class={cx(styles.navLink, link.active() && styles.navLinkActive)}
      href={props.route.path}
    >
      {/* The current route is marked by shape and weight as well as
          colour: a rail on the inline edge plus a heavier label. */}
      <span aria-hidden="true" class={styles.navRail} />
      <Icon name={props.route.icon} />
      <span class={styles.navLabel}>{props.route.label}</span>
      <Show when={props.count}>
        {(count) => (
          <>
            <span aria-hidden="true" class={styles.countUrgent}>
              {count()}
            </span>
            <span class={styles.srOnly}>{countLabel(count())}</span>
          </>
        )}
      </Show>
    </a>
  )
}

/**
 * Chrome for every authenticated surface. `/login` renders outside it — a login
 * screen with a nav to pages you cannot reach is a bug, not a shell.
 *
 * An operator who signs in on another tab replaces the session under this one.
 * The console closes over that, forms and dialogs included, and only a reload
 * opens it again, as whoever is signed in by then.
 */
export default function AppLayout(props: RouteSectionProps) {
  return (
    <Show fallback={<Console {...props} />} when={takenOverBy()}>
      {(operator) => (
        <main class={styles.main}>
          <ErrorState
            error={new OperatorChangedError(operator())}
            onRetry={() => window.location.reload()}
            retryLabel={`Continue as ${operator()}`}
            title="Another operator signed in"
          />
        </main>
      )}
    </Show>
  )
}

/**
 * One nav element serves both layouts. Below `SIDEBAR_QUERY` it is a modal
 * off-canvas drawer; at and above it, a permanent full-height sidebar. Nothing
 * is duplicated, so a link cannot exist in one and not the other.
 */
function Console(props: RouteSectionProps) {
  const isSidebar = createMediaQuery(SIDEBAR_QUERY)
  const [drawerOpen, setDrawerOpen] = createSignal(false)
  const location = useLocation()
  const navigate = useNavigate()

  // Establishes the session for the whole console: it puts the CSRF token in
  // place before any surface can mutate anything, and its 401 is what trips
  // `sessionLost` on a cold load with no cookie.
  const session = useSession()
  const logout = useLogout()

  // Only the version is wanted here, but the settings body is one small object and
  // the settings screen asks for the same query key — so the footer costs a cache
  // read rather than a request of its own. It is the **server's** version, not this
  // bundle's: a console reloaded from a stale cache must not name a build nothing is
  // running.
  const settings = useSettings()

  // Overview's urgent count. The same query key the overview uses, so it is a
  // cache read once that screen has loaded, and moves with the same poll.
  const accounts = useAllAccounts()
  const attention = createMemo(() => attentionCount(loadedData(accounts)))
  const urgent = () => countFor("/", attention())

  /**
   * **The single place a lost session becomes a redirect.** Any 401, from any
   * endpoint, flips this signal inside the API client; routing from here means
   * no route has to decide for itself whether its own 401 means "log in again",
   * and no surface renders a page of error cards over a dead cookie.
   */
  createEffect(
    () => sessionLost(),
    (lost) => {
      if (lost) navigate(loginPathFor(location.pathname, location.search), { replace: true })
    },
  )

  // Single sign-on always lands on `/`; this is where it was going.
  createEffect(
    () => session.isSuccess,
    (signedIn) => {
      if (!signedIn) return
      const kept = takeReturn()
      if (kept !== "/" && untrack(() => location.pathname) === "/")
        navigate(kept, { replace: true })
    },
  )

  const signOut = () => {
    // v6 dropped `mutate(vars, { onSuccess })`: `mutate` returns the promise
    // and per-call callbacks are gone, so the navigation runs after it settles.
    void logout.mutate().then(
      () => navigate("/login", { replace: true }),
      () => {},
    )
  }

  let navRef: HTMLElement | undefined
  let toggleRef: HTMLButtonElement | undefined

  /** The nav is modal only while it is a drawer. As a sidebar it never is. */
  const modal = createMemo(() => !isSidebar() && drawerOpen())
  /** Closed drawer: out of the a11y tree and out of the tab order entirely. */
  const navHidden = createMemo(() => !isSidebar() && !drawerOpen())

  const close = () => setDrawerOpen(false)

  // Navigating is the drawer's whole job; once it is done, get out of the way.
  createEffect(
    () => location.pathname,
    () => {
      close()
    },
  )

  // Growing past the breakpoint turns the drawer into the sidebar. Drop the
  // open state so shrinking back does not reveal a drawer nobody opened.
  createEffect(
    () => isSidebar(),
    (wide) => {
      if (wide) close()
    },
  )

  createFocusTrap({
    container: () => navRef,
    active: modal,
    onEscape: close,
    restoreTo: () => toggleRef,
  })
  createScrollLock(modal)

  return (
    <div class={styles.shell}>
      <a class={styles.skipLink} href="#main">
        Skip to content
      </a>

      <header class={styles.topbar}>
        <button
          aria-controls="app-nav"
          aria-expanded={drawerOpen() ? "true" : "false"}
          aria-label={`${drawerOpen() ? "Close navigation" : "Open navigation"}${
            urgent() === undefined ? "" : countLabel(urgent() ?? 0)
          }`}
          class={styles.menuButton}
          onClick={() => setDrawerOpen(!drawerOpen())}
          ref={toggleRef}
          type="button"
        >
          <Icon name={drawerOpen() ? "close" : "menu"} />
          {/* The drawer hides Overview's count on a phone, so the press that opens it carries it. */}
          <Show when={urgent()}>
            {(count) => (
              <span aria-hidden="true" class={cx(styles.countUrgent, styles.menuCount)}>
                {count()}
              </span>
            )}
          </Show>
        </button>
        <span class={styles.topbarBrand}>
          <span class={styles.brandMark}>
            <Icon name="brand" />
          </span>
          multi-ai-router
        </span>
      </header>

      <Show when={modal()}>
        {/* Dismiss on outside tap. Keyboard users get Escape. */}
        <div aria-hidden="true" class={styles.scrim} onClick={close} />
      </Show>

      <nav
        aria-label="Sections"
        class={styles.sidebar}
        data-open={drawerOpen() ? "true" : "false"}
        id="app-nav"
        inert={navHidden()}
        ref={navRef}
      >
        <div class={styles.brand}>
          <span class={styles.brandName}>
            <span class={styles.brandMark}>
              <Icon name="brand" />
            </span>
            multi-ai-router
          </span>
          <span class={styles.brandNote}>Admin console</span>
          {/* The top bar's own toggle sits under the scrim while the drawer is open. */}
          <button
            aria-label="Close navigation"
            class={styles.drawerClose}
            onClick={close}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>

        <ul class={styles.navList}>
          <For each={CONSOLE_ROUTES}>
            {(route) => (
              <li>
                <NavLink count={countFor(route.path, attention())} route={route} />
              </li>
            )}
          </For>
        </ul>

        <div class={styles.navFooter}>
          {/* Absent until the first answer: a name that flickers in from a placeholder is noise. */}
          <Show when={loadedData(session)}>
            {(current) => (
              <span class={styles.identity}>
                <span aria-hidden="true" class={styles.avatar}>
                  {initials(current().username)}
                </span>
                <span>Signed in as {current().username}</span>
              </span>
            )}
          </Show>
          <div class={styles.footerActions}>
            <ThemeToggle />
            <Button busy={logout.isPending} onClick={signOut} size="sm" tone="ghost">
              Sign out
            </Button>
          </div>
          <Show when={logout.error}>
            {(error) => <span role="alert">Sign out failed: {error().message}</span>}
          </Show>
          {/* Absent rather than
              "unknown" while it loads: a version that flickers through a
              placeholder is a version someone copies into a bug report. */}
          <Show when={loadedData(settings)}>
            {(current) => <span class={styles.version}>v{current().version}</span>}
          </Show>
        </div>
      </nav>

      <main class={styles.main} id="main" tabindex="-1">
        {/* Inside `<main>`, so a screen that fails to load leaves the nav usable. */}
        <ScreenErrorBoundary resetKey={() => location.pathname}>
          {props.children}
        </ScreenErrorBoundary>
      </main>
    </div>
  )
}
