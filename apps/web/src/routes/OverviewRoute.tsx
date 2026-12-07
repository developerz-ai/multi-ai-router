import { createMemo, createSignal, Show } from "solid-js"
import { Banner } from "../components/Banner"
import { Button } from "../components/Button"
import { PageHeader } from "../components/PageHeader"
import { QueryBoundary } from "../components/QueryBoundary"
import { Skeleton } from "../components/Skeleton"
import { errorMessage } from "../lib/api/errors"
import type { AccountView } from "../lib/api/types"
import { timelineGroups } from "../lib/capacity-timeline"
import { createNow } from "../lib/clock"
import { loadedData } from "../lib/loaded"
import { createMediaQuery, SIDEBAR_QUERY } from "../lib/media"
import { attentionRows } from "../lib/overview-attention"
import { nextEvents, tightestPoint } from "../lib/overview-events"
import { fleetRunway } from "../lib/overview-runway"
import { useAllAccounts, useRecheckAllAccounts } from "../lib/queries/accounts"
import { usePools } from "../lib/queries/pools"
import { useProviders } from "../lib/queries/providers"
import { useKeys } from "../lib/queries/router-keys"
import { useSettings } from "../lib/queries/settings"
import { useUsageSummary } from "../lib/queries/usage"
import type { AxisMode } from "../lib/time-axis"
import { isVendAccount } from "../lib/vend-status"
import styles from "./OverviewRoute.module.scss"
import { AttentionRows } from "./overview/AttentionRows"
import { CapacityTimeline } from "./overview/CapacityTimeline"
import { OnboardingPanel } from "./overview/OnboardingPanel"
import { RunwayHeadline } from "./overview/RunwayHeadline"
import { SummaryCards } from "./overview/SummaryCards"

/**
 * The dashboard the operator lands on: the fleet runway, answering "when does capacity come back?".
 *
 * Top to bottom: the runway headline, the attention rows (what only a person can bring back), the
 * controls, the capacity timeline, and three summary cards. The attention rows are what used to be
 * the red banner, and they keep its red: an exhausted account is waiting on a human with a credit
 * card, and this is the screen that has to say so in time.
 *
 * A brand new deployment lands here with nothing in it: `OnboardingPanel` owns that walk, and the
 * runway is hidden while there are zero accounts, where it would be noise under the setup panel.
 */
export default function OverviewRoute() {
  const accounts = useAllAccounts()
  const pools = usePools()
  const keys = useKeys()
  const providers = useProviders()
  const settings = useSettings()
  // Fixed to seven days: E's Overview has no window picker; the Usage screen owns windows.
  const usage = useUsageSummary(() => "7d")
  const recheckAll = useRecheckAllAccounts()
  // Minutes are the finest unit the runway prints; a 30 s tick keeps every countdown honest.
  const now = createNow(30_000)
  const wide = createMediaQuery(SIDEBAR_QUERY)
  const [zoom, setZoom] = createSignal(true)
  const mode = (): AxisMode => (!wide() ? "day" : zoom() ? "zoom" : "even")

  const list = () => loadedData(accounts) ?? []
  const loaded = createMemo(() =>
    [accounts, pools, keys].every((query) => loadedData<unknown>(query) !== undefined),
  )
  const zeroAccounts = createMemo(() => loaded() && list().length === 0)

  return (
    <>
      <PageHeader
        subtitle="When fleet capacity comes back, and what needs a person."
        title="Overview"
      />

      <Show when={recheckAll.isError}>
        <Banner title="Re-check all failed" tone="danger">
          {errorMessage(recheckAll.error)}
        </Banner>
      </Show>

      <Show when={loaded()}>
        <OnboardingPanel
          accounts={list()}
          keys={loadedData(keys) ?? []}
          pools={loadedData(pools) ?? []}
          providers={loadedData(providers) ?? []}
          publicUrl={loadedData(settings)?.publicUrl ?? null}
        />
      </Show>

      <Show when={!zeroAccounts()}>
        <QueryBoundary
          errorTitle="Fleet status could not be loaded"
          loading={<Skeleton height="6rem" />}
          query={accounts}
        >
          {(fleet) => (
            <div class={styles.stack}>
              <RunwayHeadline nowMs={now()} runway={fleetRunway(inference(fleet()), now())} />
              <AttentionRows rows={attentionRows(fleet(), now())} />
              <div class={styles.controls}>
                <Show when={wide()}>
                  <fieldset class={styles.toggle}>
                    <legend class={styles.groupLabel}>Timeline axis</legend>
                    <button
                      aria-pressed={zoom() ? "true" : "false"}
                      class={styles.toggleButton}
                      onClick={() => setZoom(true)}
                      type="button"
                    >
                      Zoom next 12 h
                    </button>
                    <button
                      aria-pressed={zoom() ? "false" : "true"}
                      class={styles.toggleButton}
                      onClick={() => setZoom(false)}
                      type="button"
                    >
                      Even 7 days
                    </button>
                  </fieldset>
                </Show>
                <Button
                  busy={recheckAll.isPending}
                  onClick={() => recheckAll.mutate()}
                  tone="neutral"
                >
                  Re-check all
                </Button>
              </div>
              <CapacityTimeline
                groups={timelineGroups(inference(fleet()), now())}
                mode={mode()}
                nowMs={now()}
              />
              <SummaryCards
                events={nextEvents(inference(fleet()), now())}
                nowMs={now()}
                tightest={tightestPoint(inference(fleet()), now())}
                usage={usage}
              />
            </div>
          )}
        </QueryBoundary>
      </Show>
    </>
  )
}

/**
 * Capacity is an inference question: a vend key is leased to apps, never routed, so it has no
 * runway or windows to draw. It still reaches the attention rows — an exhausted key needs a top-up.
 */
function inference(fleet: readonly AccountView[]): readonly AccountView[] {
  return fleet.filter((account) => !isVendAccount(account))
}
