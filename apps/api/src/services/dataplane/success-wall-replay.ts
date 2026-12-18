/**
 * The committed half of the success peek (`success-wall.ts`): the bytes it read, replayed, then the
 * rest of the upstream body pulled on demand — byte for byte, unbuffered (non-negotiable 10).
 */

/** The two calls the peek makes on a body reader, so both runtimes' reader types satisfy it. */
export interface BodyReader {
  read(): Promise<ReadResult>
  cancel(reason?: unknown): Promise<void>
}

export type ReadResult = { done: true; value?: undefined } | { done: false; value: Uint8Array }

/** The bytes the peek read, then the rest of the upstream, pulled only as the client reads. */
export function replay(
  held: readonly Uint8Array[],
  pending: Promise<ReadResult> | undefined,
  reader: BodyReader,
  ended: boolean,
): ReadableStream<Uint8Array> {
  let index = 0
  let carried = pending
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = held[index]
        if (chunk !== undefined) {
          index += 1
          controller.enqueue(chunk)
          return
        }
        if (ended) {
          controller.close()
          return
        }
        const read = carried ?? reader.read()
        carried = undefined
        const next = await read
        if (next.done) controller.close()
        else controller.enqueue(next.value)
      },
      cancel(reason) {
        return ended ? undefined : reader.cancel(reason)
      },
    },
    { highWaterMark: 0 },
  )
}
