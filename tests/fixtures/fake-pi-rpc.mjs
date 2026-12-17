#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  process.stdout.write("1.10.0-fake\n");
  process.exit(0);
}

if (argv.includes("--list-models")) {
  process.stdout.write(
    [
      "provider         model             context  max-out  thinking  images",
      "google-ai-ultra  gemini-4-neon     1.0M     65.5K    yes       yes",
      "openai-codex     gpt-6.2-sol       272K     128K     yes       yes",
      "alt-provider     shared-model      200K     64K      yes       no",
      "openai-codex     shared-model      200K     64K      yes       no"
    ].join("\n") + "\n"
  );
  process.exit(0);
}

if (argv.includes("auth") && argv.includes("check")) {
  process.stdout.write(JSON.stringify({ status: "ready" }) + "\n");
  process.exit(0);
}

function getFlag(flag) {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return null;
}

const isNoSession = argv.includes("--no-session");
const sessionDir = getFlag("--session-dir") || path.join(os.tmpdir(), "fake-pi-sessions");
let sessionFile = getFlag("--session");
let sessionId = null;
let history = [];

if (sessionFile) {
  sessionFile = path.resolve(sessionFile);
  if (!fs.existsSync(sessionFile)) {
    process.stderr.write(`Session file does not exist: ${sessionFile}\n`);
    process.exit(1);
  }
  const lines = fs.readFileSync(sessionFile, "utf8").split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    const entry = JSON.parse(line);
    if (entry.type === "meta") {
      sessionId = entry.sessionId;
    } else if (entry.type === "turn") {
      history.push(entry);
    }
  }
}

if (!sessionId) {
  sessionId = `sess-${randomUUID().slice(0, 8)}`;
}

if (!isNoSession && !sessionFile) {
  fs.mkdirSync(sessionDir, { recursive: true });
  sessionFile = path.join(sessionDir, `${sessionId}.jsonl`);
  fs.writeFileSync(sessionFile, JSON.stringify({ type: "meta", sessionId }) + "\n");
}

function appendHistory(entry) {
  history.push(entry);
  if (!isNoSession && sessionFile) {
    fs.appendFileSync(sessionFile, JSON.stringify({ type: "turn", ...entry }) + "\n");
  }
}

const availableModels = [
  { provider: "google-ai-ultra", id: "gemini-4-neon", contextWindow: 1000000, reasoning: true },
  { provider: "openai-codex", id: "gpt-6.2-sol", contextWindow: 272000, reasoning: true },
  { provider: "alt-provider", id: "shared-model", contextWindow: 200000, reasoning: true },
  { provider: "openai-codex", id: "shared-model", contextWindow: 200000, reasoning: true }
];

let currentModel = availableModels[0];
const cliModel = getFlag("--model");
if (cliModel) {
  const [p, m] = cliModel.includes("/") ? cliModel.split("/", 2) : [null, cliModel];
  const found = availableModels.find((item) => (p ? item.provider === p && item.id === m : item.id === m));
  if (found) {
    currentModel = found;
  }
}

let thinkingLevel = getFlag("--thinking") || "high";
let isStreaming = false;
let lastAssistantText = history.length > 0 ? history[history.length - 1].output : null;
let totalToolCalls = 0;
let stickyTransientFail = false;
let activeTimer = null;
let activeAbortHandler = null;
let activeSteerHook = null;
let activeSteered = [];
const pendingUiResolvers = new Map();

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function respondOk(id, command, data) {
  const payload = { id, type: "response", command, success: true };
  if (data !== undefined) {
    payload.data = data;
  }
  emit(payload);
}

function respondErr(id, command, error) {
  emit({ id, type: "response", command, success: false, error });
}

function startTurn(message) {
  isStreaming = true;
  activeSteered = [];
  const turnNo = history.length + 1;

  if (message.startsWith("CRASH")) {
    setTimeout(() => {
      process.stderr.write("fatal simulated crash\n");
      process.exit(2);
    }, 30);
    return;
  }

  if (message.startsWith("RETRY_THEN_OK")) {
    setTimeout(() => {
      emit({ type: "agent_end", messages: [], willRetry: true });
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 20, errorMessage: "transient 429" });
      setTimeout(() => {
        emit({ type: "auto_retry_end", success: true, attempt: 1 });
        totalToolCalls += 1;
        emit({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "read", args: { path: "README.md" } });
        emit({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "read", result: "ok", isError: false, durationMs: 5 });
        lastAssistantText = `retried-ok:turn=${turnNo}`;
        appendHistory({ prompt: message, output: lastAssistantText });
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
        emit({ type: "agent_end", messages: [], willRetry: false });
        isStreaming = false;
        emit({ type: "agent_settled", aborted: false });
      }, 40);
    }, 20);
    return;
  }

  if (message.startsWith("BLOCKING_UI")) {
    setTimeout(() => {
      const uiId = `ui-${randomUUID().slice(0, 6)}`;
      // Also emit a fire-and-forget notify first.
      emit({ type: "extension_ui_request", id: "notify-1", method: "notify", message: "working", notifyType: "info" });
      pendingUiResolvers.set(uiId, (resp) => {
        lastAssistantText = resp.cancelled ? "ui-cancelled-ok" : `ui-answered:${resp.confirmed ?? resp.value}`;
        appendHistory({ prompt: message, output: lastAssistantText });
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
        isStreaming = false;
        emit({ type: "agent_settled", aborted: false });
      });
      emit({
        type: "extension_ui_request",
        id: uiId,
        method: "confirm",
        title: "Approve dangerous action?",
        message: "Proceed?"
      });
    }, 20);
    return;
  }

  if (message.startsWith("TRANSIENT_ONCE")) {
    setTimeout(() => {
      const errMsg = "upstream transient failure (provider code opaque)";
      totalToolCalls += 1;
      emit({ type: "tool_execution_start", toolCallId: "tc-tr", toolName: "read", args: { path: "index.ts" } });
      emit({ type: "tool_execution_end", toolCallId: "tc-tr", toolName: "read", result: "ok", isError: false, durationMs: 4 });
      emit({ type: "auto_retry_start", attempt: 3, maxAttempts: 3, delayMs: 10, errorMessage: errMsg });
      lastAssistantText = "";
      emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: errMsg }
      });
      emit({ type: "auto_retry_end", success: false, attempt: 3, finalError: errMsg });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }, 20);
    return;
  }

  if (message.startsWith("TRANSIENT_ALWAYS") || stickyTransientFail) {
    stickyTransientFail = true;
    setTimeout(() => {
      const errMsg = "upstream transient failure (budget exhausted)";
      emit({ type: "auto_retry_start", attempt: 3, maxAttempts: 3, delayMs: 10, errorMessage: errMsg });
      lastAssistantText = "";
      emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: errMsg }
      });
      emit({ type: "auto_retry_end", success: false, attempt: 3, finalError: errMsg });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }, 20);
    return;
  }

  if (message.startsWith("RETRY_THEN_PERMANENT")) {
    setTimeout(() => {
      emit({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "temporary glitch" });
      lastAssistantText = "";
      emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "non-retryable provider rejection" }
      });
      // Attempt 1 < maxAttempts 3: Pi stopped retrying because the new error was non-retryable.
      emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "non-retryable provider rejection" });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }, 20);
    return;
  }

  if (message.startsWith("STEER_WRAPUP")) {
    totalToolCalls += 1;
    emit({ type: "tool_execution_start", toolCallId: "tc-wrap", toolName: "read", args: { path: "big-audit.ts" } });
    activeAbortHandler = () => {
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
      activeSteerHook = null;
      lastAssistantText = "hard-aborted-wrapup";
      isStreaming = false;
      emit({ type: "agent_settled", aborted: true });
    };
    activeSteerHook = (steerMsg) => {
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
      activeAbortHandler = null;
      activeSteerHook = null;
      emit({ type: "tool_execution_end", toolCallId: "tc-wrap", toolName: "read", result: "ok", isError: false, durationMs: 25 });
      lastAssistantText = `wrapped-up-on-steer:${steerMsg.slice(0, 40)}`;
      appendHistory({ prompt: message, output: lastAssistantText });
      emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    };
    activeTimer = setTimeout(() => {
      activeTimer = null;
      activeAbortHandler = null;
      activeSteerHook = null;
      lastAssistantText = "finished-without-steer";
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }, 10_000);
    return;
  }

  if (message.startsWith("HUGE_SLOW:")) {
    const ms = Number(message.slice(10).split(/\s+/)[0]) || 250;
    activeTimer = setTimeout(() => {
      activeTimer = null;
      lastAssistantText = "H".repeat(70 * 1024);
      appendHistory({ prompt: message, output: "huge" });
      emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }, ms);
    return;
  }

  if (message.startsWith("MODEL_ERROR")) {
    setTimeout(() => {
      lastAssistantText = "";
      emit({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "simulated provider quota exceeded" }
      });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }, 20);
    return;
  }

  if (message.startsWith("HANG_ABORT")) {
    totalToolCalls += 1;
    emit({ type: "tool_execution_start", toolCallId: "tc-hang", toolName: "bash", args: { command: "sleep 999" } });
    activeAbortHandler = () => {
      // Deliberately ignore abort to test forced kill fallback!
    };
    activeTimer = setTimeout(() => {
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }, 60_000);
    return;
  }

  if (message.startsWith("SLOW:")) {
    const ms = Number(message.slice(5).split(/\s+/)[0]) || 400;
    totalToolCalls += 1;
    emit({ type: "tool_execution_start", toolCallId: "tc-slow", toolName: "edit", args: { path: "src/app.js" } });
    activeAbortHandler = () => {
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
      emit({ type: "tool_execution_end", toolCallId: "tc-slow", toolName: "edit", result: "aborted", isError: true, durationMs: 10 });
      lastAssistantText = "aborted-partial";
      isStreaming = false;
      emit({ type: "agent_settled", aborted: true });
    };
    activeTimer = setTimeout(() => {
      activeTimer = null;
      activeAbortHandler = null;
      emit({ type: "tool_execution_end", toolCallId: "tc-slow", toolName: "edit", result: "done", isError: false, durationMs: ms });
      const steerSuffix = activeSteered.length > 0 ? `|steered=${activeSteered.join(",")}` : "";
      lastAssistantText = `slow-done:turn=${turnNo}${steerSuffix}`;
      appendHistory({ prompt: message, output: lastAssistantText });
      emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
      isStreaming = false;
      emit({ type: "agent_settled", aborted: false });
    }, ms);
    return;
  }

  // Normal prompt
  setTimeout(() => {
    totalToolCalls += 1;
    emit({ type: "tool_execution_start", toolCallId: "tc-read", toolName: "read", args: { path: "package.json" } });
    emit({ type: "tool_execution_end", toolCallId: "tc-read", toolName: "read", result: "ok", isError: false, durationMs: 3 });
    lastAssistantText = JSON.stringify({
      turn: turnNo,
      pid: process.pid,
      sessionId,
      model: `${currentModel.provider}/${currentModel.id}`,
      thinkingLevel,
      argv,
      prompt: message,
      historyCount: history.length
    });
    appendHistory({ prompt: message, output: lastAssistantText });
    emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    emit({ type: "agent_end", messages: [], willRetry: false });
    isStreaming = false;
    emit({ type: "agent_settled", aborted: false });
  }, 15);
}

function handleCommand(cmd) {
  if (cmd.type === "extension_ui_response") {
    const resolver = pendingUiResolvers.get(cmd.id);
    if (resolver) {
      pendingUiResolvers.delete(cmd.id);
      resolver(cmd);
    }
    return;
  }

  switch (cmd.type) {
    case "get_state":
      respondOk(cmd.id, "get_state", {
        model: currentModel,
        thinkingLevel,
        isStreaming,
        isCompacting: false,
        steeringMode: "one-at-a-time",
        followUpMode: "one-at-a-time",
        sessionFile: isNoSession ? undefined : sessionFile,
        sessionId,
        autoCompactionEnabled: true,
        messageCount: history.length * 2,
        pendingMessageCount: 0
      });
      return;
    case "get_available_models":
      respondOk(cmd.id, "get_available_models", { models: availableModels });
      return;
    case "set_model": {
      const found = availableModels.find((m) => m.provider === cmd.provider && m.id === cmd.modelId);
      if (!found) {
        respondErr(cmd.id, "set_model", `Model not found: ${cmd.provider}/${cmd.modelId}`);
        return;
      }
      currentModel = found;
      respondOk(cmd.id, "set_model", currentModel);
      return;
    }
    case "set_thinking_level":
      thinkingLevel = cmd.level;
      respondOk(cmd.id, "set_thinking_level");
      return;
    case "prompt":
      if (String(cmd.message || "").startsWith("HANDLED_CMD")) {
        lastAssistantText = "handled-immediately";
        respondOk(cmd.id, "prompt", { disposition: "handled" });
        return;
      }
      respondOk(cmd.id, "prompt", { disposition: "started" });
      startTurn(String(cmd.message || ""));
      return;
    case "steer":
      activeSteered.push(`steer:${cmd.message}`);
      respondOk(cmd.id, "steer", { disposition: "queued" });
      if (activeSteerHook) {
        const fn = activeSteerHook;
        activeSteerHook = null;
        fn(String(cmd.message || ""));
      }
      return;
    case "follow_up":
      activeSteered.push(`follow_up:${cmd.message}`);
      respondOk(cmd.id, "follow_up", { disposition: "queued" });
      return;
    case "abort":
      respondOk(cmd.id, "abort");
      if (activeAbortHandler) {
        const fn = activeAbortHandler;
        activeAbortHandler = null;
        fn();
      }
      return;
    case "get_last_assistant_text":
      respondOk(cmd.id, "get_last_assistant_text", { text: lastAssistantText });
      return;
    case "get_session_stats":
      respondOk(cmd.id, "get_session_stats", {
        sessionFile: isNoSession ? undefined : sessionFile,
        sessionId,
        userMessages: history.length,
        assistantMessages: history.length,
        toolCalls: totalToolCalls,
        toolResults: totalToolCalls,
        totalMessages: history.length * 2,
        tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
        cost: 0.001
      });
      return;
    default:
      respondErr(cmd.id, cmd.type, `Unknown command: ${cmd.type}`);
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf("\n");
  while (nl !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) {
      handleCommand(JSON.parse(line));
    }
    nl = buf.indexOf("\n");
  }
});

process.stdin.on("end", () => {
  if (activeTimer) {
    clearTimeout(activeTimer);
  }
  process.exit(0);
});
