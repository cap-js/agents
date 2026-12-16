import cds from "@sap/cds"

const { POST } = cds.test(import.meta.dirname + "/../projects/deep-agent")

const send = (text, previous) =>
  POST("/a2a/zero-code-agent/", {
    jsonrpc: "2.0",
    id: 1,
    method: "message/send",
    params: {
      message: {
        kind: "message",
        messageId: cds.utils.uuid(),
        role: "user",
        parts: [{ kind: "text", text }],
        ...(previous && { contextId: previous.contextId }),
      },
    },
  }).then((res) => res.data.result)

const replyText = (task) =>
  task.status.message?.parts
    ?.filter((p) => p.kind === "text")
    .map((p) => p.text)
    .join("")

describe("@cap-js/agents - deep agent state (DeltaChannel messages)", () => {
  // installed before the first request: the graph is built lazily and cached
  const seen = []
  beforeAll(async () => {
    const srv = await cds.connect.to("ZeroCodeAgentService")
    srv.after("buildModel", (model) => {
      if (!model || model._captureInstalled) return
      const generate = model._generate.bind(model)
      model._generate = async (messages, ...args) => {
        seen.push(messages)
        return generate(messages, ...args)
      }
      model._captureInstalled = true
      return model
    })
  })

  it("returns the assistant text, not the raw deepagents state", async () => {
    const task = await send("hello")
    expect(task.status.state).toBe("completed")
    const text = replyText(task)
    expect(text).toContain("Mock LLM")
    expect(text).not.toContain("memoryContents")
  })

  it("replays earlier turns into the model on a follow-up in the same context", async () => {
    const first = await send("first question")
    expect(first.status.state).toBe("completed")
    const second = await send("second question", first)
    expect(second.status.state).toBe("completed")

    const humanTexts = (msgs) =>
      msgs.filter((m) => m._getType?.() === "human").map((m) => JSON.stringify(m.content))
    const lastCall = humanTexts(seen.at(-1)).join("\n")
    expect(lastCall).toContain("first question")
    expect(lastCall).toContain("second question")
  })
})
