import { describe, expect, test } from "bun:test"
import { createSubscriptionOnlyMatcher } from "../../../src/services/dataplane/subscription-only"
import { SUBSCRIPTION_ONLY_SETTING } from "../../support/subscription-only-setting"

/** `SUBSCRIPTION_ONLY_MODELS`: whose model an id is, however a gateway spells it. */

const matches = createSubscriptionOnlyMatcher(SUBSCRIPTION_ONLY_SETTING.split(",")) ?? (() => false)

describe("the documented setting, on ids gateways sell", () => {
  test.each([
    "openai/gpt-6-luna",
    "OpenAI/GPT-6-Luna",
    "openai/gpt-6-luna:batch",
    "openai/gpt-6-luna:nitro:exacto",
    "openai/gpt-6-luna@preset/cheap",
    "~openai/gpt-luna-latest",
    "openai/o9-not-released-yet",
    "gpt-6-luna",
    "azure/gpt-6-luna",
    "o1",
    "o1-pro",
    "o3",
    "azure/o3",
    "o3-mini",
    "o4-mini",
    "chatgpt-4o-latest",
    "codex-mini-latest",
    "computer-use-preview",
    "ft:gpt-4.1-mini:x",
    "openai.gpt-5",
    "claude-haiku-5-5@20261001",
    "anthropic/claude-haiku-5.5",
    "anthropic.claude-haiku-5-5-v1:0",
    "us.anthropic.claude-haiku-5-5-v1:0",
    "eu.anthropic.claude-haiku-5-5-v1:0",
    "apac.anthropic.claude-haiku-5-5-v1:0",
    "global.anthropic.claude-haiku-5-5-v1:0",
    "bedrock/anthropic.claude-haiku-5-5-v1:0",
    "bedrock/us.anthropic.claude-haiku-5-5-v1:0",
    "bedrock/anthropic/claude-haiku-5.5",
  ])("a subscription's: %s", (id) => {
    expect(matches(id)).toBe(true)
  })

  test.each([
    "gpt-oss:20b",
    "gpt-oss-120b",
    "openai/gpt-oss-20b",
    "openai/gpt-oss-20b:free",
    "@cf/openai/gpt-oss-120b",
    "openai.gpt-oss-120b-1:0",
    "openai/whisper-large-v3",
    "openai/whisper-large-v3-turbo",
    "text-embedding-3-small",
    "openai/text-embedding-3-small",
    "gpt-j-6b",
    "eleutherai/gpt-j-6b",
    "gpt-neox-20b",
    "eleutherai/gpt-neox-20b",
    "tencent/hy4-flash",
    "tencent/hy4-flash:floor",
    "hy4-flash",
    "z-ai/glm-5.4",
    "glm-5.4",
    "deepseek/deepseek-v4.1-flash",
    "deepseek-v4.1-flash",
    // Another vendor's model that only mentions one: a pattern is read from the start of a name.
    "nousresearch/hermes-gpt-style",
    "openrouter/free",
    "",
  ])("anybody's: %s", (id) => {
    expect(matches(id)).toBe(false)
  })
})

test("no pattern is no rule", () => {
  expect(createSubscriptionOnlyMatcher([])).toBeUndefined()
})

test("a name made of slashes costs its length, not its square", () => {
  // Joining every suffix of this one copied 17 GB. Read in place it is a few million comparisons, so
  // the runner's own 5 s limit is some hundred times what it takes.
  expect(matches("a/".repeat(2 ** 17))).toBe(false)
})
