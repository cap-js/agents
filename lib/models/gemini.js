import { ChatGoogleGenerativeAI } from "@langchain/google-genai"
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
