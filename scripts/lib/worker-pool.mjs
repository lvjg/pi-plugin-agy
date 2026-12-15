import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { inspectPiSetup, resolvePiBin } from "./pi-env.mjs";
import {
  PiRpcWorker,
  computeLaunchProfileKey,
  normalizeWorkerConfig
} from "./pi-rpc-worker.mjs";
import { trimToNull } from "./process.mjs";
import { PiStateStore } from "./state-store.mjs";

// One idle `pi --mode rpc` worker consumes ~103 MB RSS on macOS; cap warm pool to bound idle RAM.
const DEFAULT_IDLE_TTL_MS = 3 * 60 * 1000;
const DEFAULT_MAX_WARM_WORKERS = 2;
const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 900;
const PROGRESS_PERSIST_INTERVAL_MS = 2_000;

function generateJobId() {
  return `pi-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function assertExistingDirectory(cwd) {
  let stat;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${cwd}`);
  }
}

function canonicalFileKey(filePath) {
  const trimmed = trimToNull(filePath);
  if (!trimmed) {
    return null;
  }
  const resolved = path.resolve(trimmed);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export class PiJobManager {
  constructor(options = {}) {
    const resolvedBin = resolvePiBin(options.piBin);
    this.piBin = resolvedBin.command;
    this.piBinArgsPrefix = Array.isArray(options.piBinArgsPrefix) ? [...options.piBinArgsPrefix] : [];
    this.env = options.env ?? process.env;
    this.agentDir = options.agentDir ?? null;
    this.sessionDir = options.sessionDir ?? null;
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.maxWarmWorkers = options.maxWarmWorkers ?? DEFAULT_MAX_WARM_WORKERS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
    this.abortGraceMs = options.abortGraceMs ?? 5_000;
    this.stateStore = new PiStateStore({ stateDir: options.stateDir });

    this.activeJobs = new Map(); // jobId -> { record, worker }
    this.busySessions = new Set(); // sessionId currently acquiring or running
    this.busySessionFiles = new Set(); // canonical sessionFile currently acquiring or running
    this.warmWorkers = new Map(); // sessionId -> { worker, sessionFile, timer }
  }

  findActiveJobBySession(sessionId) {
    for (const entry of this.activeJobs.values()) {
      if (entry.record.sessionId === sessionId) {
        return entry;
      }
    }
    return null;
  }

  findActiveJobBySessionFile(fileKey) {
    if (!fileKey) {
      return null;
    }
    for (const entry of this.activeJobs.values()) {
      if (canonicalFileKey(entry.record.sessionFile) === fileKey) {
        return entry;
      }
    }
    return null;
  }

  findWarmSessionIdByFile(fileKey) {
    if (!fileKey) {
      return null;
    }
    for (const [sessionId, entry] of this.warmWorkers.entries()) {
      if (canonicalFileKey(entry.sessionFile ?? entry.worker?.sessionFile) === fileKey) {
        return sessionId;
      }
    }
    return null;
  }

  findConcurrentWriters(cwd) {
    const normalized = path.resolve(cwd);
    const writers = [];
    for (const entry of this.activeJobs.values()) {
      if (entry.record.mode === "workspace-write" && path.resolve(entry.record.cwd) === normalized) {
        writers.push(entry.record.jobId);
      }
    }
    return writers;
  }

  detachWarmWorker(sessionId) {
    const entry = this.warmWorkers.get(sessionId);
    if (!entry) {
      return null;
    }
    this.warmWorkers.delete(sessionId);
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    entry.worker.onExit = null;
    return entry;
  }

  parkWarmWorker(worker) {
    const sessionId = worker.sessionId;
    if (!sessionId || !worker.isAlive || worker.config.ephemeral || this.maxWarmWorkers <= 0 || this.idleTtlMs <= 0) {
      void worker.close().catch(() => {});
      return;
    }

    const existing = this.detachWarmWorker(sessionId);
    if (existing && existing.worker !== worker) {
      void existing.worker.close().catch(() => {});
    }

    while (this.warmWorkers.size >= this.maxWarmWorkers) {
      const oldestKey = this.warmWorkers.keys().next().value;
      const evicted = this.detachWarmWorker(oldestKey);
      if (evicted) {
        void evicted.worker.close().catch(() => {});
      }
    }

    const timer = setTimeout(() => {
      const expired = this.detachWarmWorker(sessionId);
      if (expired) {
        void expired.worker.close().catch(() => {});
      }
    }, this.idleTtlMs);
    timer.unref?.();

    // Auto-evict warm entry and clear TTL timer immediately if the idle child exits unexpectedly.
    worker.onExit = () => {
      const current = this.warmWorkers.get(sessionId);
      if (current && current.worker === worker) {
        this.detachWarmWorker(sessionId);
      }
    };

    this.warmWorkers.set(sessionId, {
      worker,
      sessionFile: worker.sessionFile,
      timer
    });
  }

  resolvePersistedSessionFile(sessionId) {
    const previous = this.stateStore.findJobBySessionId(sessionId);
    if (!previous?.sessionFile || !fs.existsSync(previous.sessionFile)) {
      return null;
    }
    return previous.sessionFile;
  }

  spawnWorker(config) {
    return new PiRpcWorker({
      piBin: this.piBin,
      piBinArgsPrefix: this.piBinArgsPrefix,
      env: this.env,
      startupTimeoutMs: this.startupTimeoutMs,
      config
    });
  }

  async acquireWorker(config, requestedSessionId, requestedSessionFile) {
    if (!requestedSessionId && !requestedSessionFile) {
      const worker = this.spawnWorker(config);
      await worker.start();
      return { worker, reusedWarm: false, coldResumed: false };
    }

    const desiredProfileKey = computeLaunchProfileKey({ ...config, sessionPath: null });
    let resumePath = requestedSessionFile ? path.resolve(requestedSessionFile) : null;

    const warmLookupId =
      requestedSessionId ?? (resumePath ? this.findWarmSessionIdByFile(canonicalFileKey(resumePath)) : null);

    if (warmLookupId) {
      const warm = this.detachWarmWorker(warmLookupId);
      if (warm) {
        if (warm.worker.isAlive) {
          const warmProfileWithoutSession = computeLaunchProfileKey({
            ...warm.worker.config,
            sessionPath: null
          });
          if (warmProfileWithoutSession === desiredProfileKey) {
            try {
              await warm.worker.applyRuntimeOverrides({
                model: config.model,
                thinking: config.thinking
              });
            } catch (err) {
              if (err?.recoverable && warm.worker.isAlive && !warm.worker.isBusy) {
                this.parkWarmWorker(warm.worker);
              } else {
                await warm.worker.close().catch(() => {});
              }
              throw err;
            }
            return { worker: warm.worker, reusedWarm: true, coldResumed: false };
          }
          // Launch profile changed (e.g. mode/tools/systemPrompt): close warm worker and cold-resume its sessionFile.
          resumePath = resumePath ?? warm.worker.sessionFile;
          await warm.worker.close().catch(() => {});
        } else {
          resumePath = resumePath ?? warm.sessionFile;
        }
      }
    }

    if (requestedSessionId && !resumePath) {
      resumePath = this.resolvePersistedSessionFile(requestedSessionId);
    }

    if (!resumePath || !fs.existsSync(resumePath)) {
      throw new Error(
        `Cannot resume session '${requestedSessionId || requestedSessionFile}': session file not found on disk.`
      );
    }

    const worker = this.spawnWorker({
      ...config,
      ephemeral: false,
      sessionPath: resumePath
    });
    await worker.start();
    return { worker, reusedWarm: false, coldResumed: true };
  }

  async runTask(args = {}, runtimeOptions = {}) {
    const prompt = trimToNull(args.prompt);
    if (!prompt) {
      throw new Error("`prompt` must be a non-empty string.");
    }

    const rawCwd = trimToNull(args.cwd);
    if (!rawCwd || !path.isAbsolute(rawCwd)) {
      throw new Error("`cwd` must be an absolute directory path.");
    }
    const cwd = path.resolve(rawCwd);
    assertExistingDirectory(cwd);

    let timeoutMs;
    if (typeof runtimeOptions.timeoutMs === "number" && runtimeOptions.timeoutMs > 0) {
      timeoutMs = runtimeOptions.timeoutMs;
    } else {
      const timeoutSecondsRaw =
        args.timeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(args.timeoutSeconds);
      if (!Number.isFinite(timeoutSecondsRaw) || timeoutSecondsRaw < 5 || timeoutSecondsRaw > MAX_TIMEOUT_SECONDS) {
        throw new Error(`\`timeoutSeconds\` must be between 5 and ${MAX_TIMEOUT_SECONDS}.`);
      }
      timeoutMs = Math.round(timeoutSecondsRaw * 1000);
    }

    const config = normalizeWorkerConfig({
      cwd,
      mode: args.mode ?? "read-only",
      tools: args.tools,
      allowMcp: args.allowMcp === true,
      allowExtensions: args.allowExtensions === true,
      approveProject: args.approveProject === true,
      ephemeral: args.ephemeral === true,
      model: args.model,
      thinking: args.thinking,
      systemPromptAppend: args.systemPromptAppend,
      sessionDir: this.sessionDir,
      agentDir: this.agentDir
    });

    const requestedSessionId = trimToNull(args.sessionId);
    const requestedSessionFile = trimToNull(args.sessionFile);
    const conversationId = trimToNull(args.conversationId);

    const preWarnings = [];
    if (config.mode === "workspace-write") {
      const concurrentWriters = this.findConcurrentWriters(cwd);
      if (concurrentWriters.length > 0) {
        preWarnings.push(
          `Concurrent workspace-write warning: job(s) ${concurrentWriters.join(", ")} are already writing to ${cwd}.`
        );
      }
    }

    const heldSessionLocks = new Set();
    const heldFileLocks = new Set();

    const lockSession = (sessionId) => {
      if (!sessionId || heldSessionLocks.has(sessionId)) {
        return;
      }
      const active = this.findActiveJobBySession(sessionId);
      if (active) {
        throw new Error(
          `Session '${sessionId}' is currently running in job '${active.record.jobId}'. Use pi_steer or pi_abort instead.`
        );
      }
      if (this.busySessions.has(sessionId)) {
        throw new Error(`Session '${sessionId}' is currently busy.`);
      }
      this.busySessions.add(sessionId);
      heldSessionLocks.add(sessionId);
    };

    const lockSessionFile = (filePath) => {
      const fileKey = canonicalFileKey(filePath);
      if (!fileKey || heldFileLocks.has(fileKey)) {
        return;
      }
      const active = this.findActiveJobBySessionFile(fileKey);
      if (active) {
        throw new Error(
          `Session file '${filePath}' is currently running in job '${active.record.jobId}'. Use pi_steer or pi_abort instead.`
        );
      }
      if (this.busySessionFiles.has(fileKey)) {
        throw new Error(`Session file '${filePath}' is currently busy.`);
      }
      this.busySessionFiles.add(fileKey);
      heldFileLocks.add(fileKey);
    };

    const jobId = generateJobId();
    const createdAt = new Date().toISOString();
    let worker = null;

    try {
      if (requestedSessionId) {
        lockSession(requestedSessionId);
        const knownFile =
          this.warmWorkers.get(requestedSessionId)?.sessionFile ??
          this.resolvePersistedSessionFile(requestedSessionId);
        if (knownFile) {
          lockSessionFile(knownFile);
        }
      }
      if (requestedSessionFile) {
        lockSessionFile(requestedSessionFile);
        const warmSessionId = this.findWarmSessionIdByFile(canonicalFileKey(requestedSessionFile));
        if (warmSessionId) {
          lockSession(warmSessionId);
        }
      }

      const { worker: acquiredWorker, reusedWarm, coldResumed } = await this.acquireWorker(
        config,
        requestedSessionId,
        requestedSessionFile
      );
      worker = acquiredWorker;

      // Secondary lock verification after worker reports authoritative sessionId and sessionFile.
      if (worker.sessionId) {
        lockSession(worker.sessionId);
      }
      if (worker.sessionFile) {
        lockSessionFile(worker.sessionFile);
      }

      const record = {
        jobId,
        conversationId,
        sessionId: worker.sessionId,
        sessionFile: worker.sessionFile,
        cwd,
        mode: config.mode,
        allowMcp: config.allowMcp,
        allowExtensions: config.allowExtensions,
        approveProject: config.approveProject,
        model: worker.state?.model ? `${worker.state.model.provider}/${worker.state.model.id}` : config.model,
        thinkingLevel: worker.state?.thinkingLevel ?? config.thinking,
        reusedWarm,
        coldResumed,
        status: "running",
        ownerPid: process.pid,
        promptPreview: prompt.length > 200 ? `${prompt.slice(0, 197)}...` : prompt,
        createdAt,
        updatedAt: createdAt,
        finishedAt: null,
        durationMs: null,
        output: "",
        error: null,
        stats: null,
        toolSummary: {},
        touchedFiles: [],
        recentEvents: [],
        warnings: [...preWarnings]
      };

      this.activeJobs.set(jobId, { record, worker });
      this.stateStore.upsertJob(record);

      let lastPersistMs = Date.now();
      const result = await worker.runPrompt(prompt, {
        timeoutMs,
        signal: runtimeOptions.signal,
        onUpdate: () => {
          const nowMs = Date.now();
          if (nowMs - lastPersistMs < PROGRESS_PERSIST_INTERVAL_MS) {
            return;
          }
          lastPersistMs = nowMs;
          const snapshot = worker.getActiveTurnSnapshot();
          if (!snapshot) {
            return;
          }
          record.recentEvents = snapshot.recentEvents;
          record.toolSummary = snapshot.toolSummary;
          record.touchedFiles = snapshot.touchedFiles;
          record.warnings = [...preWarnings, ...snapshot.warnings];
          record.updatedAt = new Date().toISOString();
          this.stateStore.upsertJob(record);
        }
      });

      const finishedAt = new Date().toISOString();
      const combinedWarnings = [...preWarnings, ...(result.warnings ?? [])];

      Object.assign(record, {
        sessionId: result.sessionId ?? record.sessionId,
        sessionFile: result.sessionFile ?? record.sessionFile,
        model: result.model ?? record.model,
        thinkingLevel: result.thinkingLevel ?? record.thinkingLevel,
        status: result.status,
        aborted: result.aborted,
        output: result.output,
        error: result.error,
        stats: result.stats,
        toolSummary: result.toolSummary,
        touchedFiles: result.touchedFiles,
        recentEvents: result.recentEvents,
        warnings: combinedWarnings,
        durationMs: result.durationMs,
        finishedAt,
        updatedAt: finishedAt
      });

      this.activeJobs.delete(jobId);
      this.stateStore.upsertJob(record);

      // Only keep healthy completed non-ephemeral workers warm; reclaim aborted/failed workers immediately.
      if (result.status === "completed" && worker.isAlive && !config.ephemeral) {
        this.parkWarmWorker(worker);
      } else {
        await worker.close().catch(() => {});
      }

      return {
        jobId: record.jobId,
        sessionId: record.sessionId,
        sessionFile: record.sessionFile,
        cwd: record.cwd,
        mode: record.mode,
        status: record.status,
        aborted: Boolean(result.aborted),
        reusedWarm,
        coldResumed,
        model: record.model,
        thinkingLevel: record.thinkingLevel,
        durationMs: record.durationMs,
        output: record.output,
        error: record.error,
        stats: record.stats,
        toolSummary: record.toolSummary,
        touchedFiles: record.touchedFiles,
        warnings: record.warnings,
        resumeCommand: record.sessionFile ? `pi --session ${JSON.stringify(record.sessionFile)}` : null
      };
    } catch (err) {
      this.activeJobs.delete(jobId);
      if (worker) {
        await worker.close().catch(() => {});
      }
      throw err;
    } finally {
      for (const sessionId of heldSessionLocks) {
        this.busySessions.delete(sessionId);
      }
      for (const fileKey of heldFileLocks) {
        this.busySessionFiles.delete(fileKey);
      }
    }
  }

  getStatus(args = {}) {
    this.stateStore.reconcileStaleJobs(this.activeJobs, process.pid);

    const jobId = trimToNull(args.jobId);
    if (jobId) {
      const live = this.activeJobs.get(jobId);
      if (live) {
        const snap = live.worker.getActiveTurnSnapshot();
        return {
          ...live.record,
          recentEvents: snap?.recentEvents ?? live.record.recentEvents,
          toolSummary: snap?.toolSummary ?? live.record.toolSummary,
          touchedFiles: snap?.touchedFiles ?? live.record.touchedFiles,
          elapsedMs: Date.now() - Date.parse(live.record.createdAt),
          live: true,
          warmWorkerCached: false
        };
      }
      const stored = this.stateStore.getJob(jobId);
      if (!stored) {
        throw new Error(`Job not found: ${jobId}`);
      }
      return {
        ...stored,
        live: false,
        warmWorkerCached: Boolean(stored.sessionId && this.warmWorkers.has(stored.sessionId))
      };
    }

    const conversationId = trimToNull(args.conversationId);
    const rawCwd = trimToNull(args.cwd);
    const cwd = rawCwd ? path.resolve(rawCwd) : null;
    const includeCompleted = args.includeCompleted !== false;

    const storedJobs = this.stateStore.listJobs({ conversationId, cwd, includeCompleted });
    const jobs = storedJobs.map((job) => {
      const live = this.activeJobs.get(job.jobId);
      if (live) {
        const snap = live.worker.getActiveTurnSnapshot();
        return {
          jobId: live.record.jobId,
          sessionId: live.record.sessionId,
          cwd: live.record.cwd,
          mode: live.record.mode,
          model: live.record.model,
          thinkingLevel: live.record.thinkingLevel,
          status: live.record.status,
          promptPreview: live.record.promptPreview,
          createdAt: live.record.createdAt,
          updatedAt: live.record.updatedAt,
          elapsedMs: Date.now() - Date.parse(live.record.createdAt),
          recentEvents: (snap?.recentEvents ?? live.record.recentEvents).slice(-5),
          toolSummary: snap?.toolSummary ?? live.record.toolSummary,
          live: true
        };
      }
      return {
        jobId: job.jobId,
        sessionId: job.sessionId,
        cwd: job.cwd,
        mode: job.mode,
        model: job.model,
        thinkingLevel: job.thinkingLevel,
        status: job.status,
        promptPreview: job.promptPreview,
        createdAt: job.createdAt,
        finishedAt: job.finishedAt,
        durationMs: job.durationMs,
        error: job.error,
        warmWorkerCached: Boolean(job.sessionId && this.warmWorkers.has(job.sessionId)),
        live: false
      };
    });

    return {
      conversationId,
      cwd,
      activeCount: this.activeJobs.size,
      warmWorkerCount: this.warmWorkers.size,
      totalMatched: jobs.length,
      jobs
    };
  }

  async steerJob(args = {}) {
    const jobId = trimToNull(args.jobId);
    const message = trimToNull(args.message);
    const behavior = args.behavior === "follow_up" ? "follow_up" : "steer";

    if (!jobId) {
      throw new Error("`jobId` is required.");
    }
    if (!message) {
      throw new Error("`message` must be a non-empty string.");
    }

    const active = this.activeJobs.get(jobId);
    if (!active) {
      const stored = this.stateStore.getJob(jobId);
      if (stored) {
        const hint = stored.sessionId
          ? ` Call pi_run with sessionId="${stored.sessionId}" to continue this session.`
          : "";
        throw new Error(`Job '${jobId}' is no longer running (status: ${stored.status}).${hint}`);
      }
      throw new Error(`Job not found: ${jobId}`);
    }

    const res = await active.worker.steer(message, behavior);
    return {
      jobId,
      sessionId: active.record.sessionId,
      behavior,
      disposition: res?.disposition ?? "queued",
      status: active.record.status
    };
  }

  async abortJob(args = {}) {
    const jobId = trimToNull(args.jobId);
    if (!jobId) {
      throw new Error("`jobId` is required.");
    }

    const active = this.activeJobs.get(jobId);
    if (!active) {
      const stored = this.stateStore.getJob(jobId);
      if (!stored) {
        throw new Error(`Job not found: ${jobId}`);
      }
      return {
        jobId,
        sessionId: stored.sessionId,
        aborted: stored.status === "aborted",
        alreadyFinished: true,
        status: stored.status
      };
    }

    const outcome = await active.worker.abortAndWait(this.abortGraceMs);
    return {
      jobId,
      sessionId: active.record.sessionId,
      aborted: true,
      alreadyFinished: false,
      forcedClose: outcome.forcedClose,
      status: "aborted"
    };
  }

  async setup() {
    const info = await inspectPiSetup({
      piBin: this.piBin,
      piBinArgsPrefix: this.piBinArgsPrefix,
      agentDir: this.agentDir,
      env: this.env
    });
    return {
      ...info,
      bridge: {
        activeJobs: this.activeJobs.size,
        warmWorkers: this.warmWorkers.size,
        maxWarmWorkers: this.maxWarmWorkers,
        idleTtlSeconds: Math.round(this.idleTtlMs / 1000),
        stateDir: this.stateStore.stateDir
      }
    };
  }

  async close() {
    const closingTasks = [];
    for (const [, active] of this.activeJobs) {
      closingTasks.push(
        active.worker
          .abortAndWait(1_500)
          .then(() => active.worker.close({ forceAfterMs: 1_500 }))
          .catch(() => {})
      );
    }
    this.activeJobs.clear();

    for (const sessionId of [...this.warmWorkers.keys()]) {
      const entry = this.detachWarmWorker(sessionId);
      if (entry) {
        closingTasks.push(entry.worker.close({ forceAfterMs: 1_500 }).catch(() => {}));
      }
    }
    await Promise.allSettled(closingTasks);
  }
}
