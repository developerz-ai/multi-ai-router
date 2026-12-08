import { useQueryClient } from "@tanstack/solid-query"
import { createSignal, onCleanup } from "solid-js"
import { revealKey } from "../../lib/api/router-keys"
import type { ApiKeyView, KeyScopeView } from "../../lib/api/types"
import { createLatestGate } from "../../lib/key-latest"
import { queryKeys } from "../../lib/queries/query-keys"
import { useRevealKey } from "../../lib/queries/router-keys"

/** A value on its way into the value dialog: a mint's, or a reveal's. */
export interface ShownKey {
  readonly name: string
  readonly value: string
  readonly minted: boolean
  /** So the Claude Code panel can say whether this key reaches a subscription at all. */
  readonly scope: KeyScopeView
}

/**
 * The two ways a card reads a key's value, both through the one audited `POST /keys/:id/reveal`,
 * on separate request paths.
 *
 * `showSnippets` is Copy snippet: the reveal mutation hands the value to the dialog, whose
 * per-client recipes carry the real base URL and value; the dialog's close resets it (see
 * `KeysRoute`). Its busy flag is cleared per request, in a `finally`: a mutation observer follows
 * only its latest call, so callbacks passed to `mutate` are not a reliable place to end a request.
 * Overlapping presses resolve to the last one: an earlier response is dropped (`key-latest.ts`).
 *
 * `fetchValue` serves the card's own Reveal and Copy. It calls the endpoint directly rather than
 * through that mutation — sharing the observer would orphan a pending Copy snippet — and so the
 * plaintext never enters the mutation cache at all. Its failure is kept as `cardError` for the
 * route's alert.
 */
export function useKeyReveal(onShown: (key: ShownKey) => void) {
  const client = useQueryClient()
  const reveal = useRevealKey()
  const [snippetKeyId, setSnippetKeyId] = createSignal<string | null>(null)
  const [cardError, setCardError] = createSignal<unknown>(null)
  const snippetGate = createLatestGate()
  // Closed-dialog generation. A snippet answered after its dialog was dismissed
  // must not reopen it (or restore its cached credential). `showSnippets` takes
  // the current ticket; `snippetDismissed` invalidates every outstanding one.
  let snippetSession = 0
  const snippetDismissed = () => {
    snippetSession += 1
  }
  onCleanup(snippetDismissed)
  // The card copies' gate lives here, with the route, not in the card list: the list remounts when
  // the filters empty it, and a fresh gate would let a copy from before the remount overwrite one
  // pressed after it.
  const copyGate = createLatestGate()

  const fetchValue = async (key: ApiKeyView): Promise<string | null> => {
    setCardError(null)
    try {
      const revealed = await revealKey(key.id)
      void client.invalidateQueries({ queryKey: queryKeys.audit.root() })
      return revealed.value
    } catch (error) {
      setCardError(error)
      return null
    }
  }

  const showSnippets = async (key: ApiKeyView) => {
    const isLatest = snippetGate.claim()
    const session = snippetSession
    setSnippetKeyId(key.id)
    try {
      const revealed = await reveal.mutateAsync(key.id)
      // Only the last-pressed Copy snippet opens its dialog, and only if that
      // dialog has not been dismissed while the request was in flight. An
      // earlier or post-close answer must never restore a plaintext.
      if (isLatest() && session === snippetSession)
        onShown({ name: revealed.name, value: revealed.value, minted: false, scope: key.scope })
    } catch {
      // Surfaced through `reveal.error`, which follows the latest request.
    } finally {
      if (isLatest()) setSnippetKeyId(null)
    }
  }

  return {
    reveal,
    fetchValue,
    showSnippets,
    snippetDismissed,
    snippetKeyId,
    cardError,
    claimCopy: copyGate.claim,
  }
}
