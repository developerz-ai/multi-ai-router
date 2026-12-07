import type { VendPreset, VendProfile } from "./api/vend"

// The add form's vend profile, as the operator edits it: every field a string, so a half-typed
// balance probe is a draft and not a malformed profile. Pure: draft in, wire shape out.

export interface VendProfileDraft {
  readonly service: string
  readonly authHeader: string
  readonly authScheme: VendProfile["authScheme"]
  readonly balancePath: string
  readonly balanceField: string
}

/** Custom: nothing assumed but the most common header and scheme. */
export const EMPTY_VEND_DRAFT: VendProfileDraft = {
  service: "",
  authHeader: "Authorization",
  authScheme: "bearer",
  balancePath: "",
  balanceField: "",
}

export function draftFromPreset(preset: VendPreset): VendProfileDraft {
  return draftFromProfile(preset.profile)
}

/** The edit form's seed: the stored profile, or the Custom defaults where none is stored. */
export function draftFromProfile(profile: VendProfile | null | undefined): VendProfileDraft {
  if (profile === null || profile === undefined) return EMPTY_VEND_DRAFT
  return {
    service: profile.service,
    authHeader: profile.authHeader,
    authScheme: profile.authScheme,
    balancePath: profile.balance?.path ?? "",
    balanceField: profile.balance?.field ?? "",
  }
}

/**
 * The profile the API stores. The balance probe goes up only with both halves: a path without a
 * field reads nothing, and an account without a probe still refills through the bounded re-test.
 */
export function profileFromDraft(draft: VendProfileDraft): VendProfile {
  const path = draft.balancePath.trim()
  const field = draft.balanceField.trim()
  return {
    service: draft.service.trim(),
    authHeader: draft.authHeader.trim(),
    authScheme: draft.authScheme,
    ...(path.length > 0 && field.length > 0 ? { balance: { path, field } } : {}),
  }
}

/** How an app presents the key, as one line: `X-API-Key: <key>` or `Authorization: Bearer <key>`. */
export function describeVendAuth(profile: VendProfile): string {
  return `${profile.authHeader}: ${profile.authScheme === "bearer" ? "Bearer <key>" : "<key>"}`
}

/** The balance probe, or the fallback an operator relies on without one. */
export function describeVendBalanceProbe(profile: VendProfile): string {
  return profile.balance === undefined
    ? "none — refills by re-test only"
    : `GET ${profile.balance.path} → ${profile.balance.field}`
}
