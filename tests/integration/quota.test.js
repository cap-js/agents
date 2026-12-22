import cds from "@sap/cds"
import {
  captured,
  setup,
  teardown,
  resetCapture,
  createSendMessage,
} from "../utils/telemetry-utils.js"

process.env.CDS_TEST_SILENT = "false"
setup()

const { POST, axios } = cds.test(import.meta.dirname + "/../projects/bookshop")
const sendMessage = createSendMessage(POST)

describe("@cap-js/agents - Quota enforcement", () => {
  axios.defaults.validateStatus = () => true
  after(teardown)
  beforeEach(resetCapture)

  let originalQuotas

  before(() => {
    originalQuotas = { ...cds.env.agents.quotas }
  })

  afterEach(() => {
    // Restore quotas config after each test
    Object.assign(cds.env.agents.quotas, originalQuotas)
  })

  describe("quotaEnforcerAtStart", () => {
    it("should allow request when within quota limits", async () => {
      const res = await sendMessage("graph-book", "Show me books")
      expect(res.status).toBe(200)
      expect(res.data.result).not.toBe(undefined)
      expect(res.data.result.status.state).toBe("completed")
    })

    it("should return 429 when maxTasksPerHourPerUser is exceeded", async () => {
      cds.env.agents.quotas.maxTasksPerHourPerUser = 0

      const res = await sendMessage("graph-book", "Should reject")
      expect(res.status).toBe(429)
      expect(res.data.error).not.toBe(undefined)
      expect(res.data.error.message).toMatch(/tasks per hour per user/)
      // Retry-After should be seconds until next hour
      const retryAfter = parseInt(res.headers["retry-after"])
      expect(retryAfter > 0, `expected ${retryAfter} > 0`).toBeTruthy()
      expect(retryAfter <= 3600).toBeTruthy()
    })

    it("should return 429 when maxTasksPerHour is exceeded", async () => {
      cds.env.agents.quotas.maxTasksPerHour = 0

      const res = await sendMessage("graph-book", "Should reject")
      expect(res.status).toBe(429)
      expect(res.headers["retry-after"]).not.toBe(undefined)
      expect(res.data.error.message).toMatch(/tasks per hour/)
    })

    it("should return 429 when maxConcurrentTasks is exceeded", async () => {
      cds.env.agents.quotas.maxConcurrentTasks = 0

      const res = await sendMessage("graph-book", "Should reject")
      expect(res.status).toBe(429)
      // Concurrent limit → short retry (30s)
      expect(res.headers["retry-after"]).toBe("30")
      expect(res.data.error.message).toMatch(/concurrent tasks/)
    })

    it("should return 429 when maxToolCallsPerHour is exceeded", async () => {
      cds.env.agents.quotas.maxToolCallsPerHour = 0

      const res = await sendMessage("graph-book", "Should reject")
      expect(res.status).toBe(429)
      expect(res.data.error.message).toMatch(/tool calls per hour/)
    })

    it("should return 429 when maxLLMTokensPerDay is exceeded", async () => {
      cds.env.agents.quotas.maxLLMTokensPerDay = 0

      const res = await sendMessage("graph-book", "Should reject")
      expect(res.status).toBe(429)
      // Daily limit → retry at midnight
      const retryAfter = parseInt(res.headers["retry-after"])
      expect(retryAfter > 0, `expected ${retryAfter} > 0`).toBeTruthy()
      expect(retryAfter <= 86400).toBeTruthy()
      expect(res.data.error.message).toMatch(/LLM tokens/)
    })

    it("should include Retry-After header with specific values", async () => {
      cds.env.agents.quotas.maxConcurrentTasksPerUser = 0

      const res = await sendMessage("graph-book", "Check header")
      expect(res.status).toBe(429)
      // Concurrent per-user → short retry (30s)
      expect(res.headers["retry-after"]).toBe("30")
    })

    it("should include JSON-RPC error code -32029", async () => {
      cds.env.agents.quotas.maxTasksPerHour = 0

      const res = await sendMessage("graph-book", "Check error code")
      expect(res.data.error.code).toBe(-32029)
    })
  })

  describe("maxIncomingMessageLength", () => {
    it("should reject messages exceeding maxIncomingMessageLength with 400", async () => {
      cds.env.agents.quotas.maxIncomingMessageLength = 10

      const res = await sendMessage("graph-book", "This message is longer than ten characters")
      expect(res.status).toBe(400)
      expect(res.data.error.code).toBe(-32029)
      expect(res.data.error.message).toMatch(/must not exceed/)
    })

    it("should allow messages within maxIncomingMessageLength", async () => {
      cds.env.agents.quotas.maxIncomingMessageLength = 5000

      const res = await sendMessage("graph-book", "Short message")
      expect(res.status).toBe(200)
      expect(res.data.result?.status?.state).toBe("completed")
    })
  })

  describe("quotaEnforcerMiddleware (e2e)", () => {
    it("should cancel task when maxLLMInvocationsPerTask exceeded during graph execution", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 2

      const res = await sendMessage("looping", "trigger loop")
      expect(res.status).toBe(200)
      expect(res.data.result).not.toBe(undefined)
      expect(res.data.result.status.state).toBe("canceled")
      expect(res.data.result.status.message.parts[0].text).toBeTruthy()
    })

    it("resets quota counters for a new task in an existing conversation", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 1
      const contextId = cds.utils.uuid()

      const limited = await sendMessage("looping", "trigger loop", { contextId })
      expect(limited.data.result.status.state).toBe("canceled")
      expect(limited.data.result.status.message.parts[0].text).toBeTruthy()

      const nextTask = await sendMessage("looping", "single response", { contextId })
      expect(nextTask.data.result.status.state).toBe("completed")
      expect(nextTask.data.result.status.message.parts[0].text).not.toMatch(/quota exceeded/i)
    })

    it("should cancel task when maxToolCallsPerTask exceeded during graph execution", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 100 // high — won't trigger
      cds.env.agents.quotas.maxToolCallsPerTask = 1

      const res = await sendMessage("looping", "trigger tool limit")
      expect(res.status).toBe(200)
      expect(res.data.result).not.toBe(undefined)
      expect(res.data.result.status.state).toBe("canceled")
      expect(res.data.result.status.message.parts[0].text).toBeTruthy()
    })

    it("should cancel task when maxLLMTokensPerTask exceeded during graph execution", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 100
      cds.env.agents.quotas.maxToolCallsPerTask = 100
      cds.env.agents.quotas.maxLLMTokensPerTask = 150 // agent adds 100 tokens per iteration → exceeds after 2nd

      const res = await sendMessage("looping", "trigger token limit")
      expect(res.status).toBe(200)
      expect(res.data.result).not.toBe(undefined)
      expect(res.data.result.status.state).toBe("canceled")
      expect(res.data.result.status.message.parts[0].text).toBeTruthy()
    })

    it("should cancel when per-task limits are exceeded with looping model", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 3
      cds.env.agents.quotas.maxToolCallsPerTask = 100
      cds.env.agents.quotas.maxLLMTokensPerTask = 100000

      const res = await sendMessage("looping", "limited loop")
      expect(res.status).toBe(200)
      expect(res.data.result).not.toBe(undefined)
      // Looping model always exceeds invocation limit → canceled
      expect(res.data.result.status.state).toBe("canceled")
    })
  })

  describe("quotaEnforcerMiddleware (unit)", () => {
    let quotaEnforcerMiddleware

    before(async () => {
      quotaEnforcerMiddleware = (await import("../../lib/agents/middleware/quota-enforcer.js"))
        .quotaEnforcerMiddleware
    })

    it("should return middleware with afterModel hook", async () => {
      const [mw] = await quotaEnforcerMiddleware()
      expect(mw.name).toBe("agentQuotaEnforcerMiddleware")
      expect(mw.afterModel).not.toBe(undefined)
      expect(typeof mw.afterModel.hook).toBe("function")
    })

    it("afterModel hook should throw when maxLLMInvocationsPerTask exceeded", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 2
      const [mw] = await quotaEnforcerMiddleware()
      const { AIMessage } = await import("@langchain/core/messages")
      const state = {
        runModelCallCount: 5,
        runTokenCount: 0,
        runToolCallCount: 0,
        messages: [
          new AIMessage({
            content: "test",
            usage_metadata: { input_tokens: 10, output_tokens: 5 },
          }),
        ],
      }
      expect(() => mw.afterModel.hook(state)).toThrow(/LLM call limit exceeded/)
    })

    it("afterModel hook should throw when maxLLMTokensPerTask exceeded", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 100
      cds.env.agents.quotas.maxLLMTokensPerTask = 500
      const [mw] = await quotaEnforcerMiddleware()
      const { AIMessage } = await import("@langchain/core/messages")
      const state = {
        runModelCallCount: 0,
        runTokenCount: 600,
        runToolCallCount: 0,
        messages: [
          new AIMessage({
            content: "test",
            usage_metadata: { input_tokens: 10, output_tokens: 5 },
          }),
        ],
      }
      expect(() => mw.afterModel.hook(state)).toThrow(/Token limit exceeded/)
    })

    it("afterModel hook should throw when maxToolCallsPerTask exceeded", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 100
      cds.env.agents.quotas.maxLLMTokensPerTask = 100000
      cds.env.agents.quotas.maxToolCallsPerTask = 5
      const [mw] = await quotaEnforcerMiddleware()
      const { AIMessage } = await import("@langchain/core/messages")
      const state = {
        runModelCallCount: 0,
        runTokenCount: 0,
        runToolCallCount: 10,
        messages: [
          new AIMessage({
            content: "test",
            tool_calls: [{ name: "a" }, { name: "b" }],
            usage_metadata: { input_tokens: 10, output_tokens: 5 },
          }),
        ],
      }
      expect(() => mw.afterModel.hook(state)).toThrow(/Tool call limit exceeded/)
    })

    it("afterModel hook should return updated counts when within limits", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 100
      cds.env.agents.quotas.maxLLMTokensPerTask = 100000
      cds.env.agents.quotas.maxToolCallsPerTask = 100
      const [mw] = await quotaEnforcerMiddleware()
      const { AIMessage } = await import("@langchain/core/messages")
      const state = {
        runModelCallCount: 0,
        runTokenCount: 0,
        runToolCallCount: 0,
        messages: [
          new AIMessage({
            content: "test",
            tool_calls: [{ name: "a" }],
            usage_metadata: { input_tokens: 10, output_tokens: 5 },
          }),
        ],
      }
      const result = mw.afterModel.hook(state)
      expect(result.runModelCallCount).toBe(1)
      expect(result.runTokenCount).toBe(15)
      expect(result.runToolCallCount).toBe(1)
    })
  })

  describe("usage tracking on task record", () => {
    it("should write agentService to task record after completion", async () => {
      const res = await sendMessage("graph-book", "Track usage")
      expect(res.status).toBe(200)
      expect(res.data.result.status.state).toBe("completed")

      // Usage update runs in cds.spawn — wait for it
      await new Promise((r) => setTimeout(r, 200))

      const taskId = res.data.result.id
      const row = await SELECT.one.from("cap.agent.Tasks").where({ taskId })
      expect(row).not.toBe(undefined)
      expect(row.agentService).toBe("GraphBookService")
    })

    it("should write usageToolCalls to task record when graph tracks it", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 3
      const res = await sendMessage("looping", "Track tools")

      expect(res.data.result.status.state).toBe("canceled")

      await new Promise((r) => setTimeout(r, 200))

      const taskId = res.data.result.id
      const row = await SELECT.one.from("cap.agent.Tasks").where({ taskId })
      expect(row).not.toBe(undefined)
      expect(row.agentService).toBe("LoopingService")
      expect(
        row.usageToolCalls >= 1,
        `expected usageToolCalls >= 1, got ${row.usageToolCalls}`,
      ).toBeTruthy()
    })

    it("should write usage fields even when task fails", async () => {
      cds.env.agents.quotas.maxLLMInvocationsPerTask = 2
      const res = await sendMessage("looping", "Fail and track")

      expect(res.data.result.status.state).toBe("canceled")

      await new Promise((r) => setTimeout(r, 200))

      const taskId = res.data.result.id
      const row = await SELECT.one.from("cap.agent.Tasks").where({ taskId })
      expect(row).not.toBe(undefined)
      expect(row.agentService).toBe("LoopingService")
      expect(
        row.usageLlmTokens >= 100,
        `expected usageLlmTokens >= 100, got ${row.usageLlmTokens}`,
      ).toBeTruthy()
      expect(
        row.usageToolCalls >= 1,
        `expected usageToolCalls >= 1, got ${row.usageToolCalls}`,
      ).toBeTruthy()
    })

    it("should not re-count earlier tasks of the same conversation", async () => {
      const send = (contextId) =>
        POST("/a2a/looping/", {
          jsonrpc: "2.0",
          id: 1,
          method: "message/send",
          params: {
            message: {
              kind: "message",
              messageId: cds.utils.uuid(),
              role: "user",
              parts: [{ kind: "text", text: "single response" }],
              contextId,
            },
          },
        })
      const first = await send()
      const second = await send(first.data.result.contextId)

      await new Promise((r) => setTimeout(r, 200))

      const firstTask = await SELECT.one
        .from("cap.agent.Tasks")
        .where({ taskId: first.data.result.id })
      expect(Number(firstTask.usageLlmTokens)).toBe(100)

      const secondTask = await SELECT.one
        .from("cap.agent.Tasks")
        .where({ taskId: second.data.result.id })
      expect(Number(secondTask.usageLlmTokens)).toBe(100)
    })
  })

  describe("gauge metrics", () => {
    it("should compute active users and report gauge via metrics flush", async () => {
      await sendMessage("graph-book", "user activity 1")
      await sendMessage("graph-book", "user activity 2")

      const { computeGaugeMetrics } = await import("../../lib/telemetry/gauge-metrics.js")
      await computeGaugeMetrics()

      // Flush metrics — ObservableGauge callback should report cached values
      const { metrics } = await import("@opentelemetry/api")
      const meterProvider = metrics.getMeterProvider()
      if (typeof meterProvider.forceFlush !== "function") return // skip if no SDK MeterProvider
      await meterProvider.forceFlush()

      // Captured console output should contain active_users gauge
      const output = captured.join("")
      expect(output).toMatch(/active_users/)
      expect(output).toMatch(/GraphBookService/)
    })

    it("should report conversation count and average conversation length", async () => {
      const agentService = `GaugeMetricsTest-${cds.utils.uuid()}`
      const contextA = cds.utils.uuid()
      const contextB = cds.utils.uuid()
      await INSERT.into("cap.agent.Tasks").entries([
        {
          taskId: cds.utils.uuid(),
          contextId: contextA,
          agentService,
          state: "completed",
          data: "{}",
        },
        {
          taskId: cds.utils.uuid(),
          contextId: contextA,
          agentService,
          state: "completed",
          data: "{}",
        },
        {
          taskId: cds.utils.uuid(),
          contextId: contextB,
          agentService,
          state: "completed",
          data: "{}",
        },
      ])

      const { computeGaugeMetrics, observeConversationCount, observeAverageConversationLength } =
        await import("../../lib/telemetry/gauge-metrics.js")
      await computeGaugeMetrics()

      const counts = []
      observeConversationCount({ observe: (value, attrs) => counts.push({ value, attrs }) })
      const lengths = []
      observeAverageConversationLength({
        observe: (value, attrs) => lengths.push({ value, attrs }),
      })

      expect(counts.find((entry) => entry.attrs["agent.service"] === agentService)?.value).toBe(2)
      expect(lengths.find((entry) => entry.attrs["agent.service"] === agentService)?.value).toBe(
        1.5,
      )
    })

    it("should compute metrics after a new A2A task", async () => {
      // Create tasks to establish known state
      await sendMessage("graph-book", "from user A")
      await sendMessage("graph-book", "from user A again")

      // GraphExecutor triggers a tenant-bound async computation after task insert.
      await new Promise((r) => setTimeout(r, 100))

      // Flush metrics — registered gauge callbacks report cached values
      const { metrics } = await import("@opentelemetry/api")
      const meterProvider = metrics.getMeterProvider()
      if (typeof meterProvider.forceFlush !== "function") return // skip if no SDK MeterProvider
      captured.length = 0
      await meterProvider.forceFlush()

      const output = captured.join("")
      expect(output).toMatch(/active_users/)
      expect(output).toMatch(/agent.conversations/)
      expect(output).toMatch(/agent.conversation.length.avg/)
      expect(output).toMatch(/GraphBookService/)
      // Same user sent both messages → distinct user count should be 1
      expect(output).toMatch(/value: 1/)
    })

    it("should parse interval strings correctly", async () => {
      const parseInterval = cds.utils.ms4
      expect(parseInterval("24h")).toBe(24 * 3600000)
      expect(parseInterval("30m")).toBe(30 * 60000)
      expect(parseInterval("60s")).toBe(60000)
      expect(parseInterval("5000ms")).toBe(5000)
      expect(parseInterval(10000)).toBe(10000)
      expect(parseInterval("1d")).toBe(86400000)
      expect(parseInterval("1h")).toBe(3600000)
      expect(parseInterval("1 hour")).toBe(3600000)
      expect(parseInterval("24 hours")).toBe(24 * 3600000)
      expect(parseInterval("24h")).toBe(24 * 3600000)
      expect(parseInterval("1m")).toBe(60000)
      expect(parseInterval("1 minute")).toBe(60000)
      expect(parseInterval("30 minutes")).toBe(30 * 60000)
      expect(parseInterval("30 min")).toBe(30 * 60000)
      expect(parseInterval("60s")).toBe(60000)
      expect(parseInterval("60 seconds")).toBe(60000)
      expect(parseInterval("1 second")).toBe(1000)
      expect(parseInterval("1 sec")).toBe(1000)
      expect(parseInterval("1s")).toBe(1000)
      expect(parseInterval("5000ms")).toBe(5000)
      expect(parseInterval("5000 ms")).toBe(5000)
      expect(parseInterval(10000)).toBe(10000)
      expect(parseInterval("1d")).toBe(86400000)
      expect(parseInterval("1 day")).toBe(86400000)
      expect(parseInterval("2 days")).toBe(2 * 86400000)
      expect(parseInterval("1 week")).toBe(7 * 86400000)
      expect(parseInterval("2 weeks")).toBe(2 * 7 * 86400000)
    })
  })

  describe("quotas config", () => {
    it("should have all expected quotas limits defined", () => {
      const quotas = cds.env.agents.quotas
      expect(cds.env.agents?.quotas).not.toBe(undefined)
      expect(
        quotas.maxConcurrentTasks > 0,
        `expected ${quotas.maxConcurrentTasks} > 0`,
      ).toBeTruthy()
      expect(
        quotas.maxConcurrentTasksPerUser > 0,
        `expected ${quotas.maxConcurrentTasksPerUser} > 0`,
      ).toBeTruthy()
      expect(quotas.maxTasksPerHour > 0, `expected ${quotas.maxTasksPerHour} > 0`).toBeTruthy()
      expect(
        quotas.maxTasksPerHourPerUser > 0,
        `expected ${quotas.maxTasksPerHourPerUser} > 0`,
      ).toBeTruthy()
      expect(
        quotas.maxLLMTokensPerDay > 0,
        `expected ${quotas.maxLLMTokensPerDay} > 0`,
      ).toBeTruthy()
      expect(
        quotas.maxToolCallsPerHour > 0,
        `expected ${quotas.maxToolCallsPerHour} > 0`,
      ).toBeTruthy()
      expect(
        quotas.maxToolCallsPerTask > 0,
        `expected ${quotas.maxToolCallsPerTask} > 0`,
      ).toBeTruthy()
      expect(
        quotas.maxLLMInvocationsPerTask > 0,
        `expected ${quotas.maxLLMInvocationsPerTask} > 0`,
      ).toBeTruthy()
      expect(
        quotas.maxLLMTokensPerTask > 0,
        `expected ${quotas.maxLLMTokensPerTask} > 0`,
      ).toBeTruthy()
      expect(
        quotas.maxExecutionTimePerTask,
        `expected maxExecutionTimePerTask to be defined`,
      ).toBeTruthy()
    })
  })
})
