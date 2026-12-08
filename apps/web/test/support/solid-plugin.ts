/**
 * Wires a real Solid render pipeline into `bun test` for component tests.
 * None of this exists for production — Vite + `@solidjs/vite-plugin` own the
 * real build; this is a test-only shim so `apps/web/test/unit/**` can mount
 * an actual component instead of asserting on prop plumbing alone.
 *
 * Seven problems, seven fixes:
 *
 * 1. Bun's own JSX transform assumes React's automatic runtime. Solid
 *    compiles JSX to direct `createComponent`/`insert` calls via a Babel
 *    plugin instead (the same one `@solidjs/vite-plugin` runs at build time),
 *    so every `.tsx` file under this workspace is intercepted in `onLoad`
 *    and run through `@solidjs/babel-plugin` before Bun ever parses it.
 * 2. Bun resolves bare `solid-js`/`@solidjs/web` imports to their *server*
 *    build under the "node" condition (no reactivity, no DOM writes —
 *    `Portal` alone renders as an empty string there, which would make a
 *    Modal-based dialog test pass on nothing rendered at all). `bun test`'s
 *    runtime loader doesn't run plugin `onResolve` for specifiers it can
 *    already resolve on its own (only `Bun.build` does), so instead of
 *    redirecting the *path* this hooks `onLoad` for the already-resolved
 *    `.../dist/server.js` of both packages and substitutes the sibling client
 *    ("web.js" for the renderer, "solid.js" for the core) build's source —
 *    same resolved path, different contents, so real reactivity and real DOM
 *    mutation run. The production builds are deliberate: Solid 2's dev builds
 *    import `@solidjs/signals` dev hooks that Bun's runtime condition
 *    resolution cannot load from this workspace. The same compile step aliases
 *    the old `solid-js/web` specifier still used by the test suite onto the
 *    new `@solidjs/web` package: Solid 2 no longer ships that entry point, and
 *    the runtime loader resolves it before `onResolve` can intercept, so the
 *    import is rewritten as the file is compiled. Solid 2 moved `createStore`
 *    onto `solid-js` itself; `@tanstack/solid-query` returns its query and
 *    mutation results as that store, so the `solid-js` server build must be
 *    swapped too: served the server build, a mounted route stays on its
 *    loading skeleton forever no matter what the fetch returned. The
 *    `solid-js/store` specifier that `@tanstack/solid-query` still imports was
 *    removed in Solid 2; its store primitives now live in the core module, so
 *    the same compile step aliases it onto `solid-js`.
 * 3. The client build needs a DOM. `@happy-dom/global-registrator` installs
 *    `document`/`window`/etc. as globals once per test file, registered
 *    before any component module is imported.
 * 4. Solid's compiled templates build a fragment with
 *    `document.createElement("template"); t.innerHTML = html; t.content`.
 *    Per the HTML spec, `<template>` content parses in the same "in
 *    template" insertion mode a real page uses, so a bare `<th>`/`<tr>`/
 *    `<td>` (no surrounding `<table>`) still becomes a real element there.
 *    happy-dom's parser doesn't implement that mode — it applies ordinary
 *    body-parsing table-foster-parenting rules even inside a `<template>`,
 *    so a template whose whole content is `<th scope=col>` silently parses
 *    to nothing (`t.content.firstChild` is `null`), and `Table.tsx` (used
 *    by `AccountsTable` and every other list screen) is exactly this
 *    shape. Patched by hooking `HTMLTemplateElement.prototype.innerHTML`:
 *    when the assigned markup's outermost tag is table-scoped, it is set
 *    on a real, detached `<table>` first — which happy-dom parses
 *    correctly, foster-parenting rules and all, because there the table
 *    context already exists — and the matching element is moved into the
 *    template's content fragment instead.
 * 5. `Element.prototype.textContent`'s setter is `if (textContent) { appendChild(
 *    createTextNode(textContent)) }`, so a *falsy* value — the number `0`, the
 *    empty string — creates no text node at all. The DOM spec replaces the
 *    children with a `Text` node whose data is the string conversion, whatever
 *    the value. Solid depends on that: an insert of `0` writes
 *    `parent.textContent = 0`, records `current = 0`, and the next update takes
 *    its `typeof current === "number"` fast path — `parent.firstChild.data =
 *    value` — on the node the spec guarantees and happy-dom never made. The
 *    resulting `TypeError` is not a failed assertion: it escapes the effect, no
 *    boundary claims it, and `haltReactivity` stops the whole graph, so every
 *    later test in the file fails too. Any component that renders a numeric
 *    `0` and then updates it (a count chip, a usage total, a quota gauge) hits
 *    it. Patched to the spec on `Element.prototype`.
 * 6. Solid 2 queues the effects a handler triggers and runs them on a
 *    microtask; Solid 1 ran them before `dispatchEvent` returned. Suites that
 *    read the DOM after an interaction must await `settle()`/`flush()` rather
 *    than assert stale pre-update markup. Never flush inside `dispatchEvent`:
 *    Solid's own delegation re-dispatches, and a flush in the middle of that
 *    nested dispatch tears the reactive graph (measured: `Button` 2/2 and
 *    `AccountCards` 28/28 failing). Instead of touching dispatch at all, this
 *    plugin rewrites only test/component imports of `createSignal`: the setter
 *    runs inside Solid 2's supported `flush(fn)` form, so a write made by a
 *    handler or directly by a suite is committed before the caller continues.
 *    The runtime's own delegated events keep their normal scheduling; no DOM
 *    prototype is patched, and suites that await `settle()`/`flush()` still work.
 * 7. An error that escapes an effect with no boundary above it halts Solid 2's
 *    entire reactivity graph (`[REACTIVITY_HALTED]`). In a monorepo `bun test`
 *    run, one test that reads a field of a malformed upstream payload therefore
 *    silently fails every later mounted test, even in other files: their signals
 *    write but nothing recomputes. Solid exports `resetErrorHalt()` exactly for
 *    test/dev-reload recovery; call it after every test so a halted graph cannot
 *    outlive the test that broke it. The property under test still fails, but
 *    its neighbours are judged on their own behaviour. `resetErrorHalt()` is
 *    imported from the client build by path: a bare `solid-js` import in this
 *    preload resolves to the SSR entry's no-op, not the swapped client module
 *    the suites use.
 *
 * `.module.scss` imports are stubbed to a `Proxy` that echoes back
 * whatever property name is read — component tests assert on structure and
 * copy, never on generated class names, and Bun cannot compile Sass anyway.
 */

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { transformSync } from "@babel/core"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import solidPlugin from "@solidjs/babel-plugin"
import { plugin } from "bun"
import { afterEach } from "bun:test"

// happy-dom's registrator overwrites every global it defines on its window —
// `fetch`, `Request`, `Response`, `Headers`, `ReadableStream`, `Blob`, and
// more — not just `document`. Fine in isolation, wrong here: `bin/test` runs
// the whole monorepo through one `bun test` invocation, one process, so a
// global left swapped by this preload leaks into every API/DB test file that
// runs afterward (it did, before this restore existed: `relay.test.ts`
// started reading response bodies through happy-dom's stream machinery
// instead of Bun's, silently returning wrong bytes rather than failing
// loudly). DOM globals are additive — nothing named `document` or `window`
// exists in Bun beforehand — so anything happy-dom overwrites that *already
// had a value* is restored verbatim; only genuinely new names are kept.
const preExisting = new Map(
  Object.getOwnPropertyNames(globalThis).map((key) => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]),
)

let domEvent: typeof Event = globalThis.Event

if (!GlobalRegistrator.isRegistered) {
  await GlobalRegistrator.register()
  // Captured before the restore below puts Bun's `Event` back — see `DomEvent`.
  domEvent = globalThis.Event
  for (const [key, descriptor] of preExisting) {
    if (descriptor !== undefined) Object.defineProperty(globalThis, key, descriptor)
  }
  patchTemplateInnerHtmlForTableFragments()
  patchTextContentForFalsyValues()
}

/**
 * See point 5 in the file-top comment: happy-dom drops a falsy `textContent`
 * instead of writing the `Text` node the spec requires, which turns Solid's
 * next numeric update into a `parent.firstChild.data` write on a null node.
 */
function patchTextContentForFalsyValues(): void {
  const proto = globalThis.Element.prototype
  const own = Object.getOwnPropertyDescriptor(proto, "textContent")
  if (own?.get === undefined || own.set === undefined) {
    throw new Error("Element has no textContent accessor to wrap")
  }
  Object.defineProperty(proto, "textContent", {
    configurable: true,
    enumerable: own.enumerable,
    get: own.get,
    set(this: Element, value: string | null) {
      // `null` clears the children; anything else, falsy included, replaces them
      // with one Text node holding the string conversion.
      while (this.firstChild !== null) this.removeChild(this.firstChild)
      if (value === null) return
      this.appendChild(this.ownerDocument.createTextNode(String(value)))
    },
  })
}

/**
 * happy-dom's own `Event` constructor, which `globalThis.Event` is *not*: the
 * restore above deliberately hands that name back to Bun.
 *
 * `dispatchEvent` given a foreign Event instance fires the target's own
 * listeners and then stops — it never bubbles. Solid **delegates** `input`,
 * `keydown`, `pointerdown` and friends to a single listener on `document`, so
 * an `onInput` handler simply never runs, and a test that types into a field
 * passes against an interaction that did not happen. Use `test/support/dom.ts`
 * rather than this directly.
 */
export const DomEvent = domEvent

/** See point 4 in the file-top comment. */
function patchTemplateInnerHtmlForTableFragments(): void {
  const templateProto = globalThis.HTMLTemplateElement.prototype

  let proto: object | null = templateProto
  let inherited: PropertyDescriptor | undefined
  while (proto !== null && inherited === undefined) {
    inherited = Object.getOwnPropertyDescriptor(proto, "innerHTML")
    proto = Object.getPrototypeOf(proto)
  }
  if (inherited?.get === undefined || inherited.set === undefined) {
    throw new Error("HTMLTemplateElement has no inherited innerHTML accessor to wrap")
  }
  const nativeGet = inherited.get
  const nativeSet = inherited.set

  // Tag → how to give it a real table ancestor, and where the parsed element
  // ends up once one exists.
  const TABLE_SCOPED_WRAP: Readonly<
    Record<string, { open: string; close: string; selector: string }>
  > = {
    th: { open: "<table><tbody><tr>", close: "</tr></tbody></table>", selector: "th" },
    td: { open: "<table><tbody><tr>", close: "</tr></tbody></table>", selector: "td" },
    tr: { open: "<table><tbody>", close: "</tbody></table>", selector: "tr" },
    tbody: { open: "<table>", close: "</table>", selector: "tbody" },
    thead: { open: "<table>", close: "</table>", selector: "thead" },
    tfoot: { open: "<table>", close: "</table>", selector: "tfoot" },
    caption: { open: "<table>", close: "</table>", selector: "caption" },
    colgroup: { open: "<table>", close: "</table>", selector: "colgroup" },
    col: { open: "<table><colgroup>", close: "</colgroup></table>", selector: "col" },
  }

  Object.defineProperty(templateProto, "innerHTML", {
    configurable: true,
    enumerable: inherited.enumerable,
    get(this: HTMLTemplateElement) {
      return nativeGet.call(this)
    },
    set(this: HTMLTemplateElement, html: string) {
      const tag = /^<\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(html.trim())?.[1]?.toLowerCase()
      const wrap = tag === undefined ? undefined : TABLE_SCOPED_WRAP[tag]
      if (wrap === undefined) {
        nativeSet.call(this, html)
        // Same class of parser gap for a non-table element happy-dom drops inside a template —
        // `<textarea>` (RCDATA) parses to nothing there, so the connect dialog's paste box came
        // out as a null node and Solid's `setAttribute` threw. A detached `<div>` parses it fine;
        // its children are moved into the fragment. Only taken when the native parse lost content.
        if (this.content.firstChild === null && html.trim() !== "") {
          const host = this.ownerDocument.createElement("div")
          host.innerHTML = html
          while (host.firstChild !== null) this.content.appendChild(host.firstChild)
        }
        return
      }
      const table = this.ownerDocument.createElement("table")
      table.innerHTML = wrap.open + html + wrap.close
      const parsed = table.querySelector(wrap.selector)
      while (this.content.firstChild !== null) this.content.removeChild(this.content.firstChild)
      if (parsed !== null) this.content.appendChild(parsed)
    },
  })
}

const WEB_ROOT = join(import.meta.dir, "..", "..")

// The preload is evaluated before the plugin below is registered, so a static
// `solid-js` import here resolves to the SSR entry's no-op `resetErrorHalt()`
// and never revives the graph the mounted tests use. Import the client build by
// absolute path instead: it shares one `@solidjs/signals` instance with every
// component and suite, so the reset reaches their halted scheduler.
const SOLID_CLIENT_CORE = join(WEB_ROOT, "node_modules", "solid-js", "dist", "solid.js")

afterEach(async () => {
  const { resetErrorHalt } = (await import(SOLID_CLIENT_CORE)) as {
    resetErrorHalt: () => void
  }
  resetErrorHalt()
})

/**
 * The repository's Solid JSX compile step, extracted so a test can drive it
 * directly (`apps/web/test/unit/solid-jsx-build.test.ts`). The Bun plugin
 * below calls this for every `.tsx` file — there is exactly one compile
 * configuration in the tree, and the compatibility suite pins it.
 */
export function compileSolidJsx(source: string, filename: string): string {
  const result = transformSync(source, {
    filename,
    cwd: WEB_ROOT,
    // Babel 8's `@babel/preset-typescript` no longer turns JSX parsing on
    // for a `.tsx` file — it dropped the `isTSX` option that used to make
    // the TypeScript syntax plugin enable `jsx` too — and a parser without
    // `jsx` beside `typescript` reads `<Foo />` as a type argument list:
    // "Unexpected token, expected ','". The syntax plugin is asked for here.
    //
    // `@babel/core` has to be on the preset's major for a second reason:
    // Babel 8 renamed the AST field that carries a call's type arguments,
    // and its TypeScript transform clears only the new name. Left on
    // Babel 7 it would emit `createSignal<T>(...)`, which Bun reads as a
    // comparison rather than a call.
    // The compiler ships no type of its own; Babel types a plugin by its call
    // shape. Its default renderer is `@solidjs/web`, the DOM runtime.
    plugins: ["@babel/plugin-syntax-jsx", [solidPlugin, { generate: "dom", hydratable: false }]],
    presets: ["@babel/preset-typescript"],
    sourceMaps: false,
  })
  if (result?.code === null || result?.code === undefined) {
    throw new Error(`@solidjs/babel-plugin produced no output for ${filename}`)
  }
  return result.code
}

/**
 * Solid 2 removed the `solid-js/web` and `solid-js/store` entry points. Bun's
 * test runtime resolves those specifiers before plugin `onResolve` runs, so
 * they are rewritten in the source as it loads; `solid-js/store`'s primitives
 * now live in the core module.
 */
function aliasSolidSpecifiers(source: string, filename = ""): string {
  const compat = join(WEB_ROOT, "src/lib/solid-compat")
  // Modal keeps its ref signal on the native setter: flushing that setter runs
  // the focus effect before Solid has connected the ref node, so focus lands on
  // `body` instead of the dialog's first field. Every other test-side signal
  // uses the synchronous helper.
  const useNativeSignal = filename.endsWith("/src/components/Modal.tsx")
  return (
    source
      .replaceAll('"solid-js/web"', '"@solidjs/web"')
      .replaceAll("'solid-js/web'", "'@solidjs/web'")
      .replaceAll('"solid-js/store"', '"solid-js"')
      .replaceAll("'solid-js/store'", "'solid-js'")
      // Solid 1 exports our own files and suites still import, removed in Solid
      // 2 and supplied by the compatibility module. Splitting them out keeps
      // the helper's own imports untouched (it imports none of these) and
      // leaves every remaining name on `solid-js`.
      .replace(/import\s*\{([^}]*)\}\s*from\s*"solid-js"/g, (_match, names: string) => {
        const kept: string[] = []
        const routed: string[] = []
        for (const name of names.split(",")) {
          const bare = (name.split(" as ")[0] ?? "").trim()
          ;(COMPAT_CORE_EXPORTS.has(bare) ? routed : kept).push(name.trim())
        }
        const needsSyncSignal =
          !useNativeSignal &&
          kept.some(
            (name) =>
              name.split(" as ")[0]?.trim() === "createSignal" &&
              !name.includes(" as solidCreateSignal"),
          )
        const remaining = kept.filter((name) => useNativeSignal || name.trim() !== "createSignal")
        const helper = needsSyncSignal
          ? `import { createSignalInTest as createSignal } from "${compat}";`
          : ""
        return `${remaining.length > 0 ? `import { ${remaining.join(", ")} } from "solid-js";` : ""}${
          routed.length > 0 ? `import { ${routed.join(", ")} } from "${compat}";` : ""
        }${helper}`
      })
  )
}

/**
 * Solid 1 core exports removed in Solid 2 that `src/lib/solid-compat.ts`
 * provides for our own code. `createSignal` is rewritten separately to a named
 * import of `createSignalInTest` (the helper wraps the setter in `flush(fn)`),
 * so it is deliberately not part of this set. `createRenderEffect` and `createComponent` are
 * deliberately absent: the compat module imports the former, and the latter is
 * routed only for dependencies (`TANSTACK_SHIMMED_EXPORTS`), where the Solid 1
 * call shape differs from the module's own.
 */
const COMPAT_CORE_EXPORTS = new Set([
  "Index",
  "batch",
  "createComputed",
  "createResource",
  "mergeProps",
  "onMount",
  "splitProps",
  "unwrap",
])

/**
 * Solid 2 removed several Solid 1 exports that @tanstack/solid-query still
 * imports (`batch`, `unwrap`, `isServer`, `createComponent`). The app's
 * compatibility module already supplies the equivalents for our own code;
 * rewrite the dependency's built ESM to use them so the same tests run against
 * Solid 2 without swapping out the query library.
 */
const TANSTACK_SHIMMED_EXPORTS = new Set([
  "batch",
  "createComponent",
  "createComputed",
  "createRenderEffect",
  "createResource",
  "mergeProps",
  "on",
  "onMount",
  "unwrap",
])

function aliasTanStackSpecifiers(source: string): string {
  const compat = join(WEB_ROOT, "src/lib/solid-compat")
  return (
    source
      .replaceAll('from"solid-js/web"', 'from"@solidjs/web"')
      .replaceAll('from"solid-js/store"', `from"${compat}"`)
      // Solid 2 no longer exports `isServer` from core; the renderer exports
      // the correct runtime value. Keep that import on the renderer instead of
      // routing it to the shim, where it would be an undefined component.
      .replace(/import\{([^}]*\bisServer\b[^}]*)\}from"solid-js"/, (_match, names: string) => {
        const kept = names.split(",").filter((name) => name.trim() !== "isServer")
        return `${kept.length > 0 ? `import{${kept.join(",")}}from"solid-js";` : ""}import{isServer}from"@solidjs/web";`
      })
      .replace(/import\{([^}]*)\}from"solid-js"/g, (_match, names: string) => {
        const kept: string[] = []
        const shimmed: string[] = []
        for (const name of names.split(",")) {
          const bare = (name.split(" as ")[0] ?? "").trim()
          ;(TANSTACK_SHIMMED_EXPORTS.has(bare) ? shimmed : kept).push(name)
        }
        return `${kept.length > 0 ? `import{${kept.join(",")}}from"solid-js";` : ""}${
          shimmed.length > 0 ? `import{${shimmed.join(",")}}from"${compat}";` : ""
        }`
      })
  )
}

/**
 * Router 2 dropped the 1.x declarative components (`Router`, `Route`, `A`,
 * `MemoryRouter`), memory history and everything that built a tree from them.
 * The component suites still declare their tree in that syntax, so rewrite
 * those five names onto `test/support/router-v1-compat`, which records the JSX
 * tree and mounts a real v2 `createRouter` over it. Hooks (`useNavigate`,
 * `useLocation`, `useLinkState`, ...) must stay on the real router so they read
 * the context the adapter provides.
 */
function aliasLegacyRouterApi(source: string, fromDir: string): string {
  const legacyNames = ["A", "Router", "Route", "MemoryRouter", "createMemoryHistory"]
  // The adapter itself imports the real router: never rewrite it.
  if (source.includes("The 1.x declarative router API")) return source
  return source.replace(
    /import\s*\{([^}]*)\}\s*from\s*(["'])@solidjs\/router\2/g,
    (match, clauses: string, quote: string) => {
      const names = clauses
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
      const legacy = names.filter((entry) =>
        legacyNames.includes(entry.replace(/^type\s+/, "").trim()),
      )
      if (legacy.length === 0) return match
      const modern = names.filter((entry) => !legacy.includes(entry))
      const adapter = join(fromDir, "../support/router-v1-compat")
      const lines = [
        `import { ${legacy.join(", ")} } from ${quote}${adapter}${quote}`,
        modern.length > 0
          ? `import { ${modern.join(", ")} } from ${quote}@solidjs/router${quote}`
          : "",
      ]
      return lines.filter(Boolean).join("\n")
    },
  )
}

plugin({
  name: "solid-tsx-dom",
  setup(build) {
    // Dependencies built against Solid 1 still request the removed
    // `solid-js/store` entry point. Source rewriting only reaches files this
    // plugin compiles, so resolve those bare specifiers to the Solid 2 core
    // module, where its store primitives now live.
    // Substitutes the client build's source in place of the server build
    // that Bun's runtime resolver hands back for a bare `solid-js` or
    // `@solidjs/web` import — see point 2 above.
    build.onLoad({ filter: /(?:solid-js|@solidjs\/web)\/dist\/server\.js$/ }, (args) => {
      const client = args.path.includes("@solidjs/web") ? "web.js" : "solid.js"
      const contents = readFileSync(join(dirname(args.path), client), "utf8")
      return {
        // web.js re-exports a handful of control-flow helpers from `solid-js`;
        // Bun resolves that bare specifier to this very server.js hook, so
        // substitute those exports too or they stay SSR stubs at runtime.
        // Its bare `solid-js` import is left bare: this hook is already
        // installed for the path Bun resolves it to, so the renderer and the
        // application share one core module instance. Pointing it straight at
        // `solid-js/dist/solid.js` instead loaded a second copy of the same
        // source under a different path — two signal graphs, one renderer, and
        // a DOM insert that read `parent.firstChild` after the other graph had
        // already emptied the node.
        contents,
        loader: "js",
      }
    })

    // The released Solid 2 package has no `solid-js/store` subpath even
    // though Solid-1-era dependencies (notably @tanstack/solid-query) import
    // it. Bun resolves that built import inside node_modules without ever
    // running the `.ts` source rewrite below, so alias the dependency's built
    // ESM at load time instead.
    build.onLoad(
      {
        filter:
          /@tanstack\+solid-query[^/]*\/node_modules\/@tanstack\/solid-query\/build\/(?:index|dev)\.js$/,
      },
      (args) => ({
        contents: aliasTanStackSpecifiers(aliasSolidSpecifiers(readFileSync(args.path, "utf8"))),
        loader: "js",
      }),
    )

    // Dependencies (notably @tanstack/solid-query) still ship Solid-1 bare
    // specifiers. Bun resolves node_modules without consulting plugin hooks,
    // so rewrite those modules' source as they load.
    // Solid 2 removed the `solid-js/web` entry point; the component tests
    // still import it. `Bun.plugin.onResolve` does not get a say in a specifier
    // the runtime loader already knows how to resolve, so rewrite the import
    // as the test file is compiled instead. TSX support files in `test/support`
    // are compiled by the same plugin and need the same alias.
    // Plain `.ts` and `.tsx` files that import the removed `solid-js/web`
    // entry point need the same alias as the compiled JSX below: Bun resolves
    // that specifier before plugin `onResolve` can, so rewriting the source
    // as it loads is the only interception point available.
    build.onLoad({ filter: /\.ts$/ }, (args) => ({
      contents: aliasSolidSpecifiers(readFileSync(args.path, "utf8"), args.path),
      loader: "ts",
    }))

    build.onLoad({ filter: /\.tsx$/ }, (args) => {
      if (args.path.includes("/node_modules/")) {
        return { contents: aliasTanStackSpecifiers(readFileSync(args.path, "utf8")), loader: "js" }
      }
      if (args.path.endsWith("/router-v1-compat.tsx")) {
        // The adapter is ordinary TSX: it renders a real anchor, so it needs the
        // same Solid compile as every other component. `aliasLegacyRouterApi`
        // leaves it alone (it imports the real router, never the 1.x names).
        return {
          contents: compileSolidJsx(readFileSync(args.path, "utf8"), args.path),
          loader: "js",
        }
      }
      const source = aliasSolidSpecifiers(
        aliasLegacyRouterApi(readFileSync(args.path, "utf8"), dirname(args.path)),
        args.path,
      )
      return { contents: compileSolidJsx(source, args.path), loader: "js" }
    })

    build.onLoad({ filter: /\.module\.scss$/ }, () => ({
      contents: "export default new Proxy({}, { get: (_t, prop) => String(prop) })",
      loader: "js",
    }))
  },
})
