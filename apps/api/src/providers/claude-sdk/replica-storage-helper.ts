import { spawn } from "node:child_process"
import type { ReplicaLeaseToken } from "@multi-ai-router/db"
import type { ExclusiveStorageAttachment } from "./replica-storage-types"

/** Runs the deployment-owned attachment authority: one JSON request in, one echoed receipt out. */
export function createStorageAttachmentHelper(
  helperPath: string,
  root: string,
  timeoutMs: number,
): Pick<ExclusiveStorageAttachment, "confirm" | "provisionNew"> {
  const invoke = (operation: "confirm" | "allocate", token: ReplicaLeaseToken, identity: string) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "ignore"], env: {} })
      let receipt = ""
      let invalid = false
      const timer = setTimeout(() => {
        invalid = true
        child.kill("SIGKILL")
      }, timeoutMs)
      child.stdout.on("data", (chunk: Buffer) => {
        if (receipt.length + chunk.length > 2048) {
          invalid = true
          child.kill("SIGKILL")
        } else receipt += chunk.toString("utf8")
      })
      child.stdin.on("error", () => {
        invalid = true
      })
      child.once("error", () => {
        clearTimeout(timer)
        reject(new Error("storage attachment helper unavailable"))
      })
      child.once("close", (code) => {
        clearTimeout(timer)
        try {
          const value: unknown = JSON.parse(receipt)
          if (invalid || code !== 0 || typeof value !== "object" || value === null)
            throw new Error("invalid receipt")
          const expected = {
            version: 1,
            operation,
            accountId: token.accountId,
            owner: token.owner,
            generation: String(token.generation),
            identity,
            exclusive: true,
          }
          for (const [key, entry] of Object.entries(expected))
            if (Reflect.get(value, key) !== entry) throw new Error("invalid receipt")
          resolve()
        } catch {
          reject(new Error("storage attachment receipt refused"))
        }
      })
      child.stdin.end(
        `${JSON.stringify({
          version: 1,
          operation,
          root,
          accountId: token.accountId,
          owner: token.owner,
          generation: String(token.generation),
          identity,
        })}\n`,
      )
    })
  return {
    async confirm(token, identity) {
      await invoke("confirm", token, identity)
      return true
    },
    provisionNew: (token, identity) => invoke("allocate", token, identity),
  }
}
