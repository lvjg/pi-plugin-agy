import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";

import { consumeLines, safeErrorMessage, trimToNull } from "./process.mjs";

export const READ_ONLY_TOOLS = Object.freeze(["read", "grep", "find", "ls"]);
export const WORKSPACE_WRITE_TOOLS = Object.freeze(["read", "bash", "edit", "write", "grep", "find", "ls"]);
export const VALID_MODES = new Set(["read-only", "workspace-write"]);
export const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const READ_ONLY_TOOL_SET = new Set(READ_ONLY_TOOLS);
const BLOCKING_UI_METHODS = new Set(["select", "confirm", "input", "editor"]);
const MAX_STDERR_BYTES = 16 * 1024;
const MAX_RECENT_EVENTS = 30;
const MAX_WARNINGS = 20;

const NON_TRANSIENT_ERROR_RE =
  /\b(401|403|invalid_api_key|unauthorized|forbidden|insufficient_quota|quota exceeded|context_length_exceeded|invalid_request_error)\b/i;
const TRANSIENT_ERROR_RE =
  /\b(UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|502|503|504|529|429)\b|connect timeout|fetch failed|socket hang up|network error|temporarily unavailable|overloaded|rate limit/i;

export function isTransientNetworkError(message) {
  const text = trimToNull(message);
  if (!text || NON_TRANSIENT_ERROR_RE.test(text)) {
    return false;
  }
  return TRANSIENT_ERROR_RE.test(text);
}

function recoverableError(message) {
  const err = new Error(message);
  err.recoverable = true;
  return err;
}

function validateThinkingLevel(raw, { recoverable = false } = {}) {
  if (raw === undefined || raw === null) {
    return null;
  }
  const thinking = String(raw).trim();
  if (!thinking) {
    return null;
  }
  if (!VALID_THINKING_LEVELS.has(thinking)) {
    const message = `Invalid thinking level '${thinking}'. Expected one of: ${[...VALID_THINKING_LEVELS].join(", ")}.`;
    throw recoverable ? recoverableError(message) : new Error(message);
  }
  return thinking;
}

function resolveOptionalPath(value) {
  const trimmed = trimToNull(value);
  return trimmed ? path.resolve(trimmed) : null;
}

export function normalizeWorkerConfig(raw = {}) {
  const mode = raw.mode ?? "read-only";
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode '${mode}'. Expected 'read-only' or 'workspace-write'.`);
  }

  const cwd = resolveOptionalPath(raw.cwd);
  if (!cwd) {
    throw new Error("`cwd` must be a non-empty absolute directory path.");
  }

  const allowMcp = raw.allowMcp === true;
  const allowExtensions = raw.allowExtensions === true;
  const approveProject = raw.approveProject === true;
  const ephemeral = raw.ephemeral === true;

  if (mode === "read-only") {
    for (const [flag, enabled] of [
      ["allowMcp", allowMcp],
      ["allowExtensions", allowExtensions],
      ["approveProject", approveProject]
    ]) {
      if (enabled) {
        throw new Error(`\`${flag}\` cannot be enabled in \`read-only\` mode; use \`mode: "workspace-write"\` instead.`);
      }
    }
  }

  let tools = null;
  if (raw.tools !== undefined && raw.tools !== null) {
    if (!Array.isArray(raw.tools) || raw.tools.length === 0) {
      throw new Error("`tools` must be a non-empty array of tool names when provided.");
    }
    tools = raw.tools.map((item) => {
      const name = trimToNull(item);
      if (!name || /\s/.test(name)) {
        throw new Error(`Invalid tool entry: ${JSON.stringify(item)}`);
      }
      return name;
    });
    if (mode === "read-only") {
      for (const toolName of tools) {
        if (!READ_ONLY_TOOL_SET.has(toolName)) {
          throw new Error(
            `Tool '${toolName}' is not permitted in 'read-only' mode. Allowed tools: ${READ_ONLY_TOOLS.join(", ")}.`
          );
        }
      }
    }
  }

  return {
    cwd,
    mode,
    tools,
    allowMcp,
    allowExtensions,
    approveProject,
    ephemeral,
    model: trimToNull(raw.model),
    thinking: validateThinkingLevel(raw.thinking),
    systemPromptAppend:
      typeof raw.systemPromptAppend === "string" && raw.systemPromptAppend.trim()
        ? raw.systemPromptAppend
        : null,
    sessionPath: resolveOptionalPath(raw.sessionPath),
    sessionDir: resolveOptionalPath(raw.sessionDir),
    agentDir: resolveOptionalPath(raw.agentDir)
  };
}

export function computeLaunchProfileKey(config) {
  return JSON.stringify({
    cwd: config.cwd,
    mode: config.mode,
    tools: config.tools ? [...config.tools] : null,
    allowMcp: config.allowMcp,
    allowExtensions: config.allowExtensions,
    approveProject: config.approveProject,
    ephemeral: config.ephemeral,
    systemPromptAppend: config.systemPromptAppend,
    sessionDir: config.sessionDir,
    agentDir: config.agentDir
  });
}

export function buildPiRpcArgs(config) {
  const args = ["--mode", "rpc"];

  if (config.sessionPath) {
    args.push("--session", config.sessionPath);
  } else if (config.ephemeral) {
    args.push("--no-session");
  } else if (config.sessionDir) {
    args.push("--session-dir", config.sessionDir);
  }

  if (config.agentDir) {
    args.push("--agent-dir", config.agentDir);
  }

  if (config.mode === "read-only") {
    args.push("--tools", (config.tools ?? READ_ONLY_TOOLS).join(","));
    args.push("--no-mcp", "--no-extensions", "--no-approve");
  } else {
    if (config.tools) {
      args.push("--tools", config.tools.join(","));
    } else if (config.allowExtensions || config.allowMcp) {
      args.push("--tools", "+grep,+find,+ls");
    } else {
      args.push("--tools", WORKSPACE_WRITE_TOOLS.join(","));
    }
    if (!config.allowMcp) {
      args.push("--no-mcp");
    }
    if (!config.allowExtensions) {
      args.push("--no-extensions");
    }
    args.push(config.approveProject ? "--approve" : "--no-approve");
  }

  if (config.model) {
    args.push("--model", config.model);
  }
  if (config.thinking) {
    args.push("--thinking", config.thinking);
  }
  if (config.systemPromptAppend) {
    args.push("--append-system-prompt", config.systemPromptAppend);
  }

  return args;
}

function summarizeToolArgs(toolName, args) {
  if (!args || typeof args !== "object") {
    return "";
  }
  const value =
    toolName === "bash" && typeof args.command === "string"
      ? args.command
      : args.path ?? args.file_path ?? args.pattern ?? args.query;
  if (typeof value !== "string") {
    return "";
  }
  return value.length > 120 ? `${value.slice(0, 117)}...` : value;
}

function extractTouchedPath(toolName, args) {
  if ((toolName !== "edit" && toolName !== "write") || !args || typeof args !== "object") {
    return null;
  }
  return trimToNull(args.path ?? args.file_path);
}

function formatModelLabel(model) {
  if (!model || typeof model !== "object") {
    return null;
  }
  if (model.provider && model.id) {
    return `${model.provider}/${model.id}`;
  }
  return model.id ?? null;
}

function defaultAbortReasonMessage(reason, timeoutMs) {
  switch (reason) {
    case "timeout":
      return `Turn timed out after ${Math.round(timeoutMs / 1000)}s and was aborted.`;
    case "signal":
      return "Aborted due to caller/MCP request cancellation.";
    case "explicit":
      return "Aborted via pi_abort.";
    case "orphan_timeout":
      return "Detached worker was not awaited before orphan grace expired and was auto-aborted.";
    case "max_lifetime":
      return "Worker exceeded maximum lifetime and was aborted.";
    default:
      return null;
  }
}

export class PiRpcWorker {
  constructor(options = {}) {
    this.piBin = options.piBin || "pi";
    this.piBinArgsPrefix = Array.isArray(options.piBinArgsPrefix) ? [...options.piBinArgsPrefix] : [];
    this.env = options.env ?? process.env;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
    this.config = normalizeWorkerConfig(options.config ?? options);
    this.launchProfileKey = computeLaunchProfileKey(this.config);
    this.onExit = typeof options.onExit === "function" ? options.onExit : null;

    this.child = null;
    this.stdoutBuffer = "";
    this.stderrTail = "";
    this.requestSeq = 0;
    this.pendingRequests = new Map();
    this.activeTurn = null;
    this.state = null;
    this.started = false;
    this.closing = false;
    this.closed = false;
    this.exitInfo = null;
    this.exitResolvers = [];
  }

  get isAlive() {
    return Boolean(this.started && !this.closed && this.child && this.child.exitCode === null && !this.child.killed);
  }

  get isBusy() {
    return Boolean(this.activeTurn);
  }

  get sessionId() {
    return this.state?.sessionId ?? null;
  }

  get sessionFile() {
    return this.state?.sessionFile ?? this.config.sessionPath ?? null;
  }

  appendStderr(chunk) {
    this.stderrTail += chunk;
    if (this.stderrTail.length > MAX_STDERR_BYTES) {
      this.stderrTail = this.stderrTail.slice(this.stderrTail.length - MAX_STDERR_BYTES);
    }
  }

  async start() {
    if (this.started) {
      return this.state;
    }

    const args = [...this.piBinArgsPrefix, ...buildPiRpcArgs(this.config)];
    const child = spawn(this.piBin, args, {
      cwd: this.config.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;
    this.started = true;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      this.stdoutBuffer = consumeLines(this.stdoutBuffer + chunk, (line) => {
        this.handleStdoutLine(line);
      });
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.appendStderr(chunk);
    });

    child.stdin.on("error", () => {
      // Handled via child exit / pending request rejection.
    });

    child.on("error", (err) => {
      this.handleExit({ code: null, signal: null, error: err });
    });

    child.on("close", (code, signal) => {
      if (this.stdoutBuffer.trim()) {
        const trailing = this.stdoutBuffer.replace(/\r$/, "");
        this.stdoutBuffer = "";
        this.handleStdoutLine(trailing);
      }
      this.handleExit({ code, signal, error: null });
    });

    try {
      this.state = await this.request({ type: "get_state" }, this.startupTimeoutMs);
      return this.state;
    } catch (err) {
      await this.close({ forceAfterMs: 1000 }).catch(() => {});
      const stderrSummary = this.stderrTail.trim();
      const suffix = stderrSummary ? `\nstderr: ${stderrSummary.slice(-600)}` : "";
      throw new Error(`Failed to start pi RPC worker: ${safeErrorMessage(err)}${suffix}`);
    }
  }

  handleExit(info) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.exitInfo = info;
    this.stdoutBuffer = "";
    this.child = null;

    const exitReason = info.error
      ? `pi RPC process error: ${safeErrorMessage(info.error)}`
      : `pi RPC process exited (code=${info.code}, signal=${info.signal})${
          this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-400)}` : ""
        }`;

    for (const [, pending] of this.pendingRequests) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(new Error(exitReason));
    }
    this.pendingRequests.clear();

    if (this.activeTurn && !this.activeTurn.settled) {
      this.activeTurn.settled = true;
      this.activeTurn.exitedUnexpectedly = !this.closing;
      this.activeTurn.exitError = exitReason;
      this.activeTurn.resolveSettled({
        aborted: this.activeTurn.abortedBy !== null,
        exited: true,
        exitError: exitReason
      });
    }

    for (const resolve of this.exitResolvers) {
      resolve(info);
    }
    this.exitResolvers = [];

    if (this.onExit) {
      try {
        this.onExit(info);
      } catch {
        // Ignore observer errors during teardown.
      }
    }
  }

  waitForExit(timeoutMs = 3000) {
    if (this.closed) {
      return Promise.resolve(this.exitInfo);
    }
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          resolve(null);
        }
      }, timeoutMs);
      timer.unref?.();
      this.exitResolvers.push((info) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(info);
        }
      });
    });
  }

  writeRaw(payload) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed || this.closed) {
      throw new Error("pi RPC worker stdin is closed.");
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(command, timeoutMs = 30_000) {
    if (!this.isAlive) {
      return Promise.reject(new Error("pi RPC worker is not running."));
    }
    const id = `req-${++this.requestSeq}`;
    const payload = { ...command, id };

    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pendingRequests.delete(id);
              reject(new Error(`RPC command '${command.type}' timed out after ${timeoutMs}ms.`));
            }, timeoutMs)
          : null;
      timer?.unref?.();

      this.pendingRequests.set(id, { resolve, reject, timer, command: command.type });
      try {
        this.writeRaw(payload);
      } catch (err) {
        if (timer) {
          clearTimeout(timer);
        }
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  handleStdoutLine(line) {
    if (!line || !line.trim()) {
      return;
    }
    // Fast-skip high-frequency streaming deltas without allocating parsed JSON objects.
    if (
      line.startsWith('{"type":"message_update",') ||
      line.startsWith('{"type":"tool_execution_update",')
    ) {
      return;
    }

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.appendStderr(`[non-json stdout] ${line}\n`);
      return;
    }

    if (!msg || typeof msg !== "object") {
      return;
    }

    if (msg.type === "response" && typeof msg.id === "string") {
      const pending = this.pendingRequests.get(msg.id);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(msg.id);
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      if (msg.success) {
        pending.resolve(msg.data);
      } else {
        pending.reject(new Error(msg.error || `RPC command '${msg.command ?? pending.command}' failed.`));
      }
      return;
    }

    if (msg.type === "extension_ui_request") {
      this.handleExtensionUiRequest(msg);
      return;
    }

    if (msg.type === "extension_error") {
      this.recordTurnWarning(
        `Extension error (${msg.extensionPath || "unknown"}:${msg.event || "unknown"}): ${msg.error || "unknown error"}`
      );
      return;
    }

    this.handleSessionEvent(msg);
  }

  handleExtensionUiRequest(msg) {
    if (BLOCKING_UI_METHODS.has(msg.method)) {
      if (typeof msg.id === "string") {
        try {
          this.writeRaw({
            type: "extension_ui_response",
            id: msg.id,
            cancelled: true
          });
        } catch {
          // Worker is already closing.
        }
      }
      const title = trimToNull(msg.title) ?? "(untitled)";
      this.recordTurnWarning(`Auto-cancelled blocking extension UI request (${msg.method}): ${title}`);
      return;
    }

    if (msg.method === "notify" && msg.notifyType === "error" && typeof msg.message === "string") {
      this.recordTurnWarning(`Extension notify error: ${msg.message}`);
    }
  }

  recordTurnWarning(message) {
    if (!this.activeTurn) {
      return;
    }
    if (this.activeTurn.warnings.length < MAX_WARNINGS) {
      this.activeTurn.warnings.push(message);
    }
    this.pushTurnEvent({
      at: new Date().toISOString(),
      type: "warning",
      summary: message
    });
  }

  pushTurnEvent(entry) {
    if (!this.activeTurn) {
      return;
    }
    this.activeTurn.recentEvents.push(entry);
    if (this.activeTurn.recentEvents.length > MAX_RECENT_EVENTS) {
      this.activeTurn.recentEvents.shift();
    }
    this.activeTurn.onUpdate?.();
  }

  handleSessionEvent(event) {
    if (!this.activeTurn) {
      return;
    }
    switch (event.type) {
      case "tool_execution_start": {
        const toolName = String(event.toolName ?? "unknown");
        const entry = this.activeTurn.toolCounts.get(toolName) ?? { calls: 0, errors: 0 };
        entry.calls += 1;
        this.activeTurn.toolCounts.set(toolName, entry);

        const touched = extractTouchedPath(toolName, event.args);
        if (touched) {
          this.activeTurn.touchedFiles.add(touched);
        }

        this.pushTurnEvent({
          at: new Date().toISOString(),
          type: "tool_start",
          tool: toolName,
          detail: summarizeToolArgs(toolName, event.args)
        });
        return;
      }
      case "tool_execution_end": {
        const toolName = String(event.toolName ?? "unknown");
        if (event.isError) {
          const entry = this.activeTurn.toolCounts.get(toolName) ?? { calls: 0, errors: 0 };
          entry.errors += 1;
          this.activeTurn.toolCounts.set(toolName, entry);
        }
        this.pushTurnEvent({
          at: new Date().toISOString(),
          type: "tool_end",
          tool: toolName,
          isError: Boolean(event.isError),
          durationMs: typeof event.durationMs === "number" ? event.durationMs : undefined
        });
        return;
      }
      case "message_end": {
        if (event.message && event.message.role === "assistant") {
          this.activeTurn.lastAssistantStop = {
            stopReason: event.message.stopReason ?? null,
            errorMessage: event.message.errorMessage ?? null
          };
        }
        return;
      }
      case "auto_retry_start": {
        this.pushTurnEvent({
          at: new Date().toISOString(),
          type: "auto_retry",
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          error: event.errorMessage
        });
        return;
      }
      case "auto_retry_end": {
        if (event.success === false && event.finalError) {
          this.recordTurnWarning(`Auto-retry failed after ${event.attempt} attempt(s): ${event.finalError}`);
        }
        return;
      }
      case "compaction_start": {
        this.pushTurnEvent({
          at: new Date().toISOString(),
          type: "compaction_start",
          reason: event.reason
        });
        return;
      }
      case "compaction_end": {
        this.pushTurnEvent({
          at: new Date().toISOString(),
          type: "compaction_end",
          aborted: Boolean(event.aborted),
          error: event.errorMessage
        });
        return;
      }
      case "agent_settled": {
        if (!this.activeTurn.settled) {
          this.activeTurn.settled = true;
          this.activeTurn.resolveSettled({
            aborted: Boolean(event.aborted),
            exited: false,
            exitError: null
          });
        }
        return;
      }
      default:
        return;
    }
  }

  getActiveTurnSnapshot() {
    if (!this.activeTurn) {
      return null;
    }
    const toolSummary = {};
    for (const [name, counts] of this.activeTurn.toolCounts.entries()) {
      toolSummary[name] = { ...counts };
    }
    return {
      recentEvents: [...this.activeTurn.recentEvents],
      toolSummary,
      touchedFiles: [...this.activeTurn.touchedFiles],
      warnings: [...this.activeTurn.warnings]
    };
  }

  async applyRuntimeOverrides({ model, thinking } = {}) {
    let targetModel = trimToNull(model);
    let targetThinking = trimToNull(thinking);

    if (targetModel && targetModel.includes(":")) {
      const lastColon = targetModel.lastIndexOf(":");
      const maybeThinking = targetModel.slice(lastColon + 1);
      if (VALID_THINKING_LEVELS.has(maybeThinking)) {
        targetModel = targetModel.slice(0, lastColon);
        if (!targetThinking) {
          targetThinking = maybeThinking;
        }
      }
    }

    targetThinking = validateThinkingLevel(targetThinking, { recoverable: true });

    if (targetModel) {
      const currentFull = formatModelLabel(this.state?.model);
      const currentId = this.state?.model?.id ?? null;
      if (targetModel !== currentFull && targetModel !== currentId) {
        const res = await this.request({ type: "get_available_models" }, 15_000);
        const models = Array.isArray(res?.models) ? res.models : [];
        let matched = null;

        if (targetModel.includes("/")) {
          const slashIdx = targetModel.indexOf("/");
          const provider = targetModel.slice(0, slashIdx);
          const modelId = targetModel.slice(slashIdx + 1);
          matched =
            models.find((m) => m.provider === provider && m.id === modelId) ??
            models.find(
              (m) =>
                String(m.provider).toLowerCase() === provider.toLowerCase() &&
                String(m.id).toLowerCase() === modelId.toLowerCase()
            );
        } else {
          const exactMatches = models.filter((m) => m.id === targetModel);
          if (exactMatches.length === 1) {
            matched = exactMatches[0];
          } else if (exactMatches.length > 1) {
            throw recoverableError(
              `Ambiguous model '${targetModel}' across providers: ${exactMatches
                .map((m) => `${m.provider}/${m.id}`)
                .join(", ")}. Specify '<provider>/<model>'.`
            );
          }
        }

        if (!matched) {
          throw recoverableError(`Model '${targetModel}' is not available in this pi session.`);
        }
        await this.request(
          { type: "set_model", provider: matched.provider, modelId: matched.id },
          15_000
        );
      }
    }

    if (targetThinking && targetThinking !== this.state?.thinkingLevel) {
      await this.request({ type: "set_thinking_level", level: targetThinking }, 10_000);
    }

    this.state = await this.request({ type: "get_state" }, 10_000);
    return this.state;
  }

  async runPrompt(message, options = {}) {
    if (!this.isAlive) {
      throw new Error("pi RPC worker is not running.");
    }
    if (this.activeTurn) {
      throw new Error("pi RPC worker already has an active turn.");
    }

    const startedAtMs = Date.now();
    const timeoutMs = options.timeoutMs ?? 0;
    const signal = options.signal;

    // Fast-fail if already aborted before dispatching any RPC command or arming timers.
    if (signal?.aborted) {
      return {
        status: "aborted",
        aborted: true,
        abortedBy: "signal",
        disposition: null,
        error: "Aborted before prompt was dispatched.",
        output: "",
        durationMs: Date.now() - startedAtMs,
        sessionId: this.sessionId,
        sessionFile: this.sessionFile,
        model: formatModelLabel(this.state?.model),
        thinkingLevel: this.state?.thinkingLevel ?? null,
        stats: null,
        toolSummary: {},
        touchedFiles: [],
        recentEvents: [],
        warnings: []
      };
    }

    let resolveSettled;
    const settledPromise = new Promise((resolve) => {
      resolveSettled = resolve;
    });

    const turn = {
      startedAtMs,
      settled: false,
      abortedBy: null,
      abortMessage: null,
      exitedUnexpectedly: false,
      exitError: null,
      resolveSettled,
      settledPromise,
      recentEvents: [],
      toolCounts: new Map(),
      touchedFiles: new Set(),
      warnings: [],
      lastAssistantStop: null,
      onUpdate: options.onUpdate
    };
    this.activeTurn = turn;

    const markTurnSettled = (payload) => {
      if (!turn.settled) {
        turn.settled = true;
        turn.resolveSettled(payload);
      }
    };

    let timeoutTimer = null;
    let softTimer = null;
    const onSignalAbort = () => {
      if (this.activeTurn === turn && !turn.settled) {
        void this.abortAndWait(5_000, turn, {
          reason: "signal",
          message: "Aborted due to caller/MCP request cancellation."
        });
      }
    };

    if (signal) {
      signal.addEventListener("abort", onSignalAbort, { once: true });
    }

    try {
      const promptRes = await this.request({ type: "prompt", message }, 30_000);
      const disposition = promptRes?.disposition ?? "started";

      let settledResult = { aborted: false, exited: false, exitError: null };

      if (disposition === "handled") {
        markTurnSettled(settledResult);
      } else {
        if (timeoutMs > 0) {
          const softLeadMs =
            typeof options.softDeadlineLeadMs === "number"
              ? options.softDeadlineLeadMs
              : timeoutMs >= 60_000
                ? Math.min(75_000, Math.max(20_000, Math.round(timeoutMs * 0.12)))
                : 0;

          if (softLeadMs > 0 && softLeadMs < timeoutMs) {
            softTimer = setTimeout(() => {
              if (this.activeTurn === turn && !turn.settled) {
                const remainSec = Math.max(1, Math.round(softLeadMs / 1000));
                this.recordTurnWarning(
                  `Soft deadline notice sent (~${remainSec}s remaining); asked worker to summarize and wrap up.`
                );
                void this.steer(
                  `[pi-bridge time budget] About ${remainSec}s remaining before hard timeout. Stop starting new explorations or edits; immediately summarize completed work, touched files, verification results, and remaining items so the caller can resume cleanly if needed.`,
                  "steer"
                ).catch(() => {});
              }
            }, timeoutMs - softLeadMs);
            softTimer.unref?.();
          }

          timeoutTimer = setTimeout(() => {
            if (this.activeTurn === turn && !turn.settled) {
              void this.abortAndWait(5_000, turn, {
                reason: "timeout",
                message: `Turn timed out after ${Math.round(timeoutMs / 1000)}s and was aborted.`,
                warning: `Turn exceeded timeout (${Math.round(timeoutMs / 1000)}s); sending abort.`
              });
            }
          }, timeoutMs);
          timeoutTimer.unref?.();
        }

        settledResult = await settledPromise;
      }

      let output = null;
      let stats = null;

      if (this.isAlive) {
        const [textRes, statsRes, stateRes] = await Promise.allSettled([
          this.request({ type: "get_last_assistant_text" }, 10_000),
          this.request({ type: "get_session_stats" }, 10_000),
          this.request({ type: "get_state" }, 10_000)
        ]);
        if (textRes.status === "fulfilled") {
          output = textRes.value?.text ?? null;
        }
        if (statsRes.status === "fulfilled") {
          stats = statsRes.value ?? null;
        }
        if (stateRes.status === "fulfilled" && stateRes.value) {
          this.state = stateRes.value;
        }
      }

      const snapshot = this.getActiveTurnSnapshot();
      const lastStop = turn.lastAssistantStop;
      const abortedBy = turn.abortedBy;
      const durationMs = Date.now() - startedAtMs;

      let status = "completed";
      let error = null;
      let aborted = false;

      if (settledResult.exited && turn.exitedUnexpectedly) {
        status = "failed";
        error = settledResult.exitError || "pi RPC worker exited unexpectedly.";
      } else if (abortedBy !== null) {
        status = "aborted";
        aborted = true;
        error = turn.abortMessage ?? defaultAbortReasonMessage(abortedBy, timeoutMs);
      } else if (settledResult.aborted || lastStop?.stopReason === "aborted") {
        status = "aborted";
        aborted = true;
        error = lastStop?.errorMessage || "Turn was aborted.";
      } else if (lastStop?.stopReason === "error") {
        status = "failed";
        error = lastStop.errorMessage || "Model returned an error stopReason.";
      }

      return {
        status,
        aborted,
        abortedBy,
        disposition,
        error,
        output: output ?? "",
        durationMs,
        sessionId: this.sessionId,
        sessionFile: this.sessionFile,
        model: formatModelLabel(this.state?.model),
        thinkingLevel: this.state?.thinkingLevel ?? null,
        stats,
        toolSummary: snapshot.toolSummary,
        touchedFiles: snapshot.touchedFiles,
        recentEvents: snapshot.recentEvents,
        warnings: snapshot.warnings
      };
    } catch (err) {
      const snapshot = this.getActiveTurnSnapshot() ?? {
        toolSummary: {},
        touchedFiles: [],
        recentEvents: [],
        warnings: []
      };
      return {
        status: turn.abortedBy ? "aborted" : "failed",
        aborted: Boolean(turn.abortedBy),
        abortedBy: turn.abortedBy,
        disposition: null,
        error: turn.abortMessage || safeErrorMessage(err),
        output: "",
        durationMs: Date.now() - startedAtMs,
        sessionId: this.sessionId,
        sessionFile: this.sessionFile,
        model: formatModelLabel(this.state?.model),
        thinkingLevel: this.state?.thinkingLevel ?? null,
        stats: null,
        toolSummary: snapshot.toolSummary,
        touchedFiles: snapshot.touchedFiles,
        recentEvents: snapshot.recentEvents,
        warnings: snapshot.warnings
      };
    } finally {
      if (softTimer) {
        clearTimeout(softTimer);
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      if (signal) {
        signal.removeEventListener("abort", onSignalAbort);
      }
      markTurnSettled({
        aborted: Boolean(turn.abortedBy),
        exited: !this.isAlive,
        exitError: turn.exitError
      });
      if (this.activeTurn === turn) {
        this.activeTurn = null;
      }
    }
  }

  async steer(message, behavior = "steer") {
    if (!this.isAlive) {
      throw new Error("pi RPC worker is not running.");
    }
    const type = behavior === "follow_up" ? "follow_up" : "steer";
    return this.request({ type, message }, 10_000);
  }

  async abortAndWait(graceMs = 5_000, targetTurn = this.activeTurn, options = {}) {
    const turn = targetTurn;
    if (!turn || turn.settled || this.activeTurn !== turn) {
      return { settled: true, forcedClose: false };
    }
    const reason = options.reason || "explicit";
    if (!turn.abortedBy) {
      turn.abortedBy = reason;
      if (options.message) {
        turn.abortMessage = options.message;
      }
      if (options.warning) {
        this.recordTurnWarning(options.warning);
      }
    }
    if (!this.isAlive) {
      return { settled: true, forcedClose: false };
    }

    try {
      await this.request({ type: "abort" }, Math.min(graceMs, 5_000));
    } catch {
      // Ignore abort RPC error and fall through to forced close if still stuck.
    }

    if (turn.settled || this.activeTurn !== turn) {
      return { settled: true, forcedClose: false };
    }

    let settledInTime = false;
    let graceTimer = null;
    try {
      await Promise.race([
        turn.settledPromise.then(() => {
          settledInTime = true;
        }),
        new Promise((resolve) => {
          graceTimer = setTimeout(resolve, graceMs);
          graceTimer.unref?.();
        })
      ]);
    } finally {
      if (graceTimer) {
        clearTimeout(graceTimer);
      }
    }

    if (!settledInTime && this.isAlive && this.activeTurn === turn && !turn.settled) {
      await this.close({ forceAfterMs: 1_500 });
      return { settled: false, forcedClose: true };
    }
    return { settled: settledInTime || turn.settled, forcedClose: false };
  }

  async close({ forceAfterMs = 3_000 } = {}) {
    if (this.closed) {
      return;
    }
    this.closing = true;

    try {
      if (this.child?.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end();
      }
    } catch {
      // Ignore stdin close errors.
    }

    if ((await this.waitForExit(forceAfterMs)) !== null || this.closed) {
      return;
    }

    try {
      this.child?.kill("SIGTERM");
    } catch {
      // Process may already have exited.
    }

    if ((await this.waitForExit(1_500)) !== null || this.closed) {
      return;
    }

    try {
      this.child?.kill("SIGKILL");
    } catch {
      // Ignore kill errors.
    }
    await this.waitForExit(1_000);
  }
}
