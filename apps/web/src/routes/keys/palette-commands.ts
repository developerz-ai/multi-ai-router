import type { SettingsView } from "../../lib/api/settings"
import type { ApiKeyView } from "../../lib/api/types"
import { clientRecipes } from "../../lib/client-snippets"
import { copyText } from "../../lib/clipboard"
import { routerBaseUrl } from "../../lib/onboarding"

export type PaletteKeyAction = "reveal" | "copy" | "revoke"

export interface PendingKeyCommand {
  readonly action: PaletteKeyAction | undefined
  readonly id: string | null
  readonly create: boolean
}

const ACTIONS: readonly PaletteKeyAction[] = ["reveal", "copy", "revoke"]
const PARAMS = ["reveal", "copy", "revoke", "create"] as const

/**
 * Palette commands are read from the URL when the handler is built, like the Accounts deep links:
 * these routes are also rendered standalone in unit tests, without a Router.
 */
export function readKeyCommand(search: string): PendingKeyCommand {
  const params = new URLSearchParams(search)
  const action = ACTIONS.find((name) => params.has(name))
  return {
    action,
    id: action === undefined ? null : params.get(action),
    create: params.get("create") === "1",
  }
}

/** A command is consumed with a history replace, so a re-render or Back never replays it. */
export function clearKeyCommand(): void {
  const params = new URLSearchParams(window.location.search)
  let changed = false
  for (const name of PARAMS) {
    if (params.has(name)) {
      params.delete(name)
      changed = true
    }
  }
  if (!changed) return
  const search = params.toString()
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + (search === "" ? "" : `?${search}`) + window.location.hash,
  )
}

export function findCommandKey(rows: readonly ApiKeyView[], command: PendingKeyCommand) {
  return command.id === null ? undefined : rows.find((row) => row.id === command.id)
}

export interface KeyCommandHandlers {
  readonly command: PendingKeyCommand
  readonly rows: readonly ApiKeyView[] | undefined
  readonly settings: SettingsView | undefined
  readonly claimCopy: () => () => boolean
  readonly fetchValue: (key: ApiKeyView) => Promise<string | null>
  readonly onShow: (key: ApiKeyView, value: string) => void
  readonly onRevoke: (id: string) => void
  readonly onCreate: () => void
}

/** A palette `?copy=` reuses the audited reveal and clipboard path. */
async function copyValue(key: ApiKeyView, handlers: KeyCommandHandlers): Promise<void> {
  const isLatest = handlers.claimCopy()
  const value = await handlers.fetchValue(key)
  // Card Copy copies the bare value; the palette command copies the first
  // ready-to-paste client recipe, with this router's base URL filled in.
  const settings = handlers.settings
  const snippet =
    value === null
      ? null
      : (clientRecipes(routerBaseUrl(settings?.publicUrl ?? null, window.location.origin), value)[0]
          ?.snippets[0]?.text ?? value)
  if (snippet !== null && isLatest()) await copyText(snippet)
}

/** Run at most one palette command per URL, then consume its params. */
export function runKeyCommand(handlers: KeyCommandHandlers): void {
  const rows = handlers.rows
  if (rows === undefined) return
  if (handlers.command.create) {
    clearKeyCommand()
    handlers.onCreate()
    return
  }
  if (handlers.command.id === null) return
  const key = findCommandKey(rows, handlers.command)
  // An unknown id is stale: consume it without opening an empty dialog.
  clearKeyCommand()
  if (key === undefined) return
  if (handlers.command.action === "reveal") {
    void handlers.fetchValue(key).then((value) => {
      if (value !== null) handlers.onShow(key, value)
    })
  } else if (handlers.command.action === "copy") {
    void copyValue(key, handlers)
  } else handlers.onRevoke(key.id)
}
