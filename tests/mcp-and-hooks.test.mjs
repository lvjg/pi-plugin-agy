import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createMcpDispatcher } from "../scripts/mcp-server.mjs";
import { computePreToolUseDecision } from "../scripts/pre-tool-use-hook.mjs";
import { PiJobManager } from "../scripts/lib/worker-pool.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-pi-rpc.mjs", import.meta.url));
const MCP_SERVER = fileURLToPath(new URL("../scripts/mcp-server.mjs", import.meta.url));
const PRE_HOOK = fileURLToPath(new URL("../scripts/pre-tool-use-hook.mjs", import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("PreToolUse hook injects conversationId for lazy/eager pi-bridge calls and abstains elsewhere", () => {
  const lazyRun = computePreToolUseDecision({
    conversationId: "conv-xyz",
    toolCall: {
      name: "call_mcp_tool",
      args: {
        ServerName: "pi-bridge_runtime",
        ToolName: "pi_run",
        Arguments: { prompt: "hi", cwd: "/tmp" }
      }
    }
  });
  assert.deepEqual(lazyRun, {
    decision: "allow",
    overwrite: {
      Arguments: { prompt: "hi", cwd: "/tmp", conversationId: "conv-xyz" }
    }
  });

  // Explicit jobId on pi_status should NOT inject conversationId
  const explicitStatus = computePreToolUseDecision({
    conversationId: "conv-xyz",
    toolCall: {
      name: "call_mcp_tool",
      args: {
        ServerName: "pi-bridge_runtime",
        ToolName: "pi_status",
        Arguments: { jobId: "pi-123" }
      }
    }
  });
  assert.equal(explicitStatus, null);

  // Listing status without jobId injects conversationId
  const listStatus = computePreToolUseDecision({
    conversationId: "conv-xyz",
    toolCall: {
      name: "mcp_pi-bridge_runtime_pi_status",
      args: {}
    }
  });
  assert.deepEqual(listStatus, {
    decision: "allow",
    overwrite: { conversationId: "conv-xyz" }
  });

  // Unrelated server -> abstain (null)
  const unrelated = computePreToolUseDecision({
    conversationId: "conv-xyz",
    toolCall: {
      name: "call_mcp_tool",
      args: {
        ServerName: "codex-bridge_runtime",
        ToolName: "codex_run",
        Arguments: { prompt: "hi" }
      }
    }
  });
  assert.equal(unrelated, null);
});

test("MCP dispatcher handles initialize, tools/list, tools/call, and notifications/cancelled", async () => {
  const tmpDir = makeTempDir("pi-mcp-test-");
  const manager = new PiJobManager({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    stateDir: path.join(tmpDir, "state"),
    sessionDir: path.join(tmpDir, "sessions"),
    abortGraceMs: 500
  });

  const sent = [];
  const handle = createMcpDispatcher(manager, (msg) => sent.push(msg));

  try {
    await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" }
    });
    assert.equal(sent[0].result.serverInfo.name, "pi-bridge_runtime");

    await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolNames = sent[1].result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ["pi_run", "pi_wait", "pi_status", "pi_steer", "pi_abort", "pi_setup"]);

    // Successful pi_run
    await handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "pi_run",
        arguments: { prompt: "inspect repo", cwd: tmpDir, conversationId: "conv-mcp" }
      }
    });
    assert.equal(sent[2].result.isError, false);
    assert.equal(sent[2].result.structuredContent.status, "completed");

    // In-flight notifications/cancelled aborts the running Pi worker cleanly
    const slowCall = handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "pi_run",
        arguments: { prompt: "SLOW:5000", cwd: tmpDir, conversationId: "conv-mcp" }
      }
    });
    await new Promise((r) => setTimeout(r, 80));
    await handle({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 4 }
    });
    await slowCall;

    const cancelResp = sent.find((m) => m.id === 4);
    assert.ok(cancelResp);
    assert.equal(cancelResp.result.structuredContent.status, "aborted");
    assert.equal(cancelResp.result.structuredContent.aborted, true);
    assert.match(cancelResp.result.structuredContent.error, /cancellation/i);

    // notifications/cancelled on pi_wait detaches cleanly WITHOUT aborting the running worker
    const detachedRun = await manager.runTask(
      { prompt: "SLOW:400", cwd: tmpDir, conversationId: "conv-mcp", onTimeout: "detach" },
      { timeoutMs: 80 }
    );
    assert.equal(detachedRun.status, "running");
    assert.equal(detachedRun.detached, true);

    const waitCall = handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "pi_wait",
        arguments: { jobId: detachedRun.jobId, timeoutSeconds: 10 }
      }
    });
    await new Promise((r) => setTimeout(r, 60));
    await handle({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 5 }
    });
    await waitCall;

    const waitCancelResp = sent.find((m) => m.id === 5);
    assert.equal(waitCancelResp.result.structuredContent.status, "running");
    assert.equal(waitCancelResp.result.structuredContent.detached, true);

    // Worker kept running and finishes cleanly on subsequent pi_wait
    await handle({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "pi_wait",
        arguments: { jobId: detachedRun.jobId, timeoutSeconds: 10 }
      }
    });
    const finalWaitResp = sent.find((m) => m.id === 6);
    assert.equal(finalWaitResp.result.structuredContent.status, "completed");
  } finally {
    await manager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP stdio server and PreToolUse hook run cleanly as child processes", async () => {
  const tmpDir = makeTempDir("pi-stdio-e2e-");
  const stateDir = path.join(tmpDir, "state");

  try {
    // 1. PreToolUse hook as real subprocess
    const hookOut = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [PRE_HOOK], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`Hook exited ${code}: ${stderr}`));
          return;
        }
        resolve(stdout.trim());
      });
      child.stdin.end(
        JSON.stringify({
          conversationId: "conv-subproc",
          toolCall: {
            name: "call_mcp_tool",
            args: {
              ServerName: "pi-bridge_runtime",
              ToolName: "pi_run",
              Arguments: { prompt: "hi", cwd: tmpDir }
            }
          }
        })
      );
    });
    const parsedHook = JSON.parse(hookOut);
    assert.equal(parsedHook.decision, "allow");
    assert.equal(parsedHook.overwrite.Arguments.conversationId, "conv-subproc");

    // 2. MCP server over stdio using executable fake-pi-rpc.mjs via PI_BIN
    const responses = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [MCP_SERVER], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          PI_BIN: FIXTURE,
          PI_BRIDGE_STATE_DIR: stateDir
        }
      });
      const msgs = [];
      let buf = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            msgs.push(JSON.parse(line));
          }
          nl = buf.indexOf("\n");
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`MCP server exited ${code}: ${stderr}`));
          return;
        }
        resolve(msgs);
      });

      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pi_setup", arguments: {} } }) +
          "\n"
      );
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "pi_run",
            arguments: { prompt: "stdio e2e check", cwd: tmpDir, conversationId: "conv-e2e" }
          }
        }) + "\n"
      );
      child.stdin.end();
    });

    assert.equal(responses.length, 3);
    const setupMsg = responses.find((m) => m.id === 2);
    assert.equal(setupMsg.result.isError, false);
    assert.equal(setupMsg.result.structuredContent.version, "1.10.0-fake");
    const runMsg = responses.find((m) => m.id === 3);
    assert.equal(runMsg.result.isError, false);
    assert.equal(runMsg.result.structuredContent.status, "completed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
