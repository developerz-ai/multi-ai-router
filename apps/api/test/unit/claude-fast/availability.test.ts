import { expect, spyOn, test } from "bun:test"
import * as crypto from "node:crypto"
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fastProfileState } from "../../../src/providers/claude-fast/availability"
import * as cli from "../../../src/providers/claude-sdk/resolve-cli"

const VERIFIED = "38f89b5acce0c658cd0145adb53b27bcd26fa046f068d858f2df98c9f0467b05"

test("rechecks the checksum when binary contents change without changing size or mtime", () => {
  const dir = mkdtempSync(join(tmpdir(), "fast-availability-"))
  const path = join(dir, "claude")
  writeFileSync(path, "good")
  utimesSync(path, 1700000000, 1700000000)
  const spy = spyOn(cli, "resolveClaudeCli").mockReturnValue({
    ok: true,
    source: "bundled_binary",
    path,
    bytes: 4,
  })
  const originalHash = crypto.createHash
  const goodHash = originalHash("sha256").update("good").digest("hex")
  const hashSpy = spyOn(crypto, "createHash").mockImplementation((...args) => {
    const hash = originalHash(...args)
    const digest = hash.digest.bind(hash)
    hash.digest = ((encoding?: string) => {
      const result = digest("hex")
      return encoding === "hex" && result === goodHash ? VERIFIED : result
    }) as typeof hash.digest
    return hash
  })
  try {
    expect(fastProfileState(null)).toBe("verified")
    const before = statSync(path)
    writeFileSync(path, "evil")
    utimesSync(path, before.atime, before.mtime)
    expect(statSync(path).size).toBe(before.size)
    expect(statSync(path).mtimeMs).toBe(before.mtimeMs)
    expect(fastProfileState(null)).toBe("checksum")
  } finally {
    hashSpy.mockRestore()
    spy.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  }
})
