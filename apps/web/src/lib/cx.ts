type ClassPart =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly ClassPart[]
  | Record<string, boolean | undefined>

/**
 * Join class names, dropping anything falsy.
 *
 * CSS-module lookups are `string | undefined` under `noUncheckedIndexedAccess`,
 * so template-literal concatenation would happily emit the literal string
 * `"undefined"` into a `class` attribute. This is the one place that is
 * handled. Solid 2's `class` also accepts arrays and records; flatten them
 * here rather than letting that widening leak into each component.
 */
export function cx(...parts: readonly ClassPart[]): string {
  const out: string[] = []
  const add = (part: ClassPart): void => {
    if (!part) return
    if (typeof part === "string" || typeof part === "number") {
      out.push(String(part))
    } else if (Array.isArray(part)) {
      part.forEach(add)
    } else {
      for (const [name, on] of Object.entries(part)) if (on) out.push(name)
    }
  }
  parts.forEach(add)
  return out.join(" ")
}
