/**
 * Wires a real Solid render pipeline into `bun test` for component tests.
 * None of this exists for production — Vite + `vite-plugin-solid` own the
 * real build; this is a test-only shim so `apps/web/test/unit/**` can mount
 * an actual component instead of asserting on prop plumbing alone.
 *
 * Three problems, three fixes:
 *
 * 1. Bun's own JSX transform assumes React's automatic runtime. Solid
 *    compiles JSX to direct `createComponent`/`insert` calls via a Babel
 *    preset instead (the same one `vite-plugin-solid` runs at build time),
 *    so every `.tsx` file under this workspace is intercepted in `onLoad`
 *    and run through `babel-preset-solid` (2.x, for Solid 2) before Bun
 *    ever parses it.
 * 2. Bun resolves bare `solid-js`/`solid-js/web`/`solid-js/store` imports to
 *    their *server* build under the "node" condition (no reactivity, no DOM
 *    writes — `Portal` alone renders as an empty string there, which would
 *    make a Modal-based dialog test pass on nothing rendered at all).
 *    `bun test`'s runtime loader doesn't run plugin `onResolve` for
 *    specifiers it can already resolve on its own (only `Bun.build` does),
 *    so instead of redirecting the *path* this hooks `onLoad` for the
 *    already-resolved `.../dist/server.js` of the core and store, or
 *    `@solidjs/web` for the render module, and substitutes the
 *    client build's source (`solid.dev.js` for the core, `web.dev.js` for the
 *    `@solidjs/web` render module). Same resolved path, different
 *    contents, so real reactivity and real DOM mutation run. `store` belongs
 *    in that list because `@tanstack/solid-query` returns its query and
 *    mutation results as a store: served the server build, a mounted route
 *    stays on its loading skeleton forever no matter what the fetch returned.
 *    Solid 2 renamed `mergeProps` to `merge`; the Babel JSX transform still
 *    asks for `mergeProps` from `solid-js`, so the test core module aliases it.
 * 3. The client build needs a DOM. `@happy-dom/global-registrator` installs
 *    `document`/`window`/etc. as globals once per test file, registered
 *    before any component module is imported.
 * 4. Solid 2 removed `solid-js/web`; the 70-odd existing imports of that
 *    subpath are mapped onto `@solidjs/web` with `mock.module` before any test
 *    module loads. Bun's runtime plugin hooks neither `onResolve` nor `onLoad`
 *    for an unresolvable bare specifier, but `mock.module` intercepts it.
 * 5. Solid's compiled templates build a fragment with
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
 *
 * `.module.scss` imports are stubbed to a `Proxy` that echoes back
 * whatever property name is read — component tests assert on structure and
 * copy, never on generated class names, and Bun cannot compile Sass anyway.
 */

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { transformSync } from "@babel/core"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import solidPreset from "babel-preset-solid"
import { plugin } from "bun"
import { mock } from "bun:test"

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

// Bun resolves this specifier before any plugin hook runs, and Solid 2 has no
// `solid-js/web` subpath. The legacy imports get the real client renderer.
mock.module("solid-js/web", () => import("@solidjs/web"))

/** See point 5 in the file-top comment. */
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
    plugins: ["@babel/plugin-syntax-jsx"],
    presets: [
      // The preset ships no type of its own; Babel types a preset by its call shape.
      [solidPreset as unknown as string, { generate: "dom", hydratable: false }],
      "@babel/preset-typescript",
    ],
    sourceMaps: false,
  })
  if (result?.code === null || result?.code === undefined) {
    throw new Error(`babel-preset-solid produced no output for ${filename}`)
  }
  // Solid 2 renamed `mergeProps` to `merge`. Both `@solidjs/web` and the
  // test core module below export the old name as an alias, so the Babel
  // preset output needs no rewriting here.
  return result.code
}

plugin({
  name: "solid-tsx-dom",
  setup(build) {
    // Bun resolves Solid 2's core with the production `@solidjs/signals`,
    // whose `DEV` and `OBSERVE` are undefined. The DOM renderer reads both;
    // serve the dev signal build, which is also what `solid.dev.js` imports.
    build.onLoad({ filter: /@solidjs\/signals\/dist\/prod\/index\.js$/ }, (args) => ({
      contents: readFileSync(join(dirname(args.path), "..", "dev.js"), "utf8"),
      loader: "js",
      // The dev source imports `./dev-shared.js`, which lives beside it in
      // `dist/`, not beside the production entry Bun resolved.
      resolveDir: join(dirname(args.path), ".."),
    }))
    // `solid.dev.js` sits in `dist/`, but its `./dev-shared.js` import is
    // relative to the prod entry's directory (`dist/prod/`). Serve the one in
    // `dist/`. `args.importer` is the importer's path, and `dirname` of that
    // is `dist/prod`, one level below the file whose source we substituted.
    build.onResolve({ filter: /^\.\/dev-shared\.js$/ }, (args) => ({
      path: join(dirname(args.importer), "..", "dev-shared.js"),
    }))
    // Substitutes the client build's source in place of the server build
    // that Bun's runtime resolver hands back for a bare `solid-js`,
    // `@solidjs/web` or `solid-js/store` import — see point 2 above. Solid 2
    // names its client entries `solid.dev.js` and `web.dev.js`; the old
    // sibling `dev.js` no longer exists, and a missing read would leave the
    // whole component suite running against no-op server rendering.
    const aliasMergeProps = (contents: string): string =>
      contents.replace(/export \{([^}]*)\}([^\n]*)/g, (_all, names: string, tail: string) => {
        // Babel asks the core for `mergeProps`; Solid 2 renamed it to `merge`.
        // The DOM renderer asks for `ErrorBoundary`, now `Errored`. Alias both
        // names onto the real Solid 2 exports.
        const aliased = /\bfrom\b/.test(tail)
          ? names
          : `${names}, Errored as ErrorBoundary, merge as mergeProps`
        return `export {${aliased}}${tail}`
      })
    build.onLoad({ filter: /(?:^|\/)solid-js(\/dist)?\/server\.js$/ }, (args) => {
      const dir = dirname(args.path)
      const isStore = args.path.includes("/store/")
      const client = isStore ? join(dir, "store.dev.js") : join(dir, "solid.dev.js")
      let contents = readFileSync(client, "utf8")
      // Solid 2's dev core calls `DEV$1.guideUrl` at module scope, but Bun's
      // resolver hands back the production `@solidjs/signals`, where DEV is
      // undefined. Guard the console footer so the DOM build can load.
      const safe = contents.replace(
        /(?:^|\n)\s*installConsoleFooter\(\);/,
        "\nif (DEV$1?.guideUrl) installConsoleFooter();",
      )
      const aliased = aliasMergeProps(safe)
      if (aliased === safe) return { contents: aliased, loader: "js" }
      // The client build re-exports `merge` from `@solidjs/signals` without a
      // local binding, so the Babel compatibility alias needs a real one.
      return {
        contents:
          aliased +
          '\nimport { merge as __merge } from "@solidjs/signals";' +
          "\nconst merge = __merge;\n",
        loader: "js",
      }
    })
    build.onLoad({ filter: /@solidjs\/web\/dist\/server\.js$/ }, (args) => ({
      // The core module above aliases the names the DOM renderer still asks for.
      contents: readFileSync(join(dirname(args.path), "web.dev.js"), "utf8"),
      loader: "js",
    }))

    // Solid 2 removed the `solid-js/web` subpath: DOM helpers moved to
    // `@solidjs/web`. `mock.module` above maps that name before test modules
    // load; rewrite the few static strings that assert the old import path.
    const webSubpath = (source: string): string =>
      source.replaceAll('"solid-js/web"', '"@solidjs/web"')
    build.onLoad({ filter: /\.ts$/ }, (args) => ({
      contents: webSubpath(readFileSync(args.path, "utf8")),
      loader: "ts",
    }))
    build.onLoad({ filter: /\.tsx$/ }, (args) => ({
      contents: compileSolidJsx(
        webSubpath(readFileSync(args.path, "utf8")),
        args.path,
      ),
      loader: "js",
    }))

    build.onLoad({ filter: /\.module\.scss$/ }, () => ({
      contents: "export default new Proxy({}, { get: (_t, prop) => String(prop) })",
      loader: "js",
    }))
  },
})
