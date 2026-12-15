#!/usr/bin/env node

import process from "node:process";

import { readHookInput, writeHookOutput } from "./lib/hooks.mjs";
import { isMainModule, safeErrorMessage } from "./lib/process.mjs";

const SERVER_NAME = "pi-bridge_runtime";
const EAGER_PREFIX = `mcp_${SERVER_NAME}_`;

const OWNERSHIP_TOOLS = new Set(["pi_run"]);

function resolvePiToolCall(toolCall) {
  const name = String(toolCall?.name ?? "");
  const args =
    toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
      ? toolCall.args
      : {};

  if (name.startsWith(EAGER_PREFIX)) {
    return {
      toolName: name.slice(EAGER_PREFIX.length),
      toolArgs: args,
      isLazy: false
    };
  }

  if (name === "call_mcp_tool" && args.ServerName === SERVER_NAME && typeof args.ToolName === "string") {
    const inner =
      args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
        ? args.Arguments
        : {};
    return {
      toolName: args.ToolName,
      toolArgs: inner,
      isLazy: true
    };
  }

  return null;
}

export function computePreToolUseDecision(input = {}) {
  const resolved = resolvePiToolCall(input.toolCall);
  if (!resolved) {
    return null;
  }

  const { toolName, toolArgs, isLazy } = resolved;
  const conversationId = String(input.conversationId ?? "").trim();
  if (!conversationId) {
    return null;
  }

  const patch = {};

  if (OWNERSHIP_TOOLS.has(toolName)) {
    if (toolArgs.conversationId !== conversationId) {
      patch.conversationId = conversationId;
    }
  } else if (toolName === "pi_status") {
    const hasExplicitJob = typeof toolArgs.jobId === "string" && toolArgs.jobId.trim().length > 0;
    const hasExplicitConv =
      typeof toolArgs.conversationId === "string" && toolArgs.conversationId.trim().length > 0;
    if (!hasExplicitJob && !hasExplicitConv) {
      patch.conversationId = conversationId;
    }
  }

  if (Object.keys(patch).length === 0) {
    return null;
  }

  return {
    decision: "allow",
    overwrite: isLazy ? { Arguments: { ...toolArgs, ...patch } } : patch
  };
}

function main() {
  const input = readHookInput();
  const decision = computePreToolUseDecision(input);
  if (decision) {
    writeHookOutput(decision);
  }
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`[pi-bridge] PreToolUse hook error: ${safeErrorMessage(err)}\n`);
  }
}
