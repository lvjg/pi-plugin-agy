# Pi Bridge for Antigravity (`pi-plugin-agy`)

An Antigravity-native plugin that dispatches local [Pi coding agent](https://pi.dev) workers via `pi --mode rpc`, giving Antigravity concurrent subagent dispatch, persistent resumable sessions, mid-flight steering/abort, and strict capability scoping.

## Highlights

- **Zero runtime dependencies** (pure Node.js >= 18.18 ESM) — installs directly with `agy plugin install`.
- **Per-job `pi --mode rpc` worker pool**:
  - True concurrent execution (one isolated RPC worker process per active job).
  - Warm idle worker caching (3-minute TTL, LRU pool capped at 2 workers by default to bound idle RSS) for fast multi-turn follow-ups, plus seamless cold resume via `pi --session <sessionFile>` after eviction, abort/failure, or server restart.
  - Native Pi session persistence — take over any dispatched session in your terminal with `pi --session <sessionFile>`.
- **Fail-closed capability isolation & deadlock protection**:
  - `mode: "read-only"` enforces `--tools read,grep,find,ls --no-mcp --no-extensions --no-approve`.
  - `mode: "workspace-write"` keeps `--no-mcp --no-extensions --no-approve` by default, with explicit opt-in flags (`allowMcp`, `allowExtensions`, `approveProject`).
  - Handles `prompt` `disposition === "handled"` short-circuits, treats `agent_settled` (never `agent_end`) as authoritative turn completion, and auto-cancels blocking `extension_ui_request` dialogs (`select`/`confirm`/`input`/`editor`) with a surfaced warning instead of deadlocking.
- **Lazy-loaded MCP + `PreToolUse` conversation isolation**:
  - 5 lazy MCP tools (`pi_run`, `pi_status`, `pi_steer`, `pi_abort`, `pi_setup`) under `pi-bridge_runtime`.
  - `pi_run` uses Antigravity's native `background: "always"` execution (reactive wakeup, zero polling, native parallel fan-out) and aborts its worker if cancelled via `notifications/cancelled`.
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
| `pi_run` | `background: "always"` | Start a new Pi worker or resume `sessionId` (`read-only` or `workspace-write`) |
| `pi_status` | `background: "off"` | List conversation jobs or inspect live progress/events/output by `jobId` |
| `pi_steer` | `background: "off"` | Send mid-flight `steer` or `follow_up` to a running `jobId` |
| `pi_abort` | `background: "off"` | Gracefully abort a running `jobId` (with forced shutdown fallback) |
| `pi_setup` | `background: "off"` | Verify local `pi` binary, version, defaults, auth readiness, and available models |

## Verification

```bash
npm test
agy plugin validate --strict .
```
