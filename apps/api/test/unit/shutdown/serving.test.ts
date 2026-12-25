import { describe, expect, test } from "bun:test"
import { createServing } from "../../../src/services/shutdown/serving"

const request = () => new Request("http://router/")

describe("a leaving listener", () => {
  test("closes the connection of every answer once it is leaving, and none before", async () => {
    let leaving = false
    const serving = createServing(
      async () => new Response("ok"),
      () => leaving,
    )
    expect((await serving.fetch(request(), null)).headers.get("connection")).toBeNull()
    leaving = true
    expect((await serving.fetch(request(), null)).headers.get("connection")).toBe("close")
  })

  test("an answer decided after the leaving began says it too, however early it was asked", async () => {
    let leaving = false
    const upstream = Promise.withResolvers<Response>()
    const serving = createServing(
      () => upstream.promise,
      () => leaving,
    )
    const pending = serving.fetch(request(), null)
    leaving = true
    upstream.resolve(new Response("ok"))
    expect((await pending).headers.get("connection")).toBe("close")
  })

  test("answered waits for the response of every accepted request, not for its body", async () => {
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const answers = [first.promise, second.promise]
    const serving = createServing(
      () => answers.shift() ?? new Response("late"),
      () => true,
    )
    const open = [serving.fetch(request(), null), serving.fetch(request(), null)]
    let settled = false
    const answered = serving.answered(60_000).then(() => {
      settled = true
    })
    first.resolve(new Response(new ReadableStream({ start() {} })))
    await open[0]
    await Bun.sleep(0)
    expect(settled).toBe(false)
    // A handler that throws is answered by the server: it holds nothing back either.
    second.reject(new Error("boom"))
    await expect(Promise.resolve(open[1])).rejects.toThrow("boom")
    await answered
    expect(settled).toBe(true)
  })

  test("a request that takes longer than the bound does not hold the rest back", async () => {
    const serving = createServing(
      () => new Promise<Response>(() => {}),
      () => true,
    )
    void serving.fetch(request(), null)
    await serving.answered(5)
  })
})
