import type { ProviderId } from "@multi-ai-router/core"
import type { AccountView, PoolView } from "../src/lib/api/types"
import { account, claude, cooling, login, quota } from "./demo-fixture"
import { DAY, HOUR, iso, MINUTE } from "./demo-time"

// A fleet the size of a busy deployment: 36 accounts and 16 pools, ten switched off, several at the
// end of their week, one login gone and one account out of credit. The ten-account demo fleet shows
// what each state looks like; this one shows whether the screen still says what needs a person.
// Fake like the rest.

const RUNNING = 14
const SPENT_WEEK = 5
const SWITCHED_OFF = 8

const id = (n: number) => String(n).padStart(2, "0")

const running = Array.from({ length: RUNNING }, (_, i) =>
  claude(
    i + 1,
    [
      quota("five_hour", ((i * 17) % 90) / 100, (1 + (i % 4)) * HOUR + 7 * MINUTE),
      quota("seven_day", ((i * 29) % 95) / 100, (1 + (i % 6)) * DAY + 3 * HOUR),
    ],
    { label: `claude-max-team-${id(i + 1)}` },
  ),
)

const spentWeek = Array.from({ length: SPENT_WEEK }, (_, i) => {
  const back = (i + 1) * 19 * HOUR
  const windows = [quota("five_hour", 0, 5 * HOUR), quota("seven_day", 1, back)]
  return claude(20 + i, windows, {
    label: `claude-max-weekly-${id(i + 1)}`,
    status: "cooling_down",
    availability: { ...cooling(back), quotaWindows: windows },
  })
})

const switchedOff = Array.from({ length: SWITCHED_OFF }, (_, i) =>
  claude(30 + i, [], {
    label: `claude-retired-${id(i + 1)}`,
    status: "disabled",
    lastUsedAt: iso(-(20 + i) * DAY),
  }),
)

/** Named to sort last: only its state may bring it up. */
const loginGone = claude(40, [], {
  label: "zoe.international-workspace@example.com",
  status: "needs_reauth",
  credential: login(0, { present: false, renewsAt: iso(-DAY), daysUntilRenewal: -1 }),
  lastUsedAt: iso(-DAY),
})

const metered = (n: number, provider: ProviderId, over: Partial<AccountView> = {}) =>
  account({ id: `demo-metered-${n}`, label: `${provider}-team`, provider, priority: n, ...over })

export const largeFleet: readonly AccountView[] = [
  ...running,
  ...spentWeek,
  ...switchedOff,
  loginGone,
  metered(1, "openai-api"),
  metered(2, "openrouter", { status: "exhausted" }),
  metered(3, "zai"),
  metered(4, "kimi"),
  metered(5, "deepseek"),
  metered(6, "gemini", { status: "disabled" }),
  metered(7, "groq", { status: "disabled" }),
  metered(8, "mistral"),
]

const POOL_NAMES = [
  "claude-subs",
  "claude-overnight-batch",
  "review-bots-international-region",
  ...Array.from({ length: 13 }, (_, i) => `team-${id(i + 1)}`),
]

export const largePools: readonly PoolView[] = POOL_NAMES.map((name, i) => ({
  id: `demo-pool-${i}`,
  name,
  policy: i % 3 === 0 ? "quota-aware" : "priority-failover",
  overflowAccountId: null,
  members: largeFleet
    .filter((_, n) => i === 0 || n % POOL_NAMES.length === i || n % 5 === i % 5)
    .map(({ id: accountId, label, provider, status, weight, priority }) => ({
      accountId,
      label,
      provider,
      status,
      weight,
      priority,
    })),
  createdAt: iso(-100 * DAY),
  updatedAt: iso(-3 * DAY),
  revision: "demo-1",
}))
