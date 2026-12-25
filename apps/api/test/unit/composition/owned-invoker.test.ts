/**
 * The replica fence wraps a live answer and leaves an error alone: an error is already whole, and the
 * attempt seam reads its verdict by what the invoker returned. Re-wrapping it lost
 * `requestAttributable` for every fast-mode refusal (2.75.0 to 2.76.1), so one poisoned request
 * cooled the account everyone shares.
 */
import { expect, test } from "bun:test"
import { createDirectoryTurns } from "../../../src/composition/directory-turns"
import { ownedInvoker } from "../../../src/composition/owned-invoker"
import type { SdkInvocation } from "../../../src/providers/claude-sdk/invoke"
import { UpstreamAdmissionRefused } from "../../../src/providers/upstream-admission"

const lease = (assert: () => void = () => {}) => {
  const held = new AbortController()
  return { handle: () => ({ assert, signal: held.signal }), held }
}
const input = { accountId: "sub", signal: new AbortController().signal } as never

test("an error response is the very one the invoker returned", async () => {
  const refusal = Response.json({ type: "error" }, { status: 429 })

  expect(await ownedInvoker(lease() as never, async () => refusal)(input)).toBe(refusal)
})

test("a live answer is still cut when ownership is lost mid-stream", async () => {
  const owned = lease()
  const answer = await ownedInvoker(
    owned as never,
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => controller.enqueue(new Uint8Array([1])),
        }),
      ),
  )(input)
  const reader = answer.body?.getReader()
  await reader?.read()
  owned.held.abort()

  await expect(reader?.read()).rejects.toBeInstanceOf(UpstreamAdmissionRefused)
})

test("an error answered after ownership was lost is refused, not relayed", async () => {
  let held = true
  const owned = lease(() => {
    if (!held) throw new UpstreamAdmissionRefused("lost")
  })
  const call = ownedInvoker(owned as never, async () => {
    held = false
    return Response.json({}, { status: 429 })
  })(input)

  await expect(call).rejects.toBeInstanceOf(UpstreamAdmissionRefused)
})

const endless = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array([1])),
    }),
  )
/** Whether a leaving process may give the directory away at this moment. */
const free = async (turns: ReturnType<typeof createDirectoryTurns>) =>
  Promise.race([turns.settled("sub").then(() => true), Bun.sleep(1).then(() => false)])

test("a direct turn needs the directory until its request leaves, and streams on without the lease", async () => {
  const owned = lease()
  const turns = createDirectoryTurns()
  const credential = Promise.withResolvers<void>()
  const upstream = Promise.withResolvers<void>()
  let signal: AbortSignal | undefined
  const call = ownedInvoker(
    owned as never,
    async (invocation: SdkInvocation) => {
      signal = invocation.signal
      await credential.promise
      invocation.onUpstreamStarted?.()
      await upstream.promise
      return endless()
    },
    { turns, until: "upstream-start" },
  )(input)
  expect(await free(turns)).toBe(false)
  credential.resolve()
  expect(await free(turns)).toBe(true)

  owned.held.abort()
  upstream.resolve()
  const reader = (await call).body?.getReader()
  expect((await reader?.read())?.value).toEqual(new Uint8Array([1]))
  expect(signal?.aborted).toBe(false)
  await reader?.cancel()
})

test("a direct turn loses its lease before its request leaves: it is aborted like any other", async () => {
  const owned = lease()
  const call = ownedInvoker(
    owned as never,
    (invocation: SdkInvocation) =>
      new Promise((_, reject) => {
        invocation.signal.addEventListener("abort", () => reject(new Error("aborted")))
      }),
    { until: "upstream-start" },
  )(input)
  owned.held.abort()
  await expect(call).rejects.toThrow("aborted")
})

test("a subprocess turn needs the directory to the last byte of its body", async () => {
  const turns = createDirectoryTurns()
  const invoke = ownedInvoker(lease() as never, async () => endless(), { turns })
  const answer = await invoke(input)
  const reader = answer.body?.getReader()
  await reader?.read()
  expect(await free(turns)).toBe(false)
  await reader?.cancel()
  expect(await free(turns)).toBe(true)
})

test("a turn that never starts gives the directory back", async () => {
  const turns = createDirectoryTurns()
  const refused = ownedInvoker(
    lease() as never,
    async () => {
      throw new Error("no slot")
    },
    { turns },
  )(input)
  await expect(refused).rejects.toThrow("no slot")
  expect(await free(turns)).toBe(true)
})
