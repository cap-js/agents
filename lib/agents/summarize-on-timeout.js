import cds from "@sap/cds"
import { HumanMessage } from "@langchain/core/messages"
import { short } from "../utils/utils.js"
import { publishStatus } from "./middleware/status-update.js"
import { readGraphState } from "./graph-state.js"

const LOG = cds.log("agents")

const DEFAULT_TIMEOUT = 20_000

/**
 * Summarize partial work from a graph execution that was interrupted
 * (timeout, quota exceeded, or other forced stop).
 *
 * Reads partial conversation from the checkpoint and asks the LLM to
 * produce a concise progress summary. Falls back to a generic message
 * on any failure (no checkpointer, empty state, LLM unreachable).
 *
 * @param {object} options
 * @param {string} options.contextId
 * @param {string} options.serviceName
 * @param {string} options.reason - "timeOut" or "quota"
 * @param {object} [options.checkpointer] - LangGraph checkpointer instance
 * @param {object} [options.graph] - compiled graph, preferred over the checkpointer to read state
 * @param {Function} options.getModel - Async function returning a LangChain chat model
 * @param {number} [options.timeout] - Max ms to spend on summarization (default 20s)
 * @returns {Promise<string>} Summary message or fallback
 */
export async function summarizePartialWork({
  contextId,
  serviceName,
  reason,
  checkpointer,
  graph,
  getModel,
}) {
  publishStatus(cds.i18n.messages.at(`agent_status_summarizing_progress`))
  const fallback = cds.i18n.messages.at(
    reason === "timeOut" ? "AGENT_SUMMARY_TIMEOUT_FALLBACK" : "AGENT_SUMMARY_QUOTA_FALLBACK",
  )

  try {
    if (!getModel) return fallback
    if (!checkpointer?.getTuple) return fallback

    const thread_id = `${serviceName}:${contextId}`
    const messages = graph
      ? (await readGraphState(graph, thread_id))?.messages
      : (await checkpointer.getTuple({ configurable: { thread_id } }))?.checkpoint?.channel_values
          ?.messages
    if (!messages?.length) return fallback

    // Extract last few messages as context for summarization (cap at 5)
    const recentMessages = messages.slice(-5)
    const conversationSnippet = recentMessages
      .map((m) => {
        const role = m._getType?.() || m.type || "unknown"
        const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content)
        return `[${role}]: ${content?.slice(0, 500)}`
      })
      .join("\n")
    let summaryPrompt =
      reason === "timeOut"
        ? `Agent task was not completed within its time limit. Write short, precise progress summary so user can decide whether to continue. State completed work and immediate next work. Do not claim work not shown. Start with: Agent did not finish within time! End with: Continue running or stop? No other questions to the user allowed!`
        : `Agent task was interrupted. Reason: ${reason}. Based on conversation history, provide brief summary of completed work and remaining work. Be concise.`
    summaryPrompt += `\n\n Conversation Snippet: \n\n`

    let summaryTimer
    try {
      const response = await Promise.race([
        (async () => {
          const instruction = new HumanMessage(summaryPrompt)
          instruction.name = "cap-js-agents-summarize"
          const model = await getModel()
          // Two messages, so the first one can be logged as the prompt for summarization in MLflow
          return model.invoke([instruction, new HumanMessage(conversationSnippet.trim())])
        })(),
        new Promise((_, reject) => {
          summaryTimer = setTimeout(
            () => reject(new Error("Summary LLM call timed out")),
            DEFAULT_TIMEOUT,
          )
        }),
      ])

      const summary =
        typeof response.content === "string" ? response.content : response.content?.[0]?.text
      if (!summary) throw new Error("Summary LLM returned no text")

      LOG.info(serviceName, "partial work summary generated", {
        conversation: short(contextId),
        reason,
      })
      return summary
    } finally {
      clearTimeout(summaryTimer)
    }
  } catch (err) {
    LOG.debug(serviceName, "partial work summary failed, using fallback", {
      conversation: short(contextId),
      error: err.message,
    })
    return fallback
  }
}
