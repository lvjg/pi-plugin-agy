# Pi Bridge for Antigravity (`pi-plugin-agy`)

An Antigravity-native plugin that dispatches local [Pi coding agent](https://pi.dev) workers via `pi --mode rpc`, giving Antigravity concurrent subagent dispatch, lossless wait extension (`pi_wait`), persistent resumable sessions, mid-flight steering/abort, and strict capability scoping.

## Highlights

- **Zero runtime dependencies** (pure Node.js >= 18.18 ESM) — installs directly with `agy plugin install`.
- **Event-driven completion + lossless timeout extension (`onTimeout: "detach"` + `pi_wait`)**:
  - `pi_run` and `pi_wait` both run with Antigravity's native `background: "always"` execution and return immediately upon `agent_settled` (zero polling).
  - By default (`onTimeout: "detach"`), when `timeoutSeconds` elapses on a long-running task, the Pi worker is **not interrupted** — `pi_run` returns a live checkpoint (`status: "running"`, `detached: true`, `lastEvents`, `toolSummary`) so the caller can extend with `pi_wait(jobId)`, guide with `pi_steer(jobId, ...)`, or stop with `pi_abort(jobId)`. Detached workers carry an orphan safety auto-abort (default 10m with no `pi_wait`/`pi_steer`) and a 45m absolute lifetime cap.
  - Optional `onTimeout: "abort"` enforces a strict timebox with a two-stage **soft-deadline `steer` wrap-up notice** before hard `abort`.
  - Strict headroom invariant (`maxTimeoutSeconds <= mcpTimeoutSeconds - 120`, default `1680s` under `1800s` MCP transport) prevents MCP transport deadline truncation from dropping `jobId`/`sessionId`.
- **Resilient worker pool & session continuity**:
  - True concurrent execution (one isolated `pi --mode rpc` process per active job).
  - Warm idle caching (capped at 2 workers by default to bound idle RSS: 5-minute TTL for completed turns, 90-second short TTL for gracefully aborted/transient-failed turns so immediate follow-ups reuse the warm process), plus seamless cold resume via `pi --session <sessionFile>`.
  - Automatic cooldown retry (default 1 retry after 15s backoff) inside the same session driven strictly by Pi's own `auto_retry_start` / `auto_retry_end` protocol events (no brittle error-string regexes). You can also tune `retry.maxRetries` / `retry.baseDelayMs` natively in `~/.pi/agent/settings.json`.
  - Native Pi session persistence — take over any dispatched session in your terminal with `pi --session <sessionFile>`.
- **Fail-closed capability isolation & deadlock protection**:
  - `mode: "read-only"` enforces `--tools read,grep,find,ls --no-mcp --no-extensions --no-approve`.
  - `mode: "workspace-write"` keeps `--no-mcp --no-extensions --no-approve` by default, with explicit opt-in flags (`allowMcp`, `allowExtensions`, `approveProject`).
  - Handles `prompt` `disposition === "handled"` short-circuits, treats `agent_settled` as authoritative completion, and auto-cancels blocking `extension_ui_request` dialogs (`select`/`confirm`/`input`/`editor`) with a surfaced warning instead of deadlocking.
- **Lazy-loaded MCP + `PreToolUse` conversation isolation**:
  - 6 lazy MCP tools (`pi_run`, `pi_wait`, `pi_status`, `pi_steer`, `pi_abort`, `pi_setup`) under `pi-bridge_runtime`.
  - `PreToolUse` automatically injects `conversationId` so concurrent Antigravity conversations stay isolated.

## Prerequisites

- **Node.js** >= 18.18
- **Pi CLI** (`pi`) available on `PATH` (or via `PI_BIN`) with at least one authenticated model provider (`pi --list-models`).

## Installation

Install directly from GitHub with the Antigravity CLI:

```bash
agy plugin install https://github.com/lvjg/pi-plugin-agy
agy plugin list
```

Or install from a local clone:

```bash
agy plugin validate --strict .
agy plugin install .
```

## Tools (`pi-bridge_runtime`)

| Tool | Execution | Purpose |
| :--- | :--- | :--- |
| `pi_run` | `background: "always"` | Start a new Pi worker or resume `sessionId` (`read-only` or `workspace-write`; `onTimeout: "detach"` default or `"abort"`) |
| `pi_wait` | `background: "always"` | Continue awaiting a detached `jobId` without interrupting it (or retrieve final output if already finished) |
| `pi_status` | `background: "off"` | List conversation jobs (default `limit: 10`) or inspect live progress/events/output by `jobId` |
| `pi_steer` | `background: "off"` | Send mid-flight `steer` or `follow_up` to a running `jobId` (resets orphan grace on detached jobs) |
| `pi_abort` | `background: "off"` | Gracefully abort a running `jobId` (with forced shutdown fallback) |
| `pi_setup` | `background: "off"` | Verify local `pi` binary, version, defaults, auth readiness, available models, and bridge limits |

## Verification

```bash
npm test
agy plugin validate --strict .
```
