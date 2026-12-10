# Bookshop Sample

Zero-code agent. Annotate with `@agent` - the plugin generates tools, agent card, and ReAct loop automatically.

## What the Agent Can Do

- **Query** books, genres, currencies from the catalog
- **Submit orders** for books (with stock validation)
- **Get stock** levels for specific books

## Running

```bash
cds w tests/projects/bookshop --profile hybrid
```

## MCP App Preview

Open the chat preview at `http://localhost:4004/a2a/catalog/preview/`. The System Monitor MCP server is configured in this sample. Ask the agent to use `get-system-info`; its MCP App UI appears in the chat when that tool runs.

Agent endpoint: `http://localhost:4004/a2a/catalog/`

Agent card: `http://localhost:4004/a2a/catalog/.well-known/agent-card.json`
