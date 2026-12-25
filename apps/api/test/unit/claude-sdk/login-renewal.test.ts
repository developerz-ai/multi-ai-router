import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCredentialFreshness } from "../../../src/providers/claude-sdk/credential-freshness"
import { renewalsInProgress } from "../../../src/providers/claude-sdk/login/renewal"
import { proveLoginSavable } from "../../../src/providers/claude-sdk/login/savable"
import { CredentialRefreshLeaseUnavailable } from "../../../src/providers/claude-sdk/ownership-errors"
import { guardedAccount } from "../../support/guarded-account"

/**
 * The provider takes a refresh token once. A CLI ended after it spent one and before it saved the
 * login it got for it leaves a login only a person can replace, whoever ended it and why.
 */

const RENEWAL_LOCK = ".oauth_refresh.lock"

/** A CLI that renews its login as the real one does: under its lock, saved before it lets go. */
async function renewing(options: { ignoresTerm?: boolean; leaseMs?: number } = {}) {
  const a = await guardedAccount(64, 50, undefined, options.leaseMs)
  const file = (name: string) => join(a.configDir, name)
  const login = () => Bun.file(file(".credentials.json")).text()
  await writeFile(file(".credentials.json"), "spent")
  const turn = await a.start(
    `${options.ignoresTerm ? "trap '' TERM;" : ""} cd "$CLAUDE_CONFIG_DIR"; : > ${RENEWAL_LOCK}
     until [ -e answer ]; do sleep 0.01; done
     printf new > .credentials.json.tmp; mv .credentials.json.tmp .credentials.json
     rm ${RENEWAL_LOCK}; sleep 30`,
  )
  while (!existsSync(file(RENEWAL_LOCK))) await Bun.sleep(5)
  let ended = false
  void turn.exited.finally(() => {
    ended = true
  })
  return {
    ...a,
    turn,
    file,
    login,
    ended: () => ended,
    /** The provider answers; the CLI saves the login and goes on with its turn. */
    answer: () => writeFile(file("answer"), ""),
  }
}

describe.skipIf(process.platform !== "linux")("ending a CLI that is renewing its login", () => {
  const endings: [string, (cli: Awaited<ReturnType<typeof renewing>>) => void][] = [
    ["a cancel, as every timeout and hang-up is", (cli) => cli.turn.cancel()],
    ["the SDK's forced kill", (cli) => cli.turn.child.kill("SIGKILL")],
    ["closing admission, as a shutdown does", (cli) => cli.owners.closeAdmission()],
    [
      "a cancel and then a kill",
      (cli) => {
        cli.turn.cancel()
        cli.turn.child.kill("SIGKILL")
      },
    ],
  ]
  for (const [name, end] of endings) {
    for (const ignoresTerm of [false, true]) {
      test(`${name} waits until it is saved${ignoresTerm ? ", TERM ignored" : ""}`, async () => {
        const cli = await renewing({ ignoresTerm })
        try {
          end(cli)
          await Bun.sleep(300) // Six times the grace that ends any other CLI.
          expect(cli.ended()).toBe(false)
          expect(await cli.login()).toBe("spent")
          await cli.answer()
          await cli.turn.exited
          expect(await cli.login()).toBe("new")
          expect(await cli.markers()).toEqual([])
        } finally {
          await cli.close()
        }
      })
    }
  }

  test("one that begins to renew when it is already told to end is not killed at the grace", async () => {
    const a = await guardedAccount(64, 400)
    const file = (name: string) => join(a.configDir, name)
    try {
      const turn = await a.start(
        `trap ': > ${file("told")}' TERM; : > ${file("up")}
         until [ -e ${file("told")} ]; do sleep 0.01; done
         : > ${file(RENEWAL_LOCK)}; sleep 1; : > ${file("saved")}; rm ${file(RENEWAL_LOCK)}`,
      )
      while (!existsSync(file("up"))) await Bun.sleep(5)
      turn.cancel()
      await turn.exited
      expect(existsSync(file("saved"))).toBe(true)
    } finally {
      await a.close()
    }
  })

  test("a lease that goes on is renewed while the guardian waits", async () => {
    // Shorter than the wait below: without a renewal the guardian kills at the end of it.
    const cli = await renewing({ leaseMs: 400 })
    try {
      cli.turn.cancel()
      await Bun.sleep(800)
      expect(cli.ended()).toBe(false)
      await cli.answer()
      await cli.turn.exited
      expect(await cli.login()).toBe("new")
    } finally {
      await cli.close()
    }
  })

  test("the end of the lease does not wait: the login may be another process's by then", async () => {
    const cli = await renewing({ leaseMs: 1_000 })
    try {
      cli.loseLease()
      await cli.turn.exited
      expect(await cli.login()).toBe("spent")
    } finally {
      await cli.close()
    }
  })

  test("a lock left behind by a CLI that is gone holds nobody up", async () => {
    const cli = await renewing()
    try {
      const longAgo = new Date(Date.now() - 60_000)
      await utimes(cli.file(RENEWAL_LOCK), longAgo, longAgo)
      const started = performance.now()
      cli.turn.cancel()
      await cli.turn.exited
      expect(performance.now() - started).toBeLessThan(2_000)
    } finally {
      await cli.close()
    }
  })

  // The guardian knows a renewal by the CLI's own lock. A CLI that names it otherwise is ended
  // mid-renewal again, and nothing else here would notice.
  test("the bundled CLI still takes that lock", async () => {
    const sdk = createRequire(
      createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"),
    )
    const cli = sdk.resolve(`@anthropic-ai/claude-agent-sdk-linux-${process.arch}/claude`)
    const found = Bun.spawn(["grep", "-qaF", RENEWAL_LOCK, cli])
    expect(await found.exited).toBe(0)
  })
})

describe("a login that could not be saved is not renewed", () => {
  const HOUR = 3_600_000
  /** One account whose access token has `leftMs` left, on a volume that takes a new file or not. */
  function gate(leftMs: number, room: () => Promise<void>) {
    let held = 0
    const errors: string[] = []
    const freshness = createCredentialFreshness({
      reader: {
        read: async () => ({
          hasTokens: true,
          accessTokenExpiresAt: new Date(leftMs),
          refreshTokenExpiresAt: null,
          subscriptionType: null,
          rateLimitTier: null,
        }),
      },
      configDirs: { pathFor: (id) => `/offline/${id}` },
      now: () => new Date(0),
      skewMs: 300_000,
      coldMarginMs: 300_000,
      maxWaitMs: 1_000,
      pollMs: 10,
      refreshLock: {
        tryAcquire: async () => {
          held += 1
          const release = async () => {
            held -= 1
          }
          return { acquired: true, lease: { held: true, release } }
        },
      },
      proveSavable: room,
      logger: {
        info() {},
        warn() {},
        error: (message: string) => errors.push(message),
      } as never,
    })
    const enter = () => freshness.ensureFresh("account", new AbortController().signal)
    return { enter, errors, held: () => held }
  }
  const full = () => Promise.reject(new Error("ENOSPC: no space left on device"))

  test("no CLI is let into the window, the window is free again, and the log says why", async () => {
    const cold = gate(0, full)
    const refused = await cold.enter().catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(CredentialRefreshLeaseUnavailable)
    expect(cold.errors).toEqual(["claude login not renewed: a new one could not be saved"])
    expect(cold.held()).toBe(0)
  })

  test("with room it is let in, and a login that needs no renewal asks for none", async () => {
    let asked = 0
    const room = async () => {
      asked += 1
    }
    ;(await gate(0, room).enter()).release()
    expect(asked).toBe(1)
    await gate(8 * HOUR, full).enter()
  })

  test("the proof is a file really written, and it leaves nothing behind", async () => {
    const directory = await mkdtemp(join(tmpdir(), "login-room-"))
    try {
      await proveLoginSavable(directory)
      expect(await readdir(directory)).toEqual([])
      await chmod(directory, 0o500)
      if (process.getuid?.() !== 0) await expect(proveLoginSavable(directory)).rejects.toThrow()
    } finally {
      await chmod(directory, 0o700)
      await rm(directory, { recursive: true })
    }
  })
})

describe("what an exit still waits for", () => {
  test("a renewal in any account until it is saved, never a lock its CLI left behind", async () => {
    const [quiet, busy] = await Promise.all([
      mkdtemp(join(tmpdir(), "renewal-")),
      mkdtemp(join(tmpdir(), "renewal-")),
    ])
    const lock = join(busy, RENEWAL_LOCK)
    try {
      expect(renewalsInProgress([quiet, busy])).toBeUndefined()
      await writeFile(lock, "")
      let saved = false
      const waiting = renewalsInProgress([quiet, busy])?.then(() => {
        saved = true
      })
      expect(waiting).toBeDefined()
      await Bun.sleep(150)
      expect(saved).toBe(false)
      await rm(lock)
      await waiting
      const longAgo = new Date(Date.now() - 36_000)
      await writeFile(lock, "")
      await utimes(lock, longAgo, longAgo)
      expect(renewalsInProgress([quiet, busy])).toBeUndefined()
    } finally {
      await Promise.all([quiet, busy].map((one) => rm(one, { recursive: true, force: true })))
    }
  })
})
