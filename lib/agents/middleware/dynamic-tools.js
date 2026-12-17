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
    const cached = cache[serviceName]
    if (cached) return cached
    return (cache[serviceName] = placeholder._dynamicTools().then(
      (resolved) => {
        cache[serviceName] = resolved
        LOG.debug(
          `Resolved ${resolved.length} dynamic tool(s): ${resolved.map((t) => t.name).join(", ")}`,
        )
      },
      (err) => {
        delete cache[serviceName]
        throw err
      },
    ))
  }

  async function resolveTools(placeholders) {
    await Promise.all(placeholders.map(resolveService))
    return cds.context._dynamicTools
  }

  return createMiddleware({
    name: "DynamicToolsMiddleware",

    wrapModelCall: async (request, handler) => {
      const placeholders = (request.tools ?? []).filter((t) => t._dynamicTools)
      const cache = await resolveTools(placeholders)
      const resolved = placeholders.flatMap((p) => cache[p.serviceName] ?? [])
      const staticTools = (request.tools ?? []).filter((t) => !t._dynamicTools)
      return handler({ ...request, tools: [...staticTools, ...resolved] })
    },

    wrapToolCall: async (request, handler) => {
      if (!cds.context) return handler(request)
      const name = request.toolCall.name
      if (tools.some((t) => !t._dynamicTools && t.name === name)) return handler(request)
      // Approval resumes at the tool node before wrapModelCall runs for this request.
      // Only resolve the services whose tool-name prefix matches, not every connected service.
      const candidates = dynamic.filter((p) => name.startsWith(toolName(`${p.serviceName}_`)))
      if (!candidates.length) return handler(request)
      let cache
      try {
        cache = await resolveTools(candidates)
      } catch (err) {
        LOG.warn(`Could not resolve dynamic tools for "${name}": ${err?.message ?? err}`)
        return handler(request)
      }
      const tool = candidates
        .flatMap((p) => cache[p.serviceName] ?? [])
        .find((t) => t?.name === name)
      if (!tool) return handler(request)
      // The normal tool runner preserves cancellation, content blocks and artifacts,
      // and routes through the remaining middleware (including HITL and error handling).
      return handler({ ...request, tool })
    },
  })
}
