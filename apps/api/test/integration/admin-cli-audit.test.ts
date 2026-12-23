import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import {
  createAdminSessionRepository,
  createAuditRepository,
  createDatabase,
  type DatabaseHandle,
} from "@multi-ai-router/db"

/**
 * `bin/admin` changes who can open the console, and left no row saying so. In a database of its
 * own, because the password verbs sign out every `local-admin` session they find.
 */
const databaseUrl = process.env.DATABASE_URL ?? ""
const runnable = databaseUrl !== ""
const SCRIPT = resolve(import.meta.dir, "../../src/bin/admin.ts")
const PASSWORD = "correct horse battery staple"
const name = `admin_cli_audit_${crypto.randomUUID().replaceAll("-", "")}`
const ownUrl = (): string => {
  const url = new URL(databaseUrl)
  url.pathname = `/${name}`
  return url.toString()
}

let server: DatabaseHandle
let own: DatabaseHandle

async function admin(args: readonly string[], stdin = "") {
  const child = Bun.spawn(["bun", SCRIPT, ...args], {
    env: { ...process.env, DATABASE_URL: ownUrl() },
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code: await child.exited, output: stdout + stderr }
}

const setPassword = () => admin(["set-password"], `${PASSWORD}\n${PASSWORD}\n`)

async function openSession(username: string): Promise<void> {
  const later = new Date(Date.now() + 3_600_000)
  await createAdminSessionRepository(own.db).create({
    idHash: crypto.randomUUID(),
    username,
    csrfToken: "csrf",
    createdAt: new Date(),
    lastSeenAt: new Date(),
    idleExpiryAt: later,
    absoluteExpiryAt: later,
  })
}

beforeAll(async () => {
  if (!runnable) return
  server = createDatabase({ url: databaseUrl, maxConnections: 1 })
  await server.sql.unsafe(`create database "${name}"`)
  own = createDatabase({ url: ownUrl(), maxConnections: 1 })
})

afterAll(async () => {
  if (!runnable) return
  await own.close()
  await server.sql.unsafe(`drop database "${name}" with (force)`)
  await server.close()
})

describe.skipIf(!runnable)("bin/admin leaves an audit row for what it changed", () => {
  test("setting, removing and revoking, each as the command that ran, never the password", async () => {
    expect((await setPassword()).code).toBe(0)
    await openSession("local-admin")
    expect((await setPassword()).code).toBe(0)
    expect((await admin(["delete-password"])).code).toBe(0)
    await openSession("operator@test")
    expect((await admin(["revoke-sessions", "--user", "Operator@test"])).code).toBe(0)
    await openSession("operator@test")
    await openSession("second@test")
    expect((await admin(["revoke-sessions"])).code).toBe(0)

    const rows = (await createAuditRepository(own.db).list(50)).reverse()
    expect(
      rows.map(({ kind, subjectType, subjectId, detail, actor, actorKind, actorSays }) => ({
        kind,
        subject: `${subjectType}:${subjectId}`,
        detail,
        by: `${actorKind}:${actor}:${actorSays}`,
      })),
    ).toEqual([
      {
        kind: "admin.password_set",
        subject: "admin:local-admin",
        detail: { signedOut: 0 },
        by: "system:system:bin/admin set-password",
      },
      {
        kind: "admin.password_set",
        subject: "admin:local-admin",
        detail: { signedOut: 1 },
        by: "system:system:bin/admin set-password",
      },
      {
        kind: "admin.password_removed",
        subject: "admin:local-admin",
        detail: { signedOut: 0 },
        by: "system:system:bin/admin delete-password",
      },
      {
        kind: "admin.sessions_revoked",
        subject: "admin:operator@test",
        detail: { signedOut: 1 },
        by: "system:system:bin/admin revoke-sessions",
      },
      {
        kind: "admin.sessions_revoked",
        subject: "admin:admin",
        detail: { signedOut: 2 },
        by: "system:system:bin/admin revoke-sessions",
      },
    ])
    const stored = JSON.stringify(rows)
    expect(stored).not.toContain(PASSWORD)
    expect(stored).not.toContain("argon2")
  }, 60_000)

  test("a command that changed nothing writes no row", async () => {
    const before = (await createAuditRepository(own.db).list(50)).length
    expect((await admin(["delete-password"])).code).toBe(0)
    expect((await admin(["revoke-sessions"])).code).toBe(0)
    expect((await admin(["set-password"], "short\nshort\n")).code).toBe(2)
    expect(await createAuditRepository(own.db).list(50)).toHaveLength(before)
  }, 60_000)

  test("a password changed with its sessions left standing is still on the record", async () => {
    const audit = createAuditRepository(own.db)
    await own.sql.unsafe("alter table admin_sessions rename to admin_sessions_away")
    const set = await setPassword()
    const removed = await admin(["delete-password"])
    const nothing = await admin(["delete-password"])
    await own.sql.unsafe("alter table admin_sessions_away rename to admin_sessions")

    for (const { code, output } of [set, removed, nothing]) {
      expect(code).toBe(1)
      expect(output).toContain("bin/admin revoke-sessions --user local-admin")
    }
    // Newest first; the third command changed nothing, so it left no row.
    const [last, before] = await audit.list(2)
    expect(last).toMatchObject({ kind: "admin.password_removed", detail: { signedOut: null } })
    expect(before).toMatchObject({ kind: "admin.password_set", detail: { signedOut: null } })
  }, 60_000)

  test("a row that cannot be written is said, not swallowed", async () => {
    await own.sql.unsafe("alter table audit_events rename to audit_events_away")
    const { code, output } = await setPassword()
    await own.sql.unsafe("alter table audit_events_away rename to audit_events")
    expect(code).toBe(1)
    expect(output).toContain("the change was made, but its audit row was not written")
  }, 60_000)

  test("a password that could not be stored is not printed as its hash", async () => {
    await own.sql.unsafe("alter table admin_credentials rename to admin_credentials_away")
    const { code, output } = await setPassword()
    await own.sql.unsafe("alter table admin_credentials_away rename to admin_credentials")
    expect(code).not.toBe(0)
    expect(output).toContain("admin_credentials")
    expect(output).not.toContain("argon2")
  }, 60_000)
})
