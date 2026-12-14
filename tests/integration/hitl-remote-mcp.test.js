import { randomUUID } from "node:crypto"
import { createServer } from "node:net"
import path from "node:path"
import { decode } from "@toon-format/toon"
import { startServer, stopServer, registerCleanupHandlers } from "../utils/servers.js"

const PROJECT = path.resolve(import.meta.dirname, "../projects/remote-hitl")
const servers = new Set()

registerCleanupHandlers(() => {
  for (const server of servers) server.kill()
})

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, resolve)
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

async function sendMessage(url, text, { contextId, taskId } = {}) {
  const response = await fetch(`${url}/a2a/order-agent/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "message/send",
      params: {
        message: {
          kind: "message",
          messageId: randomUUID(),
          role: "user",
          ...(contextId && { contextId }),
          ...(taskId && { taskId }),
          parts: [{ kind: "text", text }],
        },
      },
    }),
  })
  expect(response.status).toBe(200)
  const body = await response.json()
  expect(body.error).toBeUndefined()
  return body.result
}

async function stock(url) {
  const response = await fetch(`${url}/odata/v4/catalog/Books(201)?$select=stock`)
  expect(response.status).toBe(200)
  return (await response.json()).stock
}

function responseText(task) {
  const response = task.artifacts.find((artifact) => artifact.artifactId === "response")
  return response.parts.map((part) => part.text).join("")
}

describe("remote MCP HITL through the agent API", () => {
  it.each([
    { mode: "generic call", perAction: false },
    { mode: "per-action tools", perAction: true },
  ])(
    "reads stock, pauses submitOrder, and executes after approval with $mode",
    async ({ perAction }) => {
      const [remotePort, callerPort] = await Promise.all([freePort(), freePort()])
      const remoteUrl = `http://localhost:${remotePort}`
      const callerUrl = `http://localhost:${callerPort}`
      const processes = []
      try {
        const remote = await startServer(PROJECT, remotePort, "HITL remote catalog", {
          env: {
            PORT: String(remotePort),
            CDS_CONFIG: JSON.stringify({ mcp: { per_action_tool: perAction } }),
          },
        })
        servers.add(remote)
        processes.push(remote)
        const caller = await startServer(PROJECT, callerPort, "HITL calling agent", {
          env: {
            PORT: String(callerPort),
            CDS_CONFIG: JSON.stringify({
              requires: {
                CatalogService: { kind: "mcp", credentials: { url: `${remoteUrl}/mcp/catalog` } },
              },
            }),
          },
        })
        servers.add(caller)
        processes.push(caller)

        const before = await stock(remoteUrl)
        const checked = await sendMessage(
          callerUrl,
          JSON.stringify({ action: "getStock", book: 201 }),
        )
        expect(checked.status.state).toBe("completed")
        expect(decode(responseText(checked)).result).toBe(before)

        const quantity = 2
        const requested = await sendMessage(
          callerUrl,
          JSON.stringify({ action: "submitOrder", book: 201, quantity }),
        )
        expect(requested.status.state).toBe("input-required")
        const review = requested.status.message.parts.find((part) => part.kind === "data").data
        const name = perAction ? "CatalogService_submitOrder" : "CatalogService_call"
        const args = perAction
          ? { book: 201, quantity }
          : { action: "submitOrder", parameters: { book: 201, quantity } }
        expect(review.actionRequests).toEqual([expect.objectContaining({ name, args })])
        expect(await stock(remoteUrl)).toBe(before)

        const approved = await sendMessage(callerUrl, "approve", {
          contextId: requested.contextId,
          taskId: requested.id,
        })
        expect(approved.status.state).toBe("completed")
        expect(await stock(remoteUrl), responseText(approved)).toBe(before - quantity)
      } finally {
        await Promise.all(
          processes.map((server) => stopServer(server, PROJECT, { cleanDb: false })),
        )
        for (const server of processes) servers.delete(server)
      }
    },
    60_000,
  )
})
