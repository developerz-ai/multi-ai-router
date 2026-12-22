import { describe, expect, test } from "bun:test"
import { generateRouterKey } from "@multi-ai-router/core"
import { createLogger } from "../../src/logging/logger"
import { REDACTED, redact, redactValue } from "../../src/logging/redact"

describe("redact", () => {
  test("scrubs credential-bearing field names whatever the value is", () => {
    const safe = redact({
      authorization: "Bearer sk-live-abcdef",
      "x-api-key": "mar_live_abc",
      cookie: "session=1",
      admin_password: "hunter2",
      refresh_token: "rt_123",
      code_verifier: "v_123",
      requestId: "req-1",
    })

    expect(safe).toEqual({
      authorization: REDACTED,
      "x-api-key": REDACTED,
      cookie: REDACTED,
      admin_password: REDACTED,
      refresh_token: REDACTED,
      code_verifier: REDACTED,
      requestId: "req-1",
    })
  })

  test("scrubs a router key that turns up under an innocent field name", () => {
    const key = generateRouterKey()
    const safe = redact({ note: `client sent ${key} twice` })

    expect(safe.note).toBe(`client sent ${REDACTED} twice`)
    expect(JSON.stringify(safe)).not.toContain(key)
  })

  test("scrubs nested objects and arrays", () => {
    const safe = redact({ upstream: { headers: { authorization: "Bearer abc" } }, tries: [1, 2] })

    expect(safe).toEqual({ upstream: { headers: { authorization: REDACTED } }, tries: [1, 2] })
  })
})

describe("redact — the OAuth connect and refresh flows", () => {
  /**
   * `services/accounts/connect/oauth.ts` and `./refresh/` are the two places a `code`, a
   * `code_verifier`, a `state`, or a refresh token ever exist in this process — and per those
   * modules' own doc blocks, none of the four is meant to reach a log line or an error body in the
   * first place. This pins the redactor as the backstop: if a future call site ever logged one of
   * these shapes by accident, nothing here would survive.
   */

  test("a callback query — code, state, and a stray error — is fully scrubbed", () => {
    const safe = redact({
      code: "ac_live_notarealcode",
      state: "s-9f2c1c8b",
      error: "access_denied",
      accountId: "11111111-2222-3333-4444-555555555555",
    })

    expect(safe).toEqual({
      code: REDACTED,
      state: REDACTED,
      error: "access_denied",
      accountId: "11111111-2222-3333-4444-555555555555",
    })
  })

  test("the PKCE verifier is scrubbed under either spelling", () => {
    const safe = redact({
      code_verifier: "raw-verifier-value",
      codeVerifier: "raw-verifier-value",
      codeChallenge: "not-secret-derived-value",
    })

    expect(safe.code_verifier).toBe(REDACTED)
    expect(safe.codeVerifier).toBe(REDACTED)
    // The challenge is a one-way hash of the verifier, not the secret itself.
    expect(safe.codeChallenge).toBe("not-secret-derived-value")
  })

  test("a token-endpoint response body is scrubbed field by field", () => {
    const safe = redact({
      access_token: "at_live_abc123",
      refresh_token: "rt_live_def456",
      accessToken: "at_live_abc123",
      refreshToken: "rt_live_def456",
      id_token: "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.sig",
      expires_in: 3600,
    })

    expect(safe).toEqual({
      access_token: REDACTED,
      refresh_token: REDACTED,
      accessToken: REDACTED,
      refreshToken: REDACTED,
      id_token: REDACTED,
      expires_in: 3600,
    })
  })

  test("a bearer-shaped value inside an error message is scrubbed even under an innocent field name", () => {
    // `services/accounts/refresh/refresher.ts`'s `describe(error)` runs exactly this value-level
    // scrub over a caught error's `.message` before it ever reaches a log line.
    const safe = redact({
      component: "account-refresher",
      accountId: "acct-1",
      error: "token endpoint rejected the request: Authorization: Bearer at_live_abcdef123456",
    })

    expect(safe.error).toBe(`token endpoint rejected the request: Authorization: ${REDACTED}`)
  })

  test("an authorized-code exchange payload, logged whole, leaves no credential material", () => {
    const safe = redact({
      row: { id: "acct-1", provider: "openai-oauth" },
      code: "ac_live_notarealcode",
      redirectUri: "http://localhost:1455/auth/callback",
      codeVerifier: "raw-verifier-value",
      capture: "paste",
    })

    const serialized = JSON.stringify(safe)
    expect(serialized).not.toContain("ac_live_notarealcode")
    expect(serialized).not.toContain("raw-verifier-value")
    expect(safe.capture).toBe("paste")
    expect(safe.redirectUri).toBe("http://localhost:1455/auth/callback")
  })
})

describe("redact — self-identifying credential shapes", () => {
  /**
   * The field-name list only helps when the caller named the field honestly. These are the shapes
   * that must not survive a log line whatever they are called: an upstream is free to quote a key
   * back at us inside an error message, and `services/translate/shared/errors.ts` puts exactly that
   * message on a client-facing surface after running it through `redactValue`.
   */

  test("a JWT is scrubbed under an innocent field name", () => {
    // ChatGPT/Codex access tokens are JWTs — the shape, not the field name, is what catches them.
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEiLCJleHAiOjE3MDAwMDAwMDB9.c2lnbmF0dXJl"
    const safe = redact({ note: `upstream returned ${jwt} again` })

    expect(safe.note).toBe(`upstream returned ${REDACTED} again`)
  })

  test("a connection string loses its credentials and keeps its host", () => {
    const safe = redact({
      error: "connect failed: postgres://router:s3cr3t-pw@db.internal:5432/app",
    })

    expect(safe.error).toBe(`connect failed: postgres://${REDACTED}@db.internal:5432/app`)
  })

  test("a Google API key is scrubbed", () => {
    const googleKey = `AIzaSy${"0".repeat(33)}`
    const safe = redact({ detail: `rejected ${googleKey}` })

    expect(safe.detail).toBe(`rejected ${REDACTED}`)
  })

  test("GitHub tokens are scrubbed, classic and fine-grained", () => {
    const safe = redact({
      classic: `ghp_${"a".repeat(36)}`,
      fineGrained: `github_pat_${"B".repeat(30)}`,
    })

    expect(safe).toEqual({ classic: REDACTED, fineGrained: REDACTED })
  })

  test("a Kubeez key is scrubbed under an innocent field name, live and test", () => {
    const live = `sk_live_${"k".repeat(32)}`
    const test_ = `sk_test_${"t".repeat(24)}`
    const safe = redact({ note: `leased ${live} then ${test_}` })
    expect(safe.note).toBe(`leased ${REDACTED} then ${REDACTED}`)
  })

  test("an xAI key is scrubbed", () => {
    const safe = redact({ detail: `xai-${"b".repeat(40)}` })

    expect(safe.detail).toBe(REDACTED)
  })

  test("a Groq key is scrubbed", () => {
    const safe = redact({ detail: `gsk_${"c".repeat(32)}` })

    expect(safe.detail).toBe(REDACTED)
  })

  test("a key glued to an escape is scrubbed: quoted JSON and percent-encoding hide its start", () => {
    const body = "aB3dE5gH7j".repeat(4)
    const keys = [
      `sk-ant-api03-${body}`,
      `sk_live_${body}`,
      `eyJ${body}.${body}.${body}`,
      `eyJ${body.repeat(14)}.${body}.${body}`,
      `AIza${body.slice(0, 35)}`,
      `ghp_${body}`,
      `github_pat_${body}`,
      `xai-${body}`,
      `gsk_${body}`,
      `nvapi-${body}`,
      `tgp_v1_${body}`,
      `csk-${body}`,
      `oc_sk_${body}`,
      `Bearer ${body}`,
    ]
    for (const key of keys) {
      const quoted = JSON.stringify({ error: `bad key:\n${key}` })
      expect(redactValue(quoted)).toBe(`{"error":"bad key:\\n${REDACTED}"}`)
      expect(redactValue(`\\u0022${key}`)).toBe(`\\u0022${REDACTED}`)
      expect(redactValue(`https://api.test/v1/%22${key}`)).toBe(
        `https://api.test/v1/%22${REDACTED}`,
      )
    }
  })

  test("NVIDIA and Together keys are scrubbed in free text", () => {
    const body = "aB3_-".repeat(13).slice(0, 64)
    for (const key of [`nvapi-${body}`, `tgp_v1_${body}`, `tgo_v1_${body}`]) {
      expect(redact({ detail: `invalid key ${key}.` }).detail).toBe(`invalid key ${REDACTED}.`)
    }
  })

  test("a Cerebras key is scrubbed, and a DeepSeek one by the shared sk- shape", () => {
    const safe = redact({
      cerebras: `csk-${"d".repeat(40)}`,
      deepseek: `sk-${"e".repeat(32)}`,
    })

    expect(safe).toEqual({ cerebras: REDACTED, deepseek: REDACTED })
  })

  test("a credential in a query string is scrubbed, and the endpoint survives", () => {
    const safe = redact({
      keyed: `https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSy${"0".repeat(33)}&alt=sse`,
      hyphenated: "https://example.test/v1/chat?api-key=abcdef123456",
      underscored: "https://example.test/v1/chat?api_key=abcdef123456",
    })

    expect(safe.keyed).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${REDACTED}&alt=sse`,
    )
    expect(safe.hyphenated).toBe(`https://example.test/v1/chat?api-key=${REDACTED}`)
    expect(safe.underscored).toBe(`https://example.test/v1/chat?api_key=${REDACTED}`)
  })

  test("a whole OAuth callback URL logged as one string keeps nothing redeemable", () => {
    // The field-name list cannot help here: the `code` and the `state` are inside a value called
    // `url`. They are one-shot, but a log line outlives the ten-minute window that binds them.
    const safe = redact({
      url: "https://router.test/admin/accounts/oauth/callback?code=ac_live_x1&state=s-9f2c&error=access_denied",
    })

    expect(safe.url).toBe(
      `https://router.test/admin/accounts/oauth/callback?code=${REDACTED}&state=${REDACTED}&error=access_denied`,
    )
  })

  test("a refresh token in a query string is scrubbed despite the prefix", () => {
    const safe = redact({ url: "https://example.test/oauth/token?refresh_token=rt_live_abc&x=1" })

    expect(safe.url).toBe(`https://example.test/oauth/token?refresh_token=${REDACTED}&x=1`)
  })

  test("vendor credential headers are scrubbed by name", () => {
    const safe = redact({
      "x-goog-api-key": "not-a-real-key",
      "x-goog-user-project": "some-gcp-project",
      // `anthropic-auth-token`, `access_token`, `refresh_token`, and `id_token` all carry the
      // `token` marker — this pins that the marker really is what covers them.
      "anthropic-auth-token": "not-a-real-token",
      "x-request-id": "req-1",
    })

    expect(safe).toEqual({
      "x-goog-api-key": REDACTED,
      "x-goog-user-project": REDACTED,
      "anthropic-auth-token": REDACTED,
      "x-request-id": "req-1",
    })
  })

  test("a Basic credential is scrubbed, not just a Bearer one", () => {
    const safe = redact({ detail: "upstream sent Authorization: Basic YWRtaW46aHVudGVyMg==" })

    expect(safe.detail).toBe(`upstream sent Authorization: ${REDACTED}`)
  })

  test("a URL with no credentials in it is left alone", () => {
    const safe = redact({
      base: "https://api.example.test:8443/v1/messages",
      query: "https://api.example.test/v1/models?limit=20&after=acct-1",
    })

    expect(safe).toEqual({
      base: "https://api.example.test:8443/v1/messages",
      query: "https://api.example.test/v1/models?limit=20&after=acct-1",
    })
  })

  test("a failed-attempt record nested three deep is still scrubbed, name and shape", () => {
    const safe = redact({
      attempt: {
        upstream: {
          headers: { "x-goog-api-key": "not-a-real-key", "x-request-id": "up-1" },
          url: `https://example.test/v1?api-key=AIzaSy${"0".repeat(33)}`,
          note: `retried with ghp_${"a".repeat(36)}`,
        },
      },
    })

    expect(safe).toEqual({
      attempt: {
        upstream: {
          headers: { "x-goog-api-key": REDACTED, "x-request-id": "up-1" },
          url: `https://example.test/v1?api-key=${REDACTED}`,
          note: `retried with ${REDACTED}`,
        },
      },
    })
  })
})

describe("redact — a credential in a query string", () => {
  /**
   * The rule, stated once: the query-string rule runs BEFORE the URL-userinfo rule, and the
   * userinfo rule does not cross `?` at all — so a query value is read as a query value and never
   * as a URL password. With the userinfo rule crossing `?` it read `?user=app&password=p@ssw0rd`
   * as the password of `db.internal:5432` — and the secret after the `@` reached the log line in
   * the clear.
   *
   * Each case asserts the tail marker is GONE, not that a marker appears somewhere: the old
   * output was `postgresql://[REDACTED]@ssw0rd`, which is redacted and still carrying the secret.
   */
  const cases = [
    {
      name: "original no-port colon password",
      input: "postgres://db?password=Ab:cd@ef",
      tail: "ef",
      expected: `postgres://db?password=${REDACTED}`,
    },
    {
      name: "original boot-only no-port password",
      input: "postgres://db?password=x@y",
      tail: "y",
      expected: `postgres://db?password=${REDACTED}`,
    },
    {
      name: "numeric ambiguous userinfo",
      input: "postgres://user:1234?key=1@host",
      tail: "1234",
      expected: `postgres://${REDACTED}`,
    },
    {
      name: "non-credential ambiguous userinfo tail",
      input: "postgres://user:pw?TAIL@host",
      tail: "TAIL",
      expected: `postgres://${REDACTED}`,
    },
    {
      name: "a DSN with a port and a query string",
      input: "postgresql://db.internal:5432?user=app&password=p@ssw0rd",
      tail: "ssw0rd",
      expected: `postgresql://${REDACTED}`,
    },
    {
      name: "a Redis URL with a query string",
      input: "redis://cache:6379?password=hunter@2secret",
      tail: "2secret",
      expected: `redis://${REDACTED}`,
    },
    {
      name: "an error text quoting a callback URL",
      input: "connect https://h:8443?token=tok@en_SECRET_TAIL failed",
      tail: "en_SECRET_TAIL",
      expected: `connect https://${REDACTED} failed`,
    },
    {
      // The ambiguous userinfo's tail is a URL of its own, with a password of its own. The guard
      // used to swallow that URL whole — scheme and `://` included — and the userinfo rule then
      // had no anchor to end on, so the nested password reached the log line in the clear.
      name: "an ambiguous userinfo whose tail is a URL of its own",
      input: 'postgres://u:p?x=@postgres://v:a"SECRET_TAIL@db',
      tail: "SECRET_TAIL",
      expected: `postgres://${REDACTED}postgres://${REDACTED}@db`,
    },
  ] as const

  for (const { name, input, tail, expected } of cases) {
    test(`${name} keeps no tail after the @`, () => {
      const safe = redactValue(input)

      expect(safe).not.toContain(tail)
      expect(safe).toBe(expected)
    })
  }

  test("a userinfo password in front of a credential-named query value is gone", () => {
    // The ambiguous shape is scrubbed before the query rule can erase its @ evidence.
    const safe = redactValue("postgres://user:pw?key=1@host")

    expect(safe).not.toContain("pw")
    expect(safe).toBe(`postgres://${REDACTED}`)
  })
})

describe("redact — Discord incoming webhook URLs", () => {
  /**
   * The webhook URL is the credential: anyone holding `/webhooks/<id>/<token>` can post to the
   * channel, and a delivery failure (a fetch error message, a response snippet, `last_error`, a
   * Sentry extra) is exactly where a URL likes to appear. Both official hosts, the ptb/canary
   * deployments, any `/api/v<N>/` prefix and the documented query suffixes must all redact whole.
   * A stub URL and token — never a real one anywhere in a fixture.
   */
  const TOKEN = "T0k3n-S3gm3nt_xY9"
  const ID = "1234567890"
  const forms = [
    `https://discord.com/api/webhooks/${ID}/${TOKEN}`,
    `https://discord.com/api/v9/webhooks/${ID}/${TOKEN}`,
    `https://discord.com/api/v10/webhooks/${ID}/${TOKEN}`,
    `https://discordapp.com/api/webhooks/${ID}/${TOKEN}`,
    `https://ptb.discord.com/api/webhooks/${ID}/${TOKEN}`,
    `https://canary.discord.com/api/webhooks/${ID}/${TOKEN}`,
    `https://ptb.discordapp.com/api/webhooks/${ID}/${TOKEN}`,
    `https://canary.discordapp.com/api/webhooks/${ID}/${TOKEN}`,
    `http://discord.com/api/webhooks/${ID}/${TOKEN}`,
    `https://discord.com/api/webhooks/${ID}/${TOKEN}?wait=true`,
    `https://discord.com/api/webhooks/${ID}/${TOKEN}?thread_id=9876543210`,
    `https://discord.com/api/webhooks/${ID}/${TOKEN}?wait=true&thread_id=9876543210`,
  ]

  for (const url of forms) {
    test(`redacts ${url}`, () => {
      const safe = redactValue(`delivery to ${url} failed: connection reset`)
      expect(safe).not.toContain(TOKEN)
      expect(safe).not.toContain(ID)
      expect(safe).not.toContain("webhooks")
      expect(safe).toContain(REDACTED)
      expect(safe).toContain("delivery to ")
    })
  }

  test("a webhook URL nested in a record is gone from every string field", () => {
    const safe = redact({
      task: "usage_weekly_report",
      error: { message: `POST ${forms[0]}?wait=true rejected`, url: forms[3] },
    })
    const flat = JSON.stringify(safe)
    expect(flat).not.toContain(TOKEN)
    expect(flat).not.toContain(ID)
  })

  test("an unrelated discord.com URL is not a credential and stays readable", () => {
    const line = "docs at https://discord.com/channels/1/2 say otherwise"
    expect(redactValue(line)).toBe(line)
  })
})

describe("redact — the spellings of one field name", () => {
  /**
   * A field name is matched with `-` and `_` stripped, so a call site cannot open a hole by
   * choosing the separator the list happens not to carry. `Env.databaseUrl` and
   * `Env.encryptionKey` are camelCase, and one `log.info("boot", { env })` is all it takes.
   */

  test("an API key is scrubbed hyphenated, underscored, and camelCased", () => {
    const safe = redact({
      "api-key": "not-a-real-key",
      api_key: "not-a-real-key",
      apiKey: "not-a-real-key",
      "x-api-key": "not-a-real-key",
    })

    expect(safe).toEqual({
      "api-key": REDACTED,
      api_key: REDACTED,
      apiKey: REDACTED,
      "x-api-key": REDACTED,
    })
  })

  test("the encryption key is scrubbed under either spelling", () => {
    const safe = redact({ encryption_key: "base64-master", encryptionKey: "base64-master" })

    expect(safe).toEqual({ encryption_key: REDACTED, encryptionKey: REDACTED })
  })

  test("the whole validated env, logged as one object, leaves nothing redeemable", () => {
    const safe = redact({
      env: {
        encryptionKey: "bWFzdGVyLWtleQ==",
        databaseUrl: "postgres://router:s3cr3t-pw@db.internal:5432/router",
        adminUsername: "ops",
        adminCredential: "hunter2",
        port: 8080,
      },
    })

    const serialized = JSON.stringify(safe)
    expect(serialized).not.toContain("bWFzdGVyLWtleQ==")
    expect(serialized).not.toContain("s3cr3t-pw")
    expect(serialized).not.toContain("hunter2")
    expect(safe.env).toEqual({
      encryptionKey: REDACTED,
      databaseUrl: `postgres://${REDACTED}@db.internal:5432/router`,
      adminUsername: "ops",
      adminCredential: REDACTED,
      port: 8080,
    })
  })

  test("a key's id and name survive — they are how an operator reads the line", () => {
    // `middleware/routerKeyAuth.ts` binds both onto every request logger. A bare `key` marker
    // would scrub them and take the only handle on *which* key a line belongs to with it.
    const safe = redact({ keyId: "key-1", keyName: "laptop", publicKey: "not-a-secret" })

    expect(safe).toEqual({ keyId: "key-1", keyName: "laptop", publicKey: "not-a-secret" })
  })
})

describe("redact — values that hide their payload from Object.entries", () => {
  test("an Error keeps its name and message, scrubbed", () => {
    const safe = redact({ cause: new TypeError("upstream rejected Bearer at_live_abcdef123456") })

    expect(safe.cause).toBe(`TypeError: upstream rejected ${REDACTED}`)
  })

  test("a credential-bearing cause survives the chain-join scrubbed — never verbatim", () => {
    // The failure case this flattening exists for: the wrapper's message is all statement, and
    // the complaint one `cause` down quotes DATABASE_URL back. Both halves must hold at once —
    // the cause reaches the line, the credential does not.
    const safe = redact({
      error: new Error("Failed query: select 1", {
        cause: new Error("connect failed: postgres://router:s3cret-pw@db.internal:5432/router"),
      }),
    })

    const line = String(safe.error)
    expect(line).toStartWith("connect failed:")
    expect(line).toContain("Failed query")
    expect(line).toContain("db.internal")
    expect(line).not.toContain("s3cret-pw")
  })

  test("an Error field is no longer wrapper-only: the cause chain reaches the line, bounded", () => {
    const safe = redact({
      error: new Error(`Failed query: insert ${"$1, ".repeat(500)}`, {
        cause: new Error("bind refused"),
      }),
    })

    const line = String(safe.error)
    // Innermost first: truncation eats the wrapper's statement text, never the root complaint.
    expect(line).toStartWith("bind refused ← Failed query:")
    expect(line.length).toBeLessThanOrEqual(500)
    expect(line).toEndWith("…")
  })

  test("a Map is scrubbed by key name and by value, not flattened to an empty object", () => {
    const safe = redact({
      headers: new Map([
        ["authorization", "Bearer at_live_abcdef123456"],
        ["x-request-id", "up-1"],
        ["x-note", `retried with ghp_${"a".repeat(36)}`],
      ]),
    })

    expect(safe.headers).toEqual({
      authorization: REDACTED,
      "x-request-id": "up-1",
      "x-note": `retried with ${REDACTED}`,
    })
  })

  test("a Set keeps its members, scrubbed", () => {
    const safe = redact({ seen: new Set([`sk-${"e".repeat(32)}`, "acct-1"]) })

    expect(safe.seen).toEqual([REDACTED, "acct-1"])
  })

  test("a value nested past the depth ceiling still fails closed", () => {
    // The walk stops at four levels rather than trusting a shape it has not seen. Unwrapping
    // errors and maps must not become a way around that.
    const safe = redact({ a: { b: { c: { d: { authorization: "Bearer at_live_abcdef" } } } } })

    expect(safe).toEqual({ a: { b: { c: { d: REDACTED } } } })
  })
})

describe("redact — a provider key-management URL (10.3)", () => {
  // The production line: OpenRouter quotes the key's hash in its key-limit refusal, and
  // `account test failed` logged it verbatim. The hash names the credential (non-negotiable 3).
  const hash = "3f4d48ef".repeat(8)
  const message = `Key limit exceeded (total limit). Manage it using https://openrouter.ai/workspaces/default/keys/${hash}`

  test("the key hash is scrubbed and the provider and workspace stay", () => {
    expect(redactValue(message)).toBe(
      `Key limit exceeded (total limit). Manage it using https://openrouter.ai/workspaces/default/keys/${REDACTED}`,
    )
  })

  test("under any field name, at any depth", () => {
    const line = JSON.stringify(redact({ detail: message, nested: { reason: message } }))
    expect(line).not.toMatch(/[0-9a-f]{64}/i)
  })

  test("a repeated value is scrubbed every time, however often a clean one came first", () => {
    for (let i = 0; i < 3; i++) {
      expect(redactValue("POST")).toBe("POST")
      expect(redactValue(message)).not.toContain(hash)
    }
  })

  test("a short numeric key id is not a hash and stays", () => {
    expect(redactValue("GET /api/keys/42")).toBe("GET /api/keys/42")
  })
})

describe("createLogger", () => {
  test("emits one redacted JSON line per event, with the bound fields", () => {
    const lines: string[] = []
    const log = createLogger({ level: "info", write: (line) => lines.push(line) })

    log.child({ requestId: "req-1" }).warn("upstream failed", { authorization: "Bearer abc" })

    expect(lines).toHaveLength(1)
    const entry: unknown = JSON.parse(lines[0] ?? "{}")
    expect(entry).toMatchObject({
      level: "warn",
      msg: "upstream failed",
      requestId: "req-1",
      authorization: REDACTED,
    })
  })

  test("scrubs the message too, not just the fields beside it", () => {
    // No call site interpolates a message today, which is exactly why this is easy to lose: the
    // guarantee `docs/idea/08-observability.md` makes covers the whole line, and `msg` is half of
    // it.
    const lines: string[] = []
    const log = createLogger({ level: "info", write: (line) => lines.push(line) })

    log.info("upstream rejected Bearer at_live_abcdef123456", { accountId: "acct-1" })

    const entry: unknown = JSON.parse(lines[0] ?? "{}")
    expect(entry).toMatchObject({
      msg: `upstream rejected ${REDACTED}`,
      accountId: "acct-1",
    })
    expect(lines[0]).not.toContain("at_live_abcdef123456")
  })

  test("a child's bound fields are scrubbed once, and its lines match an unbound logger's", () => {
    const viaChild: string[] = []
    const direct: string[] = []
    const now = () => new Date(0)
    const bound = { requestId: "req-1", token: "at-live", note: "Bearer at_live_abcdef123456" }
    createLogger({ level: "info", now, write: (line) => viaChild.push(line) })
      .child(bound)
      .child({ component: "transport" })
      .info("done", { authorization: "Bearer abc", status: 200 })
    createLogger({ level: "info", now, write: (line) => direct.push(line) }).info("done", {
      ...bound,
      component: "transport",
      authorization: "Bearer abc",
      status: 200,
    })

    expect(viaChild).toEqual(direct)
    expect(viaChild[0]).not.toContain("at_live_abcdef123456")
    expect(viaChild[0]).not.toContain("at-live")
  })

  test("a per-line field overrides a bound one of the same name", () => {
    const lines: string[] = []
    createLogger({ level: "info", write: (line) => lines.push(line) })
      .child({ component: "transport" })
      .info("x", { component: "dataplane" })

    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ component: "dataplane" })
  })

  test("drops everything below the configured level", () => {
    const lines: string[] = []
    const log = createLogger({ level: "warn", write: (line) => lines.push(line) })

    log.debug("noisy")
    log.info("routine")
    log.error("real")

    expect(lines).toHaveLength(1)
  })
})

describe("redactValue cost", () => {
  test("a long run of scheme-like characters is scanned in linear time (#188)", () => {
    // Unbounded, the URL-userinfo scheme quantifier made this quadratic: 16 KB took seconds, and an
    // upstream message reaching the logger can be 64 KB. The bound is loose, the regression is not.
    for (const message of [
      "a-".repeat(32 * 1024),
      "eyJaaaaa-".repeat(8 * 1024),
      "eyJ-".repeat(16 * 1024),
      "a://b:".repeat(10 * 1024),
      "://u:p/".repeat(10 * 1024),
      `://u:${"p/".repeat(32 * 1024)}`,
      "://".repeat(64 * 1024),
      "://:".repeat(48 * 1024),
    ]) {
      const started = performance.now()
      redactValue(message)
      expect(performance.now() - started).toBeLessThan(500)
    }
  })

  test("a userinfo URL behind any scheme, however long, is scrubbed", () => {
    expect(redactValue(`${"a".repeat(40)}://router:s3cr3t-pw@db.internal`)).toBe(
      `${"a".repeat(40)}://${REDACTED}@db.internal`,
    )
    expect(redactValue("see https://example.com/a:b@c")).toBe("see https://example.com/a:b@c")
  })

  test("a JWT whose header is over 512 characters is still scrubbed whole", () => {
    const segment = (bytes: number) => Buffer.from("k".repeat(bytes)).toString("base64url")
    const jwt = `eyJ${segment(420)}.${segment(200)}.${segment(256)}`
    expect(jwt.indexOf(".")).toBeGreaterThan(512)
    expect(redactValue(`proof ${jwt} end`)).toBe(`proof ${REDACTED} end`)
  })

  test("a userinfo URL with an empty username is scrubbed", () => {
    expect(redactValue("redis://:onlypassword@cache:6379")).toBe(`redis://${REDACTED}@cache:6379`)
  })

  test("a userinfo password with an unencoded `/` is scrubbed whole (#206)", () => {
    expect(redactValue("connect failed: postgres://u:p/ss@h:5432/app")).toBe(
      `connect failed: postgres://${REDACTED}@h:5432/app`,
    )
    expect(redactValue("redis://:a/b/c@cache")).toBe(`redis://${REDACTED}@cache`)
  })

  test("the slash branch stops at a quote, and a port-plus-`@` URL pays its documented price", () => {
    const json = '{"url":"https://h:8080/a","owner":"x@y"}'
    expect(redactValue(json)).toBe(json)
    expect(redactValue("https://host:8080/a@b")).toBe(`https://${REDACTED}@b`)
  })

  test("a base64 slash password with `=` padding is scrubbed (#207 review)", () => {
    expect(redactValue("connect failed: postgres://router:Zk3/q+Vb9xQ==@db:5432/app")).toBe(
      `connect failed: postgres://${REDACTED}@db:5432/app`,
    )
  })

  test("a query-string secret holding an `@` behind a host:port stays redacted (#207 review)", () => {
    for (const [input, secret] of [
      ["postgresql://db.internal:5432/app?user=app&password=p@ssw0rd", "ssw0rd"],
      ["redis://cache:6379/0?password=hunter@2secret", "2secret"],
      ["connect https://h:8443/cb?token=tok@en_SECRET_TAIL failed", "SECRET_TAIL"],
      ["postgres://db?sslmode=require&password=Ab:c/d@ef9", "ef9"],
      ["GET https://host:8080/v1&api_key=ab@cdSECRET", "cdSECRET"],
    ] as const) {
      expect(redactValue(input)).not.toContain(secret)
    }
  })

  test("a userinfo URL with a long but real scheme is still scrubbed", () => {
    expect(redactValue("x postgresql+asyncpg://router:s3cr3t-pw@db.internal/app")).toBe(
      `x postgresql+asyncpg://${REDACTED}@db.internal/app`,
    )
  })
})

test("an OpenCode key in free text is redacted whole", () => {
  const key = `oc_sk_${"a".repeat(12)}_${"b-_".repeat(10)}`

  expect(redactValue(`upstream refused ${key} today`)).toBe(`upstream refused ${REDACTED} today`)
})
