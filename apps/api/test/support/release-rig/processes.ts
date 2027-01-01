import { join, resolve } from "node:path"

const API = resolve(import.meta.dir, "../../..")

/** One line a router process logged, parsed. */
export type Line = Readonly<Record<string, unknown>>

/** One router process: the shipped entry point, with only its pinned upstream hosts redirected. */
export function startRouter(env: Record<string, string>) {
  const lines: Line[] = []
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "--preload",
      join(import.meta.dir, "hosts-preload.ts"),
      "src/main.ts",
    ],
    {
      cwd: API,
      // Nothing inherited but the path: a developer's .env must not reach the rig.
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "production", ...env },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const drained = (async () => {
    // Keep the pipe moving without retaining or echoing process output that may contain fixtures.
    const reader = child.stderr.getReader()
    try {
      while (!(await reader.read()).done) {
        // Discard.
      }
    } finally {
      reader.releaseLock()
    }
  })()
  const reading = (async () => {
    let rest = ""
    const decoder = new TextDecoder()
    for await (const part of child.stdout) {
      const text = rest + decoder.decode(part, { stream: true })
      const complete = text.split("\n")
      rest = complete.pop() ?? ""
      for (const line of complete) if (line.startsWith("{")) lines.push(JSON.parse(line) as Line)
    }
  })()

  const logged = (message: string): Line | undefined => lines.find((line) => line.msg === message)
  const until = async <T>(what: string, ask: () => T | undefined | Promise<T | undefined>) => {
    const deadline = Date.now() + 30_000
    for (;;) {
      const found = await ask()
      if (found !== undefined) return found
      if (child.exitCode !== null)
        throw new Error(`router exited before ${what}: code ${child.exitCode}`)
      if (Date.now() > deadline) throw new Error(`router: no ${what} in 30 s`)
      await Bun.sleep(100)
    }
  }
  const port = until("listener", () => logged("router listening")?.port as number | undefined)
  // The port is awaited by the caller; a boot that failed is reported there, once.
  port.catch(() => {})

  return {
    port,
    lines,
    logged,
    until,
    /** Resolves with the first `200` of `/readyz`, as the orchestrator's probe sees it. */
    ready: async () => {
      const base = `http://127.0.0.1:${await port}/readyz`
      return until("ready answer", async () => {
        const answer = await fetch(base).catch(() => undefined)
        if (answer?.status !== 200) return undefined
        return (await answer.json()) as { checks: Record<string, string>; reason: string | null }
      })
    },
    readiness: async () => {
      const answer = await fetch(`http://127.0.0.1:${await port}/readyz`)
      return (await answer.json()) as { checks: Record<string, string> | null }
    },
    terminate: () => child.kill("SIGTERM"),
    kill: () => child.kill("SIGKILL"),
    exited: child.exited.then(async (code) => {
      await Promise.all([reading, drained])
      return code
    }),
  }
}
export type RouterProcess = ReturnType<typeof startRouter>
