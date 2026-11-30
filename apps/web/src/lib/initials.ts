/** Two letters for the footer's avatar: "local-admin" → "LA", "sam" → "SA". */
export function initials(username: string): string {
  const parts = username.split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 0)
  const letters =
    parts.length >= 2
      ? `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`
      : (parts[0] ?? "").slice(0, 2)
  return letters.toUpperCase()
}
