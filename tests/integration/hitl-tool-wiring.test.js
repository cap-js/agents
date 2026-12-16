import cds from "@sap/cds"
import { AIMessage } from "@langchain/core/messages"
import { fakeModel } from "@langchain/core/testing"
import { decode } from "@toon-format/toon"
import createHelpers from "../utils/helpers.js"
import { startServer, stopServer, registerCleanupHandlers } from "../utils/servers.js"
import { toolName } from "../../lib/utils/utils.js"
import { buildMcpToolsFromConnection } from "../../srv/handlers/mcp-tools.js"

// Boot the bookshop test app — CatalogService.submitOrder is annotated @agent.hitl,
// while getStock is a plain, non-gated function.
const PROJECT = import.meta.dirname + "/../projects/bookshop"
const { POST, axios } = cds.test(PROJECT)
const { sendMessage } = createHelpers({ POST, axios })
let remoteServer
registerCleanupHandlers(() => remoteServer?.kill())

const { generateTools } = await import("../../lib/agents/tools.js")
const { buildHitlInterruptMap, humanInTheLoopMiddleware } =
  await import("../../lib/agents/middleware/hitl.js")

// HITL is wired by matching tool calls against srv.actions[...]["@agent.hitl"].
// Per-action tools carry the action name directly; the generic combined "call"
// tool (the default) fronts every action behind one name and must gate per-call
// via `when`, reading the requested action from args.action.
describe("@agent.hitl tool wiring (non-hybrid)", () => {
  const service = () => cds.services["CatalogService"]
  const callArgs = (action) => ({ toolCall: { args: { action } } })

  // Toggle generateTools' per-action vs generic decision without leaking env across tests.
  const withPerActionTool = async (value, fn) => {
    const prev = cds.env.mcp
    cds.env.mcp = { ...prev, per_action_tool: value }
    try {
      return await fn()
    } finally {
      cds.env.mcp = prev
    }
  }

  it("submitOrder carries the @agent.hitl annotation (model sanity)", () => {
    expect(service().actions.submitOrder?.["@agent.hitl"]).toBeTruthy()
    expect(service().actions.getStock?.["@agent.hitl"]).toBeFalsy()
  })

  it("installs HITL middleware for an @agent.hitl action under the default config", async () => {
    const srv = service()
    const middleware = await humanInTheLoopMiddleware(srv, generateTools(srv))
    expect(middleware.length).toBeGreaterThan(0)
  })

  it("generic 'call' tool gates per-action via when (interrupts submitOrder, not getStock)", () => {
    const srv = service()
    const tools = generateTools(srv)
    expect(tools.map((t) => t.name)).toContain("call")

    const interruptOn = buildHitlInterruptMap(srv, tools)
    // One entry — the combined tool — not a per-action key.
    expect(Object.keys(interruptOn)).toEqual(["call"])
    expect(interruptOn.call.when(callArgs("submitOrder"))).toBe(true)
    expect(interruptOn.call.when(callArgs("getStock"))).toBe(false)
  })

  it("adds no 'call' entry (and no middleware) when no action is @agent.hitl", async () => {
    // Synthetic service: has actions, but none annotated — the when-based entry
    // must not be installed, so the whole HITL middleware stays off.
    const srv = { actions: { getStock: {}, listBooks: {} } }
    const tools = [{ name: "call" }]
    expect(buildHitlInterruptMap(srv, tools)).toEqual({})
    expect(await humanInTheLoopMiddleware(srv, tools)).toEqual([])
  })

  it("does not execute submitOrder when its paused tool call is rejected", async () => {
    const srv = service()
    const model = fakeModel()
      .respondWithTools([
        {
          name: "call",
          args: {
            action: "submitOrder",
            parameters: { book: 201, quantity: 1 },
          },
        },
      ])
      .respond(new AIMessage("Order declined."))
    srv.prepend((s) => s.on("buildModel", () => model))
    const dispatch = vi.spyOn(srv, "send")

    try {
      const requested = await sendMessage("catalog", "Order one copy of book 201")
      const task = requested.data.result
      expect(task.status.state).toBe("input-required")

      const rejected = await sendMessage("catalog", "no", {
        contextId: task.contextId,
        taskId: task.id,
      })
      expect(rejected.data.result.status.state).toBe("completed")
      expect(dispatch).not.toHaveBeenCalledWith("submitOrder", expect.anything())
    } finally {
      dispatch.mockRestore()
    }
  })

  it("per-action tools gate by matching the action name directly", async () => {
    const srv = service()
    const interruptOn = await withPerActionTool(true, () => {
      const tools = generateTools(srv)
      expect(tools.map((t) => t.name)).toContain("submitOrder")
      return buildHitlInterruptMap(srv, tools)
    })
    expect(interruptOn.submitOrder).toBeDefined()
    expect(interruptOn.getStock).toBeUndefined()
  })
})

describe("@agent.hitl for connected-service placeholders", () => {
  // toolName() lowercases and truncates to 60 chars, so the gate must not derive the
  // action name from the tool name.
  it("gates actions whose prefixed tool name is lowercased and truncated", () => {
    const action = "SubmitPurchaseOrderForApprovalWithAnExtremelyLongActionName"
    const serviceName = "my.long.namespace.OrderManagementService"
    const name = toolName(`${serviceName}_${action}`)
    expect(name.length).toBe(60)
    expect(name).not.toContain(action)
    cds.services[serviceName] = {
      actions: { [action]: { "@agent.hitl": true }, plain: {} },
    }
    try {
      const interruptOn = buildHitlInterruptMap({ actions: {} }, [
        { serviceName, _dynamicTools: async () => [] },
      ])
      expect(Object.keys(interruptOn).sort()).toEqual(
        [name, toolName(`${serviceName}_call`)].sort(),
      )
      expect(interruptOn[name].when).toBeUndefined()
    } finally {
      delete cds.services[serviceName]
    }
  })

  it("gates local prefixed tools, which keep the action's case", () => {
    cds.services.Svc = { actions: { submitOrder: { "@agent.hitl": true }, getStock: {} } }
    try {
      const prefix = toolName("Svc_")
      const interruptOn = buildHitlInterruptMap({ actions: {} }, [
        { name: `${prefix}submitOrder`, metadata: { serviceName: "Svc" } },
        { name: `${prefix}getStock`, metadata: { serviceName: "Svc" } },
        { name: `${prefix}call`, metadata: { serviceName: "Svc" } },
      ])
      expect(Object.keys(interruptOn).sort()).toEqual([`${prefix}call`, `${prefix}submitOrder`])
    } finally {
      delete cds.services.Svc
    }
  })

  it("does not gate A2A sub-agent tools by an accidental name match", () => {
    cds.services.SomeService = { actions: { agent: { "@agent.hitl": true } } }
    try {
      const subAgent = {
        name: "some_agent",
        metadata: { serviceName: "SomeService", kind: "agent" },
      }
      expect(buildHitlInterruptMap({ actions: {} }, [subAgent])).toEqual({})
    } finally {
      delete cds.services.SomeService
    }
  })
})

describe("remote MCP HITL through the agent API", () => {
  function responseText(task) {
    const response = task.artifacts.find((artifact) => artifact.artifactId === "response")
    return response.parts.map((part) => part.text).join("")
  }

  // Each mode uses its own existing agent because graphs are cached per service.
  it.each([
    {
      mode: "generic call",
      perAction: false,
      service: "ProtocolAgentService",
      endpoint: "protocol-agent",
    },
    {
      mode: "per-action tools",
      perAction: true,
      service: "ActionRequiresService",
      endpoint: "action-requires",
    },
  ])(
    "requires approval for remote orders without a local service instance with $mode",
    async ({ perAction, service, endpoint }) => {
      const srv = cds.services[service]
      const previous = cds.requires.CatalogService
      const localCatalog = cds.services.CatalogService
      let dispatch
      try {
        // Keep the existing contract, but remove its runtime service to match
        // a consumer that only imports the remote CatalogService model.
        delete cds.services.CatalogService
        expect(cds.services.CatalogService).toBeUndefined()
        expect(srv.model.definitions["CatalogService.submitOrder"]["@agent.hitl"]).toBe(true)
        remoteServer = await startServer(PROJECT, 0, "HITL remote catalog", {
          env: {
            CDS_CONFIG: JSON.stringify({
              requires: {
                db: { kind: "sqlite", credentials: { url: ":memory:" } },
              },
              mcp: { autowire: false, per_action_tool: perAction },
            }),
          },
        })
        const remoteUrl = remoteServer.url
        cds.requires.CatalogService = {
          kind: "mcp",
          credentials: { url: `${remoteUrl}/mcp/catalog` },
        }
        const tools = [await buildMcpToolsFromConnection("CatalogService")]
        const quantity = 2
        const call = (action, parameters) => ({
          name: toolName(perAction ? `CatalogService_${action}` : "CatalogService_call"),
          args: perAction ? parameters : { action, parameters },
        })
        const echoToolResult = (messages) => new AIMessage(messages.at(-1).content)
        const model = fakeModel()
          .respondWithTools([call("getStock", { book: 201 })])
          .respond(echoToolResult)
          .respondWithTools([call("submitOrder", { book: 201, quantity })])
          .respond(echoToolResult)
          .respondWithTools([call("submitOrder", { book: 201, quantity: 1 })])
          .respond(new AIMessage("Order declined."))
        const send = srv.send
        dispatch = vi.spyOn(srv, "send").mockImplementation(function (event, ...args) {
          if (event === "buildTools") return Promise.resolve(tools)
          if (event === "buildModel") return Promise.resolve(model)
          return send.call(this, event, ...args)
        })
        const stock = async () => {
          const response = await fetch(`${remoteUrl}/odata/v4/catalog/Books(201)?$select=stock`)
          expect(response.status).toBe(200)
          return (await response.json()).stock
        }
        const sendToAgent = async (text, options) => {
          const response = await sendMessage(endpoint, text, options)
          expect(response.status).toBe(200)
          expect(response.data.error).toBeUndefined()
          return response.data.result
        }

        const before = await stock()
        const checked = await sendToAgent("Get stock for book 201")
        expect(checked.status.state, JSON.stringify(checked.status)).toBe("completed")
        expect(decode(responseText(checked)).result).toBe(before)

        const requested = await sendToAgent("Order two copies of book 201")
        expect(requested.status.state).toBe("input-required")
        const review = requested.status.message.parts.find((part) => part.kind === "data").data
        expect(review.actionRequests).toEqual([
          expect.objectContaining(call("submitOrder", { book: 201, quantity })),
        ])
        expect(await stock()).toBe(before)

        const approved = await sendToAgent("approve", {
          contextId: requested.contextId,
          taskId: requested.id,
        })
        expect(approved.status.state).toBe("completed")
        expect(await stock(), responseText(approved)).toBe(before - quantity)

        const pending = await sendToAgent("Order one more copy of book 201")
        expect(pending.status.state).toBe("input-required")
        expect(await stock()).toBe(before - quantity)
        const rejected = await sendToAgent("no", {
          contextId: pending.contextId,
          taskId: pending.id,
        })
        expect(rejected.status.state).toBe("completed")
        expect(await stock()).toBe(before - quantity)
        expect(cds.services.CatalogService).toBeUndefined()
      } finally {
        dispatch?.mockRestore()
        cds.services.CatalogService = localCatalog
        if (previous === undefined) delete cds.requires.CatalogService
        else cds.requires.CatalogService = previous
        await stopServer(remoteServer, PROJECT, { cleanDb: false })
        remoteServer = undefined
      }
    },
    60_000,
  )
})
