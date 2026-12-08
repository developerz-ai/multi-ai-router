import { useNavigate } from "@solidjs/router"
import { createEffect, createSignal, Show } from "solid-js"
import { Button } from "../components/Button"
import { EmptyState } from "../components/EmptyState"
import { PageHeader } from "../components/PageHeader"
import { QueryBoundary } from "../components/QueryBoundary"
import { TableSkeleton } from "../components/TableSkeleton"
import { errorMessage } from "../lib/api/errors"
import type { ApiKeyView, KeyScopeView } from "../lib/api/types"
import type { ClaudeReach } from "../lib/client-snippets"
import { createNow } from "../lib/clock"
import { keyUsageHref } from "../lib/key-describe"
import { scopeReaches } from "../lib/key-scope"
import { loadedData } from "../lib/loaded"
import { routerBaseUrl } from "../lib/onboarding"
import { useAllAccounts } from "../lib/queries/accounts"
import { usePools } from "../lib/queries/pools"
import { useCreateKey, useDeleteKey, useKeys, useRevokeKey, useUpdateKey } from "../lib/queries/router-keys"
import { useSettings } from "../lib/queries/settings"
import { useTableUsage } from "../lib/queries/table-usage"
import { isSubscriptionLogin } from "../lib/subscription-login"
import styles from "./KeysRoute.module.scss"
import { FilteredKeys } from "./keys/FilteredKeys"
import { distinctOwners, distinctTools } from "./keys/filter-keys"
import { KeyDangerDialogs } from "./keys/KeyDangerDialogs"
import { KeyFormDialog } from "./keys/KeyFormDialog"
import { KeyValueDialog } from "./keys/KeyValueDialog"
import { type KeyFormValues, toCreateKeyInput, toUpdateKeyInput } from "./keys/key-form-values"
import { type ShownKey, useKeyReveal } from "./keys/use-key-reveal"

/**
 * Router keys: what clients present to reach the router.
 *
 * The load-bearing behaviour on this screen is that a key's **value is viewable
 * and copyable at any time**. Reveal is a `POST` (audited, CSRF-guarded) that
 * decrypts and returns the value; there is no shown-once flow anywhere here and
 * no warning that implies one.
 *
 * The value a mint or a reveal returns lives exactly as long as the dialog
 * showing it: closing that dialog drops it from the signal feeding the dialog
 * *and* from the mutation result TanStack parks in its cache. Leaving it there
 * would keep a live credential in memory for the rest of the tab's life for no
 * benefit, since re-reading it is one audited click.
 *
 * A card's own Reveal and Copy never park the value in the cache at all (`use-key-reveal.ts`).
 *
 * Usage rides along as its own query rather than being folded into the keys
 * list: the two have different shapes of staleness — a key row changes when an
 * operator edits it, a usage figure changes every batch flush — and joining them
 * server-side would put an aggregate on the path of every scope edit.
 */
export default function KeysRoute() {
  const now = createNow(30_000)
  const navigate = useNavigate()
  const keys = useKeys()
  const pools = usePools()
  const accounts = useAllAccounts()
  const settings = useSettings()

  // The address the snippets tell a client to call. `PUBLIC_URL` wins when the operator set one —
  // this tab's origin can be a private hostname, a port-forward, or an SSH tunnel that no agent
  // machine can resolve. Falls back to the origin, which is right for the common single-host case.
  const baseUrl = () =>
    routerBaseUrl(loadedData(settings)?.publicUrl ?? null, window.location.origin)

  const usage = useTableUsage("key")

  // Scope ∩ fleet, the router's own rule, answered before the operator pastes a key into Claude
  // Code and gets a 403 for a scope that never held a subscription. Unknown until both lists are in.
  const claudeReach = (scope: KeyScopeView): ClaudeReach => {
    const [poolList, accountList] = [loadedData(pools), loadedData(accounts)]
    if (poolList === undefined || accountList === undefined) return "unknown"
    return scopeReaches(scope, poolList, accountList, isSubscriptionLogin)
      ? "reachable"
      : "unreachable"
  }

  const create = useCreateKey()
  const update = useUpdateKey()
  const [shown, setShown] = createSignal<ShownKey | null>(null)
  const { reveal, fetchValue, showSnippets, snippetKeyId, cardError, claimCopy } =
    useKeyReveal(setShown)
  const revoke = useRevokeKey()
  const remove = useDeleteKey()

  const [formOpen, setFormOpen] = createSignal(false)
  const [editing, setEditing] = createSignal<ApiKeyView | null>(null)
  /** The key a successor is being minted from — a mint that opens prefilled. */
  const [successorOf, setSuccessorOf] = createSignal<ApiKeyView | null>(null)
  // Ids, resolved against the latest list: an open confirm names who breaks, and a poll that
  // reports a first use must change what it says.
  const [pendingRevokeId, setPendingRevokeId] = createSignal<string | null>(null)
  const [pendingDeleteId, setPendingDeleteId] = createSignal<string | null>(null)
  const latest = (id: string | null) =>
    id === null ? null : (keys.data?.find((key) => key.id === id) ?? null)
  const [ownerFilter, setOwnerFilter] = createSignal<string | null>(null)
  const [toolFilter, setToolFilter] = createSignal<string | null>(null)
  // Drop a selection no key carries any more. Here, not in FilteredKeys: that is unmounted
  // while the list is empty, and a selection kept through it would re-apply on its own.
  createEffect(
    () => ({ rows: keys.data, owner: ownerFilter(), tool: toolFilter() }),
    ({ rows, owner, tool }) => {
      if (rows === undefined) return
      if (owner !== null && !distinctOwners(rows).includes(owner)) setOwnerFilter(null)
      if (tool !== null && !distinctTools(rows).includes(tool)) setToolFilter(null)
    },
  )

  const openForm = (key: ApiKeyView | null) => {
    create.reset()
    update.reset()
    setEditing(key)
    setSuccessorOf(null)
    setFormOpen(true)
  }

  /**
   * Rotation entry point: opens the mint form seeded with this key's
   * attribution, scope and ceiling — never its name and never its value, both
   * of which belong to the new key alone.
   */
  const openSuccessorForm = (key: ApiKeyView) => {
    create.reset()
    update.reset()
    setEditing(null)
    setSuccessorOf(key)
    setFormOpen(true)
  }

  const closeForm = () => {
    setFormOpen(false)
    setEditing(null)
    setSuccessorOf(null)
  }

  /**
   * Dismissing the value dialog drops the plaintext from both places it landed:
   * this screen's signal, and the mutation result TanStack holds in its cache
   * until the mutation is reset. Which mutation is holding it depends on how the
   * value got here — a mint or a later reveal — and resetting the one that did
   * costs nothing, because neither result is read anywhere else once the dialog
   * is gone.
   */
  const dismissValue = (minted: boolean) => {
    setShown(null)
    if (minted) create.reset()
    else reveal.reset()
  }

  /**
   * The form always states a ceiling and an expiry; a mint drops the `null`s and an
   * edit sends them, because on `PATCH` that is the only way to *remove* either one.
   */
  const submit = (values: KeyFormValues) => {
    const target = editing()
    if (target === null) {
      // solid-query 6 dropped per-call `onSuccess`: read the minted key from the promise.
      void create
        .mutate(toCreateKeyInput(values))
        .then((key) => {
          closeForm()
          setShown({ name: key.name, value: key.value, minted: true, scope: key.scope })
        })
        .catch(() => {}) // Rendered from the mutation's own `error`.
      return
    }
    // Every field stated — a `null` ceiling or expiry is a removal, not an omission — except
    // an untouched expiry, which an expired key could otherwise never get past.
    void update
      .mutate({ id: target.id, patch: toUpdateKeyInput(values, target) })
      .then(closeForm)
      .catch(() => {}) // Rendered from the mutation's own `error`.
  }

  const mintButton = () => (
    <Button onClick={() => openForm(null)} tone="primary">
      Mint key
    </Button>
  )

  return (
    <>
      <PageHeader
        actions={mintButton()}
        subtitle="Router keys are named and retrievable — view and copy a value at any time, no 'shown once' flow."
        title="Keys"
      />

      <Show when={reveal.error ?? cardError()}>
        {(error) => (
          <p class={styles.revealError} role="alert">
            {errorMessage(error())}
          </p>
        )}
      </Show>

      <QueryBoundary
        errorTitle="Keys could not be loaded"
        loading={<TableSkeleton label="Loading keys" rows={4} />}
        query={keys}
      >
        {(rows) => {
          return (
            <Show
              fallback={
                <EmptyState
                  action={mintButton()}
                  description="A router key is what a client presents instead of an upstream credential. Mint one per client — per developer, per CI job — so usage is attributable and revoking one breaks exactly one thing."
                  icon="keys"
                  title="No keys yet"
                />
              }
              when={rows().length > 0}
            >
              <FilteredKeys
                accounts={loadedData(accounts)}
                claimCopy={claimCopy}
                fetchValue={fetchValue}
                nowMs={now()}
                onCopySnippet={showSnippets}
                onDelete={(key) => setPendingDeleteId(key.id)}
                onEdit={(key) => openForm(key)}
                onMintSuccessor={openSuccessorForm}
                onOpenUsage={(key) => navigate(keyUsageHref(key))}
                onOwnerFilterChange={setOwnerFilter}
                onRevoke={(key) => setPendingRevokeId(key.id)}
                onToolFilterChange={setToolFilter}
                ownerFilter={ownerFilter()}
                pools={loadedData(pools)}
                rows={rows()}
                snippetKeyId={snippetKeyId()}
                toolFilter={toolFilter()}
                {...usage()}
              />
            </Show>
          )
        }}
      </QueryBoundary>

      <KeyFormDialog
        accounts={loadedData(accounts) ?? []}
        accountsLoaded={loadedData(accounts) !== undefined}
        apiKey={editing()}
        busy={create.isPending || update.isPending}
        error={editing() === null ? create.error : update.error}
        onClose={closeForm}
        onSubmit={submit}
        open={formOpen()}
        pools={loadedData(pools) ?? []}
        poolsLoaded={loadedData(pools) !== undefined}
        successorOf={successorOf()}
      />

      <Show when={shown()}>
        {(key) => (
          <KeyValueDialog
            baseUrl={baseUrl()}
            claudeSubscriptions={claudeReach(key().scope)}
            minted={key().minted}
            name={key().name}
            onClose={() => dismissValue(key().minted)}
            open
            value={key().value}
          />
        )}
      </Show>

      <KeyDangerDialogs
        deleteBusy={remove.isPending}
        deleteError={remove.error}
        nowMs={now()}
        onDeleteClose={() => {
          remove.reset()
          setPendingDeleteId(null)
        }}
        onDeleteConfirm={(key) => {
          void remove
            .mutate(key.id)
            .then(() => setPendingDeleteId(null))
            .catch(() => {}) // Rendered from the mutation's own `error`.
        }}
        onRevokeClose={() => {
          revoke.reset()
          setPendingRevokeId(null)
        }}
        onRevokeConfirm={(key) => {
          void revoke
            .mutate(key.id)
            .then(() => setPendingRevokeId(null))
            .catch(() => {}) // Rendered from the mutation's own `error`.
        }}
        pendingDelete={latest(pendingDeleteId())}
        pendingRevoke={latest(pendingRevokeId())}
        revokeBusy={revoke.isPending}
        revokeError={revoke.error}
      />
    </>
  )
}
