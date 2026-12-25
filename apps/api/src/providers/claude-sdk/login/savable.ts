import { randomBytes, randomUUID } from "node:crypto"
import { open, unlink } from "node:fs/promises"
import { join } from "node:path"

/**
 * What a renewal writes, with room to spare: the credential file is a few KiB, and the CLI replaces
 * it through a temporary copy beside its own state files.
 */
const ROOM_BYTES = 1024 * 1024

/**
 * Proves that a new login can be saved under `configDir`, by saving something the way the CLI will.
 *
 * The provider takes a refresh token once. On a volume with no room the CLI spends it, fails to
 * write what it got, keeps the spent one on disk and answers its turn as if nothing had happened
 * (measured with CLI 2.1.x), so the Account needs a person at its next refresh. Nothing can be done
 * once the token is spent. Written and flushed rather than asked of `statfs`, which knows nothing
 * of a quota or a volume that went read-only.
 */
export async function proveLoginSavable(configDir: string): Promise<void> {
  const path = join(configDir, `.login-room-${randomUUID()}`)
  const file = await open(path, "wx", 0o600)
  try {
    await file.writeFile(randomBytes(ROOM_BYTES))
    await file.sync()
  } finally {
    await file.close()
    await unlink(path)
  }
}
