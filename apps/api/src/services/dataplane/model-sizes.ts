/**
 * The size every account behind a name can take: a request may land on any of them. A source that
 * states none says nothing, so it never shrinks a known one; `null` only when nobody states one.
 */
export function smallest(sizes: readonly (number | null | undefined)[]): number | null {
  const known = sizes.filter((size) => typeof size === "number")
  return known.length === 0 ? null : Math.min(...known)
}
