import cds from "@sap/cds"
import { generateTools } from "../../lib/agents/tools.js"
import { toolName, mcpToolKind } from "../../lib/utils/utils.js"

const LOG = cds.log("agents:mcp")

/**
 * Resolve URL and HTTP headers for a BTP destination using the Cloud SDK.
 * Passes the incoming user JWT for OAuth2UserTokenExchange destinations.
 * Falls back to CAP's authTokens if Cloud SDK resolution fails.
 *
 * @param {string} destinationName
 * @param {object|string} dest - raw CAP destination value (for fallback)
 * @param {string|null} localUrl - URL already known from CAP (fallback if Cloud SDK has none)
 * @returns {Promise<{ url: string|null, headers: Record<string, string> }>}
 */
async function resolveDestination(destinationName, dest, localUrl) {
  try {
    const { getDestination, buildHeadersForDestination, retrieveJwt } =
      await import("@sap-cloud-sdk/connectivity")
    const jwt = retrieveJwt(cds.context?.http?.req)
    const resolvedDest = await getDestination({ destinationName, jwt })
    if (!resolvedDest) return { url: localUrl, headers: {} }

    const rawHeaders = await buildHeadersForDestination(resolvedDest)
    // Cloud SDK returns lowercase header keys (e.g. "authorization") —
    // normalize to title-case so HTTP clients handle them correctly.
    const headers = Object.fromEntries(
      Object.entries(rawHeaders).map(([k, v]) => [
        k.replace(/(^|-)(.)/g, (_, sep, c) => sep + c.toUpperCase()),
        v,
      ]),
    )
    return { url: resolvedDest.url ?? localUrl, headers }
  } catch (err) {
    LOG.warn(
      `Could not resolve destination "${destinationName}" via Cloud SDK, falling back to CAP destination: ${err.message}`,
    )
    const token = typeof dest === "object" ? dest?.authTokens?.[0]?.value : null
    return { url: localUrl, headers: token ? { Authorization: `Bearer ${token}` } : {} }
  }
}

export async function buildMcpToolsLocally(serviceName) {
  const srv = cds.services[serviceName]
  const tools = generateTools(srv)
  const prefix = toolName(`${serviceName}_`)
  for (const tool of tools) {
    // Keep PerActionTool's actionName so status-update can resolve the action's label.
    tool.metadata = {
      ...tool.metadata,
      serviceName,
      kind: mcpToolKind(tool.name),
      ...(tool.actionName && { actionName: tool.actionName }),
    }
    tool.name = `${prefix}${tool.name}`
  }

  LOG.debug(
    `Got ${tools.length} MCP tools from ${serviceName}: ${tools.map((t) => t.name).join(", ")}`,
  )
  return tools
}

/**
 * Build a dynamic MCP placeholder from a CAP MCP connection.
 * Resolves the destination URL and auth-header factory; the actual tools/list
 * call is deferred to dynamicToolsMiddleware which runs per-request with the
 * current user's credentials.
 *
 * @param {string} serviceName - cds.requires service key
 * @returns {Promise<{ _dynamicTools: () => Promise<Tool[]> }>}
 */
export async function buildMcpToolsFromConnection(serviceName) {
  let endpoints = cds.service.endpoints4({
    name: serviceName,
    definition: cds.model.services[serviceName],
  })
  endpoints = Object.fromEntries(endpoints.map((o) => [o.kind, o.path]))
  const { credentials, kind } = cds.requires[serviceName]

  // dest is either a string (BTP destination name) or an object { name, url, ... }
  const destinationName =
    typeof credentials === "string" ? credentials : (credentials?.destination ?? credentials?.name)
  const localUrl =
    typeof credentials === "string"
      ? null
      : kind === undefined
        ? credentials?.url?.replace("undefined", endpoints?.mcp)
        : kind !== "mcp" && endpoints?.[kind]
          ? credentials?.url.replace(endpoints[kind], endpoints.mcp)
          : credentials?.url

  if (!localUrl && !destinationName) {
    throw new Error(
      `[mcp-tools] Could not resolve URL or destination name for service "${serviceName}". Check cds.requires config.`,
    )
  }

  // REVISIT: url resolution at runtime, potentially using RemoteService?
  const { url } = destinationName
    ? await resolveDestination(destinationName, credentials, localUrl)
    : { url: localUrl }

  if (!url) {
    throw new Error(
      `[mcp-tools] Could not resolve URL for service "${serviceName}" after destination lookup.`,
    )
  }

  const path = typeof credentials === "object" ? credentials?.path : null
  const mcpUrl = url.replace(/\/$/, "") + (path ? `/${path.replace(/^\//, "")}` : "")
  LOG.info(`Connecting to MCP service ${serviceName}`, { at: mcpUrl })

  const resolveHeaders = async () => {
    if (destinationName) {
      const { headers } = await resolveDestination(destinationName, credentials, url)
      LOG.debug(`Resolved destination "${destinationName}"`, { headerKeys: Object.keys(headers) })
      return headers
    }
    if (typeof credentials === "object" && credentials?.forwardAuthToken) {
      try {
        const { retrieveJwt } = await import("@sap-cloud-sdk/connectivity")
        const jwt = retrieveJwt(cds.context?.http?.req)
        if (jwt) return { Authorization: `Bearer ${jwt}` }
        LOG.warn(`Missing JWT token for forwardAuthToken on service "${serviceName}"`)
      } catch (err) {
        LOG.warn(
          `Could not retrieve inbound JWT for "${serviceName}", falling back: ${err.message}`,
        )
      }
    }
    const token = credentials?.authTokens?.[0]?.value
    return token ? { Authorization: `Bearer ${token}` } : {}
  }

  const toolFilter = cds.requires[serviceName]?.mcp?.tools
  return {
    serviceName,
    _dynamicTools: async () => {
      try {
        const headers = await resolveHeaders()
        const client = new (await import("@langchain/mcp-adapters")).MCPAdapter({
          servers: { default: { transport: "http", url: mcpUrl, headers } },
          prefixToolNameWithServerName: false,
        })
        let raw = await client.listTools()
        if (toolFilter?.length) raw = raw.filter((t) => toolFilter.includes(t.name))
        const prefix = toolName(`${serviceName}_`)
        for (const t of raw) {
          t.metadata = { ...t.metadata, serviceName, kind: mcpToolKind(t.name) }
          t.name = `${prefix}${t.name}`
        }
        LOG.debug(
          `Got ${raw.length} MCP tools from ${mcpUrl}: ${raw.map((t) => t.name).join(", ")}`,
        )
        return raw
      } catch (err) {
        LOG.warn(`Failed to build MCP tools for "${serviceName}": ${err?.message ?? err}`)
        // The middleware caches this result for the request; a new request can retry.
        return []
      }
    },
  }
}

export async function buildMcpTools(serviceName) {
  return cds.requires[serviceName]?.credentials
    ? buildMcpToolsFromConnection(serviceName)
    : buildMcpToolsLocally(serviceName)
}
