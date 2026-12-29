import Gemini from "../../lib/models/gemini.js"
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages"

function model() {
  return new Gemini("llm", {
    model: "gemini-4-neon",
    credentials: { apiKey: "fixture-key", baseURL: "https://gemini.example/v1beta" },
    maxRetries: 0,
  })
}

const calls = [
  { id: "read-1", name: "read_file", args: { path: "package.json" } },
  { id: "run-1", name: "run", args: { command: "find . -maxdepth 3" } },
]

afterEach(() => vi.unstubAllGlobals())

describe("Gemini tool history", () => {
  it.each(["tool_call", "tool_use"])(
    "serializes %s content and top-level calls exactly once without changing history",
    (type) => {
      const assistant = new AIMessage({
        content: [
          { type: "text", text: "Inspecting the project" },
          { type: "thinking", thinking: "Read and list files", signature: "thinking-signature" },
          ...calls.map((call) => ({ ...call, type, input: call.args })),
        ],
        tool_calls: calls,
        additional_kwargs: {
          __gemini_function_call_thought_signatures__: { "read-1": "call-signature" },
        },
      })
      const before = JSON.stringify(assistant)
      const request = model()._buildGenerateContentRequest(
        [new HumanMessage("Inspect the project"), assistant],
        {},
      )
      expect(request.contents[1].parts).toEqual([
        { text: "Inspecting the project" },
        { text: "Read and list files", thought: true, thoughtSignature: "thinking-signature" },
        {
          functionCall: { name: calls[0].name, args: calls[0].args },
          thoughtSignature: "call-signature",
        },
        { functionCall: { name: calls[1].name, args: calls[1].args } },
      ])
      expect(JSON.stringify(assistant)).toBe(before)
    },
  )

  it("preserves distinct parallel calls with identical names and arguments", () => {
    const tool_calls = [calls[0], { ...calls[0], id: "read-2" }]
    const assistant = new AIMessage({
      content: [],
      tool_calls,
      response_metadata: { output_version: "v1" },
    })
    expect(assistant.content).toHaveLength(2)
    const before = JSON.stringify(assistant)
    const request = model()._buildGenerateContentRequest([assistant], {})
    expect(request.contents[0].parts).toHaveLength(2)
    expect(JSON.stringify(assistant)).toBe(before)
  })

  it("keeps content-only tool calls", () => {
    const assistant = new AIMessage([{ type: "tool_use", name: "read_file", input: calls[0].args }])
    const request = model()._buildGenerateContentRequest([assistant], {})
    expect(request.contents[0].parts).toEqual([
      { functionCall: { name: "read_file", args: calls[0].args } },
    ])
  })

  it("groups only consecutive responses, retaining errors and separate conversation turns", () => {
    const messages = [
      new SystemMessage("Be helpful"),
      new HumanMessage("Inspect the project"),
      new AIMessage({ content: "", tool_calls: calls }),
      new ToolMessage({ content: "{}", tool_call_id: "read-1" }),
      new ToolMessage({ content: "Command failed", tool_call_id: "run-1", status: "error" }),
      new AIMessage("Inspection complete"),
      new HumanMessage("Read again"),
      new AIMessage({ content: "", tool_calls: [calls[0]] }),
      new ToolMessage({ content: "Updated file", tool_call_id: "read-1" }),
      new HumanMessage("Explain the result"),
    ]
    const before = JSON.stringify(messages)
    const request = model()._buildGenerateContentRequest(messages, {})
    expect(request.systemInstruction.parts).toEqual([{ text: "Be helpful" }])
    expect(request.contents.map((turn) => turn.role)).toEqual([
      "user",
      "model",
      "user",
      "model",
      "user",
      "model",
      "user",
      "user",
    ])
    expect(request.contents[2].parts).toEqual([
      { functionResponse: { name: "read_file", response: { result: "{}" } } },
      { functionResponse: { name: "run", response: { error: { details: "Command failed" } } } },
    ])
    expect(request.contents[6].parts).toEqual([
      { functionResponse: { name: "read_file", response: { result: "Updated file" } } },
    ])
    expect(request.contents[7].parts).toEqual([{ text: "Explain the result" }])
    expect(JSON.stringify(messages)).toBe(before)
  })

  it.each([false, true])("round-trips parallel tool calls with streaming=%s", async (streaming) => {
    const requests = []
    vi.stubGlobal("fetch", async (url, options) => {
      expect(String(url)).toBe(
        `https://gemini.example/v1beta/models/gemini-4-neon:${streaming ? "streamGenerateContent?alt=sse" : "generateContent"}`,
      )
      const body = JSON.parse(options.body)
      requests.push(body)
      const parts =
        requests.length === 1
          ? calls.map((call) => ({ functionCall: { name: call.name, args: call.args } }))
          : [{ text: "Inspection complete" }]
      const response = { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }
      return streaming
        ? new Response(`data: ${JSON.stringify(response)}\n\n`, {
            headers: { "Content-Type": "text/event-stream" },
          })
        : Response.json(response)
    })
    const gemini = model().bindTools([
      { functionDeclarations: calls.map(({ name }) => ({ name })) },
    ])
    const invoke = async (messages) => {
      if (!streaming) return gemini.invoke(messages)
      let response
      for await (const chunk of await gemini.stream(messages))
        response = response ? response.concat(chunk) : chunk
      return response
    }
    const human = new HumanMessage("Inspect the project")
    const assistant = await invoke([human])
    expect(assistant.tool_calls).toHaveLength(2)
    const results = assistant.tool_calls.map(
      (call) =>
        new ToolMessage({
          content: call.name === "read_file" ? "{}" : "Still running",
          tool_call_id: call.id,
          name: call.name,
        }),
    )
    const response = await invoke([human, assistant, ...results])
    expect(response.content).toBe("Inspection complete")
    expect(requests).toHaveLength(2)
    expect(requests[1].contents).toHaveLength(3)
    expect(requests[1].contents[1].parts.filter((part) => part.functionCall)).toHaveLength(2)
    expect(requests[1].contents[2].parts.map((part) => part.functionResponse)).toEqual([
      { name: "read_file", response: { result: "{}" } },
      { name: "run", response: { result: "Still running" } },
    ])
  })
})
