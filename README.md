[![REUSE status](https://api.reuse.software/badge/github.com/cap-js/agents)](https://api.reuse.software/info/github.com/cap-js/agents)

# SAP Cloud Application Programming Model, agent development plugin for Node.js

## About this project

CDS plugin for building agents based on the [A2A](https://a2a-protocol.org) protocol.

## Usage

For detailed instructions about setup and usage, refer to the [official documentation](https://cap.cloud.sap/docs/guides/ai/cap-agents).

### MCP Apps in the preview

The built-in chat preview renders MCP Apps declared by connected MCP tools through `_meta.ui.resourceUri`. It reads the HTML resource on the backend and hosts it in a sandboxed iframe. Tools exposed to the app can be called through the MCP server's `app` visibility. Open the agent's `/preview/` URL and invoke an app-enabled tool to see its UI. For the Bookshop sample, use `http://localhost:4004/a2a/catalog/preview/` and ask the agent to use `get-system-info`.

For example, add the System Monitor app as a stdio MCP connection in `package.json`:

```json
{
  "cds": {
    "requires": {
      "systemMonitor": {
        "kind": "mcp",
        "credentials": {
          "command": "npx",
          "args": [
            "-y",
            "--silent",
            "--registry=https://registry.npmjs.org/",
            "@modelcontextprotocol/server-system-monitor",
            "--stdio"
          ]
        }
      }
    }
  }
}
```

## Support, Feedback, Contributing

This project is open to feature requests/suggestions, bug reports etc. via [GitHub issues](https://github.com/cap-js/agents/issues). Contribution and feedback are encouraged and always welcome. For more information about how to contribute, the project structure, as well as additional contribution information, see our [Contribution Guidelines](CONTRIBUTING.md).

## Security / Disclosure

If you find any bug that may be a security problem, please follow the instructions found [in our security policy](https://github.com/cap-js/agents/security/policy) on how to report it. Please do not create GitHub issues for security-related doubts or problems.

## Code of Conduct

We as members, contributors, and leaders pledge to make participation in our community a harassment-free experience for everyone. By participating in this project, you agree to abide by its [Code of Conduct](https://github.com/cap-js/.github/blob/main/CODE_OF_CONDUCT.md) at all times.

## Licensing

Copyright 2026 SAP SE or an SAP affiliate company and cap-js/mcp contributors. Please see our [LICENSE](./LICENSES/Apache-2.0.txt) for copyright and license information. Detailed information including third-party components and their licensing/copyright information is available [via the REUSE tool](https://api.reuse.software/info/github.com/cap-js/agents).
