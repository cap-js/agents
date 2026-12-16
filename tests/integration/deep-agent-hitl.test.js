import cds from "@sap/cds"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { AIMessage } from "@langchain/core/messages"

const { POST } = cds.test(import.meta.dirname + "/../projects/deep-agent")

class ScriptedModel extends BaseChatModel {
  _llmType() {
    return "scripted"
  }
  bindTools() {
    return this
  }
  async _generate(messages) {
    const message = messages.some((m) => m.tool_calls?.length)
      ? new AIMessage("Order processed.")
      : new AIMessage({
          content: "",
          tool_calls: [
            {
              id: "order-call",
              name: "call",
              args: { action: "orderProduct", parameters: { productName: "x", quantity: 1 } },
            },
          ],
        })
    return { generations: [{ message }] }
  }
}

const send = (text, previous) =>
  POST("/a2a/product-agent/", {
    jsonrpc: "2.0",
    id: 1,
    method: "message/send",
    params: {
      message: {
        kind: "message",
        messageId: cds.utils.uuid(),
        role: "user",
        parts: [{ kind: "text", text }],
        ...(previous && { contextId: previous.contextId, taskId: previous.id }),
      },
    },
  }).then((res) => res.data.result)

describe("@cap-js/agents - deep agent human-in-the-loop", () => {
  it("pauses for approval and completes on resume (writes persisted for the DeltaChannel)", async () => {
    const srv = await cds.connect.to("ProductAgentService")
    // Replace the mock LLM's behaviour in place (return values of after handlers are ignored)
    srv.after("buildModel", (model) => {
      if (model._scripted) return
      model._scripted = true
      model._generate = (messages) => ScriptedModel.prototype._generate.call(model, messages)
      model.bindTools = () => model
    })

    const paused = await send("order product x")
    expect(paused.status.state).toBe("input-required")

    const resumed = await send("yes", paused)
    expect(resumed.id).toBe(paused.id)
    expect(resumed.status.state).toBe("completed")
    const text = resumed.status.message.parts.map((p) => p.text ?? "").join("")
    expect(text).toContain("Order processed.")
  })
})
