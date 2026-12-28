import path from "node:path"
import fs from "node:fs"
import os from "node:os"
import { parseEnv } from "node:util"
import cds from "@sap/cds"
import { toml } from "../utils/toml.js"

const HOME = os.homedir() || process.env.HOME || process.env.USERPROFILE
const local = (file) => file.replace(HOME, "~")
const LOG = cds.log("agents")

/**
 * Autoconfiguration for anthropic -> openai -> gemini -> mock
 */
export function resolve_config(options) {
  let config = resolve_anthropic_config(options)
  if (config?.credentials?.anthropicApiUrl || config?.credentials?.apiKey) return config
  config = resolve_openai_config(options)
  if (config?.credentials?.baseURL || config?.credentials?.apiKey) return config
  config = resolve_gemini_config(options)
  if (config?.credentials?.apiKey) return config
  LOG.info(`llm kind '${options.kind ?? "(none)"}' falling back to 'mock'`)
  return { kind: "mock" }
}

/**
 * Anthropic autoconfiguration based on env, options,
 * ~/.claude/settings.json and ~/.config/opencode/opencode.json
 */
export function resolve_anthropic_config(options) {
  let config = fromAnthropicEnv()
  if (!config?.anthropicApiUrl)
    config = {
      ...config,
      ...(fromClaude() || fromOpencode()),
    }
  let { model, ...credentials } = config
  return {
    kind: "anthropic",
    model: options?.model || model,
    credentials: {
      ...credentials,
      ...options?.credentials,
    },
  }
}

function fromAnthropicEnv(env = process.env, silent) {
  let any,
    config = {}
  if ((any = env.ANTHROPIC_BASE_URL)) config.anthropicApiUrl = any
  if ((any = env.ANTHROPIC_AUTH_TOKEN)) config.apiKey = any
  if ((any = env.ANTHROPIC_API_KEY)) config.apiKey = any
  if ((any = env.ANTHROPIC_MODEL)) config.model = any
  if (!Object.keys(config).length) return null
  if (!silent) LOG.debug(`Loaded Anthropic settings from env:`, config)
  return config
}

function fromClaude() {
  if ("cached" in fromClaude) return fromClaude.cached
  const settings_json = path.join(HOME, ".claude/settings.json")
  try {
    let settings = JSON.parse(fs.readFileSync(settings_json, "utf8"))
    // https://www.schemastore.org/claude-code-settings.json

    let conf = (fromClaude.cached = fromAnthropicEnv(settings?.env, "silent"))
    if (!conf.model && settings.env) {
      let family = (settings.model || "sonnet").toUpperCase()
      conf.model = settings.env[`ANTHROPIC_DEFAULT_${family}_MODEL`] || settings?.model
    }
    LOG.debug(`Loaded config from`, local(settings_json), ":", sanitized(conf))
  } catch {
    LOG.debug(`Failed loading Claude settings from`, local(settings_json))
    fromClaude.cached = null
  }
  return fromClaude.cached
}

function fromOpencode() {
  if ("cached" in fromOpencode) return fromOpencode.cached
  const opencode_json = path.join(HOME, ".config/opencode/opencode.json")
  try {
    let conf = JSON.parse(fs.readFileSync(opencode_json, "utf8"))
    LOG.debug(`Loaded OpenCode settings from`, local(opencode_json))
    // https://opencode.ai/config.json
    let o = conf?.provider?.anthropic?.options
    if (!o) return (fromOpencode.cached = null)
    let any,
      config = {}
    if ((any = o.anthropicApiUrl ?? o.apiUrl ?? o.baseURL))
      config.anthropicApiUrl = any.replace(/\/v1$/, "") // opencode expects the versioned baseUrl, others do not
    if ((any = o.anthropicApiKey ?? o.apiKey)) config.apiKey = any
    if ((any = conf?.model)) config.model = any.replace("anthropic/", "")
    fromOpencode.cached = Object.keys(config).length ? config : null
    LOG.debug(`Loaded config from`, local(opencode_json), ":", sanitized(config))
  } catch {
    LOG.debug(`Failed loading OpenCode settings from`, local(opencode_json))
    fromOpencode.cached = null
  }
  return fromOpencode.cached
}

/**
 * OpenAI autoconfiguration based on env, options,
 * ~/.codex/config.toml and ~/.config/opencode/opencode.json
 */
export function resolve_openai_config(options = {}) {
  let config = fromOpenAIEnv()
  if (!config?.baseURL)
    config = {
      ...config,
      ...fromCodex(),
      ...fromOpencodeOpenAI(),
    }
  let { model, ...credentials } = config
  return {
    kind: "openai",
    model: options?.model || model,
    credentials: {
      ...credentials,
      ...options?.credentials,
    },
  }
}

function fromOpenAIEnv(env = process.env) {
  let any,
    config = {}
  if ((any = env.OPENAI_BASE_URL)) config.baseURL = any
  if ((any = env.OPENAI_API_KEY)) config.apiKey = any
  if ((any = env.OPENAI_MODEL)) config.model = any
  if (!Object.keys(config).length) return null
  LOG.debug(`Loaded OpenAI settings from env:`, config)
  return config
}

function fromCodex() {
  if ("cached" in fromCodex) return fromCodex.cached
  const codex_toml = path.join(HOME, ".codex/config.toml")
  try {
    let conf = toml.parse(fs.readFileSync(codex_toml, "utf8"))
    LOG.debug(`Loaded Codex settings from`, local(codex_toml))
    const provider = conf.model_provider ?? "openai"
    const p = conf.model_providers?.[provider] ?? {}
    let apiKey = (p.env_key && process.env[p.env_key]) || p.experimental_bearer_token
    if (!apiKey && p.requires_openai_auth) apiKey = fromCodexAuth()
    let any,
      config = {}
    if ((any = p.base_url)) config.baseURL = any
    if (
      (any =
        (p.env_key && process.env[p.env_key]) ??
        p.experimental_bearer_token ??
        (p.requires_openai_auth && fromCodexAuth()))
    )
      config.apiKey = any
    if ((any = conf.model)) config.model = any
    fromCodex.cached = Object.keys(config).length ? config : null
    LOG.debug(`Loaded config from`, local(codex_toml), ":", sanitized(config))
  } catch {
    LOG.debug(`Failed loading Codex settings from`, local(codex_toml))
    fromCodex.cached = null
  }
  return fromCodex.cached
}

function fromCodexAuth() {
  const auth_json = path.join(HOME, ".codex/auth.json")
  try {
    let auth = JSON.parse(fs.readFileSync(auth_json, "utf8"))
    // auth.json stores the key under OPENAI_API_KEY (or a custom env var name)
    return auth?.OPENAI_API_KEY ?? null
  } catch {
    LOG.debug(`Failed loading Codex auth from`, local(auth_json))
    return null
  }
}

function fromOpencodeOpenAI() {
  if ("cached" in fromOpencodeOpenAI) return fromOpencodeOpenAI.cached
  const opencode_json = path.join(HOME, ".config/opencode/opencode.json")
  try {
    let conf = JSON.parse(fs.readFileSync(opencode_json, "utf8"))
    LOG.debug(`Loaded OpenCode settings from`, local(opencode_json))
    // https://opencode.ai/config.json
    let o = conf?.provider?.openai?.options
    if (!o) return (fromOpencodeOpenAI.cached = null)
    let any,
      config = {}
    if ((any = o.baseURL ?? o.baseURL)) config.baseURL = any
    if ((any = o.apiKey)) config.apiKey = any
    if ((any = conf?.model)) config.model = any.replace("openai/", "")
    fromOpencodeOpenAI.cached = Object.keys(config).length ? config : null
    LOG.debug(
      `Loaded config from`,
      local(opencode_json),
      ":",
      sanitized(fromOpencodeOpenAI.cached || {}),
    )
  } catch {
    LOG.debug(`Failed loading OpenCode settings from`, local(opencode_json))
    fromOpencodeOpenAI.cached = null
  }
  return fromOpencodeOpenAI.cached
}

/**
 * Gemini API autoconfiguration from Gemini CLI, OpenCode and environment.
 * Explicit CDS options win over environment, then OpenCode, then Gemini CLI.
 */
export function resolve_gemini_config(options = {}) {
  const { model, ...credentials } = {
    ...fromGeminiCli(),
    ...fromOpencodeGemini(),
    ...fromGeminiEnv(),
  }
  return {
    ...options,
    kind: "gemini",
    model: options.model || model || "gemini-2.5-flash",
    credentials: { ...credentials, ...options.credentials },
  }
}

function fromGeminiEnv(env = process.env, silent) {
  const config = {}
  const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY
  const baseUrl = env.GOOGLE_GEMINI_BASE_URL || env.GEMINI_API_BASE_URL
  if (apiKey) config.apiKey = apiKey
  if (baseUrl) config.baseUrl = baseUrl
  if (env.GEMINI_MODEL) config.model = env.GEMINI_MODEL
  if (!Object.keys(config).length) return null
  if (!silent) LOG.debug(`Loaded Gemini settings from env:`, sanitized(config))
  return config
}

function readGeminiSettings(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    LOG.debug(`Failed loading Gemini settings from`, local(file))
    return null
  }
}

function fromGeminiCli() {
  if ("cached" in fromGeminiCli) return fromGeminiCli.cached
  const directory = path.join(HOME, ".gemini")
  const settings = readGeminiSettings(path.join(directory, "settings.json"))
  let env = {}
  try {
    env = parseEnv(fs.readFileSync(path.join(directory, ".env"), "utf8"))
  } catch {
    LOG.debug(`Failed loading Gemini CLI environment from`, local(path.join(directory, ".env")))
  }
  const config = { ...fromGeminiEnv(env, true) }
  const model = settings?.model?.name
  // CLI auto-routing selectors are not Gemini API model IDs.
  if (typeof model === "string" && model && !model.startsWith("auto-")) config.model = model
  fromGeminiCli.cached = config
  LOG.debug(`Loaded Gemini CLI config:`, sanitized(config))
  return config
}

function opencodeValue(value) {
  if (typeof value !== "string") return undefined
  const env = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value)
  return env ? process.env[env[1]] : value
}

function fromOpencodeGemini() {
  if ("cached" in fromOpencodeGemini) return fromOpencodeGemini.cached
  const configDirectory = process.env.XDG_CONFIG_HOME || path.join(HOME, ".config")
  const file = path.join(configDirectory, "opencode/opencode.json")
  const settings = readGeminiSettings(file)
  const providers = settings?.provider || settings?.providers || {}
  const [providerId, provider] =
    Object.entries(providers).find(
      ([id, config]) =>
        ["google", "gemini"].includes(id) ||
        ["google", "gemini"].includes(config?.canonical) ||
        ["@ai-sdk/google", "@opencode/ai/providers/google"].includes(
          config?.npm || config?.package,
        ),
    ) || []
  const options = provider?.options || provider?.settings || {}
  const dataDirectory = process.env.XDG_DATA_HOME || path.join(HOME, ".local/share")
  const auth = readGeminiSettings(path.join(dataDirectory, "opencode/auth.json"))
  const stored = auth?.[providerId] || auth?.google || auth?.gemini
  const config = {}
  const apiKey = opencodeValue(options.apiKey) || (stored?.type === "api" && stored.key)
  const baseUrl = opencodeValue(options.baseURL || options.baseUrl)
  const apiVersion = opencodeValue(options.apiVersion)
  const model = opencodeValue(settings?.model)
  if (typeof apiKey === "string" && apiKey) config.apiKey = apiKey
  if (baseUrl) config.baseUrl = baseUrl
  if (apiVersion) config.apiVersion = apiVersion
  if (model?.includes("/")) {
    const slash = model.indexOf("/")
    const selected = model.slice(0, slash)
    if ([providerId, "google", "gemini"].includes(selected)) config.model = model.slice(slash + 1)
  }
  fromOpencodeGemini.cached = config
  LOG.debug(`Loaded Gemini config from`, local(file), ":", sanitized(config))
  return config
}

const sanitized = ({ apiKey, ...rest }) => ({
  ...rest,
  apiKey: apiKey ? "***" : undefined,
})
