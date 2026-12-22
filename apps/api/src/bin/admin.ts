import {
  type AdminSessionRepository,
  createAdminCredentialRepository,
  createAdminSessionRepository,
  createAuditRepository,
  createDatabase,
  runMigrations,
} from "@multi-ai-router/db"
import { createLogger } from "../logging/logger"
import { dropQueryParams } from "../logging/query-error"
import { describeRedacted } from "../logging/redact"
import {
  AUDIT_KINDS,
  AUDIT_SUBJECTS,
  createAuditRecorder,
  runWithAuditContext,
  systemAuditContext,
} from "../services/admin"
import {
  createLocalAdminCredentials,
  LOCAL_ADMIN_USERNAME,
  LOCAL_PASSWORD_MAX_LENGTH,
  LOCAL_PASSWORD_MIN_LENGTH,
  type LocalAdminCredentials,
  LocalPasswordPolicyError,
} from "../services/admin-auth"
import { createHiddenLineReader } from "./hidden-line"

/**
 * `bin/admin` — the local admin password's only write path.
 *
 *   bun apps/api/src/bin/admin.ts set-password     (two hidden prompts; or two lines on stdin)
 *   bun apps/api/src/bin/admin.ts delete-password  (removes the hash row — the door closes)
 *   bun apps/api/src/bin/admin.ts revoke-sessions [--user <email>]  (signs sessions out)
 *
 * Changing or removing the password also deletes every password-login session in the same run:
 * a rotated password that leaves the leaked one's session alive rotated nothing. Running routers
 * stop honoring a deleted session within `ADMIN_SESSION_REVALIDATE_SECONDS`.
 *
 * The credential is typed, never passed as an argument: a password on argv
 * lands in the process list and the shell history. When stdin is a TTY it is
 * prompted for twice with echo off; when stdin is piped it is read as exactly
 * two lines (password, repeat), which is how the live test and other tooling
 * drive it non-interactively.
 *
 * The plaintext never persists anywhere: it is hashed with argon2id and only
 * the hash reaches Postgres. Nothing in this script logs the password, its
 * length, or the hash.
 *
 * Every change writes one audit row, as `system` saying which command ran: this is the one admin
 * write that no session or token stands behind.
 */

const USAGE = `usage:
  bin/admin set-password      set or replace the local admin password (typed twice, hidden)
  bin/admin delete-password   remove it — password sign-in is off again
  bin/admin revoke-sessions [--user <email>]
                              sign out every admin session, or one operator's

set-password and delete-password also sign out every password-login session.

With no ADMIN_OIDC_* variables set, the local password is the router's only
admin sign-in; removing it makes boot refuse until one method is configured.
See docs/idea/13-admin-oidc.md.`

function fail(message: string, code = 1): never {
  process.stderr.write(`${message}\n`)
  process.exit(code)
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL ?? ""
  if (url === "") {
    fail(
      "DATABASE_URL is not set — point it at the router's Postgres.\n" +
        "  bin/setup writes the dev one into .env; this script reads .env from the repo root.",
    )
  }
  return url
}

/**
 * One hidden line. Raw mode is required: without it there is no way to stop
 * the terminal from echoing, and a visible password is worse than a refusal —
 * so the fallback is "pipe two lines instead", never an echoed prompt.
 */
async function readHiddenLines(prompts: readonly [string, string]): Promise<[string, string]> {
  const stdin = process.stdin
  if (typeof stdin.setRawMode !== "function") {
    fail(
      "cannot prompt without echo on this terminal — pipe the password twice instead:\n" +
        "  printf 'password\\npassword\\n' | bin/admin set-password",
    )
  }

  // Bun.stdin (a Blob) for the byte stream; process.stdin for raw mode — the
  // two are the same fd, and only the Blob half is typed for `.stream()`.
  const reader = Bun.stdin.stream().getReader()
  const decoder = new TextDecoder()
  stdin.setRawMode(true)
  try {
    const keys = createHiddenLineReader()
    // Both lines may arrive in one read (a paste); the second is kept, not asked for again.
    const lines: string[] = []
    for (const [index, prompt] of prompts.entries()) {
      process.stderr.write(prompt)
      while (lines.length <= index) {
        const chunk = await reader.read()
        if (chunk.done) fail("stdin closed before the password was entered", 2)
        const typed = keys.push(decoder.decode(chunk.value, { stream: true }))
        if (typed.aborted) fail("aborted — nothing was written", 2)
        lines.push(...typed.lines)
      }
      process.stderr.write("\n")
    }
    return [lines[0] ?? "", lines[1] ?? ""]
  } finally {
    stdin.setRawMode(false)
    reader.releaseLock()
  }
}

/** Piped input: exactly two non-empty lines — password, repeat. */
async function readPipedLines(): Promise<[string, string]> {
  const text = await Bun.stdin.text()
  const lines = text.split(/\r?\n/u)
  const first = lines[0] ?? ""
  const second = lines[1] ?? ""
  if (first === "" || second === "") {
    fail("expected two lines on stdin — the password, then the same password again", 2)
  }
  return [first, second]
}

/** The sign-out half of a credential change, and the whole of `revoke-sessions`. */
async function revokeSessions(
  sessions: AdminSessionRepository,
  username: string | null,
): Promise<number> {
  return username === null ? await sessions.deleteAll() : await sessions.deleteByUsername(username)
}

/**
 * Signs the old sessions out and records the change, `kind` (`null`: there was none). A changed
 * password whose old sessions survive rotated nothing, so a failure says so; its row says `null`.
 */
async function signOutLocal(
  sessions: AdminSessionRepository,
  done: string,
  audit: AuditChange,
  kind: string | null,
): Promise<number> {
  try {
    const revoked = await revokeSessions(sessions, LOCAL_ADMIN_USERNAME)
    if (kind !== null) await audit(kind, LOCAL_ADMIN_USERNAME, revoked)
    return revoked
  } catch (error) {
    process.stderr.write(
      `${done}, but its existing sessions could not be signed out ` +
        `(${describeRedacted(error)}).\n` +
        `  Run: bin/admin revoke-sessions --user ${LOCAL_ADMIN_USERNAME}\n`,
    )
    if (kind !== null) await audit(kind, LOCAL_ADMIN_USERNAME, null)
    process.exit(1)
  }
}

function signedOutLine(count: number): string {
  return `  ${count} admin session${count === 1 ? "" : "s"} signed out (running routers drop them within ADMIN_SESSION_REVALIDATE_SECONDS).\n`
}

/** Records a change that has already happened, so a failure says so and undoes nothing. */
type AuditChange = (kind: string, subjectId: string, signedOut: number | null) => Promise<void>

async function setPassword(
  credentials: LocalAdminCredentials,
  sessions: AdminSessionRepository,
  audit: AuditChange,
): Promise<void> {
  const [first, second] = process.stdin.isTTY
    ? await readHiddenLines(["New admin password: ", "Repeat admin password: "])
    : await readPipedLines()

  if (first !== second) {
    fail("passwords did not match — nothing was written", 2)
  }

  try {
    await credentials.set(first)
  } catch (error) {
    if (error instanceof LocalPasswordPolicyError) {
      fail(
        `password rejected: ${error.message} ` +
          `(${LOCAL_PASSWORD_MIN_LENGTH}–${LOCAL_PASSWORD_MAX_LENGTH} characters)`,
        2,
      )
    }
    throw error
  }
  const kind = AUDIT_KINDS.adminPasswordSet
  const revoked = await signOutLocal(sessions, "the password was set", audit, kind)

  process.stdout.write(
    "local admin password set — the argon2id hash is in Postgres; the password itself is nowhere.\n" +
      signedOutLine(revoked) +
      "  The login page now offers password sign-in, alongside SSO if OIDC is configured.\n" +
      "  Close the door again with: bin/admin delete-password\n" +
      "  Boot refuses while this credential exists and PUBLIC_URL is not loopback, unless\n" +
      "  ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC=true — see docs/idea/13-admin-oidc.md.\n",
  )
}

async function deletePassword(
  credentials: LocalAdminCredentials,
  sessions: AdminSessionRepository,
  audit: AuditChange,
): Promise<void> {
  const removed = await credentials.remove()
  // Even with no row: a password session that outlived its row is exactly what this cleans up.
  const revoked = await signOutLocal(
    sessions,
    removed ? "the password was removed" : "no password was set",
    audit,
    removed ? AUDIT_KINDS.adminPasswordRemoved : null,
  )
  if (!removed) {
    if (revoked > 0) await audit(AUDIT_KINDS.adminSessionsRevoked, LOCAL_ADMIN_USERNAME, revoked)
    process.stdout.write(
      `no local admin password was set — nothing to remove.\n${signedOutLine(revoked)}`,
    )
    return
  }
  process.stdout.write(
    "local admin password removed — password sign-in is off.\n" +
      signedOutLine(revoked) +
      "  If no ADMIN_OIDC_* variables are set either, boot now refuses until one\n" +
      "  sign-in method is configured — see docs/idea/13-admin-oidc.md.\n",
  )
}

/** `revoke-sessions`' argument: nothing, or `--user <email>`. Usernames are stored lowercased. */
function revokeTarget(args: readonly string[]): string | null {
  if (args.length === 0) return null
  const [flag, email] = args
  if (args.length !== 2 || flag !== "--user" || email === undefined || email.trim() === "") {
    fail(USAGE, 2)
  }
  return email.trim().toLowerCase()
}

const verb = process.argv[2]
if (verb !== "set-password" && verb !== "delete-password" && verb !== "revoke-sessions") {
  process.stderr.write(`${USAGE}\n`)
  process.exit(2)
}
const target = verb === "revoke-sessions" ? revokeTarget(process.argv.slice(3)) : null

// Migrations first, exactly like boot: the table the verb writes to is one of
// them, and both are idempotent, so a fresh database and a pending one converge.
const url = databaseUrl()
await runMigrations({ url, connectTimeoutSeconds: 10 })
const handle = createDatabase({ url, maxConnections: 1 })

try {
  const credentials = createLocalAdminCredentials({
    repository: createAdminCredentialRepository(handle.db),
  })
  const sessions = createAdminSessionRepository(handle.db)
  const recorder = createAuditRecorder(
    createAuditRepository(handle.db),
    createLogger({ level: "error", write: (line) => void process.stderr.write(`${line}\n`) }),
  )
  const audit: AuditChange = (kind, subjectId, signedOut) =>
    runWithAuditContext(systemAuditContext(`bin/admin ${verb}`), () =>
      recorder.record({
        kind,
        subjectType: AUDIT_SUBJECTS.admin,
        subjectId,
        detail: { signedOut },
      }),
    ).catch((error: unknown) =>
      fail(`the change was made, but its audit row was not written (${describeRedacted(error)}).`),
    )
  if (verb === "set-password") await setPassword(credentials, sessions, audit)
  else if (verb === "delete-password") await deletePassword(credentials, sessions, audit)
  else {
    const revoked = await revokeSessions(sessions, target)
    if (revoked > 0)
      await audit(AUDIT_KINDS.adminSessionsRevoked, target ?? AUDIT_SUBJECTS.admin, revoked)
    process.stdout.write(
      `${target === null ? "every admin session" : `admin sessions for ${target}`} revoked.\n${signedOutLine(revoked)}`,
    )
  }
} catch (error) {
  // An uncaught error is printed whole, and a failed credential write names the new hash.
  dropQueryParams(error)
  throw error
} finally {
  await handle.close()
}
