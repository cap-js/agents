import { ChatGoogleGenerativeAI } from "@langchain/google-genai"
import { isAIMessage } from "@langchain/core/messages"
import { resolve_gemini_config } from "../config/local.js"

/** Native Gemini API provider with the same CDS constructor as other models. */
export default class ChatGeminiService extends ChatGoogleGenerativeAI {
  constructor(name, options = {}) {
    const { credentials, ...config } = resolve_gemini_config(options)
    const fields = { ...credentials, ...config }
    const endpoint =
      options.baseUrl ||
      options.baseURL ||
      options.credentials?.baseUrl ||
      options.credentials?.baseURL ||
      options.credentials?.url ||
      fields.baseUrl ||
      fields.baseURL ||
      fields.url
    const version = endpoint && /\/(v1(?:beta|alpha)?\d*)\/?$/.exec(endpoint)
    super({
      ...fields,
      model: fields.model.replace(/^(google|gemini)\//, ""),
      maxOutputTokens: fields.maxOutputTokens ?? fields.maxTokens ?? fields.max_tokens,
      ...(endpoint
        ? { baseUrl: version ? endpoint.slice(0, version.index) : endpoint.replace(/\/$/, "") }
        : {}),
      ...(version ? { apiVersion: fields.apiVersion || version[1] } : {}),
    })
    this.name = name
  }

  _buildGenerateContentRequest(messages, options) {
    const normalized = messages.map((message) => {
      if (!isAIMessage(message) || !message.tool_calls?.length || !Array.isArray(message.content))
        return message
      // LangChain can represent the same calls in content and tool_calls.
      // The Gemini converter appends tool_calls, so keep only one copy.
      const content = message.content.filter(
        (part) => part.type !== "tool_call" && part.type !== "tool_use",
      )
      if (content.length === message.content.length) return message
      // Preserve the message class without re-materializing tool content blocks.
      const clone = Object.assign(Object.create(Object.getPrototypeOf(message)), message)
      clone.content = content
      if (clone.lc_kwargs) clone.lc_kwargs = { ...clone.lc_kwargs, content }
      return clone
    })
    const request = super._buildGenerateContentRequest(normalized, options)
    // Gemini expects all responses to a parallel call turn in one user turn.
    const isResponseTurn = (turn) =>
      turn?.role === "user" &&
      turn.parts.length > 0 &&
      turn.parts.every((part) => part.functionResponse)
    request.contents = request.contents.reduce((contents, turn) => {
      const previous = contents.at(-1)
      if (isResponseTurn(previous) && isResponseTurn(turn)) previous.parts.push(...turn.parts)
      else contents.push(turn)
      return contents
    }, [])
    return request
  }

  invocationParams(options) {
    const params = super.invocationParams(options)
    if (params.tools)
      params.tools = params.tools.map((tool) => {
        if (!tool.functionDeclarations) return tool
        return {
          ...tool,
          functionDeclarations: tool.functionDeclarations.map((declaration) => {
            const { parameters, ...rest } = declaration
            // LangChain generates JSON Schema, including nullable type arrays.
            // Gemini's parameters field uses OpenAPI Schema; use its JSON Schema
            // field so tool schemas keep their original constraints.
            if (!parameters || declaration.parametersJsonSchema || parameters.type === "OBJECT")
              return declaration
            return { ...rest, parametersJsonSchema: parameters }
          }),
        }
      })
    return params
  }
}
