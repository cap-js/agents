[![REUSE status](https://api.reuse.software/badge/github.com/cap-js/agents)](https://api.reuse.software/info/github.com/cap-js/agents)

# SAP Cloud Application Programming Model, agent development plugin for Node.js

## About this project

CDS plugin for building agents based on the [A2A](https://a2a-protocol.org) protocol.

## Usage

For detailed instructions about setup and usage, refer to the [official documentation](https://cap.cloud.sap/docs/guides/ai/cap-agents).

### Gemini API

Select the native Gemini API provider in `.cdsrc.yaml`:

```yaml
requires:
  llm:
    kind: gemini
    model: gemini-2.5-flash
```

`google` is an alias for `gemini`. The `with-gemini` profile also selects this
provider. Streaming, tool calls and token usage use the LangChain Google adapter.

API-key and model settings are discovered from the same local configuration
style as the Anthropic and OpenAI providers:

- Gemini CLI: `~/.gemini/settings.json` (`model.name`) and `~/.gemini/.env`
  (`GEMINI_API_KEY` or `GOOGLE_API_KEY`, optionally `GEMINI_MODEL`).
- OpenCode: `~/.config/opencode/opencode.json`, using `provider.google.options`
  (`apiKey`, `baseURL`, optionally `apiVersion`) and a `google/<model>` selection.
  `{env:VARIABLE}` references are resolved from the process environment. API-key
  entries in `~/.local/share/opencode/auth.json` are also supported.
  Custom provider IDs are supported through `canonical: "google"` or the Google
  provider package. The `providers.<id>.settings` layout is supported alongside
  `provider.<id>.options`, including model selections such as `hai-google/<model>`.
- Environment: `GEMINI_API_KEY` (preferred over `GOOGLE_API_KEY`), `GEMINI_MODEL`,
  and optionally `GOOGLE_GEMINI_BASE_URL` or `GEMINI_API_BASE_URL`.

Explicit CDS options override environment settings, which override OpenCode,
which overrides Gemini CLI settings. OpenCode paths respect `XDG_CONFIG_HOME`
and `XDG_DATA_HOME`. The default model is `gemini-2.5-flash`; Gemini CLI's `auto-*`
routing selectors fall back to that default because they are not API model IDs.
The existing `auto` provider checks Anthropic, OpenAI, Gemini, then the mock.

For an explicit credential or API endpoint, use `credentials.apiKey`,
`credentials.baseUrl` (also `baseURL` or `url`) and `credentials.apiVersion`.
Versioned OpenCode base URLs such as `https://generativelanguage.googleapis.com/v1beta`
are split into the endpoint and API version. Generation options can be supplied
directly on `llm`; `maxTokens` and `max_tokens` map to Gemini's `maxOutputTokens`.
This provider uses API keys; Gemini CLI OAuth and Vertex AI authentication are
separate from the native Gemini API.

## Task execution deadlines

Task execution deadlines respect the quota configuration. Setting agents.quotas
to false disables the task deadline. With quotas enabled,
agents.quotas.maxExecutionTimePerTask uses the configured positive duration
(default five minutes); false or zero disables this deadline specifically.
External cancellation and model/network timeouts remain separate.

## Support, Feedback, Contributing

This project is open to feature requests/suggestions, bug reports etc. via [GitHub issues](https://github.com/cap-js/agents/issues). Contribution and feedback are encouraged and always welcome. For more information about how to contribute, the project structure, as well as additional contribution information, see our [Contribution Guidelines](CONTRIBUTING.md).

## Security / Disclosure

If you find any bug that may be a security problem, please follow the instructions found [in our security policy](https://github.com/cap-js/agents/security/policy) on how to report it. Please do not create GitHub issues for security-related doubts or problems.

## Code of Conduct

We as members, contributors, and leaders pledge to make participation in our community a harassment-free experience for everyone. By participating in this project, you agree to abide by its [Code of Conduct](https://github.com/cap-js/.github/blob/main/CODE_OF_CONDUCT.md) at all times.

## Licensing

Copyright 2026 SAP SE or an SAP affiliate company and cap-js/mcp contributors. Please see our [LICENSE](./LICENSES/Apache-2.0.txt) for copyright and license information. Detailed information including third-party components and their licensing/copyright information is available [via the REUSE tool](https://api.reuse.software/info/github.com/cap-js/agents).
