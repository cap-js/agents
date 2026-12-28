import fs from "node:fs"
import os from "node:os"
import "@sap/cds"

async function configuration(settings, environment = {}) {
  vi.resetModules()
  vi.spyOn(os, "homedir").mockReturnValue("/gemini-config-fixture")
  for (const key of [
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GEMINI_MODEL",
    "GOOGLE_GEMINI_BASE_URL",
    "GEMINI_API_BASE_URL",
  ])
    vi.stubEnv(key, environment[key] || "")
  vi.stubEnv("XDG_CONFIG_HOME", "/gemini-config-fixture/config")
  vi.stubEnv("XDG_DATA_HOME", "/gemini-config-fixture/data")
  const read = fs.readFileSync.bind(fs)
  vi.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
    if (String(file) === "/gemini-config-fixture/config/opencode/opencode.json")
      return JSON.stringify(settings)
    if (String(file) === "/gemini-config-fixture/data/opencode/auth.json") return "{}"
    if (String(file).startsWith("/gemini-config-fixture/"))
      throw Object.assign(new Error("Missing fixture file"), { code: "ENOENT" })
    return read(file, ...args)
  })
  return import("../../lib/config/local.js")
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("Gemini CLI configuration", () => {
  it("loads the standard OpenCode Google provider and selected model", async () => {
    const { resolve_gemini_config } = await configuration({
      model: "google/gemini-2.5-flash",
      provider: {
        google: { options: { apiKey: "fixture-key", baseURL: "https://google.example/v1beta" } },
      },
    })
    const config = resolve_gemini_config()
    expect(config.model).toBe("gemini-2.5-flash")
    expect(config.credentials).toEqual({
      apiKey: "fixture-key",
      baseUrl: "https://google.example/v1beta",
    })
  })

  it("loads a canonical Google provider with a custom ID and settings layout", async () => {
    const { resolve_gemini_config } = await configuration({
      model: "hai-google/gemini-4-neon",
      providers: {
        "hai-openai": { canonical: "openai", settings: { apiKey: "other-key" } },
        "hai-google": {
          canonical: "google",
          settings: { apiKey: "fixture-key", baseURL: "http://localhost:6655/gemini/v1beta" },
        },
      },
    })
    const config = resolve_gemini_config()
    expect(config.model).toBe("gemini-4-neon")
    expect(config.credentials).toEqual({
      apiKey: "fixture-key",
      baseUrl: "http://localhost:6655/gemini/v1beta",
    })
  })

  it("keeps explicit CDS selection when OpenCode selects a different provider", async () => {
    const { resolve_gemini_config } = await configuration(
      {
        model: "hai-openai/gpt-6.1-sol",
        providers: { "hai-google": { canonical: "google", settings: { apiKey: "fixture-key" } } },
      },
      { GEMINI_API_KEY: "environment-key" },
    )
    const env = resolve_gemini_config()
    expect(env.model).toBe("gemini-2.5-flash")
    expect(env.credentials.apiKey).toBe("environment-key")
    const explicit = resolve_gemini_config({
      model: "gemini-4-neon",
      credentials: { apiKey: "explicit-key" },
    })
    expect(explicit.model).toBe("gemini-4-neon")
    expect(explicit.credentials.apiKey).toBe("explicit-key")
  })

  it("sends nullable tool schemas through the Gemini JSON Schema field", async () => {
    await configuration({})
    const { default: Gemini } = await import("../../lib/models/gemini.js")
    const { tool } = await import("@langchain/core/tools")
    const { z } = await import("zod")
    let requests = 0
    vi.stubGlobal("fetch", async (url, options) => {
      requests++
      expect(String(url)).toBe(
        "https://gemini.example/v1beta/models/gemini-2.5-flash:generateContent",
      )
      const body = JSON.parse(options.body)
      const declaration = body.tools[0].functionDeclarations[0]
      expect(declaration.parameters).toBeUndefined()
      expect(declaration.parametersJsonSchema.properties.expectedRevision.type).toEqual([
        "string",
        "null",
      ])
      return Response.json({
        candidates: [
          {
            content: { role: "model", parts: [{ text: "GEMINI_SCHEMA_OK" }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
      })
    })
    const model = new Gemini("llm", {
      model: "gemini-2.5-flash",
      credentials: { apiKey: "fixture-key", baseURL: "https://gemini.example/v1beta" },
      maxRetries: 0,
    })
    const write = tool(() => "unused", {
      name: "write_file",
      description: "Write a file",
      schema: z.object({ expectedRevision: z.string().nullable() }),
    })
    const response = await model.bindTools([write]).invoke("Check the tool schema")
    expect(response.content).toBe("GEMINI_SCHEMA_OK")
    expect(response.usage_metadata.total_tokens).toBe(16)
    expect(requests).toBe(1)
  })
})
