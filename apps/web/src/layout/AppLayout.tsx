import { A, type RouteSectionProps, useLocation, useNavigate } from "@solidjs/router"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack } from "solid-js"
import { Button } from "../components/Button"
import { CommandPalette } from "../components/CommandPalette"
import { Icon } from "../components/Icon"
import { ScreenErrorBoundary } from "../components/ScreenErrorBoundary"
import { ThemeToggle } from "../components/ThemeToggle"
import { sessionLost } from "../lib/api/session"
import { createFocusTrap } from "../lib/focus-trap"
import { initials } from "../lib/initials"
import { loadedData } from "../lib/loaded"
import { takeReturn } from "../lib/login-return"
import { createMediaQuery, SIDEBAR_QUERY } from "../lib/media"
import { attentionCount, countFor, countLabel } from "../lib/nav-counts"
import { attentionRows } from "../lib/overview-attention"
import { globalShortcut, PALETTE_PAGES } from "../lib/palette"
import { useAllAccounts, useRecheckAllAccounts } from "../lib/queries/accounts"
import { usePools } from "../lib/queries/pools"
import { useKeys } from "../lib/queries/router-keys"
import { useLogout, useSession } from "../lib/queries/session"
import { useSettings } from "../lib/queries/settings"
import { CONSOLE_ROUTES, loginPathFor } from "../lib/routes"
import { createScrollLock } from "../lib/scroll-lock"
import styles from "./AppLayout.module.scss"

/**
 * Chrome for every authenticated surface. `/login` renders outside it — a login
 * screen with a nav to pages you cannot reach is a bug, not a shell.
 *
 * One nav element serves both layouts. Below `SIDEBAR_QUERY` it is a modal
 * off-canvas drawer; at and above it, a permanent full-height sidebar. Nothing
 * is duplicated, so a link cannot exist in one and not the other.
 */
export default function AppLayout(props: RouteSectionProps) {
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
  const pools = usePools()
  const keys = useKeys()
  const attention = createMemo(() => attentionCount(loadedData(accounts)))
  const nowMs = createMemo(() => Date.now())
  const [paletteOpen, setPaletteOpen] = createSignal(false)

  // The palette is optional chrome: derive its attention rows only while it is open.
  // Computing them eagerly would make every screen depend on the keys and pools queries,
  // which a route that only needs accounts does not stub.
  const attentionList = createMemo(() =>
    paletteOpen()
      ? attentionRows({
          accounts: loadedData(accounts) ?? [],
          pools: loadedData(pools) ?? [],
          keys: loadedData(keys) ?? [],
          nowMs: nowMs(),
        })
      : [],
  )
  const recheckAll = useRecheckAllAccounts()
  let paletteTriggerRef: HTMLButtonElement | undefined

  // Global shortcuts. Text-entry targets own their keystrokes; the palette is
  // the only thing Cmd/Ctrl+K opens, and Shift+R reuses the exact Re-check all
  // mutation the Overview and Accounts screens call.
  createEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      switch (globalShortcut(event, event.target)) {
        case "open":
          event.preventDefault()
          setPaletteOpen(true)
          break
        case "recheckAll":
          event.preventDefault()
          if (!recheckAll.isPending) recheckAll.mutate()
          break
      }
    }
    window.addEventListener("keydown", onShortcut)
    onCleanup(() => window.removeEventListener("keydown", onShortcut))
  })

  /**
   * **The single place a lost session becomes a redirect.** Any 401, from any
   * endpoint, flips this signal inside the API client; routing from here means
   * no route has to decide for itself whether its own 401 means "log in again",
   * and no surface renders a page of error cards over a dead cookie.
   */
  createEffect(
    on(sessionLost, (lost) => {
      if (lost) navigate(loginPathFor(location.pathname, location.search), { replace: true })
    }),
  )

  // Single sign-on always lands on `/`; this is where it was going.
  createEffect(() => {
    if (!session.isSuccess) return
    const kept = takeReturn()
    if (kept !== "/" && untrack(() => location.pathname) === "/") navigate(kept, { replace: true })
  })

  const signOut = () => {
    logout.mutate(undefined, { onSuccess: () => navigate("/login", { replace: true }) })
  }

  let navRef: HTMLElement | undefined
  let toggleRef: HTMLButtonElement | undefined

  /** The nav is modal only while it is a drawer. As a sidebar it never is. */
  const modal = createMemo(() => !isSidebar() && drawerOpen())
  /** Closed drawer: out of the a11y tree and out of the tab order entirely. */
  const navHidden = createMemo(() => !isSidebar() && !drawerOpen())

  const close = () => setDrawerOpen(false)

  // Navigating is the drawer's whole job; once it is done, get out of the way.
  createEffect(on(() => location.pathname, close, { defer: true }))

  // Growing past the breakpoint turns the drawer into the sidebar. Drop the
  // open state so shrinking back does not reveal a drawer nobody opened.
  createEffect(
    on(isSidebar, (wide) => {
      if (wide) close()
    }),
  )

  createFocusTrap({
    container: () => navRef,
    active: modal,
    onEscape: close,
    restoreTo: () => toggleRef,
  })
  createScrollLock(modal)

  const closePalette = () => {
    setPaletteOpen(false)
    paletteTriggerRef?.focus()
  }

  return (
    <div class={styles.shell}>
      <a class={styles.skipLink} href="#main">
        Skip to content
      </a>

      <header class={styles.topbar}>
        <button
          aria-controls="app-nav"
          aria-expanded={drawerOpen() ? "true" : "false"}
          aria-label={drawerOpen() ? "Close navigation" : "Open navigation"}
          class={styles.menuButton}
          onClick={() => setDrawerOpen(!drawerOpen())}
          ref={toggleRef}
          type="button"
        >
          <Icon name={drawerOpen() ? "close" : "menu"} />
        </button>
        <span class={styles.topbarBrand}>multi-ai-router</span>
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
          <span class={styles.brandName}>multi-ai-router</span>
          <span class={styles.brandNote}>Admin console</span>
        </div>

        <button
          aria-keyshortcuts="Meta+K Control+K"
          class={styles.searchTrigger}
          onClick={() => setPaletteOpen(true)}
          ref={paletteTriggerRef}
          type="button"
        >
          <Icon name="search" />
          <span class={styles.searchLabel}>Search commands</span>
          <kbd class={styles.searchKey}>⌘K</kbd>
        </button>

        <ul class={styles.navList}>
          <For each={CONSOLE_ROUTES}>
            {(route) => (
              <li>
                <A
                  activeClass={styles.navLinkActive}
                  class={styles.navLink}
                  end={route.end === true}
                  href={route.path}
                >
                  {/* The current route is marked by shape and weight as well as
                      colour: a rail on the inline edge plus a heavier label. */}
                  <span aria-hidden="true" class={styles.navRail} />
                  <Icon name={route.icon} />
                  <span class={styles.navLabel}>{route.label}</span>
                  <Show when={countFor(route.path, attention())}>
                    {(count) => (
                      <>
                        <span aria-hidden="true" class={styles.countUrgent}>
                          {count()}
                        </span>
                        <span class={styles.srOnly}>{countLabel(count())}</span>
                      </>
                    )}
                  </Show>
                </A>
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
          <ThemeToggle />
          <Button busy={logout.isPending} onClick={signOut} size="sm" tone="ghost">
            Sign out
          </Button>
          {/* Absent rather than
              "unknown" while it loads: a version that flickers through a
              placeholder is a version someone copies into a bug report. */}
          <Show when={loadedData(settings)}>
            {(current) => <span class={styles.version}>v{current().version}</span>}
          </Show>
        </div>
      </nav>

      <CommandPalette
        accounts={loadedData(accounts) ?? []}
        attention={attentionList()}
        keys={loadedData(keys) ?? []}
        pages={PALETTE_PAGES}
        pools={loadedData(pools) ?? []}
        onClose={closePalette}
        onConfirmDestructive={(command) => {
          // Destructive commands are deep links into the route's own confirmation.
          // The palette closes itself; navigating is all the shell owes them.
          if (command.href !== undefined) navigate(command.href)
        }}
        onNavigate={(href) => {
          setPaletteOpen(false)
          navigate(href)
        }}
        onOpenNewTab={(href) => {
          window.open(href, "_blank", "noopener,noreferrer")
          setPaletteOpen(false)
        }}
        onRecheckAll={() => {
          setPaletteOpen(false)
          if (!recheckAll.isPending) recheckAll.mutate()
        }}
        open={paletteOpen()}
        restoreFocusTo={() => paletteTriggerRef}
      />

      <main class={styles.main} id="main" tabindex="-1">
        {/* Inside `<main>`, so a screen that fails to load leaves the nav usable. */}
        <ScreenErrorBoundary resetKey={() => location.pathname}>
          {props.children}
        </ScreenErrorBoundary>
      </main>
    </div>
  )
}
