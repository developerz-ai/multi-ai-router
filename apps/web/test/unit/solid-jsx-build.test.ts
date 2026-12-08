import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseSync } from "@babel/core"
import { createRoot, flush } from "solid-js"
import { createResource } from "../../src/lib/solid-compat"
import { compileSolidJsx } from "../support/solid-plugin"

test("resource invokes its function fetcher for a valid source", async () => {
  let calls = 0
  const dispose = createRoot((stop) => {
    const [, actions] = createResource(
      () => "ready",
      (source) => {
        calls++
        return source
      },
    )
    actions.refetch()
    return stop
  })
  await Promise.resolve()
  flush()
  expect(calls).toBeGreaterThan(0)
  dispose()
})

test("textContent clears children for empty strings and renders numeric zero", () => {
  const element = document.createElement("div")
  element.textContent = ""
  expect(element.childNodes.length).toBe(0)
  Reflect.set(element, "textContent", 0)
  expect(element.textContent).toBe("0")
})

// The repository has two Solid compilers, not one, and this suite pins the
// pair that actually exists:
//
//   * the test-side compile — `compileSolidJsx` in `test/support/solid-plugin.ts`,
//     which `bunfig.toml` preloads for every `.tsx` suite under
//     `apps/web/test/unit`. It runs `@babel/core` 8 with
//     `@solidjs/babel-plugin`.
//   * the shipped build — `@solidjs/vite-plugin` 3.x, which drives the same
//     compiler through its own `@babel/core` peer.
//
// Both now sit on the Babel 8 line: upstream opened `@babel/core` to
// `^7.20.12 || ^8.0.0` in the compiler and `^7.23.3 || ^8.0.0` in the Vite
// plugin. The guard below machine-checks that both ranges admit Babel 8, so a
// regression to Babel 7 says so instead of the drift going unnoticed — it
// reads every major a declared range names, because upstream writes widened
// ranges as added clauses (`^7.0.0 || ^8.0.0`), and it asks the semver engine
// whether a concrete Babel 8 release satisfies the range, because a range can
// admit Babel 8 without naming it (`>=7.0.0`).

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..")

const COMPONENT_SOURCE = `import { createSignal } from "solid-js"

function Badge(props: { label: string }) {
  return <span class="badge">{props.label}</span>
}

export function Counter() {
  const [count, setCount] = createSignal(0)
  return (
    <button class="counter" onClick={() => setCount(count() + 1)}>
      {count()}
      <Badge label="live" />
    </button>
  )
}
`

describe("Solid JSX compile", () => {
  test("a component compiles to Solid DOM output, not JSX", () => {
    const output = compileSolidJsx(
      COMPONENT_SOURCE,
      join(REPO_ROOT, "apps/web/test/unit/Counter.tsx"),
    )

    expect(output).toContain('from "@solidjs/web"')
    expect(output).toContain("template(")
    expect(output).toContain("insert(")

    // React's automatic runtime would leave this behind; Solid compiles to
    // direct `createComponent`/`insert` calls.
    expect(output).not.toContain("react/jsx-runtime")
    expect(output).not.toContain("jsxDEV(")

    // No JSX is left: the component element is a call, and the whole output
    // parses as plain JavaScript (it would not parse at all with the JSX
    // syntax plugin switched off if any JSX had survived).
    expect(output).toContain("createComponent(Badge")
    expect(output).not.toContain("<Badge")
    expect(() => parseSync(output, { plugins: [] })).not.toThrow()
  })

  test("Solid 2 removed exports are never imported from core by app or test source", () => {
    // The RowWindows/AccountsGroups class of regression is a source file that
    // imports `Index` or `JSX` directly from `solid-js`: both exports were
    // removed in Solid 2, so tsc (TS2305) and `vite build` (Missing export)
    // both fail. Reading the actual files is what pins that class: a fixture
    // that merely says "imports are good" cannot fail when a source file
    // drifts back to the old import.
    const roots = [join(REPO_ROOT, "apps/web/src"), join(REPO_ROOT, "apps/web/test")]
    const removed = ["Index", "JSX"]
    const offenders: string[] = []
    const visit = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          visit(path)
          continue
        }
        if (!/\.tsx?$/.test(entry.name)) continue
        const source = readFileSync(path, "utf8")
        for (const match of source.matchAll(
          /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']solid-js["']/g,
        )) {
          const names = (match[1] ?? "").split(",").map(
            (name) =>
              name
                .trim()
                .replace(/^type\s+/, "")
                .split(/\s+as\s+/)[0] ?? "",
          )
          for (const name of names) {
            if (removed.includes(name)) offenders.push(`${path}: ${name}`)
          }
        }
      }
    }
    for (const root of roots) visit(root)
    expect(offenders).toEqual([])
  })

  test("a call's type arguments are stripped (Babel 8 AST field)", () => {
    const output = compileSolidJsx(
      'const signal = createSignal<string>("x")',
      join(REPO_ROOT, "apps/web/test/unit/signal.tsx"),
    )

    expect(output).toContain('createSignal("x")')
    // Babel 8 renamed the AST field that carries a call's type arguments and
    // its TypeScript transform clears only the new name. On a Babel 7 core
    // the type argument survives into the output, which Bun then reads as a
    // comparison instead of a call.
    expect(output).not.toContain("createSignal<")
  })

  test("the JSX runtime both compilers target is @solidjs/web", () => {
    // The compiler emits its runtime imports from the renderer package; under
    // Solid 1 the same source produced `solid-js/web` imports. Asserting only
    // that *some* import survives would pass on the old entry point, which
    // Solid 2 no longer ships.
    const output = compileSolidJsx(
      COMPONENT_SOURCE,
      join(REPO_ROOT, "apps/web/test/unit/Counter.tsx"),
    )
    const runtimeImports = [...output.matchAll(/from "([^"]+)"/g)].map((match) => match[1])
    // The old entry point is spelled without a literal: the preload rewrites
    // `solid-js/web` to `@solidjs/web` in test sources too, so a literal would
    // silently become the thing it asserts against.
    const solidOneRuntime = ["solid-js", "web"].join("/")
    expect(runtimeImports.some((specifier) => specifier === "@solidjs/web")).toBe(true)
    expect(runtimeImports.some((specifier) => specifier === solidOneRuntime)).toBe(false)

    // And the type checker must agree with the compiler: `jsx` and
    // `jsxImportSource` are what make tsc read JSX against the same package,
    // so a tsconfig drifting back to Solid 1's runtime fails here.
    const tsconfig = readFileSync(join(REPO_ROOT, "apps/web/tsconfig.json"), "utf8")
    const testsTsconfig = readFileSync(join(REPO_ROOT, "apps/web/tsconfig.tests.json"), "utf8")
    for (const config of [tsconfig, testsTsconfig]) {
      expect(config).toContain('"jsxImportSource": "@solidjs/web"')
      expect(config).not.toContain('"jsxImportSource": "solid-js"')
    }
  })
})

interface PackageManifest {
  version?: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

function readInstalledManifest(pkg: string): PackageManifest {
  const candidates = [
    join(REPO_ROOT, "node_modules", pkg, "package.json"),
    join(REPO_ROOT, "apps", "web", "node_modules", pkg, "package.json"),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return JSON.parse(readFileSync(candidate, "utf8")) as PackageManifest
    }
  }
  throw new Error(`no installed manifest for ${pkg} (looked in ${candidates.join(", ")})`)
}

/**
 * Every major a declared range names — `^7.20.12` and `^8.0.0` together are
 * `[7, 8]`, while a plain `^8.0.0` is `[8]`.
 *
 * All of them, not the first: upstream widens a range by adding a clause
 * rather than by replacing it, so the major that admits Babel 8 arrives
 * second and a read of the first major alone cannot see it. A prerelease
 * suffix (`^8.0.0-rc.1`) carries no second major.
 */
function declaredMajors(range: string): number[] {
  const matches = [...range.matchAll(/(?<![.\d-])(\d+)(?:\.\d+)*/g)]
  const majors = matches.map((match) => Number(match[1]))
  if (majors.length === 0) throw new Error(`no version in declared range "${range}"`)
  return [...new Set(majors)].sort((a, b) => a - b)
}

/**
 * A concrete Babel 8 release, offered to every declared range below. The final
 * release is the right probe, not a prerelease: a caret clause like
 * `^8.0.0-rc.1` already admits `8.0.0`, and npm installs a prerelease only
 * when the range names one — so `8.0.0` is exactly the version that must fall
 * outside a range still pinned to 7.
 */
const BABEL_8_PROBE = "8.0.0"

/**
 * The guard: a declared range that does not admit Babel 8 fails here, so a
 * downgrade of either compiler says so instead of drifting.
 *
 * Satisfaction is semantic: `>=7.0.0` names only 7 but installs 8 all the
 * same. The probe release is offered to the range through `Bun.semver` — the
 * same engine `bun install` resolves with — and admission must hold.
 */
function expectBabel8Range(range: string): void {
  if (!Bun.semver.satisfies(BABEL_8_PROBE, range)) {
    throw new Error(`declared range "${range}" does not admit Babel ${BABEL_8_PROBE}`)
  }
}

describe("Solid compiler versions", () => {
  test("the test-side compile runs Babel 8", () => {
    const core = readInstalledManifest("@babel/core")
    expect(core.version).toBeDefined()
    expect(declaredMajors(core.version ?? "")).toEqual([8])
  })

  test("the shipped build admits Babel 8", () => {
    const compiler = readInstalledManifest("@solidjs/babel-plugin")
    const vitePlugin = readInstalledManifest("@solidjs/vite-plugin")

    const compilerRange = compiler.peerDependencies?.["@babel/core"]
    expect(compilerRange).toBeDefined()
    expectBabel8Range(compilerRange ?? "")

    const viteRange = vitePlugin.peerDependencies?.["@babel/core"]
    expect(viteRange).toBeDefined()
    expectBabel8Range(viteRange ?? "")
  })

  test("the guard fails on a range re-pinned to Babel 7", () => {
    // The shape upstream would use to close Babel 8 again: the remaining
    // major is read literally, and its semantic satisfaction fails too.
    expect(declaredMajors("^7.0.0 || ^8.0.0")).toEqual([7, 8])
    expect(declaredMajors("^7.20.12")).toEqual([7])
    expect(() => expectBabel8Range("^7.20.12")).toThrow(/does not admit Babel 8/)

    // A range that admits 8 without naming it still passes: `>=7.0.0`
    // parses as `[7]` but installs 8 all the same.
    expect(declaredMajors(">=7.0.0")).toEqual([7])
    expect(() => expectBabel8Range(">=7.0.0")).not.toThrow()
    expect(() => expectBabel8Range(">=7.0.0 <9.0.0")).not.toThrow()

    // ... and the ranges as they stand today.
    expect(declaredMajors("^8.0.0")).toEqual([8])
    expect(() => expectBabel8Range("^8.0.0")).not.toThrow()
  })

  test("the workspace declares the Solid 2 line, not Solid 1's", () => {
    const manifest = JSON.parse(
      readFileSync(join(REPO_ROOT, "apps", "web", "package.json"), "utf8"),
    ) as PackageManifest
    const devDependencies = manifest.devDependencies ?? {}
    const dependencies = manifest.dependencies ?? {}

    expect(declaredMajors(devDependencies["@babel/core"] ?? "")).toEqual([8])
    expect(declaredMajors(devDependencies["@babel/plugin-syntax-jsx"] ?? "")).toEqual([8])
    expect(declaredMajors(devDependencies["@babel/preset-typescript"] ?? "")).toEqual([8])

    // The renderer is the Solid 2 split package. Its absence would mean the
    // JSX runtime the compiler emits into has nothing behind it, and Solid 1's
    // bundled `vite-plugin-solid` cannot serve Solid 2's build either.
    expect(dependencies["@solidjs/web"]).toBeDefined()
    expect(devDependencies["vite-plugin-solid"]).toBeUndefined()
    expect(devDependencies["@solidjs/vite-plugin"]).toBeDefined()
  })
})
