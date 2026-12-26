import { readFileSync } from "node:fs"

const EXAMPLE = readFileSync(new URL("../../../../.env.example", import.meta.url), "utf8")

/**
 * The `SUBSCRIPTION_ONLY_MODELS` that `.env.example` shows operators: read from there, so the value
 * the tests hold to real model ids is the one people copy.
 */
export const SUBSCRIPTION_ONLY_SETTING =
  /^# SUBSCRIPTION_ONLY_MODELS=(.+)$/m.exec(EXAMPLE)?.[1] ?? ""
