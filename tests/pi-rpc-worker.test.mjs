import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { consumeLines } from "../scripts/lib/process.mjs";
import {
  PiRpcWorker,
  buildPiRpcArgs,
  normalizeWorkerConfig
} from "../scripts/lib/pi-rpc-worker.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-pi-rpc.mjs", import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("buildPiRpcArgs enforces fail-closed defaults and explicit opt-in flags", () => {
  const cwd = os.tmpdir();

  const roConfig = normalizeWorkerConfig({ cwd, mode: "read-only" });
  const roArgs = buildPiRpcArgs(roConfig);
  assert.deepEqual(roArgs, [
    "--mode",
    "rpc",
    "--tools",
    "read,grep,find,ls",
    "--no-mcp",
    "--no-extensions",
    "--no-approve"
  ]);

  assert.throws(() => normalizeWorkerConfig({ cwd, mode: "read-only", allowMcp: true }), /read-only/);
  assert.throws(() => normalizeWorkerConfig({ cwd, mode: "read-only", allowExtensions: true }), /read-only/);
  assert.throws(() => normalizeWorkerConfig({ cwd, mode: "read-only", approveProject: true }), /read-only/);
  assert.throws(() => normalizeWorkerConfig({ cwd, mode: "read-only", tools: ["read", "bash"] }), /not permitted/);

  const rwDefault = normalizeWorkerConfig({ cwd, mode: "workspace-write" });
  assert.deepEqual(buildPiRpcArgs(rwDefault), [
    "--mode",
    "rpc",
    "--tools",
    "read,bash,edit,write,grep,find,ls",
    "--no-mcp",
    "--no-extensions",
    "--no-approve"
  ]);

  const rwOptIn = normalizeWorkerConfig({
    cwd,
    mode: "workspace-write",
    allowMcp: true,
    allowExtensions: true,
    approveProject: true,
    model: "openai-codex/gpt-6.2-sol",
    thinking: "medium",
    systemPromptAppend: "Be concise."
  });
  assert.deepEqual(buildPiRpcArgs(rwOptIn), [
    "--mode",
    "rpc",
    "--tools",
    "+grep,+find,+ls",
    "--approve",
    "--model",
    "openai-codex/gpt-6.2-sol",
    "--thinking",
    "medium",
    "--append-system-prompt",
    "Be concise."
  ]);
});

test("PiRpcWorker handles normal turn, handled short-circuit, retry, blocking UI, model error, and crash", async () => {
  const tmpDir = makeTempDir("pi-worker-test-");
  const sessionDir = path.join(tmpDir, "sessions");
  const worker = new PiRpcWorker({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    config: { cwd: tmpDir, mode: "read-only", sessionDir }
  });

  try {
    const state = await worker.start();
    assert.ok(state.sessionId.startsWith("sess-"));
    assert.ok(fs.existsSync(state.sessionFile));

    // 1. Normal turn
    const normal = await worker.runPrompt("hello world");
    assert.equal(normal.status, "completed");
    assert.equal(normal.aborted, false);
    assert.equal(normal.toolSummary.read.calls, 1);
    assert.equal(normal.stats.tokens.total, 150);
    const parsedOut = JSON.parse(normal.output);
    assert.equal(parsedOut.prompt, "hello world");

    // 2. Prompt disposition === "handled" must not wait for agent_settled
    const handled = await worker.runPrompt("HANDLED_CMD /help", { timeoutMs: 1_000 });
    assert.equal(handled.status, "completed");
    assert.equal(handled.disposition, "handled");
    assert.equal(handled.output, "handled-immediately");

    // 3. agent_end(willRetry: true) must wait until agent_settled
    const retried = await worker.runPrompt("RETRY_THEN_OK", { timeoutMs: 2_000 });
    assert.equal(retried.status, "completed");
    assert.match(retried.output, /^retried-ok:/);
    assert.ok(retried.recentEvents.some((e) => e.type === "auto_retry"));

    // 4. Blocking extension_ui_request must auto-cancel instead of deadlocking
    const uiTurn = await worker.runPrompt("BLOCKING_UI", { timeoutMs: 2_000 });
    assert.equal(uiTurn.status, "completed");
    assert.equal(uiTurn.output, "ui-cancelled-ok");
    assert.ok(uiTurn.warnings.some((w) => w.includes("Auto-cancelled blocking extension UI request (confirm)")));

    // 5. Assistant stopReason === "error" reports failed
    const errTurn = await worker.runPrompt("MODEL_ERROR", { timeoutMs: 2_000 });
    assert.equal(errTurn.status, "failed");
    assert.match(errTurn.error, /simulated provider quota exceeded/);

    // 6. Runtime overrides (exact match + ambiguous failure)
    await worker.applyRuntimeOverrides({ model: "openai-codex/gpt-6.2-sol", thinking: "low" });
    assert.equal(worker.state.model.id, "gpt-6.2-sol");
    assert.equal(worker.state.thinkingLevel, "low");

    await assert.rejects(
      () => worker.applyRuntimeOverrides({ model: "shared-model" }),
      /Ambiguous model 'shared-model'/
    );

    // 7. Mid-turn crash cleanly fails instead of hanging
    const crashTurn = await worker.runPrompt("CRASH", { timeoutMs: 2_000 });
    assert.equal(crashTurn.status, "failed");
    assert.match(crashTurn.error, /fatal simulated crash/);
    assert.equal(worker.isAlive, false);
  } finally {
    await worker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PiRpcWorker supports steer, abort, timeout abort, and hung-abort forced close", async () => {
  const tmpDir = makeTempDir("pi-worker-ctrl-");
  const sessionDir = path.join(tmpDir, "sessions");

  const worker = new PiRpcWorker({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    config: { cwd: tmpDir, mode: "workspace-write", sessionDir }
  });

  try {
    await worker.start();

    // Steer while running
    const slowPromise = worker.runPrompt("SLOW:250", { timeoutMs: 5_000 });
    await new Promise((r) => setTimeout(r, 50));
    const steerRes = await worker.steer("focus on tests", "steer");
    assert.equal(steerRes.disposition, "queued");
    const slowResult = await slowPromise;
    assert.equal(slowResult.status, "completed");
    assert.match(slowResult.output, /steered=steer:focus on tests/);
    assert.deepEqual(slowResult.touchedFiles, ["src/app.js"]);

    // Timeout triggers abort
    const timedOut = await worker.runPrompt("SLOW:5000", { timeoutMs: 120 });
    assert.equal(timedOut.status, "aborted");
    assert.equal(timedOut.aborted, true);
    assert.match(timedOut.error, /timed out/);
    assert.equal(worker.isAlive, true);

    // Hung abort escalates to forced close
    const hangPromise = worker.runPrompt("HANG_ABORT", { timeoutMs: 10_000 });
    await new Promise((r) => setTimeout(r, 50));
    const abortOutcome = await worker.abortAndWait(150);
    assert.equal(abortOutcome.forcedClose, true);
    const hangResult = await hangPromise;
    assert.equal(hangResult.status, "aborted");
    assert.equal(worker.isAlive, false);
  } finally {
    await worker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PiRpcWorker pre-aborted signal and handled disposition do not leave dangling kill timers", async () => {
  const tmpDir = makeTempDir("pi-worker-abort-safety-");
  const sessionDir = path.join(tmpDir, "sessions");
  const worker = new PiRpcWorker({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    config: { cwd: tmpDir, mode: "read-only", sessionDir }
  });

  try {
    await worker.start();

    // Pre-aborted signal returns immediately without arming abortAndWait kill timers
    const preAborted = new AbortController();
    preAborted.abort();
    const res1 = await worker.runPrompt("should not run", { signal: preAborted.signal });
    assert.equal(res1.status, "aborted");
    assert.equal(res1.aborted, true);
    assert.equal(worker.isAlive, true);

    // Calling abortAndWait while idle is a safe no-op
    const idleAbort = await worker.abortAndWait(50);
    assert.equal(idleAbort.forcedClose, false);
    assert.equal(worker.isAlive, true);

    // Handled prompt followed by signal abort must not kill the worker later
    const handledController = new AbortController();
    const handledRes = await worker.runPrompt("HANDLED_CMD /help", {
      signal: handledController.signal,
      timeoutMs: 2_000
    });
    handledController.abort();
    assert.equal(handledRes.status, "completed");
    assert.equal(handledRes.disposition, "handled");

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(worker.isAlive, true);

    // Worker remains completely usable for subsequent turns
    const followUp = await worker.runPrompt("still alive");
    assert.equal(followUp.status, "completed");
    assert.equal(JSON.parse(followUp.output).prompt, "still alive");
  } finally {
    await worker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("consumeLines handles multi-line chunks, CRLF, and incomplete tails cleanly", () => {
  const lines = [];
  let tail = consumeLines("a\r\nb\nc", (l) => lines.push(l));
  assert.deepEqual(lines, ["a", "b"]);
  assert.equal(tail, "c");

  tail = consumeLines(tail + "d\n\ne\n", (l) => lines.push(l));
  assert.deepEqual(lines, ["a", "b", "cd", "", "e"]);
  assert.equal(tail, "");
});

test("PiRpcWorker classifies retryableFailure strictly from Pi auto_retry_start/end protocol events", async () => {
  const tmpDir = makeTempDir("pi-worker-retry-signal-");
  const sessionDir = path.join(tmpDir, "sessions");
  const worker = new PiRpcWorker({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    config: { cwd: tmpDir, mode: "read-only", sessionDir }
  });

  try {
    await worker.start();

    // Exhausted auto-retry budget (attempt 3 of 3) -> retryableFailure=true regardless of error wording
    const exhausted = await worker.runPrompt("TRANSIENT_ONCE");
    assert.equal(exhausted.status, "failed");
    assert.equal(exhausted.retryableFailure, true);

    // Mid-retry switch to non-retryable error (attempt 1 < maxAttempts 3) -> retryableFailure=false
    const permanentMidRetry = await worker.runPrompt("RETRY_THEN_PERMANENT");
    assert.equal(permanentMidRetry.status, "failed");
    assert.equal(permanentMidRetry.retryableFailure, false);

    // Direct non-retryable model error (no auto_retry events) -> retryableFailure=false
    const directErr = await worker.runPrompt("MODEL_ERROR");
    assert.equal(directErr.status, "failed");
    assert.equal(directErr.retryableFailure, false);
  } finally {
    await worker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
