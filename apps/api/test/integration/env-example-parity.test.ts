import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { ENV_FIELDS, parseEnv, ZERO_IS_LEGAL } from "../../src/config/env"

/**
 * `.env.example` is where an operator learns which knobs exist, and the environment reference in
 * docs/idea/09-deployment.md is where they learn what each one does. Nothing held either to the env
 * schema: variables were parsed at boot and absent from the file, and about fifty had no row in the
 * page the file calls the full reference. Both directions: a schema key must appear, and a name
 * that appears must be one the schema reads — a stale entry is a knob that silently does nothing.
 *
 * A stated default is checked by using it: setting a variable to its default must parse to exactly
 * what leaving it unset does. And because boot refuses `0` almost everywhere, the few variables that
 * take it have to say what it means.
 */

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../${path}`, import.meta.url)), "utf8")

const EXAMPLE = read(".env.example")
const REFERENCE = read("docs/idea/09-deployment.md")

const ENTRY = /^(?:# ?)?([A-Z][A-Z0-9_]*)=(.*)$/gm

/** Entries whose value shows the shape to write, because the variable has no fixed default. */
const SAMPLES: ReadonlySet<string> = new Set([
  "ADMIN_OIDC_ADMIN_EMAIL",
  "ADMIN_OIDC_CLIENT_ID",
  "ADMIN_OIDC_CLIENT_SECRET",
  "ADMIN_OIDC_ISSUER_URL",
  "ADMIN_OIDC_REDIRECT_URI",
  "ADMIN_OIDC_REQUIRED_CLAIMS",
  "DATABASE_URL",
  "ENCRYPTION_KEY",
  "METRIC_POOL_MODEL_INVENTORY",
  "OPENAI_CHAT_THINKING_DEFAULT_MODELS",
  "OPENROUTER_MAX_PRICE_COMPLETION",
  "OPENROUTER_MAX_PRICE_KEYS",
  "OPENROUTER_MAX_PRICE_PROMPT",
  "OPENROUTER_PRICE_SORT_ACCOUNTS",
  "POOL_ROSTER_PATH",
  "PUBLIC_URL",
  "RECOVERY_EXPIRY_SWEEP_INTERVAL_MS",
  "ROUTER_NAME",
  "ROUTING_MAX_ATTEMPTS",
  "SUBSCRIPTION_ONLY_MODELS",
  "WEB_ROOT",
])

interface Documented {
  readonly name: string
  /** The literal the document gives as the default, or null where it describes one in words. */
  readonly value: string | null
  /** The words that explain it: the comment above the entry, or the row's last cell. */
  readonly meaning: string
}

function exampleEntries(): readonly Documented[] {
  return [...EXAMPLE.matchAll(ENTRY)].map(({ 1: name = "", 2: value = "", index }) => ({
    name,
    value: value === "" || SAMPLES.has(name) ? null : value,
    meaning: EXAMPLE.slice(0, index).split("\n\n").at(-1) ?? "",
  }))
}

/** Every variable named in the first cell of a table that has a `Default` column. */
function referenceRows(): readonly Documented[] {
  const rows: Documented[] = []
  let defaultColumn: number | null = null
  for (const line of REFERENCE.split("\n")) {
    if (!line.startsWith("|")) {
      defaultColumn = null
      continue
    }
    const cells = line
      .split(/(?<!\\)\|/)
      .slice(1, -1)
      .map((cell) => cell.trim())
    if (defaultColumn === null) {
      defaultColumn = cells.indexOf("Default")
      continue
    }
    if (defaultColumn < 0) continue
    // A default is a lone literal, with at most a gloss in brackets: `33554432` (32 MiB).
    const value = /^`([^`]+)`(?: \([^)]*\))?$/.exec(cells[defaultColumn] ?? "")?.[1] ?? null
    for (const [, name = ""] of (cells[0] ?? "").matchAll(/`([A-Z][A-Z0-9_]+)`/g)) {
      rows.push({ name, value, meaning: cells.at(-1) ?? "" })
    }
  }
  return rows
}

const REQUIRED = {
  ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
  DATABASE_URL: "postgres://router:router@localhost:5432/router",
}

/**
 * The rest of a complete OIDC block. One `ADMIN_OIDC_*` value on its own refuses boot, and an
 * optional one's default is only visible in a block that parses.
 */
const OIDC_BLOCK = {
  ADMIN_OIDC_ISSUER_URL: "https://sso.example.test",
  ADMIN_OIDC_CLIENT_ID: "router",
  ADMIN_OIDC_REDIRECT_URI: "https://router.example.test/api/admin/auth/oidc/callback",
  ADMIN_OIDC_ADMIN_EMAIL: "admin@example.test",
}

function wrongDefaults(entries: readonly Documented[]): readonly string[] {
  return entries
    .filter(({ name, value }) => {
      if (value === null) return false
      const around = name.startsWith("ADMIN_OIDC_") ? { ...REQUIRED, ...OIDC_BLOCK } : REQUIRED
      return !Bun.deepEquals(parseEnv({ ...around, [name]: value }), parseEnv(around))
    })
    .map(({ name, value }) => `${name}=${value}`)
}

for (const [document, entries] of [
  [".env.example", exampleEntries()],
  ["docs/idea/09-deployment.md", referenceRows()],
] as const) {
  describe(document, () => {
    const names = new Set(entries.map(({ name }) => name))

    test("lists every variable the env schema reads", () => {
      expect(Object.keys(ENV_FIELDS).filter((name) => !names.has(name))).toEqual([])
    })

    test("lists no variable the env schema does not read", () => {
      const schema = new Set(Object.keys(ENV_FIELDS))
      expect([...names].filter((name) => !schema.has(name))).toEqual([])
    })

    test("states the default the parser applies", () => {
      expect(wrongDefaults(entries)).toEqual([])
    })

    test("says what `0` means wherever `0` is legal", () => {
      const silent = entries.filter(
        ({ name, meaning }) => ZERO_IS_LEGAL.has(name) && !/(?<![\w.])0(?![\w.]\w)/.test(meaning),
      )
      expect(silent.map(({ name }) => name)).toEqual([])
    })
  })
}

test("the OIDC lines of .env.example parse together, every commented one uncommented", () => {
  const lines = [...EXAMPLE.matchAll(ENTRY)].flatMap(({ 1: name = "", 2: value = "" }) =>
    name.startsWith("ADMIN_OIDC_") ? [[name, value] as const] : [],
  )
  expect(lines.map(([name]) => name)).toContain("ADMIN_OIDC_JWKS_TTL_SECONDS")

  const { adminOidc } = parseEnv({ ...REQUIRED, ...Object.fromEntries(lines) })
  expect(adminOidc?.issuerUrl).toBe("https://sso.example.com")
  expect(adminOidc?.requiredClaims).toEqual([{ name: "kind", value: "dev_user" }])
})
