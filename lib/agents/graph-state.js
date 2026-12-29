/**
 * Read a thread's latest checkpoint through the graph so DeltaChannels are reconstructed.
 */
export async function readGraphState(graph, thread_id) {
  if (!graph?.checkpointer || !thread_id) return undefined
  return (await graph.getState({ configurable: { thread_id } }))?.values
}
