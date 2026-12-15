import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
