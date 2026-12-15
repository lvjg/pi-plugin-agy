#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { isMainModule, safeErrorMessage } from "./lib/process.mjs";
import { PiJobManager } from "./lib/worker-pool.mjs";

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

const SERVER_INFO = {
  name: "pi-bridge_runtime",
  version: readPackageVersion()
};

const SUPPORTED_PROTOCOL_VERSION = "2025-03-26";

export const TOOL_DEFINITIONS = [
  {
    name: "pi_run",
    description:
      "Dispatch a local Pi coding agent worker (or resume an existing Pi sessionId) via headless RPC and return the authoritative result, session metadata, token stats, and tool summary upon completion.",
    inputSchema: {
      type: "object",
      required: ["prompt", "cwd"],
      properties: {
        prompt: {
          type: "string",
          minLength: 1,
          description: "Clear task instructions and acceptance criteria for the Pi worker."
        },
        cwd: {
          type: "string",
          minLength: 1,
          description: "Absolute working directory path where the Pi worker runs."
        },
        mode: {
          type: "string",
          enum: ["read-only", "workspace-write"],
          default: "read-only",
          description:
            "Capability mode. 'read-only' restricts tools to read/grep/find/ls with MCP/extensions/project-trust disabled. 'workspace-write' enables bash/edit/write as well."
        },
        model: {
          type: "string",
          minLength: 1,
          description:
            "Optional model override (e.g. 'openai-codex/gpt-6.2-sol' or 'google-ai-ultra/gemini-4-neon'; inherits ~/.pi/agent/settings.json when omitted)."
        },
        thinking: {
          type: "string",
          enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
          description: "Optional thinking level override (inherits Pi default when omitted)."
        },
        sessionId: {
          type: "string",
          minLength: 1,
          description: "Resume an existing persisted Pi session ID (reuses warm worker or cold-resumes via --session)."
        },
        sessionFile: {
          type: "string",
          minLength: 1,
          description: "Optional explicit path to a Pi session .jsonl file to resume."
        },
        tools: {
          type: "array",
          items: { type: "string", minLength: 1 },
          description:
            "Optional explicit tool allowlist override (in read-only mode, only read/grep/find/ls are permitted)."
        },
        allowMcp: {
          type: "boolean",
          default: false,
          description:
            "Explicit opt-in to enable Pi-side MCP servers (workspace-write mode only; disabled by default via --no-mcp)."
        },
        allowExtensions: {
          type: "boolean",
          default: false,
          description:
            "Explicit opt-in to load Pi extensions (workspace-write mode only; disabled by default via --no-extensions)."
        },
        approveProject: {
          type: "boolean",
          default: false,
          description:
            "Explicit opt-in to pass --approve for project-local Pi files (workspace-write mode only; disabled by default via --no-approve)."
        },
        systemPromptAppend: {
          type: "string",
          description: "Optional text appended to the Pi system prompt (--append-system-prompt)."
        },
        ephemeral: {
          type: "boolean",
          default: false,
          description: "When true, pass --no-session and close the worker immediately after completion."
        },
        timeoutSeconds: {
          type: "integer",
          minimum: 5,
          maximum: 900,
          default: 600,
          description: "Maximum seconds to wait before aborting the Pi turn."
        },
        conversationId: {
          type: "string",
          description: "Host conversation ID (auto-injected by PreToolUse hook)."
        }
      }
    }
  },
  {
    name: "pi_status",
    description:
      "List active and recent Pi jobs for this conversation, or inspect detailed live progress, tool events, stats, and output for a specific jobId.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          minLength: 1,
          description: "When set, return detailed live or persisted status for this job."
        },
        cwd: {
          type: "string",
          description: "Optional absolute directory filter when listing jobs."
        },
        conversationId: {
          type: "string",
          description: "Conversation filter (auto-injected by PreToolUse hook when jobId is omitted)."
        },
        includeCompleted: {
          type: "boolean",
          default: true,
          description: "Whether to include finished jobs in the list."
        }
      }
    }
  },
  {
    name: "pi_steer",
    description:
      "Send a mid-flight 'steer' (interrupt current course) or 'follow_up' (queue after current turn) message to a currently running Pi job.",
    inputSchema: {
      type: "object",
      required: ["jobId", "message"],
      properties: {
        jobId: { type: "string", minLength: 1 },
        message: { type: "string", minLength: 1 },
        behavior: {
          type: "string",
          enum: ["steer", "follow_up"],
          default: "steer"
        }
      }
    }
  },
  {
    name: "pi_abort",
    description:
      "Gracefully abort a running Pi job via RPC abort (falling back to stdin close / SIGTERM if unresponsive).",
    inputSchema: {
      type: "object",
      required: ["jobId"],
      properties: {
        jobId: { type: "string", minLength: 1 }
      }
    }
  },
  {
    name: "pi_setup",
    description:
      "Inspect local Pi CLI readiness: binary path, version, default provider/model/thinking, auth check, available models, and active bridge worker pool state.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  }
];

function defaultWriteJsonRpc(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function formatToolResult(payload, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2)
      }
    ],
    structuredContent: payload,
    isError
  };
}

export function createMcpDispatcher(manager, writeJsonRpc = defaultWriteJsonRpc) {
  const inFlightControllers = new Map();

  function sendResult(id, result) {
    writeJsonRpc({ jsonrpc: "2.0", id, result });
  }

  function sendError(id, code, message, data = undefined) {
    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message } : { code, message, data }
    });
  }

  async function dispatchTool(name, args = {}, signal = undefined) {
    switch (name) {
      case "pi_run":
        return manager.runTask(args, { signal });
      case "pi_status":
        return manager.getStatus(args);
      case "pi_steer":
        return manager.steerJob(args);
      case "pi_abort":
        return manager.abortJob(args);
      case "pi_setup":
        return manager.setup();
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return;
    }

    const { id, method, params } = msg;

    // Handle MCP cancellation notifications so cancelled pi_run calls abort their worker.
    if (id === undefined) {
      if (method === "notifications/cancelled" && params?.requestId !== undefined) {
        const controller = inFlightControllers.get(params.requestId);
        if (controller) {
          controller.abort();
        }
      }
      return;
    }

    try {
      switch (method) {
        case "initialize": {
          const requestedVersion = params?.protocolVersion ?? SUPPORTED_PROTOCOL_VERSION;
          sendResult(id, {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false }
            },
            serverInfo: SERVER_INFO
          });
          return;
        }
        case "ping":
          sendResult(id, {});
          return;
        case "tools/list":
          sendResult(id, { tools: TOOL_DEFINITIONS });
          return;
        case "tools/call": {
          const toolName = params?.name;
          const toolArgs = params?.arguments ?? {};
          const controller = new AbortController();
          inFlightControllers.set(id, controller);
          try {
            const result = await dispatchTool(toolName, toolArgs, controller.signal);
            const isFailedExecution = toolName === "pi_run" && result?.status === "failed";
            sendResult(id, formatToolResult(result, isFailedExecution));
          } catch (toolErr) {
            sendResult(
              id,
              formatToolResult(
                {
                  error: safeErrorMessage(toolErr)
                },
                true
              )
            );
          } finally {
            inFlightControllers.delete(id);
          }
          return;
        }
        default:
          sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      sendError(id, -32603, safeErrorMessage(err));
    }
  };
}

function startStdioServer() {
  const manager = new PiJobManager();
  const handleMessage = createMcpDispatcher(manager);

  let buffer = "";
  let shuttingDown = false;
  let eofShuttingDown = false;
  const inFlight = new Set();

  function dispatchLine(rawLine) {
    const line = rawLine.trim();
    if (!line) {
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      process.stderr.write(`[pi-bridge] Malformed JSON-RPC input: ${safeErrorMessage(err)}\n`);
      return;
    }
    const task = Promise.resolve(handleMessage(parsed))
      .catch((err) => {
        process.stderr.write(
          `[pi-bridge] Unhandled dispatch error: ${err instanceof Error ? err.stack : String(err)}\n`
        );
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  }

  async function shutdown() {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await manager.close().catch(() => {});
    process.stdout.write("", () => {
      process.exit(0);
    });
  }

  async function shutdownOnEof() {
    if (eofShuttingDown || shuttingDown) {
      return;
    }
    eofShuttingDown = true;
    if (buffer.trim()) {
      const trailing = buffer;
      buffer = "";
      dispatchLine(trailing);
    }
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
    await shutdown();
  }

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      dispatchLine(line);
      nl = buffer.indexOf("\n");
    }
  });

  process.stdin.on("end", shutdownOnEof);
  process.stdin.on("close", shutdownOnEof);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (isMainModule(import.meta.url)) {
  startStdioServer();
}
