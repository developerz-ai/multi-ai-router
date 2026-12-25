import type { KeyLifetime } from "../key-lifetime"
import { request } from "./client"
import { isApiError, isConflict } from "./errors"
import type { CreateKeyInput, KeyScopeInput } from "./router-keys"
import type { ApiKeyView } from "./types"

// `/api/admin/connect/:userCode`: a client (lol, or any tool) asks for a router key with a short
// code, and a signed-in person answers here. Not `connect.ts`, which signs an upstream account in.
//
// The key's value never reaches this page. Approving answers with the key's view; the value goes to
// the client that asked, once, on its own poll.

/** `GET /connect/:userCode`. The names are what the client says about itself; the address is not. */
export interface ConnectRequestView {
  readonly userCode: string
  /** A slug, and what the key's `tool` becomes. */
  readonly clientId: string
  readonly clientName: string | null
  /** `user@host` of the machine it runs on. */
  readonly deviceName: string | null
  /** The name the client files this router under. */
  readonly profile: string | null
  readonly address: string | null
  readonly requestedAt: string
  readonly expiresAt: string
  readonly suggestedName: string
  /** What the key gets when the answer names no `lifetimeDays`. */
  readonly defaultLifetimeDays: number
}

/**
 * The mint's body with the scope required, and no `tool`: that is the client's own id. Its end is a
 * length, counted by the router's clock.
 */
export type ApproveConnectInput = Omit<CreateKeyInput, "scope" | "tool" | "expiresAt"> & {
  readonly scope: KeyScopeInput
  readonly lifetimeDays: KeyLifetime
}

export function fetchConnectRequest(code: string): Promise<ConnectRequestView> {
  return request<ConnectRequestView>({ method: "GET", path: `/connect/${code}` })
}

/** 409 on a taken name (`isKeyNameTaken`), and the request stays open for another one. */
export function approveConnect(args: {
  readonly code: string
  readonly input: ApproveConnectInput
}): Promise<ApiKeyView> {
  return request<ApiKeyView>({
    method: "POST",
    path: `/connect/${args.code}/approve`,
    body: args.input,
  })
}

export function denyConnect(code: string): Promise<{ readonly denied: true }> {
  return request<{ readonly denied: true }>({ method: "POST", path: `/connect/${code}/deny` })
}

/** Unknown, used and expired answer alike: this code will never work again. */
export function isConnectRequestGone(error: unknown): boolean {
  return isApiError(error) && error.code === "connect_request_not_found"
}

/** The one 409 another name fixes. `reference_deleted` is the other: a chosen target is gone. */
export function isKeyNameTaken(error: unknown): boolean {
  return isConflict(error) && isApiError(error) && error.code !== "reference_deleted"
}
