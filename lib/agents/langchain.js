import cds from "@sap/cds"
import { MessagesDeltaValue, StateSchema } from "@langchain/langgraph"
import { createReadFileTool } from "./tools.js"
import { CdsCheckpointSaver } from "../protocol/persistence/checkpoint-saver.js"
import { isDeepAgentDir, resolveAgentDir } from "../utils/markdown.js"

export default async function create(srv) {
  const agentDir = resolveAgentDir(srv.definition)

  // Auto-built deep agent from AGENTS.md + skills/ convention
  if (agentDir && isDeepAgentDir(agentDir)) {
    const { createAutoDeepAgent } = await import("./markdown/deep-agent.js")
    return createAutoDeepAgent(srv, agentDir)
  }

  // Standard ReAct agent via langchain's createAgent
  const { createAgent } = await import("langchain")

  const tools = await srv.send("buildTools")

  // File-IO: add a read_file tool that resolves context at invocation time.
  // cds.context["agent.context.id"] and user.id are set by GraphExecutor before invoke.
  if (cds.env.agents?.fileIO?.enabled) {
    const { CdsFileStore } = await import("../protocol/persistence/file-store.js")
    const fileStore = new CdsFileStore()
    const readFileTool = createReadFileTool(fileStore)
    tools.push(readFileTool)
  }

  let model = await srv.send("buildModel", { tools })

  const systemPrompt = await srv.send("buildSystemPrompt")
  const middleware = await srv.send("buildMiddleware", { tools, model })

  const checkpointer = new CdsCheckpointSaver()

  return createAgent({
    model,
    tools,
    systemPrompt,
    middleware,
    checkpointer,
    // Persist message updates as deltas instead of copying the conversation
    // into every checkpoint. CdsCheckpointSaver rebuilds the complete state.
    stateSchema: new StateSchema({ messages: MessagesDeltaValue }),
  }).withConfig({
    recursionLimit: cds.env.agents?.recursionLimit ?? 100,
  })
}
