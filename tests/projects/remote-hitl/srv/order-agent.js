import cds from "@sap/cds"
import { BaseChatModel } from "@langchain/core/language_models/chat_models"
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages"

class OrderModel extends BaseChatModel {
  _llmType() {
    return "remote-hitl-test"
  }

  bindTools(tools) {
    const bound = Object.create(this)
    bound.tools = tools
    return bound
  }

  async _generate(messages) {
    const last = messages.at(-1)
    if (ToolMessage.isInstance(last)) {
      return { generations: [{ message: new AIMessage(last.content) }] }
    }

    const input = messages.findLast(HumanMessage.isInstance)
    const { action, ...parameters } = JSON.parse(input.content)
    const generic = this.tools.some((tool) => tool.name === "CatalogService_call")
    const name = generic ? "CatalogService_call" : `CatalogService_${action}`
    const args = generic ? { action, parameters } : parameters
    return {
      generations: [
        { message: new AIMessage({ content: "", tool_calls: [{ name, args, id: action }] }) },
      ],
    }
  }
}

export default class OrderAgent extends cds.ApplicationService {
  init() {
    this.on("buildModel", () => new OrderModel({}))
    return super.init()
  }
}
