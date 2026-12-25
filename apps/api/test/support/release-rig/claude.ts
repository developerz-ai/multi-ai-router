/**
 * Stands in for the `claude` CLI in the release rig: one turn over the Agent SDK's stream-json
 * protocol, and the login exactly as the real one keeps it. Inside its own five minutes before the
 * expiry it spends the refresh token, under `.oauth_refresh.lock`, and saves what it got by a rename.
 * Told to end meanwhile it waits two seconds for the provider, then leaves without the new login.
 */
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"

const provider = process.env.RIG_PROVIDER_URL ?? ""
const directory = process.env.CLAUDE_CONFIG_DIR ?? ""
const file = join(directory, ".credentials.json")
const lock = join(directory, ".oauth_refresh.lock")
const LEAD_MS = 300_000

interface Login {
  accessToken: string
  refreshToken: string
  expiresAt: number
}
const login = (): Login => JSON.parse(readFileSync(file, "utf8")).claudeAiOauth
const due = () => login().expiresAt - Date.now() <= LEAD_MS

let renewing: Promise<void> | undefined
async function renew(): Promise<void> {
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"))
      break
    } catch {
      await Bun.sleep(50)
    }
  }
  try {
    if (!due()) return
    const answer = await fetch(`${provider}/claude/v1/oauth/token`, {
      method: "POST",
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: login().refreshToken }),
    })
    // What the real one does with a login the provider no longer knows.
    const next: Login = answer.ok
      ? ((await answer.json()) as Login)
      : { ...login(), accessToken: "", refreshToken: "" }
    writeFileSync(`${file}.tmp`, JSON.stringify({ claudeAiOauth: next }), { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
  } finally {
    rmSync(lock, { force: true })
  }
}
process.on("SIGTERM", () => {
  void Promise.race([renewing, Bun.sleep(renewing === undefined ? 0 : 2_000)]).then(() =>
    process.exit(143),
  )
})

const say = (message: object) =>
  void process.stdout.write(
    `${JSON.stringify({ session_id: "rig", uuid: crypto.randomUUID(), ...message })}\n`,
  )

async function turn(content: unknown): Promise<void> {
  if (due()) {
    renewing = renew()
    await renewing
    renewing = undefined
  }
  say({ type: "system", subtype: "init", model: "claude-opus-5-5", tools: [], mcp_servers: [] })
  const answer = await fetch(`${provider}/anthropic/v1/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${login().accessToken}` },
    body: JSON.stringify({ stream: true, messages: [{ role: "user", content }] }),
  })
  let text = ""
  let rest = ""
  const decoder = new TextDecoder()
  for await (const part of answer.body ?? []) {
    const lines = (rest + decoder.decode(part, { stream: true })).split("\n")
    rest = lines.pop() ?? ""
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue
      const event = JSON.parse(line.slice(6))
      if (event.type === "content_block_delta") text += event.delta.text
      say({ type: "stream_event", event, parent_tool_use_id: null })
    }
  }
  const usage = { input_tokens: 7, output_tokens: 3 }
  const message = { id: "msg_rig", type: "message", role: "assistant", model: "claude-opus-5-5" }
  say({
    type: "assistant",
    parent_tool_use_id: null,
    message: { ...message, content: [{ type: "text", text }], stop_reason: "end_turn", usage },
  })
  say({ type: "result", subtype: "success", is_error: false, result: text, num_turns: 1, usage })
}

for await (const line of createInterface({ input: process.stdin })) {
  const input = JSON.parse(line)
  if (input.type === "control_request")
    say({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: input.request_id,
        response: { commands: [], models: [], account: {}, mcp_servers_applied: true },
      },
    })
  // Beside the reading, or a signal and the end of the input would wait for the turn.
  if (input.type === "user") await turn(input.message.content)
}
