import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isProcessAlive } from "../scripts/lib/process.mjs";
import { PiStateStore } from "../scripts/lib/state-store.mjs";
import { PiJobManager } from "../scripts/lib/worker-pool.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-pi-rpc.mjs", import.meta.url));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("PiJobManager supports warm reuse, profile-change cold resume, and TTL eviction cold resume", async () => {
  const tmpDir = makeTempDir("pi-pool-test-");
  const stateDir = path.join(tmpDir, "state");
  const sessionDir = path.join(tmpDir, "sessions");
  const manager = new PiJobManager({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    stateDir,
    sessionDir,
    idleTtlMs: 30_000,
    maxWarmWorkers: 2
  });

  try {
    // Turn 1: fresh read-only worker
    const t1 = await manager.runTask({
      prompt: "turn one",
      cwd: tmpDir,
      mode: "read-only",
      conversationId: "conv-a"
    });
    assert.equal(t1.status, "completed");
    assert.equal(t1.reusedWarm, false);
    assert.equal(t1.coldResumed, false);
    const out1 = JSON.parse(t1.output);

    // Turn 2: same sessionId & profile -> reuses warm worker (same PID!) and switches model live
    const t2 = await manager.runTask({
      prompt: "turn two",
      cwd: tmpDir,
      mode: "read-only",
      sessionId: t1.sessionId,
      model: "openai-codex/gpt-6.2-sol",
      thinking: "medium",
      conversationId: "conv-a"
    });
    assert.equal(t2.status, "completed");
    assert.equal(t2.reusedWarm, true);
    assert.equal(t2.coldResumed, false);
    const out2 = JSON.parse(t2.output);
    assert.equal(out2.pid, out1.pid);
    assert.equal(out2.turn, 2);
    assert.equal(out2.model, "openai-codex/gpt-6.2-sol");
    assert.equal(out2.thinkingLevel, "medium");

    // Turn 3: same sessionId but mode changed to workspace-write -> closes warm worker and cold-resumes with new flags
    const t3 = await manager.runTask({
      prompt: "turn three",
      cwd: tmpDir,
      mode: "workspace-write",
      sessionId: t1.sessionId,
      conversationId: "conv-a"
    });
    assert.equal(t3.status, "completed");
    assert.equal(t3.reusedWarm, false);
    assert.equal(t3.coldResumed, true);
    const out3 = JSON.parse(t3.output);
    assert.notEqual(out3.pid, out1.pid);
    assert.equal(out3.turn, 3);
    assert.ok(out3.argv.includes("--session"));
    assert.ok(out3.argv.includes("read,bash,edit,write,grep,find,ls"));

    // Simulate restart (new manager pointing at same stateDir) -> cold resumes persisted sessionId!
    await manager.close();
    const manager2 = new PiJobManager({
      piBin: process.execPath,
      piBinArgsPrefix: [FIXTURE],
      stateDir,
      sessionDir,
      idleTtlMs: 50,
      maxWarmWorkers: 2
    });
    try {
      const t4 = await manager2.runTask({
        prompt: "turn four after restart",
        cwd: tmpDir,
        mode: "read-only",
        sessionId: t1.sessionId,
        conversationId: "conv-a"
      });
      assert.equal(t4.status, "completed");
      assert.equal(t4.coldResumed, true);
      const out4 = JSON.parse(t4.output);
      assert.equal(out4.turn, 4);

      // Wait for idle TTL eviction then confirm warm pool emptied
      await new Promise((r) => setTimeout(r, 120));
      const statusList = manager2.getStatus({ conversationId: "conv-a" });
      assert.equal(statusList.warmWorkerCount, 0);
      assert.equal(statusList.totalMatched, 4);
    } finally {
      await manager2.close();
    }
  } finally {
    await manager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PiJobManager runs concurrent jobs, warns on concurrent writes, supports steer/abort, and isolates conversations", async () => {
  const tmpDir = makeTempDir("pi-pool-conc-");
  const stateDir = path.join(tmpDir, "state");
  const sessionDir = path.join(tmpDir, "sessions");
  const manager = new PiJobManager({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    stateDir,
    sessionDir,
    abortGraceMs: 500
  });

  try {
    // Launch two concurrent workspace-write jobs on the same cwd
    const p1 = manager.runTask({
      prompt: "SLOW:350",
      cwd: tmpDir,
      mode: "workspace-write",
      conversationId: "conv-1"
    });
    await new Promise((r) => setTimeout(r, 60));

    // Inspect active job in conv-1 and steer it
    const activeStatus = manager.getStatus({ conversationId: "conv-1", includeCompleted: false });
    assert.equal(activeStatus.jobs.length, 1);
    const activeJobId = activeStatus.jobs[0].jobId;

    // Conv-2 should NOT see conv-1's jobs
    const conv2Status = manager.getStatus({ conversationId: "conv-2" });
    assert.equal(conv2Status.jobs.length, 0);

    // Second concurrent writer on same cwd receives conflict warning
    const p2 = manager.runTask({
      prompt: "SLOW:5000",
      cwd: tmpDir,
      mode: "workspace-write",
      conversationId: "conv-2"
    });
    await new Promise((r) => setTimeout(r, 60));

    const steerRes = await manager.steerJob({ jobId: activeJobId, message: "keep going" });
    assert.equal(steerRes.disposition, "queued");

    const conv2Active = manager.getStatus({ conversationId: "conv-2", includeCompleted: false });
    assert.equal(conv2Active.jobs.length, 1);
    const abortRes = await manager.abortJob({ jobId: conv2Active.jobs[0].jobId });
    assert.equal(abortRes.aborted, true);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.status, "completed");
    assert.match(r1.output, /steered=steer:keep going/);
    assert.equal(r2.status, "aborted");
    assert.ok(r2.warnings.some((w) => w.includes("Concurrent workspace-write warning")));

    // Steering a finished job gives a helpful sessionId hint
    await assert.rejects(
      () => manager.steerJob({ jobId: r1.jobId, message: "too late" }),
      new RegExp(r1.sessionId)
    );

    // Aborting an already finished job is idempotent
    const secondAbort = await manager.abortJob({ jobId: r2.jobId });
    assert.equal(secondAbort.alreadyFinished, true);
    assert.equal(secondAbort.status, "aborted");

    // Setup check against fake CLI
    const setupInfo = await manager.setup();
    assert.equal(setupInfo.ready, true);
    assert.equal(setupInfo.version, "1.10.0-fake");
    assert.equal(setupInfo.availableModelsCount, 4);
  } finally {
    await manager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PiJobManager recovers warm worker on override failure and enforces sessionFile concurrency & cleanup", async () => {
  const tmpDir = makeTempDir("pi-pool-regression-");
  const stateDir = path.join(tmpDir, "state");
  const sessionDir = path.join(tmpDir, "sessions");
  const manager = new PiJobManager({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    stateDir,
    sessionDir,
    idleTtlMs: 30_000,
    maxWarmWorkers: 2
  });

  try {
    // 1. Turn 1 creates a warm worker
    const t1 = await manager.runTask({
      prompt: "base turn",
      cwd: tmpDir,
      mode: "read-only",
      conversationId: "conv-reg"
    });
    const pid1 = JSON.parse(t1.output).pid;
    assert.equal(manager.getStatus({ conversationId: "conv-reg" }).warmWorkerCount, 1);

    // 2. Recoverable override validation error re-parks warm worker instead of leaking it
    await assert.rejects(
      () =>
        manager.runTask({
          prompt: "bad model",
          cwd: tmpDir,
          mode: "read-only",
          sessionId: t1.sessionId,
          model: "shared-model",
          conversationId: "conv-reg"
        }),
      /Ambiguous model 'shared-model'/
    );
    assert.equal(manager.getStatus({ conversationId: "conv-reg" }).warmWorkerCount, 1);

    // 3. sessionFile-only resume with same profile reuses the parked warm worker (same PID)
    const t2 = await manager.runTask({
      prompt: "resume by file only",
      cwd: tmpDir,
      mode: "read-only",
      sessionFile: t1.sessionFile,
      conversationId: "conv-reg"
    });
    assert.equal(t2.reusedWarm, true);
    assert.equal(JSON.parse(t2.output).pid, pid1);

    // 4. sessionFile-only resume with changed mode closes old warm worker and cold-resumes
    const t3 = await manager.runTask({
      prompt: "resume by file with write mode",
      cwd: tmpDir,
      mode: "workspace-write",
      sessionFile: t1.sessionFile,
      conversationId: "conv-reg"
    });
    const pid2 = JSON.parse(t3.output).pid;
    assert.equal(t3.coldResumed, true);
    assert.notEqual(pid2, pid1);
    assert.equal(isProcessAlive(pid1), false);

    // 5. Concurrent sessionFile and sessionId callers are rejected without releasing the running job's lock
    const slowRun = manager.runTask({
      prompt: "SLOW:250",
      cwd: tmpDir,
      mode: "workspace-write",
      sessionFile: t1.sessionFile,
      conversationId: "conv-reg"
    });
    await new Promise((r) => setTimeout(r, 40));

    await assert.rejects(
      () =>
        manager.runTask({
          prompt: "dup by file",
          cwd: tmpDir,
          mode: "workspace-write",
          sessionFile: t1.sessionFile,
          conversationId: "conv-reg"
        }),
      /currently (running|busy)/
    );

    await assert.rejects(
      () =>
        manager.runTask({
          prompt: "dup by id",
          cwd: tmpDir,
          mode: "workspace-write",
          sessionId: t1.sessionId,
          conversationId: "conv-reg"
        }),
      /currently (running|busy)/
    );

    // Still locked after rejected callers ran their finally blocks!
    await assert.rejects(
      () =>
        manager.runTask({
          prompt: "second dup by file",
          cwd: tmpDir,
          mode: "workspace-write",
          sessionFile: t1.sessionFile,
          conversationId: "conv-reg"
        }),
      /currently (running|busy)/
    );

    const slowRes = await slowRun;
    assert.equal(slowRes.status, "completed");

    // Lock cleanly released after slowRun finishes
    const afterRes = await manager.runTask({
      prompt: "after slow finished",
      cwd: tmpDir,
      mode: "workspace-write",
      sessionFile: t1.sessionFile,
      conversationId: "conv-reg"
    });
    assert.equal(afterRes.status, "completed");
    assert.equal(afterRes.reusedWarm, true);

    // 6. Externally killed warm worker is auto-evicted from warmWorkers and cold-resumes cleanly
    const warmPid = JSON.parse(afterRes.output).pid;
    assert.equal(manager.getStatus({ conversationId: "conv-reg" }).warmWorkerCount, 1);
    process.kill(warmPid, "SIGKILL");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(manager.getStatus({ conversationId: "conv-reg" }).warmWorkerCount, 0);

    const recovered = await manager.runTask({
      prompt: "after external kill",
      cwd: tmpDir,
      mode: "workspace-write",
      sessionId: t1.sessionId,
      conversationId: "conv-reg"
    });
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.coldResumed, true);

    // 7. Failed turn does not stay parked in warmWorkers (reclaims RAM immediately)
    const failedTurn = await manager.runTask({
      prompt: "MODEL_ERROR",
      cwd: tmpDir,
      mode: "read-only",
      conversationId: "conv-reg"
    });
    assert.equal(failedTurn.status, "failed");
    assert.equal(manager.getStatus({ jobId: failedTurn.jobId }).warmWorkerCached, false);
  } finally {
    await manager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PiStateStore caches reads via stat and bounds oversized persisted output", () => {
  const tmpDir = makeTempDir("pi-state-store-");
  try {
    const store = new PiStateStore({ stateDir: tmpDir });
    const hugeOutput = "x".repeat(70 * 1024);
    store.upsertJob({
      jobId: "pi-big",
      sessionId: "sess-big",
      status: "completed",
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:01.000Z",
      output: hugeOutput
    });

    const stored = store.getJob("pi-big");
    assert.equal(stored.outputTruncated, true);
    assert.ok(stored.output.length < hugeOutput.length);

    // Compact JSON (no multi-line pretty indentation)
    const raw = fs.readFileSync(store.stateFile, "utf8");
    assert.equal(raw.trim().includes("\n"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PiJobManager supports onTimeout='detach' + pi_wait extension, completed-while-detached cache, and orphan auto-abort", async () => {
  const tmpDir = makeTempDir("pi-pool-detach-");
  const manager = new PiJobManager({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    stateDir: path.join(tmpDir, "state"),
    sessionDir: path.join(tmpDir, "sessions"),
    orphanGraceMs: 250,
    abortGraceMs: 500
  });

  try {
    // 1. Timeout headroom rejects values too close to MCP ceiling
    await assert.rejects(
      () => manager.runTask({ prompt: "hi", cwd: tmpDir, timeoutSeconds: 1800 }),
      /must be between 5 and 1680/
    );

    // 2. Default onTimeout='detach' returns live checkpoint without interrupting worker, then pi_wait finishes losslessly
    const checkpoint = await manager.runTask(
      { prompt: "SLOW:320", cwd: tmpDir, mode: "workspace-write", conversationId: "conv-detach" },
      { timeoutMs: 100 }
    );
    assert.equal(checkpoint.status, "running");
    assert.equal(checkpoint.detached, true);
    assert.ok(checkpoint.jobId);
    assert.ok(checkpoint.sessionId);
    assert.ok(Array.isArray(checkpoint.lastEvents) && checkpoint.lastEvents.length > 0);

    // Detached job is visible in pi_status with detached=true and still locks its session
    const statusLive = manager.getStatus({ jobId: checkpoint.jobId });
    assert.equal(statusLive.live, true);
    assert.equal(statusLive.detached, true);
    await assert.rejects(
      () =>
        manager.runTask({
          prompt: "conflict while detached",
          cwd: tmpDir,
          mode: "workspace-write",
          sessionId: checkpoint.sessionId
        }),
      /Use pi_wait, pi_steer, or pi_abort/
    );

    // Extending with pi_wait collects the exact uninterrupted completed output
    const finished = await manager.waitJob({ jobId: checkpoint.jobId }, { timeoutMs: 2_000 });
    assert.equal(finished.status, "completed");
    assert.equal(finished.detached, false);
    assert.match(finished.output, /^slow-done:turn=1/);

    // 3. Detached job with >64 KiB output finishes BEFORE pi_wait -> pi_wait returns full untruncated payload
    const hugeCheckpoint = await manager.runTask(
      { prompt: "HUGE_SLOW:150", cwd: tmpDir, mode: "read-only", conversationId: "conv-detach" },
      { timeoutMs: 60 }
    );
    assert.equal(hugeCheckpoint.status, "running");
    await new Promise((r) => setTimeout(r, 220));
    const hugeFinal = await manager.waitJob({ jobId: hugeCheckpoint.jobId }, { timeoutMs: 1_000 });
    assert.equal(hugeFinal.status, "completed");
    assert.equal(hugeFinal.output.length, 70 * 1024);

    // 4. Forgotten detached worker auto-aborts after orphanGraceMs
    const orphanCheckpoint = await manager.runTask(
      { prompt: "SLOW:5000", cwd: tmpDir, mode: "workspace-write", conversationId: "conv-detach" },
      { timeoutMs: 80 }
    );
    assert.equal(orphanCheckpoint.status, "running");
    await new Promise((r) => setTimeout(r, 420));
    const orphanStatus = manager.getStatus({ jobId: orphanCheckpoint.jobId });
    assert.equal(orphanStatus.status, "aborted");
    assert.equal(orphanStatus.live, false);
    assert.match(orphanStatus.error, /not awaited/);

    // 5. pi_status pagination via limit
    const paged = manager.getStatus({ conversationId: "conv-detach", limit: 2 });
    assert.equal(paged.totalMatched, 3);
    assert.equal(paged.returnedCount, 2);
    assert.equal(paged.jobs.length, 2);
  } finally {
    await manager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PiJobManager supports onTimeout='abort' soft-steer wrap-up, warm retention after abort, and transient network retry", async () => {
  const tmpDir = makeTempDir("pi-pool-resilience-");
  const manager = new PiJobManager({
    piBin: process.execPath,
    piBinArgsPrefix: [FIXTURE],
    stateDir: path.join(tmpDir, "state"),
    sessionDir: path.join(tmpDir, "sessions"),
    abortedIdleTtlMs: 10_000,
    transientRetryCooldownMs: 60,
    abortGraceMs: 500
  });

  try {
    // 1. onTimeout='abort' sends soft deadline steer before hard timeout, letting worker wrap up cleanly
    const wrapped = await manager.runTask(
      {
        prompt: "STEER_WRAPUP",
        cwd: tmpDir,
        mode: "read-only",
        onTimeout: "abort",
        conversationId: "conv-res"
      },
      { timeoutMs: 400, softDeadlineLeadMs: 250 }
    );
    assert.equal(wrapped.status, "completed");
    assert.match(wrapped.output, /^wrapped-up-on-steer:\[pi-bridge time budget\]/);
    assert.ok(wrapped.warnings.some((w) => w.includes("Soft deadline notice sent")));

    // 2. Gracefully aborted turn parks warm worker for short TTL so immediate resume reuses the same process!
    const aborted = await manager.runTask(
      {
        prompt: "SLOW:5000",
        cwd: tmpDir,
        mode: "workspace-write",
        onTimeout: "abort",
        conversationId: "conv-res"
      },
      { timeoutMs: 120, softDeadlineLeadMs: 0 }
    );
    assert.equal(aborted.status, "aborted");
    assert.ok(Array.isArray(aborted.lastEvents) && aborted.lastEvents.length > 0);
    assert.equal(manager.getStatus({ jobId: aborted.jobId }).warmWorkerCached, true);

    const warmResumed = await manager.runTask({
      prompt: "resume right after abort",
      cwd: tmpDir,
      mode: "workspace-write",
      sessionId: aborted.sessionId,
      conversationId: "conv-res"
    });
    assert.equal(warmResumed.status, "completed");
    assert.equal(warmResumed.reusedWarm, true);
    assert.equal(warmResumed.coldResumed, false);

    // 3. Exhausted Pi auto_retry_end(success: false, attempt >= maxAttempts) triggers cooldown retry regardless of error wording
    const recovered = await manager.runTask({
      prompt: "TRANSIENT_ONCE",
      cwd: tmpDir,
      mode: "read-only",
      conversationId: "conv-res"
    });
    assert.equal(recovered.status, "completed");
    assert.match(JSON.parse(recovered.output).prompt, /transient network error/i);
    assert.equal(recovered.toolSummary.read.calls, 2);
    assert.ok(recovered.warnings.some((w) => w.includes("cooling down")));

    // 3b. Mid-retry switch to non-retryable error (attempt < maxAttempts) does NOT trigger cooldown retry or warm park
    const nonRetryable = await manager.runTask({
      prompt: "RETRY_THEN_PERMANENT",
      cwd: tmpDir,
      mode: "read-only",
      conversationId: "conv-res"
    });
    assert.equal(nonRetryable.status, "failed");
    assert.equal(nonRetryable.warnings.some((w) => w.includes("cooling down")), false);
    assert.equal(manager.getStatus({ jobId: nonRetryable.jobId }).warmWorkerCached, false);

    // 4. Exhausted transient retries still park healthy worker for short warm resume and surface lastEvents
    const stillFailed = await manager.runTask({
      prompt: "TRANSIENT_ALWAYS",
      cwd: tmpDir,
      mode: "read-only",
      transientRetries: 1,
      conversationId: "conv-res"
    });
    assert.equal(stillFailed.status, "failed");
    assert.match(stillFailed.error, /budget exhausted/);
    assert.ok(Array.isArray(stillFailed.lastEvents) && stillFailed.lastEvents.length > 0);
    assert.equal(manager.getStatus({ jobId: stillFailed.jobId }).warmWorkerCached, true);

    // 5. pi_abort during transient retry cooldown cancels immediately without waiting full cooldown
    const slowCooldownManager = new PiJobManager({
      piBin: process.execPath,
      piBinArgsPrefix: [FIXTURE],
      stateDir: path.join(tmpDir, "state2"),
      sessionDir: path.join(tmpDir, "sessions"),
      transientRetryCooldownMs: 10_000,
      abortGraceMs: 500
    });
    try {
      const p = slowCooldownManager.runTask({
        prompt: "TRANSIENT_ALWAYS",
        cwd: tmpDir,
        mode: "read-only",
        conversationId: "conv-abort-cooldown"
      });
      await new Promise((r) => setTimeout(r, 80));
      const activeList = slowCooldownManager.getStatus({
        conversationId: "conv-abort-cooldown",
        includeCompleted: false
      });
      assert.equal(activeList.jobs.length, 1);
      const t0 = Date.now();
      await slowCooldownManager.abortJob({ jobId: activeList.jobs[0].jobId });
      const res = await p;
      assert.equal(res.status, "aborted");
      assert.ok(Date.now() - t0 < 1_000);
    } finally {
      await slowCooldownManager.close();
    }
  } finally {
    await manager.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
