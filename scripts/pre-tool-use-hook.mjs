#!/usr/bin/env node

import fs from "node:fs";
import process from "node:process";

import { isMainModule, safeErrorMessage, trimToNull } from "./lib/process.mjs";

const SERVER_NAME = "pi-bridge_runtime";
const EAGER_PREFIX = `mcp_${SERVER_NAME}_`;

function resolvePiToolCall(toolCall) {
  const name = String(toolCall?.name ?? "");
  const args =
    toolCall?.args && typeof toolCall.args === "object" && !Array.isArray(toolCall.args)
      ? toolCall.args
      : {};

  if (name.startsWith(EAGER_PREFIX)) {
    return { toolName: name.slice(EAGER_PREFIX.length), toolArgs: args, isLazy: false };
  }

  if (name === "call_mcp_tool" && args.ServerName === SERVER_NAME && typeof args.ToolName === "string") {
    const inner =
      args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
        ? args.Arguments
        : {};
    return { toolName: args.ToolName, toolArgs: inner, isLazy: true };
  }

  return null;
}

export function computePreToolUseDecision(input = {}) {
  const resolved = resolvePiToolCall(input.toolCall);
  if (!resolved) {
    return null;
  }

  const { toolName, toolArgs, isLazy } = resolved;
  const conversationId = trimToNull(input.conversationId);
  if (!conversationId) {
    return null;
  }

  let shouldInject = false;
  if (toolName === "pi_run") {
    shouldInject = toolArgs.conversationId !== conversationId;
  } else if (toolName === "pi_status") {
    shouldInject = !trimToNull(toolArgs.jobId) && !trimToNull(toolArgs.conversationId);
  }

  if (!shouldInject) {
    return null;
  }

  return {
    decision: "allow",
    overwrite: isLazy ? { Arguments: { ...toolArgs, conversationId } } : { conversationId }
  };
}

if (isMainModule(import.meta.url)) {
  try {
    const raw = fs.readFileSync(0, "utf8").trim();
    const decision = computePreToolUseDecision(raw ? JSON.parse(raw) : {});
    if (decision) {
      process.stdout.write(`${JSON.stringify(decision)}\n`);
    }
  } catch (err) {
    process.stderr.write(`[pi-bridge] PreToolUse hook error: ${safeErrorMessage(err)}\n`);
  }
}
