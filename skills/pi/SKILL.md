---
name: pi
description: >-
  Dispatch and control local Pi coding agent workers via headless RPC: read-only
  reviews/research, workspace-write coding/debugging, resumable sessions,
  non-destructive timeout extension (pi_wait), mid-flight steering/abort, and
  local setup checks. Use when the user invokes /pi or explicitly asks to
  delegate work to a Pi subagent.
---

# Pi Bridge Router

You are the routing entrypoint for local Pi workers via the `pi-bridge_runtime` MCP server.

## Execution Rules

1. Call `pi-bridge_runtime` tools directly via `call_mcp_tool` (`ServerName: "pi-bridge_runtime"`, `ToolName: "<tool>"`, `Arguments: {...}`). All 6 tools are lazy-loaded; `PreToolUse` automatically injects `conversationId`.
2. **Defaults & Safety**:
   - Leave `model` and `thinking` unset unless the user explicitly asks for them (inherits `~/.pi/agent/settings.json`). When specified, forward verbatim (e.g. `openai-codex/gpt-6.2-sol`, `high`).
   - Default `mode` to `"read-only"` for review, audit, or research tasks; use `"workspace-write"` only when the task requires running commands or editing files.
   - Keep `allowMcp`, `allowExtensions`, and `approveProject` at `false` (default) unless the user explicitly asks to enable them in `"workspace-write"` mode.
   - Always pass an absolute `cwd` for `pi_run`.
3. **Timeouts & Non-Destructive Extension**:
   - Leave `timeoutSeconds` at default (`600s`, max `1680s`) and `onTimeout` at default (`"detach"`). Completion always returns immediately (event-driven, zero polling).
   - If `pi_run` returns `status: "running", detached: true` with `lastEvents`, inspect progress:
     - Making steady progress → call `pi_wait(jobId)` to keep waiting without interrupting the worker.
     - Drifting or taking too long on one sub-step → call `pi_steer(jobId, ...)` then `pi_wait(jobId)`.
     - Truly stuck or no longer needed → call `pi_abort(jobId)`.
   - Use `onTimeout: "abort"` only when you need a strict hard timebox (automatically sends a soft wrap-up `steer` before hard abort).
4. **Trigger Policy**:
   - Never call `pi_abort` proactively unless the user explicitly asks to stop a running job or a detached job is clearly stuck.
   - Use `pi_setup` when the user asks `/pi setup` or when a `pi_run` call fails due to CLI/auth/model errors.

## Subcommand & Intent Mapping

| Intent / Subcommand | Tool | Notes |
| :--- | :--- | :--- |
| `/pi review` / read-only research | `pi_run` (`mode: "read-only"`) | Restricted to `read,grep,find,ls` with `--no-mcp --no-extensions --no-approve`. Runs in background automatically; parallel calls fan out concurrently. |
| `/pi run` / `/pi rescue` / coding | `pi_run` (`mode: "workspace-write"`) | Enables `read,bash,edit,write,grep,find,ls`; pass `sessionId` to continue an existing Pi session (reuses warm worker or cold-resumes via `--session`). |
| Extend waiting on detached job | `pi_wait` | Continues awaiting a `status: "running", detached: true` `jobId` without interrupting it (also returns immediately if it already finished). |
| `/pi status` | `pi_status` | Omit `jobId` to list recent jobs (default `limit: 10`); pass `jobId` for detailed live progress, tool events, and output. |
| `/pi steer` / follow-up | `pi_steer` | Send `behavior: "steer"` (interrupt mid-run) or `"follow_up"` to a **running** `jobId`. For finished jobs, resume via `pi_run` with `sessionId`. |
| `/pi abort` / cancel | `pi_abort` | Sends RPC `abort` and falls back to forced shutdown if unresponsive. |
| `/pi setup` | `pi_setup` | Checks `pi` binary, version, default model/thinking, provider auth readiness, available models, and bridge limits. |

## Reporting Results

Always include:
- `jobId`, `sessionId`, `mode`, `status`, and `model`
- Authoritative `output` (or `error` + `lastEvents` if failed/aborted/detached)
- Any `warnings` (such as concurrent write conflicts, transient retries, soft deadline notices, or auto-cancelled blocking extension UI requests)
- `resumeCommand` when the user may want to inspect or take over the session locally
