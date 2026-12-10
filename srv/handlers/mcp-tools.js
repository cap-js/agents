import cds from "@sap/cds"
import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import { generateTools } from "../../lib/agents/tools.js"
import { toolName, mcpToolKind } from "../../lib/utils/utils.js"

const LOG = cds.log("agents:mcp")
const mcpAppCalls = new Map()
const mcpAppCallContext = new AsyncLocalStorage()
const MCP_APPS_EXTENSION = "io.modelcontextprotocol/ui"
const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app"
const MCP_APP_SESSION_TTL = 30 * 60 * 1000

function renewMcpAppSession(entry) {
  entry.expiresAt = Date.now() + MCP_APP_SESSION_TTL
  clearTimeout(entry.timer)
  entry.timer = setTimeout(cleanupMcpAppCalls, MCP_APP_SESSION_TTL + 25)
  entry.timer.unref?.()
}

function appResourceUri(tool) {
  return tool?._meta?.ui?.resourceUri ?? tool?._meta?.["ui/resourceUri"]
}

function appVisibility(tool) {
  return tool?._meta?.ui?.visibility ?? ["model", "app"]
}

function appSessionPrincipal() {
  const user = cds.context?.user
  return {
    tenant: cds.context?.tenant,
    user: typeof user === "string" ? user : user?.id,
  }
}

function belongsToCurrentPrincipal(entry) {
  const current = appSessionPrincipal()
  return entry.tenant === current.tenant && entry.user === current.user
}

function cleanupMcpAppCalls() {
  const now = Date.now()
  const expiredClients = new Set()
  for (const [id, entry] of mcpAppCalls) {
    if (entry.expiresAt <= now) {
      expiredClients.add(entry.client)
      clearTimeout(entry.timer)
      mcpAppCalls.delete(id)
    }
  }
  for (const client of expiredClients) {
    if (![...mcpAppCalls.values()].some((entry) => entry.client === client)) {
      Promise.resolve(client.close?.()).catch(() => {})
    }
  }
}

export function getMcpAppSession(id) {
  cleanupMcpAppCalls()
  const entry = mcpAppCalls.get(id)
  if (!entry || !belongsToCurrentPrincipal(entry)) return undefined
  entry.active = true
  renewMcpAppSession(entry)
  return entry.public
}

export async function closeMcpClients() {
  const clients = cds.context?._mcpClients
  if (!clients) return
  await Promise.all([...clients].map(async (client) => {
    const retained = [...mcpAppCalls.values()].some((entry) => entry.client === client && entry.active)
    if (retained) return
    clients.delete(client)
    await client.close().catch(() => {})
    for (const [id, entry] of mcpAppCalls) {
      if (entry.client === client && !entry.active) {
        clearTimeout(entry.timer)
        mcpAppCalls.delete(id)
      }
    }
  }))
}

export async function callMcpAppSession(id, method, params = {}) {
  cleanupMcpAppCalls()
  const entry = mcpAppCalls.get(id)
  if (!entry || !belongsToCurrentPrincipal(entry)) throw new Error("MCP App session expired")
  entry.active = true
  renewMcpAppSession(entry)

  if (method === "tools/list") {
    return { tools: entry.appTools }
  }
  if (method === "tools/call") {
    const tool = entry.appTools.find((candidate) => candidate.name === params.name)
    if (!tool || !appVisibility(tool).includes("app")) throw new Error(`Tool is not available to this MCP App: ${params.name}`)
    return entry.client.callTool({ name: tool.name, arguments: params.arguments ?? {} })
  }
  if (method === "resources/list") return entry.client.listResources()
  if (method === "resources/read") {
    if (typeof params.uri !== "string") throw new Error("A resource URI is required")
    return entry.client.readResource({ uri: params.uri })
  }
  if (method === "ping") return {}
  throw new Error(`Unsupported MCP App request: ${method}`)
}

async function readMcpAppResource(client, uri) {
  try {
    const { contents = [] } = await client.readResource({ uri })
    const resource = contents.find((content) => {
      const mimeType = content.mimeType?.toLowerCase().split(";").map((part) => part.trim())
      return mimeType?.[0] === "text/html" && mimeType.includes("profile=mcp-app")
    })
    if (!resource) return undefined
    const html = resource.text ?? (resource.blob ? Buffer.from(resource.blob, "base64").toString("utf8") : undefined)
    if (typeof html !== "string") return undefined
    return { html, metadata: resource._meta?.ui ?? {} }
  } catch (err) {
    LOG.warn(`Could not read MCP App resource ${uri}: ${err?.message ?? err}`)
    return undefined
  }
}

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
 * current user's credentials. A trusted credentials.command config selects stdio.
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
  const stdioCommand = typeof credentials === "object" ? credentials?.command : undefined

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

  if (!stdioCommand && !localUrl && !destinationName) {
    throw new Error(
      `[mcp-tools] Could not resolve URL or destination name for service "${serviceName}". Check cds.requires config.`,
    )
  }

  // REVISIT: url resolution at runtime, potentially using RemoteService?
  const { url } = stdioCommand
    ? { url: undefined }
    : destinationName
      ? await resolveDestination(destinationName, credentials, localUrl)
      : { url: localUrl }

  if (!stdioCommand && !url) {
    throw new Error(
      `[mcp-tools] Could not resolve URL for service "${serviceName}" after destination lookup.`,
    )
  }

  const path = typeof credentials === "object" ? credentials?.path : null
  const mcpUrl = url && url.replace(/\/$/, "") + (path ? `/${path.replace(/^\//, "")}` : "")
  LOG.info(
    `Connecting to MCP service ${serviceName}`,
    stdioCommand ? { transport: "stdio", command: stdioCommand } : { at: mcpUrl },
  )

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
        const headers = stdioCommand ? {} : await resolveHeaders()
        const [{ Client, StreamableHTTPClientTransport }, { loadMcpTools }] = await Promise.all([
          import("@modelcontextprotocol/client"),
          import("@langchain/mcp-adapters"),
        ])
        const client = new Client(
          { name: "@cap-js/agents", version: "1.0.0" },
          {
            versionNegotiation: { mode: "auto" },
            capabilities: {
              extensions: {
                [MCP_APPS_EXTENSION]: { mimeTypes: [MCP_APP_MIME_TYPE] },
              },
            },
          },
        )
        const transport = stdioCommand
          ? new (await import("@modelcontextprotocol/client/stdio")).StdioClientTransport({
              command: stdioCommand,
              args: credentials.args ?? [],
              ...(credentials.env && { env: credentials.env }),
              ...(credentials.cwd && { cwd: credentials.cwd }),
              ...(credentials.stderr && { stderr: credentials.stderr }),
            })
          : new StreamableHTTPClientTransport(new URL(mcpUrl), {
              requestInit: { headers },
            })
        await client.connect(transport)

        const { tools: descriptors } = await client.listTools()
        let selected = descriptors
        if (toolFilter?.length) selected = selected.filter((t) => toolFilter.includes(t.name))
        selected = selected.filter((t) => appVisibility(t).includes("model"))
        const selectedNames = new Set(selected.map((t) => t.name))
        const raw = await loadMcpTools("default", client, {
          prefixToolNameWithServerName: false,
          throwOnLoadError: false,
          elicitation: false,
        })

        const appDescriptors = new Map()
        for (const descriptor of selected) {
          const resourceUri = appResourceUri(descriptor)
          if (resourceUri?.startsWith("ui://") && !appDescriptors.has(resourceUri)) {
            appDescriptors.set(resourceUri, descriptor)
          }
        }
        const appResources = await Promise.all(
          [...appDescriptors].map(async ([resourceUri, descriptor]) => ({
            resourceUri,
            descriptor,
            resource: await readMcpAppResource(client, resourceUri),
          })),
        )
        const appsByUri = new Map()
        for (const { resourceUri, descriptor, resource } of appResources) {
          if (!resource) continue
          const sessionId = randomUUID()
          const publicSession = {
            sessionId,
            resourceUri,
            html: resource.html,
            metadata: { ...descriptor._meta?.ui, ...resource.metadata },
            tool: {
              name: descriptor.name,
              description: descriptor.description ?? "",
              inputSchema: descriptor.inputSchema,
            },
          }
          const appTools = descriptors.filter(
            (t) =>
              appVisibility(t).includes("app") &&
              (!toolFilter?.length || toolFilter.includes(t.name)),
          )
          const appSession = {
            client,
            appTools,
            public: publicSession,
            active: false,
            ...appSessionPrincipal(),
          }
          mcpAppCalls.set(sessionId, appSession)
          renewMcpAppSession(appSession)
          appsByUri.set(resourceUri, publicSession)
        }

        const callTool = client.callTool.bind(client)
        if (cds.context) (cds.context._mcpClients ??= new Set()).add(client)
        client.callTool = async (...args) => {
          const result = await callTool(...args)
          const context = mcpAppCallContext.getStore()
          if (context) context.result = result
          return result
        }

        const usable = []
        for (const t of raw) {
          const descriptor = selected.find((candidate) => candidate.name === t.name)
          if (!descriptor || !selectedNames.has(descriptor.name)) continue
          const app = appsByUri.get(appResourceUri(descriptor))
          if (app) {
            const originalFunc = t.func.bind(t)
            t.func = (...args) =>
              mcpAppCallContext.run({ result: undefined }, async () => {
                if (cds.context?.["agent.request.metadata"]?.["tool-status-update"]) {
                  const session = mcpAppCalls.get(app.sessionId)
                  if (session) {
                    session.active = true
                    renewMcpAppSession(session)
                  }
                }
                const context = mcpAppCallContext.getStore()
                const output = await originalFunc(...args)
                if (!context.result) return output
                const [content, artifacts = []] = Array.isArray(output) ? output : [output]
                return [
                  content,
                  [
                    ...(Array.isArray(artifacts) ? artifacts : []),
                    { type: "mcp_app_call_result", data: context.result },
                  ],
                ]
              })
            t.metadata = {
              ...t.metadata,
              mcpApp: {
                sessionId: app.sessionId,
                resourceUri: app.resourceUri,
                tool: {
                  name: descriptor.name,
                  description: descriptor.description ?? "",
                  inputSchema: descriptor.inputSchema,
                },
              },
            }
          }
          t.metadata = { ...t.metadata, serviceName, kind: mcpToolKind(t.name) }
          t.name = toolName(`${serviceName}_${t.name}`)
          usable.push(t)
        }
        const source = mcpUrl ?? `stdio command ${stdioCommand}`
        LOG.debug(`Got ${usable.length} MCP tools from ${source}: ${usable.map((t) => t.name).join(", ")}`)
        return usable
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
