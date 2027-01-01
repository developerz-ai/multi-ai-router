import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseEnv } from "../../src/config/env"

/**
 * The image and the test suite have to be running the same bun, and a rebuild of an old tag has to
 * produce the old image. Neither is true by default.
 *
 * `oven/bun:1` floats an entire major: the pipeline tests on the bun in `ci.yml`'s `BUN_VERSION` and
 * the image ships whatever `:1` resolved to on build day — 1.9.x against code nobody ran on 1.9.x,
 * with the workflow comment still claiming the two "never diverge". And a version tag is mutable, so
 * even `:1.4.2` can be re-pushed under an old release: rebuilding `v1.0.0` a year from now would
 * produce a different image from the one that shipped. A tag plus an index digest fixes both.
 *
 * The file read is the assertion, not a shortcut around one — the artifacts under test *are* the
 * checked-in `Dockerfile` and workflow, and there is nothing to inject in their place. Nothing here
 * touches a network: a digest cannot be resolved offline, so what is provable statically is that the
 * pins exist, agree with each other, and agree with the runtime CI tested. That the digest names the
 * bun the tag claims is proved at build time instead, by the `bun --version` check each stage runs
 * and this test requires to be present.
 */

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url))

const DOCKERFILE = readFileSync(`${ROOT}Dockerfile`, "utf8")
const CI_WORKFLOW = readFileSync(`${ROOT}.github/workflows/ci.yml`, "utf8")
const LOCAL_BUN_VERSION = readFileSync(`${ROOT}.bun-version`, "utf8").trim()
const COMPOSE = readFileSync(`${ROOT}docker-compose.yml`, "utf8")
const MANIFEST: { engines?: { bun?: string } } = JSON.parse(
  readFileSync(`${ROOT}package.json`, "utf8"),
)

/** `FROM oven/bun:<version>[-variant]@sha256:<64 hex> AS <stage>` — every part required. */
const BASE_IMAGE =
  /^FROM\s+oven\/bun:(?<version>[^\s@-]+)(?<variant>-[^\s@]+)?@sha256:(?<digest>[0-9a-f]{64})\s+AS\s+(?<stage>\w+)\s*$/gm

interface Base {
  readonly version: string
  readonly variant: string
  readonly digest: string
  readonly stage: string
}

function bases(): readonly Base[] {
  return [...DOCKERFILE.matchAll(BASE_IMAGE)].map((match) => {
    const { version, variant, digest, stage } = match.groups ?? {}
    // The regex cannot match without them; narrowing without `!`, which Biome refuses.
    if (!version || !digest || !stage) throw new Error(`unparsable FROM: ${match[0]}`)
    return { version, variant: variant ?? "", digest, stage }
  })
}

/**
 * Every `FROM` that names an image, pinned or not — so an unpinned one is a missing pin, not a miss.
 * A stage built on an earlier stage (`FROM tools AS builder`) inherits that stage's pin.
 */
function fromLines(): readonly string[] {
  const stages = new Set<string>()
  return DOCKERFILE.split("\n").filter((line) => {
    const [, base, stage] = line.match(/^FROM\s+(\S+)(?:\s+AS\s+(\w+))?/) ?? []
    if (base === undefined) return false
    const inherited = stages.has(base)
    if (stage !== undefined) stages.add(stage)
    return !inherited
  })
}

describe("the container base image", () => {
  test("pins the build frontend and database images with matching compose versions", () => {
    expect(DOCKERFILE).toMatch(/^# syntax=docker\/dockerfile:\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/m)
    const development = readFileSync(`${ROOT}docker-compose.dev.yml`, "utf8")
    const pin = /image: (postgres:19\.\d+@sha256:[a-f0-9]{64})/
    expect(COMPOSE.match(pin)?.[1]).toBeDefined()
    expect(development.match(pin)?.[1]).toBe(COMPOSE.match(pin)?.[1])
    // CI tests on the exact server both compose files ship: same tag, same digest.
    expect(CI_WORKFLOW.match(pin)?.[1]).toBe(COMPOSE.match(pin)?.[1])
  })

  test("mounts PostgreSQL 19 above a fresh, major-specific data volume", () => {
    const development = readFileSync(`${ROOT}docker-compose.dev.yml`, "utf8")
    // PostgreSQL 19 cannot start on an 18 data directory, so each compose file
    // must mount a volume minted for 19 at the parent of the 19/docker layout. The volumes
    // the bundle shipped for 18 (`postgres-data-18`, `dev-postgres-data-18`) must be gone:
    // reusing one under the 19 image strands the operator's data, and at the old mount path
    // it refuses to boot outright. Old volumes migrate via bin/pg-upgrade-18-to-19, never by
    // remounting them here.
    const fresh: (readonly [string, string])[] = [
      [COMPOSE, "postgres-data-19"],
      [development, "dev-postgres-data-19"],
    ]
    for (const [compose, volume] of fresh) {
      expect(compose).toMatch(new RegExp(`^\\s+- ${volume}:\\/var\\/lib\\/postgresql\\s*$`, "m"))
      expect(compose).toMatch(new RegExp(`^  ${volume}:\\s*$`, "m"))
      // The known-bad variants: the legacy 18 volume declared or mounted again, and any
      // volume mounted at the pre-19 data path (19 would write outside it and lose data).
      expect(compose).not.toMatch(/^[ \t]+- (?:dev-)?postgres-data(?:-18)?:/m)
      expect(compose).not.toMatch(/^ {2}(?:dev-)?postgres-data(?:-18)?:[ \t]*$/m)
      expect(compose).not.toMatch(/:\s*\/var\/lib\/postgresql\/data\b/)
    }
  })

  test("pins workflow actions and preserves digest artifact transfer", () => {
    const release = readFileSync(`${ROOT}.github/workflows/release.yml`, "utf8")
    for (const workflow of [CI_WORKFLOW, release]) {
      const actions = [...workflow.matchAll(/\buses:\s*([^\n]+)/g)]
      expect(actions.length).toBeGreaterThan(0)
      for (const action of actions) {
        expect(action[1]).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}\s+# v\d+\.\d+\.\d+$/)
      }
    }
    expect(release).toMatch(/archive: true\s+name: digests-/)
    expect(release).toMatch(/merge-multiple: true\s+digest-mismatch: error/)
  })

  test("pins an exact bun version and a digest on every stage", () => {
    const pinned = bases()

    // Both bases: the builder (on `tools`) compiles the bundle, the runtime executes it. A floating runtime is
    // the worse of the two, but a builder that bundles on an untested bun ships the result.
    expect(pinned.map((base) => base.stage)).toEqual(["tools", "runtime"])
    expect(fromLines()).toHaveLength(pinned.length)

    for (const base of pinned) {
      expect(base.version).toMatch(/^\d+\.\d+\.\d+$/)
    }
  })

  test("matches the runtime pinned for CI and local development", () => {
    // `ci.yml` pins the bun that `bun install`, `bun test` and `bun run build` all use. The image
    // executing a different one means the suite proved nothing about what ships.
    const ci = CI_WORKFLOW.match(/^\s*BUN_VERSION:\s*"(?<version>[^"]+)"/m)?.groups?.version
    expect(ci).toMatch(/^\d+\.\d+\.\d+$/)
    expect(LOCAL_BUN_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
    expect(LOCAL_BUN_VERSION).toBe(ci as string)

    for (const base of bases()) {
      expect(base.version).toBe(ci as string)
    }
  })

  test("uses the same version for the builder and the runtime, in two variants", () => {
    const [builder, runtime] = bases()

    expect(builder?.variant).toBe("")
    expect(runtime?.variant).toBe("-slim")
    expect(runtime?.version).toBe(builder?.version as string)
    // Different images, so necessarily different digests — one copied onto both lines would pin
    // the runtime to the toolchain-carrying base, silently tripling the shipped image.
    expect(runtime?.digest).not.toBe(builder?.digest as string)
  })

  test("satisfies the bun floor the workspace declares", () => {
    const range = MANIFEST.engines?.bun
    // Asserted rather than pattern-matched loosely: a range shape this test cannot read would
    // otherwise stop checking anything and still pass.
    expect(range).toMatch(/^>=\d+\.\d+\.\d+$/)
    const floor = (range as string).slice(2).split(".").map(Number)

    for (const base of bases()) {
      const pin = base.version.split(".").map(Number)
      expect(
        pin.map((part, index) => part - (floor[index] ?? 0)).find((delta) => delta !== 0) ?? 0,
      ).toBeGreaterThanOrEqual(0)
    }
  })

  test("proves at build time that each digest names the version its tag claims", () => {
    // The digest is what resolves; the tag beside it is decorative. Copying a mismatched pair is
    // invisible in a diff and unprovable offline, so each stage re-asks the base what it is.
    const asserts = [...DOCKERFILE.matchAll(/\[\s*"\$\(bun --version\)"\s*=\s*"([^"]+)"\s*\]/g)]

    expect(asserts).toHaveLength(bases().length)
    for (const [index, base] of bases().entries()) {
      expect(asserts[index]?.[1]).toBe(base.version)
    }
  })
})

describe("the local Bun prerequisite", () => {
  for (const version of [null, "0.0.0", "99.0.0", LOCAL_BUN_VERSION]) {
    test(`checks ${version ?? "a missing binary"} from outside the checkout`, () => {
      const dir = mkdtempSync(join(tmpdir(), "router-bun-prerequisite-"))
      try {
        if (version !== null) {
          writeFileSync(join(dir, "bun"), "#!/bin/sh\nprintf '%s\\n' \"$FIXTURE_BUN_VERSION\"\n", {
            mode: 0o755,
          })
        }
        // The fixture is the entire PATH: the guard must not need installed dependencies,
        // Docker or a database to diagnose the runtime before setup changes anything.
        const result = spawnSync(`${ROOT}bin/lib/require-bun`, {
          cwd: tmpdir(),
          env: { PATH: dir, FIXTURE_BUN_VERSION: version ?? "" },
          encoding: "utf8",
        })
        expect(result.error).toBeUndefined()
        expect(result.status).toBe(version === LOCAL_BUN_VERSION ? 0 : 1)
        if (version !== LOCAL_BUN_VERSION) {
          expect(result.stderr).toContain(`Bun ${LOCAL_BUN_VERSION} is required`)
          expect(result.stderr).toContain(".bun-version")
        }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
})

describe("the duplicate claude binaries", () => {
  test("fails the build when its size heuristic stops matching", () => {
    // `find … -size +100M -delete` succeeds when it matches nothing. The day the SDK's platform
    // binary drops under the threshold, ~500 MB of duplicate `claude` copies quietly return to the
    // layer cache and every layer downstream still builds green. Nothing else weighs the layers,
    // so the delete has to assert its own match.
    const prune = DOCKERFILE.match(
      /^RUN[^\n]*(?:\\\n[^\n]*)*claude -size \+100M[^\n]*(?:\\\n[^\n]*)*/m,
    )
    expect(prune).not.toBeNull()

    const step = prune?.[0] ?? ""
    expect(step).toContain("-print -delete")
    // A count, compared. Not a bare delete whose zero-match case is a success.
    expect(step).toMatch(/\[\s*"\$pruned"\s*-gt\s*0\s*\]/)
    expect(step).toContain("exit 1")
    // Installed, staged and deleted in ONE layer: a copy deleted by a later RUN still sits in the
    // earlier layer's blob, which is what put the Actions cache over its 10 GB quota.
    expect(step).toContain("bun install --frozen-lockfile --ignore-scripts")
    expect(step).toContain("/opt/claude-cli/claude")
    expect(DOCKERFILE.match(/^RUN[^\n]*bun install/gm)?.length ?? 0).toBe(0)
  })
})

describe("the runtime stage carries no node_modules", () => {
  // Releases through 2.76.1 copied the builder's whole tree — `bun install --production` over an
  // existing install removes nothing — and shipped 636 MB of Biome, TypeScript, Playwright and Vite
  // next to every upstream credential. The bundles are self-contained; the tree is not copied.
  const runtime = DOCKERFILE.slice(DOCKERFILE.indexOf(" AS runtime"))

  test("nothing copies a dependency tree into it", () => {
    expect(runtime.length).toBeGreaterThan(0)
    for (const line of runtime.split("\n").filter((l) => /^(COPY|ADD)\s/.test(l))) {
      expect(line).not.toContain("node_modules")
    }
    const instructions = DOCKERFILE.split("\n").filter((l) => !l.trimStart().startsWith("#"))
    expect(instructions.join("\n")).not.toContain("--production")
  })

  test("the build asserts its absence and that bun cannot auto-install in its place", () => {
    // Without node_modules bun fetches an unresolved bare import from the registry at run time.
    // Off, for every bun started in /app.
    expect(runtime).toContain(`auto = "disable"`)
    expect(runtime).toMatch(/test ! -e node_modules/)
    // Proved by the probe, which has a positive control: a bare "this import fails" also passes
    // when the registry is unreachable. Against the file the image ships, in the image.
    expect(runtime).toMatch(/^RUN bun \/tmp\/auto-install-probe\.ts \/app\/bunfig\.toml/m)
    expect(runtime).not.toMatch(/! bun -e/)
    expect(CI_WORKFLOW).toMatch(/auto-install-probe\.ts \/app\/bunfig\.toml/)
    expect(CI_WORKFLOW).not.toContain("is-number")
  })

  test("bin/build refuses a bundle that still imports a package by name", () => {
    const build = readFileSync(`${ROOT}bin/build`, "utf8")
    const commands = build.replaceAll("\\\n", "")
    const checker = commands.match(/^bun bin\/lib\/assert-bundles-self-contained\.ts ([^\n]+)$/m)
    const checkedBundles = checker?.[1]?.trim().split(/\s+/) ?? []
    expect(checkedBundles.sort()).toEqual([
      "dist/api/admin.js",
      "dist/api/index.js",
      "dist/api/key-rate-authority.js",
      "dist/libexec/claude-profile-check.js",
    ])
  })

  test("the CI image job checks the built image, not only the Dockerfile text", () => {
    expect(CI_WORKFLOW).toContain("test ! -e /app/node_modules")
  })
})

describe("the container init", () => {
  /** `ENTRYPOINT ["…"]` — exec form only; the shell form would swallow the signal outright. */
  function entrypoint(): readonly string[] {
    const line = DOCKERFILE.match(/^ENTRYPOINT (?<argv>\[.*\])\s*$/m)?.groups?.argv
    expect(line).toBeDefined()
    const argv: unknown = JSON.parse(line as string)
    expect(Array.isArray(argv)).toBe(true)
    return argv as readonly string[]
  }

  test("runs the router under an init, because bun is not one", () => {
    // Every Claude subscription request spawns a `claude` subprocess, and whatever *it* spawns is
    // re-parented to PID 1 when it outlives its parent. A PID 1 that never calls `wait()` collects
    // one zombie per orphan, forever, on the longest-running process in the deployment. Nothing in
    // the router's own code can fix that: reaping belongs to PID 1.
    const argv = entrypoint()

    expect(argv[0]).toBe("/usr/bin/tini")
    // Subreaper, so the reaping survives something putting a second init above this one —
    // `docker run --init`, compose's `init: true`. tini silently stops reaping otherwise.
    expect(argv).toContain("-s")
    // And it still starts the same process it always did, after the argument separator.
    expect(argv.slice(argv.indexOf("--") + 1)).toEqual(["bun", "run", "dist/api/index.js"])
  })

  test("stages that init as a static binary and proves it runs at build time", () => {
    // Static: a dynamically linked copy would repeat the libc trap the `claude` COPY documents,
    // and fail as a bare "no such file or directory" on a file that is plainly there.
    expect(DOCKERFILE).toMatch(/^COPY --from=builder \/usr\/bin\/tini-static \/usr\/bin\/tini$/m)
    expect(DOCKERFILE).toMatch(/^RUN tini --version$/m)
  })
})

describe("the shutdown grace", () => {
  /**
   * The longest a clean shutdown takes, in seconds. The steps run one after the other
   * (`services/shutdown/phases.ts`, `composition/runtime-lifecycle.ts`); peers within one run together.
   */
  function budgetSeconds(overrides: Record<string, string> = {}): number {
    const env = parseEnv({
      DATABASE_URL: "postgres://router:router@postgres:5432/router",
      ADMIN_OIDC_ISSUER_URL: "https://sso.test",
      ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
      ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
      ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      ...overrides,
    })
    const background = env.background.shutdownDrainMs
    const poolClose = env.databasePool.closeTimeoutSeconds * 1_000
    const steps = [
      env.shutdownReadyGraceMs,
      env.shutdownDrainMs,
      background, // the hand-over of the config-dir accounts
      Math.max(background, env.recovery.shutdownDrainMs), // producers
      background, // the CLIs an unfinished hand-over left
      poolClose, // auxiliary lock pools
      background, // writers
      poolClose, // the main pool
    ]
    return steps.reduce((sum, ms) => sum + ms, 0) / 1_000
  }

  test("compose allows more time than the router's shutdown takes", () => {
    // The router stops accepting, waits up to SHUTDOWN_DRAIN_MS for in-flight responses, and only
    // then flushes its usage rows, quota readings and account statuses. A stop grace shorter than
    // that wait is a SIGKILL landing mid-drain: streams truncated *and* the bookkeeping lost.
    // Docker's default is 10s, which is under the drain's default — hence the explicit setting.
    const grace = COMPOSE.match(/^\s*stop_grace_period:\s*(?<seconds>\d+)s\s*$/m)?.groups?.seconds
    expect(grace).toMatch(/^\d+$/)
    expect(Number(grace)).toBeGreaterThan(budgetSeconds())
  })

  test("the deployment page states the same sum, for the defaults and for its example", () => {
    const page = readFileSync(join(ROOT, "docs/idea/09-deployment.md"), "utf8")
    const stated = (pattern: RegExp) => Number(page.match(pattern)?.[1])
    expect(stated(/The defaults add up to \*\*(\d+) seconds\*\*/)).toBe(budgetSeconds())
    const example = { SHUTDOWN_READY_GRACE_MS: "5000", SHUTDOWN_DRAIN_MS: "150000" }
    expect(stated(/a drain of 150 s make it \*\*(\d+) seconds\*\*/)).toBe(budgetSeconds(example))
  })
})

describe("the image labels", () => {
  // Read from the outside — `docker inspect`, `docker buildx imagetools inspect` — with no shell in
  // the container. release.yml layers docker/metadata-action's richer set on top, so these are the
  // floor: they are what a local `docker build` carries, which is the build least able to explain
  // itself later.
  const label = (name: string): string | undefined =>
    DOCKERFILE.match(new RegExp(`org\\.opencontainers\\.image\\.${name}="([^"]*)"`))?.[1]

  test("names where the image came from, what it is, and under which licence", () => {
    expect(label("source")).toBe("https://github.com/developerz-ai/multi-ai-router")
    expect(label("url")).toBe("https://github.com/developerz-ai/multi-ai-router")
    expect(label("licenses")).toBe("MIT")
    expect(label("title")).toBe("multi-ai-router")
    expect(label("description")).toBeTruthy()
    expect(label("documentation")).toContain("README.md")
  })

  test("carries the build's revision, defaulting to the honest unknown", () => {
    // Same ARG the running process reports as `router_build_info{revision}`, so the label an
    // operator reads from outside and the metric they read from inside cannot disagree.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Docker expands this build-time placeholder.
    expect(label("revision")).toBe("${ROUTER_REVISION}")
    expect(DOCKERFILE).toMatch(/^ARG ROUTER_REVISION=unknown$/m)
  })

  test("declares a version, which bin/verify-version holds to the constant", () => {
    expect(label("version")).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/)
  })
})
