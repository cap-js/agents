import cds from "@sap/cds"
cds.test(import.meta.dirname + "/../projects/bookshop")
import { BaseCheckpointSaver, uuid5 } from "@langchain/langgraph-checkpoint"
import { DeltaValue, END, START, StateGraph, StateSchema } from "@langchain/langgraph"
import { createAgent } from "langchain"
import { tool } from "@langchain/core/tools"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { AIMessage } from "@langchain/core/messages"
import { z } from "zod"
import { CdsCheckpointSaver } from "../../lib/protocol/persistence/checkpoint-saver.js"

const CHECKPOINTS = "cap.agent.Checkpoints"
const WRITES = "cap.agent.CheckpointWrites"

function runAs(userId, fn) {
  return cds.tx({ user: new cds.User({ id: userId }) }, fn)
}

function makeCheckpoint(id) {
  return {
    v: 1,
    id,
    ts: new Date().toISOString(),
    channel_versions: {},
    versions_seen: {},
    pending_sends: [],
    channel_values: {},
  }
}

async function seedCheckpoints(userId, threadId, count) {
  const saver = new CdsCheckpointSaver()
  const ids = []
  await runAs(userId, async () => {
    let config = { configurable: { thread_id: threadId, checkpoint_ns: "" } }
    for (let i = 0; i < count; i++) {
      const cp = makeCheckpoint(`cp-${userId}-${threadId}-${String(i).padStart(3, "0")}`)
      // eslint-disable-next-line no-await-in-loop
      config = await saver.put(config, cp, { step: i, source: "loop" })
      ids.push(cp.id)
    }
  })
  return ids
}

const DELTA_METADATA = (step) => ({
  step,
  source: "loop",
  delta_writes_versioned: true,
  counters_since_delta_snapshot: { messages: [step, step] },
})

class TwoToolCallsModel extends BaseChatModel {
  _llmType() {
    return "two-tool-calls"
  }
  bindTools() {
    return this
  }
  async _generate(messages) {
    const lastHuman = messages.map((m) => m.type).lastIndexOf("human")
    const answered = messages.slice(lastHuman).some((m) => m.type === "tool")
    const message = answered
      ? new AIMessage("done")
      : new AIMessage({
          content: "",
          tool_calls: ["a", "b"].map((q) => ({
            id: `call-${cds.utils.uuid()}`,
            name: "lookup",
            args: { q },
          })),
        })
    return { generations: [{ message, text: "" }] }
  }
}

describe("CdsCheckpointSaver", () => {
  const saver = new CdsCheckpointSaver()

  describe("list()", () => {
    it("returns checkpoints in descending order", async () => {
      const thread = `list-order-${cds.utils.uuid()}`
      const [id0, id1, id2] = await seedCheckpoints("alice", thread, 3)

      const results = []
      await runAs("alice", async () => {
        for await (const t of saver.list({
          configurable: { thread_id: thread },
        })) {
          results.push(t)
        }
      })

      expect(results.length).toBe(3)
      // Descending order: last seeded first
      expect(results[0].config.configurable.checkpoint_id).toBe(id2)
      expect(results[1].config.configurable.checkpoint_id).toBe(id1)
      expect(results[2].config.configurable.checkpoint_id).toBe(id0)
    })

    it("respects options.limit", async () => {
      const thread = `list-limit-${cds.utils.uuid()}`
      await seedCheckpoints("alice", thread, 10)

      const results = []
      await runAs("alice", async () => {
        for await (const t of saver.list({ configurable: { thread_id: thread } }, { limit: 3 })) {
          results.push(t)
        }
      })

      expect(results.length).toBe(3)
    })

    it("respects options.before for cursor pagination", async () => {
      const thread = `list-before-${cds.utils.uuid()}`
      const ids = await seedCheckpoints("alice", thread, 5)

      // ids[2] is the 3rd checkpoint; before it we expect ids[0] and ids[1]
      const beforeId = ids[2]
      const results = []
      await runAs("alice", async () => {
        for await (const t of saver.list(
          { configurable: { thread_id: thread } },
          { before: { configurable: { checkpoint_id: beforeId } } },
        )) {
          results.push(t)
        }
      })

      const returnedIds = results.map((r) => r.config.configurable.checkpoint_id)
      expect(
        returnedIds,
        "should return exactly the two checkpoints older than the cursor, newest-first",
      ).toEqual([ids[1], ids[0]])
    })

    it("isolates checkpoints by user (user B sees nothing from user A)", async () => {
      const thread = `list-isolation-${cds.utils.uuid()}`
      await seedCheckpoints("alice", thread, 3)

      const results = []
      await runAs("bob", async () => {
        for await (const t of saver.list({
          configurable: { thread_id: thread },
        })) {
          results.push(t)
        }
      })

      expect(results.length).toBe(0)
    })

    it("yields checkpoint and parentConfig correctly", async () => {
      const thread = `list-parent-${cds.utils.uuid()}`
      const ids = await seedCheckpoints("alice", thread, 2)

      const results = []
      await runAs("alice", async () => {
        for await (const t of saver.list({
          configurable: { thread_id: thread },
        })) {
          results.push(t)
        }
      })

      // Most recent (ids[1]) has ids[0] as parent
      const latest = results.find((r) => r.config.configurable.checkpoint_id === ids[1])
      expect(latest, "latest checkpoint must be present").toBeTruthy()
      expect(latest.parentConfig?.configurable?.checkpoint_id).toBe(ids[0])
    })

    it("streams beyond a single batch without imposing a default cap", async () => {
      // Seeds more than the internal BATCH_SIZE (100) to exercise cursor-paged
      // batching across multiple SELECTs.
      const thread = `list-unbounded-${cds.utils.uuid()}`
      const seeded = 150
      await seedCheckpoints("alice", thread, seeded)

      let count = 0
      await runAs("alice", async () => {
        for await (const _ of saver.list({
          configurable: { thread_id: thread },
        })) {
          count++
        }
      })

      expect(count, "should yield every seeded checkpoint").toBe(seeded)
    })
  })

  describe("deleteThread()", () => {
    it("deletes only the requesting user's checkpoints", async () => {
      const thread = `delete-isolation-${cds.utils.uuid()}`
      await seedCheckpoints("alice", thread, 2)
      await seedCheckpoints("bob", thread, 2)

      // Alice deletes her checkpoints for the thread
      await runAs("alice", () => saver.deleteThread(thread))

      // Alice's checkpoints are gone
      const aliceRows = await runAs("alice", () =>
        SELECT.from(CHECKPOINTS).where({
          thread_id: thread,
          createdBy: "alice",
        }),
      )
      expect(aliceRows.length).toBe(0)

      // Bob's checkpoints are intact
      const bobRows = await runAs("bob", () =>
        SELECT.from(CHECKPOINTS).where({ thread_id: thread, createdBy: "bob" }),
      )
      expect(bobRows.length).toBe(2)
    })

    it("deletes associated writes for the user", async () => {
      const thread = `delete-writes-${cds.utils.uuid()}`
      await seedCheckpoints("alice", thread, 2)

      await runAs("alice", () => saver.deleteThread(thread))

      const writeRows = await SELECT.from(WRITES).where({ thread_id: thread })
      expect(writeRows.length).toBe(0)
    })
  })

  describe("getDeltaChannelHistory()", () => {
    async function seedThread(thread, { count, snapshots = [], forkAt }) {
      const ids = []
      await runAs("alice", async () => {
        let config = { configurable: { thread_id: thread, checkpoint_ns: "" } }
        for (let i = 0; i < count; i++) {
          const cp = makeCheckpoint(`cp-${thread}-${String(i).padStart(4, "0")}`)
          if (snapshots.includes(i)) cp.channel_values.messages = [`snapshot-${i}`]
          cp.channel_values.other = i
          // eslint-disable-next-line no-await-in-loop
          config = await saver.put(config, cp, DELTA_METADATA(i))
          ids.push(cp.id)
          // eslint-disable-next-line no-await-in-loop
          await saver.putWrites(
            config,
            [
              ["messages", [`m${i}a`]],
              ["other", i],
              ["messages", [`m${i}b`]],
            ],
            `task-${i}`,
          )
          if (i === forkAt) {
            const fork = makeCheckpoint(`cp-${thread}-fork`)
            // eslint-disable-next-line no-await-in-loop
            const forkConfig = await saver.put(config, fork, DELTA_METADATA(i + 1))
            // eslint-disable-next-line no-await-in-loop
            await saver.putWrites(forkConfig, [["messages", ["fork"]]], "task-fork")
            ids.push(fork.id)
          }
        }
      })
      return ids
    }

    const historyOf = (thread, id, channels = ["messages"]) =>
      runAs("alice", async () => {
        const config = {
          configurable: {
            thread_id: thread,
            checkpoint_ns: "",
            checkpoint_id: id,
          },
        }
        const base = vi.spyOn(BaseCheckpointSaver.prototype, "getDeltaChannelHistory")
        try {
          const mine = await saver.getDeltaChannelHistory({ config, channels })
          const fellBack = base.mock.calls.length > 0
          const reference = await BaseCheckpointSaver.prototype.getDeltaChannelHistory.call(saver, {
            config,
            channels,
          })
          return { mine, reference, fellBack }
        } finally {
          base.mockRestore()
        }
      })

    it("returns the writes since the nearest stored value, like the reference walk", async () => {
      const thread = `delta-seed-${cds.utils.uuid()}`
      const ids = await seedThread(thread, { count: 8, snapshots: [2, 5] })
      const { mine, reference, fellBack } = await historyOf(thread, ids[7])
      expect(mine).toEqual(reference)
      expect(fellBack).toBe(false)
      expect(mine.messages.seed).toEqual(["snapshot-5"])
      expect(mine.messages.writes.map((w) => w[2][0])).toEqual(["m5a", "m5b", "m6a", "m6b"])
    })

    it("replays from the root when there is no stored value", async () => {
      const thread = `delta-root-${cds.utils.uuid()}`
      const ids = await seedThread(thread, { count: 4 })
      const { mine, reference, fellBack } = await historyOf(thread, ids[3], ["messages", "other"])
      expect(mine).toEqual(reference)
      expect(fellBack).toBe(false)
      expect(mine.messages.seed).toBeUndefined()
      expect(mine.messages.writes.length).toBe(6)
    })

    it("only follows the parent chain of the target, not forks", async () => {
      const thread = `delta-fork-${cds.utils.uuid()}`
      const ids = await seedThread(thread, { count: 5, forkAt: 1 })
      const { mine, reference, fellBack } = await historyOf(thread, ids[4])
      expect(mine).toEqual(reference)
      expect(fellBack).toBe(false)
      expect(mine.messages.writes.map((w) => w[2][0])).not.toContain("fork")
    })

    it("is empty for the first checkpoint", async () => {
      const thread = `delta-first-${cds.utils.uuid()}`
      const ids = await seedThread(thread, { count: 2 })
      const { mine, reference, fellBack } = await historyOf(thread, ids[0])
      expect(mine).toEqual(reference)
      expect(fellBack).toBe(false)
      expect(mine.messages.writes).toEqual([])
    })

    it("walks across several pages of checkpoints", async () => {
      const thread = `delta-pages-${cds.utils.uuid()}`
      const ids = await seedThread(thread, { count: 230, snapshots: [3] })
      const { mine, reference, fellBack } = await historyOf(thread, ids[229])
      expect(mine).toEqual(reference)
      expect(fellBack).toBe(false)
      expect(mine.messages.seed).toEqual(["snapshot-3"])
      expect(mine.messages.writes.length).toBe(2 * (229 - 3))
    })

    it("falls back to the reference walk for checkpoints stored without value_channels", async () => {
      const thread = `delta-legacy-${cds.utils.uuid()}`
      const ids = await seedThread(thread, { count: 4, snapshots: [1] })
      await UPDATE(CHECKPOINTS).set({ value_channels: null }).where({ thread_id: thread })
      const { mine, reference, fellBack } = await historyOf(thread, ids[3])
      expect(mine).toEqual(reference)
      expect(fellBack).toBe(true)
      expect(mine.messages.seed).toEqual(["snapshot-1"])
    })
  })

  describe("putWrites()", () => {
    it("reconstructs parallel delta-channel writes in the same order as live execution", async () => {
      const State = new StateSchema({
        history: new DeltaValue(
          z.array(z.string()).default(() => []),
          {
            inputSchema: z.string(),
            reducer: (current, writes) => [...current, ...writes],
          },
        ),
      })
      const graph = new StateGraph(State)
        .addNode("a", () => ({ history: "a" }))
        .addNode("b", () => ({ history: "b" }))
        .addEdge(START, "a")
        .addEdge(START, "b")
        .addEdge("a", END)
        .addEdge("b", END)
        .compile({ checkpointer: new CdsCheckpointSaver() })
      await runAs("alice", async () => {
        const config = { configurable: { thread_id: "delta-parallel-" + cds.utils.uuid() } }
        const live = await graph.invoke({}, config)
        expect(live.history).toEqual(["a", "b"])
        expect((await graph.getState(config)).values.history).toEqual(live.history)
      })
    })

    const special = ["__interrupt__", [{ value: "approve?" }]]
    const regular = ["messages", ["hi"]]

    async function store(fresh, thread, metadata, { taskId = "task-1", beforePut = true } = {}) {
      const cpId = cds.utils.uuid() // LangGraph's checkpoint ids are uuids
      if (typeof taskId === "function") taskId = taskId(cpId)
      return runAs("alice", async () => {
        const base = { configurable: { thread_id: thread, checkpoint_ns: "" } }
        if (beforePut) await fresh.put(base, makeCheckpoint(cpId), metadata)
        const config = {
          configurable: { ...base.configurable, checkpoint_id: cpId },
        }
        await fresh.putWrites(config, [regular, special], taskId)
        return (await SELECT.from(WRITES).where({ thread_id: thread })).map((r) => r.channel).sort()
      })
    }

    it("persists only special writes of a graph without delta channels", async () => {
      const channels = await store(new CdsCheckpointSaver(), `w-plain-${cds.utils.uuid()}`, {
        step: 0,
        source: "loop",
      })
      expect(channels).toEqual(["__interrupt__"])
    })

    it("rejects a malformed checkpoint id when classifying input writes", async () => {
      const fresh = new CdsCheckpointSaver()
      const thread = `w-invalid-${cds.utils.uuid()}`
      await runAs("alice", async () => {
        const base = { configurable: { thread_id: thread, checkpoint_ns: "" } }
        await fresh.put(base, makeCheckpoint("not-a-uuid"), { step: 0, source: "loop" })
        const config = {
          configurable: { ...base.configurable, checkpoint_id: "not-a-uuid" },
        }

        await expect(fresh.putWrites(config, [regular, special], "task-1")).rejects.toThrow()
        expect(await SELECT.from(WRITES).where({ thread_id: thread })).toEqual([])
      })
    })

    it("persists all writes of a graph with delta channels", async () => {
      const channels = await store(
        new CdsCheckpointSaver(),
        `w-delta-${cds.utils.uuid()}`,
        DELTA_METADATA(0),
      )
      expect(channels).toEqual(["__interrupt__", "messages"])
    })

    it("persists all writes of a namespace it has not seen yet", async () => {
      const channels = await store(
        new CdsCheckpointSaver(),
        `w-unknown-${cds.utils.uuid()}`,
        null,
        {
          beforePut: false,
        },
      )
      expect(channels).toEqual(["__interrupt__", "messages"])
    })

    it("persists all writes of a plain graph for the writes of a Command or the graph input", async () => {
      const thread = `w-input-${cds.utils.uuid()}`
      const plain = { step: 0, source: "loop" }
      const command = await store(new CdsCheckpointSaver(), thread, plain, {
        taskId: "00000000-0000-0000-0000-000000000000",
      })
      expect(command).toEqual(["__interrupt__", "messages"])
      const thread2 = `w-input2-${cds.utils.uuid()}`
      const input = await store(new CdsCheckpointSaver(), thread2, plain, {
        taskId: (cpId) => uuid5("__input__", cpId),
      })
      expect(input).toEqual(["__interrupt__", "messages"])
    })

    it("persists no regular writes of a plain agent, on a new thread and on the next turn", async () => {
      const lookup = tool(async ({ q }) => `result ${q}`, {
        name: "lookup",
        description: "lookup",
        schema: z.object({ q: z.string() }),
      })
      const agent = createAgent({
        model: new TwoToolCallsModel({}),
        tools: [lookup],
        checkpointer: new CdsCheckpointSaver(),
      })
      const thread = `w-agent-${cds.utils.uuid()}`
      await runAs("alice", async () => {
        for (const turn of [1, 2]) {
          // eslint-disable-next-line no-await-in-loop
          await agent.invoke(
            { messages: [{ role: "user", content: `turn ${turn}` }] },
            { configurable: { thread_id: thread } },
          )
          // eslint-disable-next-line no-await-in-loop
          const rows = await SELECT.from(WRITES)
            .columns("channel", "idx")
            .where({ thread_id: thread })
          expect(rows.filter((r) => r.idx >= 0)).toEqual([])
        }
      })
    })
  })
})
