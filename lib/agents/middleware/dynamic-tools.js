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
  // Parallel tool calls run concurrently, so share one in-flight resolution per service
  // instead of letting each of them list the remote tools and open its own connection.
  function resolveService(placeholder) {
    const cache = (cds.context._dynamicTools ??= {})
    const { serviceName } = placeholder
    if (cache[serviceName]) return
    const pending = (cds.context._dynamicToolsPending ??= {})
    return (pending[serviceName] ??= placeholder
      ._dynamicTools()
      .then((resolved) => {
        cache[serviceName] = resolved
        LOG.debug(
          `Resolved ${resolved.length} dynamic tool(s): ${resolved.map((t) => t.name).join(", ")}`,
        )
      })
      .finally(() => delete pending[serviceName]))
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
      // Static tools never need the remote tool list; don't fetch it (or fail) for them.
      const name = request.toolCall.name
      if (tools.some((t) => !t._dynamicTools && t.name === name)) return handler(request)
      // Approval resumes at the tool node before wrapModelCall runs for this request.
      let cache
      try {
        cache = await resolveTools(tools.filter((t) => t._dynamicTools))
      } catch (err) {
        LOG.warn(`Could not resolve dynamic tools for "${name}": ${err?.message ?? err}`)
        return handler(request)
      }
      const allResolved = Object.values(cache).flat()
      const tool = allResolved.find((t) => t?.name === request.toolCall.name)
      if (!tool) return handler(request)
      // The normal tool runner preserves cancellation, content blocks and artifacts,
      // and routes through the remaining middleware (including HITL and error handling).
      return handler({ ...request, tool })
    },
  })
}
