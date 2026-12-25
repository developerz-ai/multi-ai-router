import type { SdkInvocation, SdkInvoker } from "../providers/claude-sdk/invoke"
import type { ReplicaLeaseManager } from "../providers/claude-sdk/replica-lease"
import { UpstreamAdmissionRefused } from "../providers/upstream-admission"
import type { DirectoryTurns } from "./directory-turns"

export interface OwnedInvokerOptions {
  readonly turns?: Pick<DirectoryTurns, "enter">
  /**
   * How long a turn needs the Account's directory. `body` (the default) for a subprocess, which
   * reads and refreshes the login until its last byte. `upstream-start` for a direct HTTP turn: the
   * token is read before the request leaves, and the answer needs nothing this fence protects, so
   * losing the lease afterwards must not cut it.
   */
  readonly until?: "body" | "upstream-start"
}

/**
 * Authority follows the turn for as long as it needs the Account's directory.
 *
 * The transport only asks the lease once, when it starts; a replica that loses its generation
 * mid-turn would otherwise keep relaying bytes under an ownership fence it no longer holds. So the
 * composed invocation re-asserts the handle before the upstream starts, and for a subprocess turn
 * also after it answers and on every body pull, and aborts the upstream signal the moment the lease
 * closes admission.
 */
export function ownedInvoker(
  leases: Pick<ReplicaLeaseManager, "handle">,
  invoke: SdkInvoker,
  options: OwnedInvokerOptions = {},
): SdkInvoker {
  return async (input) => {
    const handle = leases.handle(input.accountId)
    handle.assert()
    const fence = turnFence(input.signal, handle.signal, options.turns?.enter(input.accountId))
    const beforeUpstreamStart = Object.assign(
      () => {
        handle.assert()
        input.beforeUpstreamStart?.()
      },
      input.beforeUpstreamStart?.singleStart === undefined
        ? {}
        : { singleStart: input.beforeUpstreamStart.singleStart },
    )
    const invocation: SdkInvocation = { ...input, signal: fence.signal, beforeUpstreamStart }
    if (options.until === "upstream-start") {
      try {
        return await invoke({
          ...invocation,
          onUpstreamStarted() {
            fence.lift()
            input.onUpstreamStarted?.()
          },
        })
      } finally {
        fence.lift()
      }
    }
    let streaming = false
    try {
      const response = await invoke(invocation)
      try {
        handle.assert()
      } catch (error) {
        await response.body?.cancel(error)
        throw error
      }
      // An error is already whole, and the attempt reads its verdict off the invocation
      // (`SdkInvocation.onRefusal`): nothing streams under the fence, so there is nothing to wrap.
      if (!response.body || response.status >= 400) return response
      streaming = true
      return new Response(fencedBody(response.body, handle, fence), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    } finally {
      if (!streaming) fence.lift()
    }
  }
}

interface TurnFence {
  /** The caller's signal, joined by the lease's until the fence is lifted. */
  readonly signal: AbortSignal
  /** The turn no longer needs the directory: the lease may end without ending the turn. */
  lift(): void
}

function turnFence(
  caller: AbortSignal,
  lease: AbortSignal,
  leave: (() => void) | undefined,
): TurnFence {
  const lost = new AbortController()
  const onLost = () => lost.abort(lease.reason)
  if (lease.aborted) onLost()
  else lease.addEventListener("abort", onLost, { once: true })
  return {
    signal: AbortSignal.any([caller, lost.signal]),
    lift() {
      lease.removeEventListener("abort", onLost)
      leave?.()
    },
  }
}

function fencedBody(
  upstream: ReadableStream<Uint8Array>,
  handle: { assert(): void },
  fence: TurnFence,
): ReadableStream<Uint8Array> {
  const { signal } = fence
  const reader = upstream.getReader()
  let abort = () => {}
  const clean = () => {
    signal.removeEventListener("abort", abort)
    fence.lift()
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => {
        clean()
        controller.error(new UpstreamAdmissionRefused("account replica ownership lost"))
        void reader.cancel().catch(() => {})
      }
      signal.addEventListener("abort", abort, { once: true })
      if (signal.aborted) abort()
    },
    async pull(controller) {
      try {
        handle.assert()
        const part = await reader.read()
        handle.assert()
        if (part.done) {
          clean()
          controller.close()
        } else controller.enqueue(part.value)
      } catch (error) {
        clean()
        controller.error(error)
        await reader.cancel(error).catch(() => {})
      }
    },
    async cancel(reason) {
      clean()
      await reader.cancel(reason)
    },
  })
}
