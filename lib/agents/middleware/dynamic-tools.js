import cds from "@sap/cds"
import { createMiddleware } from "langchain"
import { toolName } from "../../utils/utils.js"

const LOG = cds.log("agents:dynamic-tools")

/**
 * Middleware that resolves dynamic tool placeholders per-request.
 * A placeholder has the shape: { _dynamicTools: async () => Tool[], serviceName: string }
 * Resolved entries are cached on cds.context._dynamicTools keyed by serviceName
 * for the lifetime of the request so multi-turn ReAct loops don't re-fetch.
 */
export function dynamicToolsMiddleware(tools = []) {
  const dynamic = tools.filter((t) => t._dynamicTools)

  function resolveService(placeholder) {
    const cache = (cds.context._dynamicTools ??= {})
    const { serviceName } = placeholder
    if (cache[serviceName]) return cache[serviceName]
    return (cache[serviceName] = placeholder._dynamicTools().then(
      (resolved) => {
        cache[serviceName] = resolved
        LOG.debug(
          `Resolved ${resolved.length} dynamic tool(s): ${resolved.map((t) => t.name).join(", ")}`,
        )
        return resolved
      },
      (err) => {
        delete cache[serviceName]
        throw err
      },
    ))
  }

  async function resolveTools(placeholders) {
    return (await Promise.all(placeholders.map(resolveService))).flat()
  }

  return createMiddleware({
    name: "DynamicToolsMiddleware",

    wrapModelCall: async (request, handler) => {
      const placeholders = (request.tools ?? []).filter((t) => t._dynamicTools)
      const resolved = await resolveTools(placeholders)
      const staticTools = (request.tools ?? []).filter((t) => !t._dynamicTools)
      return handler({ ...request, tools: [...staticTools, ...resolved] })
    },

    wrapToolCall: async (request, handler) => {
      if (!cds.context) return handler(request)
      const name = request.toolCall.name
      if (tools.some((t) => !t._dynamicTools && t.name === name)) return handler(request)
      // Approval resumes at the tool node before wrapModelCall runs for this request.
      const candidates = dynamic.filter((p) => name.startsWith(toolName(`${p.serviceName}_`)))
      if (!candidates.length) return handler(request)
      let resolved
      try {
        resolved = await resolveTools(candidates)
      } catch (err) {
        LOG.warn(`Could not resolve dynamic tools for "${name}": ${err?.message ?? err}`)
        return handler(request)
      }
      const tool = resolved.find((t) => t.name === name)
      if (!tool) return handler(request)
      // The normal tool runner preserves cancellation, content blocks and artifacts,
      // and routes through the remaining middleware (including HITL and error handling).
      return handler({ ...request, tool })
    },
  })
}
