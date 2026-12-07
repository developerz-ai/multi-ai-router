import { afterEach, describe, expect, test } from "bun:test"
import { createRouter, memoryHistory, useNavigate, useLinkState } from "@solidjs/router"
import { createSignal, onCleanup, onMount, Show, type JSX } from "solid-js"
import { render } from "@solidjs/web"

const disposals: (() => void)[] = []

// Router 2 claims `<a>` anchors through a compiler hook that Bun's test
// loader does not run (Vite's build plugin does). `useLinkState` is the
// supported programmatic counterpart, so use it to observe the same active
// computation the console's nav links style against.
function NavLink(props: { href: string; end?: boolean }) {
  const link = useLinkState(() => props.href, { end: props.end })
  const current = () => (link.current() ? "page" : undefined)
  return <a href={props.href} aria-current={current()} data-active={link.active() ? "" : undefined} />
}

afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose()
})

async function settle() {
  // Router 2's location and link-state memos settle on the timer queue; the
  // other console router tests use the same 30 ms budget.
  await new Promise((resolve) => setTimeout(resolve, 30))
}

describe("router lifecycle across console and login navigation", () => {
  test("disposed outlets stay disposed when login replaces the console and it mounts again", async () => {
    const history = memoryHistory("/accounts")
    const [visible, setVisible] = createSignal(true)
    let mounted = 0
    let disposed = 0
    let navigate: ReturnType<typeof useNavigate> | undefined

    function Accounts() {
      onMount(() => mounted++)
      onCleanup(() => disposed++)
      navigate = useNavigate()
      return <p>Account list</p>
    }

    function Login() {
      return <p>Login</p>
    }

    const container = document.createElement("div")
    document.body.appendChild(container)
    const Router = createRouter({
      routes: [
        { path: "/accounts", component: Accounts },
        { path: "/login", component: Login },
      ],
      history,
    })
    const stop = render(
      () => (
        <Show when={visible()}>
          <Router>{(props) => props.children}</Router>
        </Show>
      ),
      container,
    )
    disposals.push(() => {
      stop()
      container.remove()
    })
    await settle()
    // Router 2 queues location-driven renders after its own settle, and the
    // router has its own owner, so mount bookkeeping needs one more macrotask.
    await settle()
    expect(mounted).toBe(1)
    navigate?.("/login", { replace: true })
    await settle()
    expect(container.textContent).toBe("Login")
    expect(disposed).toBe(1)

    setVisible(false)
    await settle()
    history.set({ value: "/accounts" })
    setVisible(true)
    await settle()
    expect(container.textContent).toBe("Account list")
    expect(mounted).toBe(2)
    history.set({ value: "/login", replace: true })
    await settle()
    expect(container.textContent).toBe("Login")
    expect(disposed).toBe(2)
  })

  test("back and forward restore nested routes and exact active links", async () => {
    const history = memoryHistory("/")
    const container = document.createElement("div")
    document.body.appendChild(container)

    function Layout(props: { children: JSX.Element }) {
      return (
        <>
          <NavLink href="/" end />
          <NavLink href="/accounts" />
          {props.children}
        </>
      )
    }

    const Router = createRouter({
      routes: [
        {
          path: "/",
          component: Layout,
          children: [
            { path: "/", component: () => <p>Overview page</p> },
            { path: "/accounts", component: () => <p>Account list</p> },
            { path: "*", component: () => <p>Not found</p> },
          ],
        },
      ],
      history,
    })
    const stop = render(
      () => <Router>{(props) => props.children}</Router>,
      container,
    )
    disposals.push(() => {
      stop()
      container.remove()
    })
    await settle()
    history.set({ value: "/accounts" })
    await settle()
    expect(container.querySelector("p")?.textContent).toBe("Account list")
    // Router 2 claims anchors and sets `data-active` / `aria-current` itself;
    // the link for the current branch must carry both.
    expect(container.querySelector('a[href="/accounts"]')?.getAttribute("aria-current")).toBe("page")
    expect(container.querySelector('a[href="/"]')?.hasAttribute("aria-current")).toBe(false)
    history.back()
    await settle()
    expect(container.querySelector("p")?.textContent).toBe("Overview page")
    expect(container.querySelector('a[href="/"]')?.getAttribute("aria-current")).toBe("page")
    expect(container.querySelector('a[href="/accounts"]')?.hasAttribute("aria-current")).toBe(false)
    history.forward()
    await settle()
    expect(container.querySelector("p")?.textContent).toBe("Account list")
    history.set({ value: "/missing" })
    await settle()
    expect(container.querySelector("p")?.textContent).toBe("Not found")
    expect(history.get()).toBe("/missing")
  })
})