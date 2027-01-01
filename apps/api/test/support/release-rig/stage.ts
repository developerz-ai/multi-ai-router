import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createAccountRepository,
  createAdminCredentialRepository,
  type DatabaseHandle,
} from "@multi-ai-router/db"
import { hashLocalPassword } from "../../../src/services/admin-auth"
import { createCredentialCipherFromEnv } from "../../../src/services/crypto/fromEnv"
import { startRouter } from "./processes"
import { FIRST_CLAUDE_LOGIN, FIRST_LOGIN, startProvider } from "./provider"

const ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64")
const API_TOKEN = "r".repeat(48)

/** One deployment: a provider, three accounts, one Claude volume, and the routers started over it. */
export async function releaseStage(
  fixture: { get(): DatabaseHandle; url(): string },
  options: { readonly storageIdentity?: string } = {},
) {
  const provider = startProvider()
  const root = await mkdtemp(join(tmpdir(), "release-rig-"))
  const { db } = fixture.get()
  await createAdminCredentialRepository(db).upsertHash({
    passwordHash: await hashLocalPassword("correct horse battery staple"),
    now: new Date(),
  })
  const accounts = createAccountRepository(db)
  const cipher = createCredentialCipherFromEnv({ encryptionKey: ENCRYPTION_KEY })
  const compatible = await accounts.create({
    label: "compatible",
    provider: "openai-compatible",
    authMaterial: cipher.encrypt("rig-key"),
    baseUrl: `${provider.url}/compat/v1`,
    supportedModels: ["rig-chat"],
  })
  await accounts.create({
    label: "chatgpt",
    provider: "openai-oauth",
    authMaterial: cipher.encrypt(
      JSON.stringify({
        accessToken: FIRST_LOGIN.access,
        refreshToken: FIRST_LOGIN.refresh,
        providerAccountId: "rig-account",
      }),
    ),
    tokenExpiresAt: new Date(Date.now() + 4_000),
    supportedModels: ["gpt-rig"],
  })
  const claude = crypto.randomUUID()
  const configDir = join(root, claude)
  await mkdir(configDir, { mode: 0o700 })
  if (options.storageIdentity !== undefined) {
    await writeFile(join(configDir, ".storage-identity"), options.storageIdentity, { mode: 0o600 })
  }
  const credentials = join(configDir, ".credentials.json")
  /** The Claude login on the volume, good for `leftMs`. */
  const claudeLogin = async (leftMs: number) => {
    const saved = await Bun.file(credentials)
      .json()
      .catch(() => null)
    const claudeAiOauth = {
      ...(saved?.claudeAiOauth ?? FIRST_CLAUDE_LOGIN),
      expiresAt: Date.now() + leftMs,
    }
    await writeFile(`${credentials}.new`, JSON.stringify({ claudeAiOauth }), { mode: 0o600 })
    await rename(`${credentials}.new`, credentials)
  }
  await claudeLogin(6 * 3_600_000)
  await writeFile(
    join(configDir, ".claude.json"),
    JSON.stringify({
      userID: "a".repeat(64),
      oauthAccount: { accountUuid: "11111111-1111-4111-8111-111111111111" },
    }),
  )
  await accounts.create({
    id: claude,
    label: "claude",
    provider: "anthropic-oauth",
    configDir,
    supportedModels: ["claude-opus-5-5"],
  })

  // Beside the volume, padded: the router refuses a CLI small enough to be an install stub.
  const tools = await mkdtemp(join(tmpdir(), "release-rig-cli-"))
  const cli = join(tools, "claude")
  const command = `exec "${process.execPath}" --no-env-file "${join(import.meta.dir, "claude.ts")}" "$@"`
  await writeFile(
    cli,
    `#!/bin/sh\nexport RIG_PROVIDER_URL=${provider.url}\n${command}\n#${"-".repeat(70_000)}\n`,
    { mode: 0o755 },
  )

  return {
    provider,
    root,
    claude,
    compatible: compatible.id,
    claudeLogin,
    loginMatchesIssuer: async () => {
      const value = JSON.parse(await readFile(credentials, "utf8"))
      return value.claudeAiOauth.refreshToken === provider.claude.current()
    },
    configIntact: async () => {
      const value = JSON.parse(await readFile(join(configDir, ".claude.json"), "utf8"))
      return value.oauthAccount?.accountUuid === "11111111-1111-4111-8111-111111111111"
    },
    /** The refresh token on the volume: the login the next process would renew with. */
    savedClaudeLogin: async (): Promise<string> =>
      JSON.parse(await readFile(credentials, "utf8")).claudeAiOauth.refreshToken,
    /** The settings under which the Agent SDK serves Claude, through the rig's own CLI. */
    overSdk: { CLAUDE_FAST_ONLY: "false", CLAUDE_CLI_PATH: cli },
    router: (overrides: Record<string, string> = {}) =>
      startRouter({
        DATABASE_URL: fixture.url(),
        ENCRYPTION_KEY,
        ADMIN_API_TOKEN: API_TOKEN,
        SESSION_COOKIE_INSECURE: "true",
        CLAUDE_CONFIG_ROOT: root,
        CLAUDE_FAST_ONLY: "true",
        // Above what the streams below hold open, or the wait measured would be the gate's.
        CLAUDE_SDK_MAX_CONCURRENCY: "128",
        CLAUDE_SDK_MAX_CONCURRENCY_PER_ACCOUNT: "128",
        CLAUDE_OWNERSHIP_HELPER_PATH: join(import.meta.dir, "../../../../../native/config-owner"),
        HOST: "127.0.0.1",
        PORT: "0",
        LOG_LEVEL: "info",
        OAUTH_REFRESH_MIN_DELAY_SECONDS: "1",
        SHUTDOWN_DRAIN_MS: "60000",
        RIG_PROVIDER_URL: provider.url,
        ...overrides,
      }),
    createKey: async (
      base: string,
      name = "rig",
      options: {
        readonly accountId?: string
        readonly rateLimit?: { readonly requests: number; readonly windowSeconds: number }
      } = {},
    ): Promise<string> => {
      const answer = await fetch(`${base}/api/admin/keys`, {
        method: "POST",
        headers: { authorization: `Bearer ${API_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          name,
          rateLimit: options.rateLimit,
          scope: options.accountId
            ? { kind: "accounts", accountIds: [options.accountId] }
            : undefined,
        }),
      })
      if (answer.status !== 201) throw new Error(`no router key: HTTP ${answer.status}`)
      const body = JSON.stringify(await answer.json())
      const key = /"(?:value|key)":"([^"]+)"/.exec(body)?.[1]
      if (key === undefined) throw new Error("key creation response lacked a value")
      return key
    },
    async close() {
      await provider.stop()
      for (const path of [root, tools]) await rm(path, { recursive: true, force: true })
    },
  }
}
export type ReleaseStage = Awaited<ReturnType<typeof releaseStage>>
