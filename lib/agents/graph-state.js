/**
 * Read the state of a thread's latest checkpoint. Not from `channel_values` alone, as DeltaChannels
 * are only rebuilt by `graph.getState()`.
 */
export async function readGraphState(graph, thread_id) {
  const checkpointer = graph?.checkpointer
  if (!checkpointer || !thread_id) return undefined

  if (typeof graph.getState === "function") {
    try {
      const values = (await graph.getState({ configurable: { thread_id } }))?.values
      if (values && Object.keys(values).length > 0) return values
    } catch {
      // use the raw checkpoint
    }
  }

  let cp = await checkpointer.getTuple({ configurable: { thread_id } })
  if (!cp?.checkpoint?.channel_values && checkpointer.latestNamespace) {
    const ns = await checkpointer.latestNamespace(thread_id)
    if (ns) cp = await checkpointer.getTuple({ configurable: { thread_id, checkpoint_ns: ns } })
  }
  return cp?.checkpoint?.channel_values
}
