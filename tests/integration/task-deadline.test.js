import cds from "@sap/cds"
import { GraphExecutor } from "../../srv/handlers/graph-executor.js"

describe("graph task deadlines", () => {
  const original = cds.env.agents?.quotas
  afterEach(() => {
    cds.env.agents.quotas = original
    vi.useRealTimers()
  })
  const stream = (signal, finishAfter) => ({
    async *stream(_input, config) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, finishAfter)
        config.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer)
            reject(new Error("aborted"))
          },
          { once: true },
        )
        if (signal) signal(config.signal)
      })
    },
  })
  const execute = (graph, signal) =>
    GraphExecutor.prototype._streamWithPublish.call(
      {},
      graph,
      {},
      {},
      { publish() {} },
      "task",
      "context",
      signal,
    )
  it("runs past five minutes when quotas are disabled", async () => {
    vi.useFakeTimers()
    cds.env.agents.quotas = false
    const result = execute(stream(null, 360_000))
    await vi.advanceTimersByTimeAsync(360_000)
    await expect(result).resolves.toEqual({ state: null, tokenCount: 0 })
  })
  it("still enforces an explicitly configured deadline", async () => {
    cds.env.agents.quotas = { maxExecutionTimePerTask: "5ms" }
    await expect(execute(stream(null, 100))).rejects.toMatchObject({ name: "TimeoutError" })
  })
  it("still supports external cancellation without a task deadline", async () => {
    cds.env.agents.quotas = false
    const controller = new AbortController()
    await expect(
      execute(
        stream(() => controller.abort(), 100),
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" })
  })
})
