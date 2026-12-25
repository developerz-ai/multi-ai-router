import { KEY_NAME_MAX_LENGTH } from "../keys"

export interface KeyNameParts {
  /** The signed-in operator: an SSO email, or `local-admin` / `admin-api-token`. */
  readonly username: string
  readonly clientId: string
  /** `user@host` as the client sent it; only the host goes into the name. */
  readonly deviceName: string | null
  /** What the client calls this router, when it said. */
  readonly profile: string | null
  /** Every key name in use, revoked keys included: names are unique until a key is purged. */
  readonly taken: ReadonlySet<string>
}

/**
 * `<person>/<tool>[/<profile>]@<machine>`, the documented `<owner>/<tool>` convention, free of a clash.
 */
export function suggestKeyName(parts: KeyNameParts): string {
  const { username, clientId, deviceName, profile, taken } = parts
  const at = username.indexOf("@")
  const person = at > 0 ? username.slice(0, at) : "admin"
  const host = deviceName?.slice(deviceName.lastIndexOf("@") + 1).trim() ?? ""
  const tool = profile === null ? clientId : `${clientId}/${profile}`
  const base = `${person}/${tool}${host === "" ? "" : `@${host}`}`
  for (let copy = 1; ; copy += 1) {
    const suffix = copy === 1 ? "" : `-${copy}`
    const name = base.slice(0, KEY_NAME_MAX_LENGTH - suffix.length).trimEnd() + suffix
    if (!taken.has(name)) return name
  }
}
