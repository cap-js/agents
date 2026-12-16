import cds from "@sap/cds"
import { createMiddleware } from "langchain"

const LOG = cds.log("agents:dynamic-tools")

/**
 * Middleware that resolves dynamic tool placeholders per-request.
 * A placeholder has the shape: { _dynamicTools: async () => Tool[], serviceName: string }
 * Resolved entries are cached on cds.context._dynamicTools keyed by serviceName
 * for the lifetime of the request so multi-turn ReAct loops don't re-fetch.
 */
export function dynamicToolsMiddleware(tools = []) {
  async function resolveTools(placeholders) {
    const cache = (cds.context._dynamicTools ??= {})
    await Promise.all(
      placeholders.map(async (placeholder) => {
        if (cache[placeholder.serviceName]) return
        const resolved = await placeholder._dynamicTools()
        cache[placeholder.serviceName] = resolved
        LOG.debug(
          `Resolved ${resolved.length} dynamic tool(s): ${resolved.map((t) => t.name).join(", ")}`,
        )
      }),
    )
    return cache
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
      // Approval resumes at the tool node before wrapModelCall runs for this request.
      const cache = await resolveTools(tools.filter((t) => t._dynamicTools))
      const allResolved = Object.values(cache).flat()
      const tool = allResolved.find((t) => t?.name === request.toolCall.name)
      if (!tool) return handler(request)
      // The normal tool runner preserves cancellation, content blocks and artifacts,
      // and routes through the remaining middleware (including HITL and error handling).
      return handler({ ...request, tool })
    },
  })
}
