import { createHash, randomBytes, randomInt } from "node:crypto"
import { timingSafeEqualStrings } from "../admin-auth"

/**
 * The two codes of an OAuth 2.0 device grant (RFC 8628). The **device code** is the client's
 * secret: whoever holds it is handed the key. The **user code** is what a person reads off one
 * screen and types into another; it authorizes nothing by itself, because only a signed-in operator
 * can look one up.
 */

/** RFC 8628 §6.1's set: no vowel, so no word; no digit, so nothing reads as a letter. */
const USER_CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ"
const USER_CODE_HALF = 4
const USER_CODE_SHAPE = new RegExp(`^[${USER_CODE_LETTERS}]{${2 * USER_CODE_HALF}}$`)

const DEVICE_CODE_BYTES = 32

/** The leading slice a device code is looked up by; the 160 bits after it are only ever compared. */
const DEVICE_CODE_HANDLE_LENGTH = 16

export function generateDeviceCode(): string {
  return randomBytes(DEVICE_CODE_BYTES).toString("base64url")
}

export function generateUserCode(): string {
  const letters = Array.from({ length: 2 * USER_CODE_HALF }, () =>
    USER_CODE_LETTERS.charAt(randomInt(USER_CODE_LETTERS.length)),
  )
  return dashed(letters.join(""))
}

/** The code as it is shown (`WDJB-MJHT`) from what a person typed, or null when it is not one. */
export function readUserCode(raw: string): string | null {
  const letters = raw.replaceAll(/[\s-]/g, "").toUpperCase()
  return USER_CODE_SHAPE.test(letters) ? dashed(letters) : null
}

function dashed(letters: string): string {
  return `${letters.slice(0, USER_CODE_HALF)}-${letters.slice(USER_CODE_HALF)}`
}

/** What is kept of a device code: enough to find and check one, not enough to present it. */
export interface HeldDeviceCode {
  readonly handle: string
  readonly digest: string
}

export function holdDeviceCode(code: string): HeldDeviceCode {
  return { handle: deviceCodeHandle(code), digest: digestOf(code) }
}

export function deviceCodeHandle(code: string): string {
  return code.slice(0, DEVICE_CODE_HANDLE_LENGTH)
}

export function deviceCodeMatches(held: HeldDeviceCode, presented: string): boolean {
  return timingSafeEqualStrings(held.digest, digestOf(presented))
}

function digestOf(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("base64url")
}
