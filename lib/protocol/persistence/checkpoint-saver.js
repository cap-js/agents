/* eslint-disable no-await-in-loop */
import cds from "@sap/cds"
import {
  BaseCheckpointSaver,
  WRITES_IDX_MAP,
  compareWritesSortKeys,
  copyCheckpoint,
  getCheckpointId,
  isDeltaSnapshot,
  uuid5,
  writesSortKey,
} from "@langchain/langgraph-checkpoint"

const LOG = cds.log("agents")

const toUtf8String = (bytes) => Buffer.from(bytes).toString("utf-8")

const DELTA_NAMESPACES = Symbol("deltaNamespaces")
// LangGraph's task ids for the writes of a Command and of the graph input (not exported)
const NULL_TASK_ID = "00000000-0000-0000-0000-000000000000"
const INPUT_TASK_NAME = "__input__"

function isInputTask(taskId, checkpoint_id) {
  return taskId === uuid5(INPUT_TASK_NAME, checkpoint_id)
}

function isDeltaCheckpoint(checkpoint, metadata) {
  return (
    metadata?.delta_writes_versioned === true ||
    Object.keys(metadata?.counters_since_delta_snapshot ?? {}).length > 0 ||
    Object.values(checkpoint?.channel_values ?? {}).some(isDeltaSnapshot)
  )
}

const DELTA_HISTORY_PAGE_SIZE = 100

const CHECKPOINTS = "cap.agent.Checkpoints"
const WRITES = "cap.agent.CheckpointWrites"

const ASSOC_TYPES = new Set(["cds.Association", "cds.Composition"])

function scalarColumnsOf(entityName) {
  return Object.entries(cds.model.definitions[entityName].elements)
    .filter(([, e]) => !ASSOC_TYPES.has(e.type))
    .map(([name]) => name)
}

// Replay writes in the same task-path order as live execution. Legacy and input writes
// have no path and sort first.
const byWriteOrder = (a, b) =>
  compareWritesSortKeys(
    writesSortKey(a.task_path ?? "", a.task_id, a.idx),
    writesSortKey(b.task_path ?? "", b.task_id, b.idx),
  )

const resolveUserId = () => {
  const id = cds.context?.user?.id
  if (!id)
    LOG.warn("cds.context missing or has no user — checkpoint query falls back to 'anonymous'")
  return id ?? "anonymous"
}

/**
 * CDS entity-backed LangGraph checkpoint saver.
 *
 * Persists graph state to cap.agent.Checkpoints and cap.agent.CheckpointWrites,
 * enabling multi-turn conversations.
 *
 * Implements BaseCheckpointSaver from @langchain/langgraph-checkpoint.
 * Uses inherited JsonPlusSerializer (this.serde) to handle LangChain-specific
 * types (messages, tool calls, etc.).
 *
 * Writes: only special ones (interrupts, errors) are persisted, except for graphs with a
 * DeltaChannel, which are rebuilt from all of them. Never only some of a task's: on resume
 * LangGraph treats a task with stored writes as done.
 */
export class CdsCheckpointSaver extends BaseCheckpointSaver {
  constructor(serde) {
    super(serde)
  }

  _markDelta(config, checkpoint_ns, checkpoint, metadata) {
    const namespaces = config.configurable[DELTA_NAMESPACES]
    namespaces.set(
      checkpoint_ns,
      namespaces.get(checkpoint_ns) || isDeltaCheckpoint(checkpoint, metadata),
    )
  }

  /**
   * Find the checkpoint namespace holding the most recent checkpoint for a
   * thread. LangGraph writes the root graph state under checkpoint_ns=""; but a
   * graph whose final node runs in a nested namespace (e.g. a custom StateGraph
   * with a "tools" node) may only leave state under that nested ns. Callers that
   * recover final state from the checkpoint can use this to locate the right ns
   * when the default "" lookup misses. Returns undefined if the thread has none.
   */
  async latestNamespace(thread_id) {
    if (!thread_id) return undefined
    const row = await SELECT.one
      .from(CHECKPOINTS)
      .columns("checkpoint_ns")
      .where({ thread_id, createdBy: resolveUserId() })
      .orderBy("checkpoint_id desc")
    return row?.checkpoint_ns
  }

  /**
   * Load a checkpoint for a thread.
   * If checkpoint_id in config -> load that exact checkpoint.
   * Otherwise -> load latest (checkpoint_id is UUID6, time-ordered, so desc = latest).
   * Also loads associated CheckpointWrites (LangGraph expects them in the tuple).
   */
  async getTuple(config) {
    const thread_id = config.configurable?.thread_id
    if (!thread_id) return undefined
    // Create the shared map before LangGraph copies this config, even for a new thread.
    config.configurable[DELTA_NAMESPACES] ??= new Map()
    const checkpoint_ns = config.configurable?.checkpoint_ns ?? ""
    const checkpoint_id = getCheckpointId(config)

    let row
    if (checkpoint_id) {
      row = await SELECT.one
        .from(CHECKPOINTS)
        .columns(...scalarColumnsOf(CHECKPOINTS))
        .where({
          thread_id,
          checkpoint_ns,
          checkpoint_id,
          createdBy: resolveUserId(),
        })
    } else {
      row = await SELECT.one
        .from(CHECKPOINTS)
        .columns(...scalarColumnsOf(CHECKPOINTS))
        .where({ thread_id, checkpoint_ns, createdBy: resolveUserId() })
        .orderBy("checkpoint_id desc")
    }

    if (!row) return undefined

    if (!row.checkpoint) {
      LOG.warn("Checkpoint row exists but LOB column is missing — treating as miss", {
        thread_id,
        checkpoint_id: row.checkpoint_id,
      })
      return undefined
    }

    const actualCheckpointId = row.checkpoint_id

    const writeRows = (
      await SELECT.from(WRITES)
        .columns(...scalarColumnsOf(WRITES))
        .where({ thread_id, checkpoint_ns, checkpoint_id: actualCheckpointId })
    ).sort(byWriteOrder)

    // Deserialize via inherited JsonPlusSerializer (handles LangChain message types etc.)
    const checkpoint = await this.serde.loadsTyped("json", row.checkpoint)
    const metadata = await this.serde.loadsTyped("json", row.metadata)
    const pendingWrites = await Promise.all(
      writeRows.map(async (w) => [
        w.task_id,
        w.channel,
        await this.serde.loadsTyped("json", w.value),
      ]),
    )

    // A loaded checkpoint only shows a delta graph, never a plain one: a delta graph resuming a
    // thread interrupted before the upgrade loads a plain checkpoint, and needs its writes to it.
    // put() tells for the checkpoints the run itself creates.
    if (isDeltaCheckpoint(checkpoint, metadata))
      this._markDelta(config, checkpoint_ns, checkpoint, metadata)

    const tuple = {
      config: {
        configurable: {
          thread_id,
          checkpoint_ns,
          checkpoint_id: actualCheckpointId,
        },
      },
      checkpoint,
      metadata,
      pendingWrites,
    }

    // Link to parent checkpoint for time-travel / history chain
    if (row.parent_checkpoint_id) {
      tuple.parentConfig = {
        configurable: {
          thread_id,
          checkpoint_ns,
          checkpoint_id: row.parent_checkpoint_id,
        },
      }
    }

    LOG._trace &&
      LOG.debug("Checkpoint loaded", {
        thread_id,
        checkpoint_id: actualCheckpointId,
      })
    return tuple
  }

  /**
   * Save a new checkpoint after a graph step completes.
   * config.configurable.checkpoint_id = the PARENT checkpoint (what was loaded before this step).
   * checkpoint.id = the NEW checkpoint being stored.
   */
  async put(config, checkpoint, metadata) {
    const thread_id = config.configurable?.thread_id
    const checkpoint_ns = config.configurable?.checkpoint_ns ?? ""
    const parent_checkpoint_id = config.configurable?.checkpoint_id
    const task_id = config.configurable?._taskId || cds.context?.["agent.task.id"] || null

    if (!thread_id) {
      throw new Error('Missing required "thread_id" in config.configurable')
    }

    const prepared = copyCheckpoint(checkpoint)
    const [, serializedCheckpoint] = await this.serde.dumpsTyped(prepared)
    const [, serializedMetadata] = await this.serde.dumpsTyped(metadata)

    this._markDelta(config, checkpoint_ns, checkpoint, metadata)

    await UPSERT.into(CHECKPOINTS).entries({
      thread_id,
      checkpoint_ns,
      checkpoint_id: checkpoint.id,
      parent_checkpoint_id,
      task_id,
      checkpoint: toUtf8String(serializedCheckpoint),
      metadata: toUtf8String(serializedMetadata),
      value_channels: JSON.stringify(Object.keys(checkpoint.channel_values ?? {})),
      createdBy: resolveUserId(),
    })

    LOG._trace &&
      LOG.debug("Checkpoint saved", {
        thread_id,
        checkpoint_id: checkpoint.id,
        task_id,
      })

    return {
      configurable: {
        thread_id,
        checkpoint_ns,
        checkpoint_id: checkpoint.id,
      },
    }
  }

  /**
   * Save intermediate node outputs during a graph step.
   * Called by LangGraph after each node finishes, before the next checkpoint is created.
   * Special channels (__interrupt__, __error__) get negative indices via WRITES_IDX_MAP.
   *
   * By default only special (negative-index) writes are persisted to reduce DB load.
   * Regular node outputs are already captured in the checkpoint blob via put().
   */
  async putWrites(config, writes, taskId, taskPath) {
    const thread_id = config.configurable?.thread_id
    const checkpoint_ns = config.configurable?.checkpoint_ns ?? ""
    const checkpoint_id = config.configurable?.checkpoint_id

    if (!thread_id || !checkpoint_id) {
      throw new Error('Missing required "thread_id" or "checkpoint_id" in config.configurable')
    }

    // Command and input writes may belong to a delta graph continuing the thread of a plain one
    const persistAll =
      config.configurable[DELTA_NAMESPACES]?.get(checkpoint_ns) !== false ||
      taskId === NULL_TASK_ID ||
      isInputTask(taskId, checkpoint_id)

    const entries = []
    for (let i = 0; i < writes.length; i++) {
      const [channel, value] = writes[i]
      const idx = WRITES_IDX_MAP[channel] ?? i
      if (idx >= 0 && !persistAll) continue

      const [, serializedValue] = await this.serde.dumpsTyped(value)

      entries.push({
        thread_id,
        checkpoint_ns,
        checkpoint_id,
        task_id: taskId,
        task_path: taskPath ?? "",
        idx,
        channel,
        value: toUtf8String(serializedValue),
        createdBy: resolveUserId(),
      })
    }

    if (entries.length > 0) {
      await UPSERT.into(WRITES).entries(entries)
    }
  }

  /**
   * Stream checkpoints for a thread, newest first.
   */
  async *list(config, options) {
    const { thread_id, checkpoint_ns = "" } = config?.configurable ?? {}
    if (!thread_id) return

    const userLimit = options?.limit
    const BATCH_SIZE = 100
    let cursorBefore = options?.before?.configurable?.checkpoint_id
    let yielded = 0

    while (true) {
      const remaining = userLimit ? userLimit - yielded : Infinity
      if (remaining <= 0) return
      const batchSize = Math.min(BATCH_SIZE, remaining)

      const rows = await SELECT.from(CHECKPOINTS)
        .columns(...scalarColumnsOf(CHECKPOINTS))
        .where({
          thread_id,
          checkpoint_ns,
          createdBy: resolveUserId(),
          ...(cursorBefore ? { checkpoint_id: { "<": cursorBefore } } : {}),
        })
        .orderBy("checkpoint_id desc")
        .limit(batchSize)

      if (rows.length === 0) return

      for (const row of rows) {
        if (!row.checkpoint) {
          LOG.warn("Checkpoint row has missing LOB — skipping", {
            thread_id,
            checkpoint_id: row.checkpoint_id,
          })
          continue
        }
        const [checkpoint, metadata] = await Promise.all([
          this.serde.loadsTyped("json", row.checkpoint),
          this.serde.loadsTyped("json", row.metadata),
        ])
        yield {
          config: {
            configurable: {
              thread_id,
              checkpoint_ns,
              checkpoint_id: row.checkpoint_id,
            },
          },
          checkpoint,
          metadata,
          parentConfig: row.parent_checkpoint_id
            ? {
                configurable: {
                  thread_id,
                  checkpoint_ns,
                  checkpoint_id: row.parent_checkpoint_id,
                },
              }
            : undefined,
        }
        yielded++
      }

      // Short batch -> no more rows beyond it.
      if (rows.length < batchSize) return

      // Advance cursor: oldest row of this batch (rows are checkpoint_id desc).
      cursorBefore = rows[rows.length - 1].checkpoint_id
    }
  }

  /**
   * Rebuild history with paged ancestor metadata and one bulk read of the writes.
   * Read payloads only for possible seeds and legacy rows without value_channels.
   * Missing targets or channels are empty. Like MemorySaver, the walk ends at a missing ancestor
   * (e.g. deleted rows), so the history starts there.
   */
  async getDeltaChannelHistory({ config, channels }) {
    channels = [...new Set(channels)]
    if (channels.length === 0) return {}
    const { thread_id, checkpoint_ns = "" } = config.configurable ?? {}
    const result = Object.fromEntries(channels.map((ch) => [ch, { writes: [] }]))
    if (!thread_id) return result

    const createdBy = resolveUserId()
    const rows = new Map()
    const payloads = new Map()
    const loadPage = async (id) => {
      const page = await SELECT.from(CHECKPOINTS)
        .columns("checkpoint_id", "parent_checkpoint_id", "value_channels")
        .where({
          thread_id,
          checkpoint_ns,
          createdBy,
          ...(id ? { checkpoint_id: { "<=": id } } : {}),
        })
        .orderBy("checkpoint_id desc")
        .limit(DELTA_HISTORY_PAGE_SIZE)
      for (const row of page) rows.set(row.checkpoint_id, row)
      return page
    }

    const requestedId = getCheckpointId(config)
    const page = await loadPage(requestedId)
    const targetId = requestedId || page[0]?.checkpoint_id
    const target = rows.get(targetId)
    if (!target) return result

    const visited = []
    const seen = new Set([targetId])
    const seedAt = new Map()
    const remaining = new Set(channels)
    let parentId = target.parent_checkpoint_id
    while (parentId && remaining.size > 0) {
      if (seen.has(parentId)) throw new Error("Cyclic checkpoint ancestry: " + parentId)
      seen.add(parentId)
      if (!rows.has(parentId)) await loadPage(parentId)
      const row = rows.get(parentId)
      if (!row) break
      visited.push(parentId)

      const stored = row.value_channels == null ? null : JSON.parse(row.value_channels)
      if (stored === null || [...remaining].some((ch) => stored.includes(ch))) {
        if (!payloads.has(parentId)) {
          // Batch legacy payloads from the page; deserialize only ancestors we visit.
          const ids = [...rows.values()]
            .filter(
              (r) =>
                !payloads.has(r.checkpoint_id) &&
                (r.checkpoint_id === parentId || r.value_channels == null),
            )
            .map((r) => r.checkpoint_id)
          const snapshots = await SELECT.from(CHECKPOINTS)
            .columns("checkpoint_id", "checkpoint")
            .where({ thread_id, checkpoint_ns, createdBy, checkpoint_id: { in: ids } })
          for (const snapshot of snapshots) {
            payloads.set(snapshot.checkpoint_id, snapshot.checkpoint)
          }
        }
        if (!payloads.has(parentId)) {
          visited.pop()
          break
        }
        const payload = payloads.get(parentId)
        const values = payload ? (await this.serde.loadsTyped("json", payload)).channel_values : {}
        for (const ch of [...remaining]) {
          if (!Object.hasOwn(values ?? {}, ch) || values[ch] === undefined) continue
          result[ch].seed = values[ch]
          seedAt.set(ch, visited.length - 1)
          remaining.delete(ch)
        }
      }
      parentId = row.parent_checkpoint_id
    }

    const chain = new Map(visited.map((id, i) => [id, i]))
    const writeRows = visited.length
      ? await SELECT.from(WRITES)
          .columns("checkpoint_id", "task_id", "task_path", "idx", "channel", "value")
          .where({
            thread_id,
            checkpoint_ns,
            channel: { in: channels },
            checkpoint_id: { in: visited },
          })
      : []
    writeRows.sort(
      (a, b) => chain.get(b.checkpoint_id) - chain.get(a.checkpoint_id) || byWriteOrder(a, b),
    )
    for (const row of writeRows) {
      // A channel's writes start at its seed, or at the root when it has no seed.
      if (chain.get(row.checkpoint_id) > (seedAt.get(row.channel) ?? Infinity)) continue
      result[row.channel].writes.push([
        row.task_id,
        row.channel,
        await this.serde.loadsTyped("json", row.value),
      ])
    }
    return result
  }

  async deleteThread(threadId) {
    const checkpointIds = await SELECT.from(CHECKPOINTS)
      .columns("checkpoint_id", "checkpoint_ns")
      .where({ thread_id: threadId, createdBy: cds.context.user.id })

    if (checkpointIds.length > 0) {
      const ids = checkpointIds.map(({ checkpoint_id }) => checkpoint_id)
      await DELETE.from(WRITES).where({
        thread_id: threadId,
        checkpoint_id: { in: ids },
      })
    }

    await DELETE.from(CHECKPOINTS).where({
      thread_id: threadId,
      createdBy: cds.context.user.id,
    })
  }
}
