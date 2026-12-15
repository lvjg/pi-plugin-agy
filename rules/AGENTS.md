# Pi Bridge Routing Rules

- Delegate to Pi only when the user invokes `/pi` or explicitly asks to dispatch a local Pi subagent/worker; handle simple bounded tasks directly.
- When delegating to Pi, load the `pi` skill first and call `pi-bridge_runtime` MCP tools directly via `call_mcp_tool` (do not wrap Pi calls in a subagent).
- Leave `model` and `thinking` unset unless the user specifies them, keep `allowMcp` / `allowExtensions` / `approveProject` disabled by default unless explicitly requested, and report `jobId`, `sessionId`, status, warnings, and errors faithfully.
