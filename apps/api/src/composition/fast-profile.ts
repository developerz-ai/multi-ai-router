import type { Env } from "../config/env"
import type { Logger } from "../logging/logger"
import { fastProfileState } from "../providers/claude-fast/availability"

/** Which Claude transport this process boots with, said once: `verified` is direct HTTP. */
export function announceFastProfile(
  env: Pick<Env, "claudeFastMode" | "claudeFastOnly" | "claudeCliPath">,
  logger: Pick<Logger, "info" | "warn">,
) {
  if (!env.claudeFastMode && !env.claudeFastOnly) return "disabled"
  const profile = fastProfileState(env.claudeCliPath)
  if (profile === "verified")
    logger.info("Claude subscription inference uses direct HTTP", {
      component: "claude-fast",
      profile,
    })
  else
    logger.warn("Claude fast mode profile is unverified for this CLI/runtime", {
      sdkFallback: !env.claudeFastOnly,
      component: "claude-fast",
      reason: profile,
    })
  return profile
}
