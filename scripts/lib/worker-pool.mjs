import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { inspectPiSetup, resolvePiBin } from "./pi-env.mjs";
import {
  PiRpcWorker,
  computeLaunchProfileKey,
  isTransientNetworkError,
  normalizeWorkerConfig
} from "./pi-rpc-worker.mjs";
import { trimToNull } from "./process.mjs";
import { PiStateStore } from "./state-store.mjs";

// One idle `pi --mode rpc` worker consumes ~103 MB RSS on macOS; cap warm pool to bound idle RAM.
const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_ABORTED_IDLE_TTL_MS = 90 * 1000;
const DEFAULT_MAX_WARM_WORKERS = 2;
const DEFAULT_MCP_TIMEOUT_SECONDS = 1800;
const MCP_HEADROOM_SECONDS = 120;
const DEFAULT_TIMEOUT_SECONDS = 600;
const DEFAULT_ORPHAN_GRACE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_LIFETIME_MS = 45 * 60 * 1000;
const DEFAULT_TRANSIENT_RETRY_COOLDOWN_MS = 15 * 1000;
const DEFAULT_TRANSIENT_RETRIES = 1;
const DEFAULT_STATUS_LIMIT = 10;
const MAX_STATUS_LIMIT = 50;
const MAX_RECENT_COMPLETED_CACHE = 10;
const PROGRESS_PERSIST_INTERVAL_MS = 2_000;
const MAX_LAST_EVENTS = 8;

const VALID_ON_TIMEOUT = new Set(["detach", "abort"]);
const TRANSIENT_RESUME_PROMPT =
  "The previous upstream model request failed with a transient network error. Continue directly from your exact current workspace and session state without repeating already completed work.";

function generateJobId() {
  return `pi-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function readPositiveEnvInt(name, fallback) {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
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

function sleepAbortable(ms, signal) {
  if (ms <= 0) {
    return Promise.resolve(!signal?.aborted);
  }
  if (signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function mergeToolSummaries(base, delta) {
  const merged = {};
  for (const src of [base, delta]) {
    if (!src || typeof src !== "object") {
      continue;
    }
    for (const [tool, counts] of Object.entries(src)) {
      const existing = merged[tool] ?? { calls: 0, errors: 0 };
      merged[tool] = {
        calls: existing.calls + (counts?.calls ?? 0),
        errors: existing.errors + (counts?.errors ?? 0)
      };
    }
  }
  return merged;
}

function formatFinalPayload(record, extra = {}) {
  const status = record.status;
  const payload = {
    status,
    detached: false,
    aborted: Boolean(record.aborted || status === "aborted"),
    error: record.error ?? null,
    jobId: record.jobId,
    sessionId: record.sessionId ?? null,
    sessionFile: record.sessionFile ?? null,
    cwd: record.cwd,
    mode: record.mode,
    model: record.model ?? null,
    thinkingLevel: record.thinkingLevel ?? null,
    reusedWarm: Boolean(extra.reusedWarm ?? record.reusedWarm),
    coldResumed: Boolean(extra.coldResumed ?? record.coldResumed),
    durationMs: record.durationMs ?? null,
    warnings: Array.isArray(record.warnings) ? record.warnings : []
  };

  if (status !== "completed") {
    payload.lastEvents = (record.recentEvents ?? []).slice(-MAX_LAST_EVENTS);
  }

  payload.toolSummary = record.toolSummary ?? {};
  payload.touchedFiles = record.touchedFiles ?? [];
  payload.stats = record.stats ?? null;
  payload.resumeCommand = record.sessionFile ? `pi --session ${JSON.stringify(record.sessionFile)}` : null;
  payload.output = record.output ?? "";

  return payload;
}

export class PiJobManager {
  constructor(options = {}) {
    const resolvedBin = resolvePiBin(options.piBin);
    this.piBin = resolvedBin.command;
    this.piBinArgsPrefix = Array.isArray(options.piBinArgsPrefix) ? [...options.piBinArgsPrefix] : [];
    this.env = options.env ?? process.env;
    this.agentDir = options.agentDir ?? null;
    this.sessionDir = options.sessionDir ?? null;
    this.idleTtlMs =
      options.idleTtlMs ?? readPositiveEnvInt("PI_BRIDGE_IDLE_TTL_SECONDS", DEFAULT_IDLE_TTL_MS / 1000) * 1000;
    this.abortedIdleTtlMs = options.abortedIdleTtlMs ?? DEFAULT_ABORTED_IDLE_TTL_MS;
    this.maxWarmWorkers =
      options.maxWarmWorkers ?? readPositiveEnvInt("PI_BRIDGE_MAX_WARM_WORKERS", DEFAULT_MAX_WARM_WORKERS);
    this.mcpTimeoutSeconds =
      options.mcpTimeoutSeconds ??
      readPositiveEnvInt("PI_BRIDGE_MCP_TIMEOUT_SECONDS", DEFAULT_MCP_TIMEOUT_SECONDS);
    this.maxTimeoutSeconds = Math.max(60, this.mcpTimeoutSeconds - MCP_HEADROOM_SECONDS);
    this.orphanGraceMs = options.orphanGraceMs ?? DEFAULT_ORPHAN_GRACE_MS;
    this.maxLifetimeMs = options.maxLifetimeMs ?? DEFAULT_MAX_LIFETIME_MS;
    this.transientRetryCooldownMs = options.transientRetryCooldownMs ?? DEFAULT_TRANSIENT_RETRY_COOLDOWN_MS;
    this.defaultSoftDeadlineLeadMs = options.softDeadlineLeadMs;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
    this.abortGraceMs = options.abortGraceMs ?? 5_000;
    this.stateStore = new PiStateStore({ stateDir: options.stateDir });

    this.activeJobs = new Map(); // jobId -> jobEntry
    this.busySessions = new Set(); // sessionId currently acquiring or running
    this.busySessionFiles = new Set(); // canonical sessionFile currently acquiring or running
    this.warmWorkers = new Map(); // sessionId -> { worker, sessionFile, timer }
    this.recentCompleted = new Map(); // jobId -> full untruncated payload (LRU)
  }

  rememberCompleted(jobId, payload) {
    this.recentCompleted.delete(jobId);
    this.recentCompleted.set(jobId, payload);
    while (this.recentCompleted.size > MAX_RECENT_COMPLETED_CACHE) {
      const oldest = this.recentCompleted.keys().next().value;
      this.recentCompleted.delete(oldest);
    }
  }

  parseTimeoutMs(rawTimeoutSeconds, runtimeTimeoutMs) {
    if (typeof runtimeTimeoutMs === "number" && runtimeTimeoutMs > 0) {
      return runtimeTimeoutMs;
    }
    const seconds = rawTimeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(rawTimeoutSeconds);
    if (!Number.isFinite(seconds) || seconds < 5 || seconds > this.maxTimeoutSeconds) {
      throw new Error(
        `\`timeoutSeconds\` must be between 5 and ${this.maxTimeoutSeconds} (kept ${MCP_HEADROOM_SECONDS}s below the ${this.mcpTimeoutSeconds}s MCP transport ceiling; use default onTimeout="detach" + pi_wait for longer runs).`
      );
    }
    return Math.round(seconds * 1000);
  }

  parseOnTimeout(raw, fallback = "detach") {
    const mode = raw ?? fallback;
    if (!VALID_ON_TIMEOUT.has(mode)) {
      throw new Error(`Invalid \`onTimeout\` '${mode}'. Expected 'detach' or 'abort'.`);
    }
    return mode;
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

  parkWarmWorker(worker, { ttlMs = this.idleTtlMs } = {}) {
    const sessionId = worker.sessionId;
    if (!sessionId || !worker.isAlive || worker.config.ephemeral || this.maxWarmWorkers <= 0 || ttlMs <= 0) {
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
    }, ttlMs);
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

  clearJobTimers(jobEntry) {
    if (jobEntry.orphanTimer) {
      clearTimeout(jobEntry.orphanTimer);
      jobEntry.orphanTimer = null;
    }
    if (jobEntry.maxLifetimeTimer) {
      clearTimeout(jobEntry.maxLifetimeTimer);
      jobEntry.maxLifetimeTimer = null;
    }
  }

  armOrphanTimer(jobEntry) {
    if (jobEntry.orphanTimer) {
      clearTimeout(jobEntry.orphanTimer);
      jobEntry.orphanTimer = null;
    }
    if (
      !this.activeJobs.has(jobEntry.record.jobId) ||
      jobEntry.waiterCount > 0 ||
      jobEntry.abortRequested ||
      this.orphanGraceMs <= 0
    ) {
      return;
    }
    const graceSec = Math.max(1, Math.round(this.orphanGraceMs / 1000));
    jobEntry.orphanTimer = setTimeout(() => {
      jobEntry.orphanTimer = null;
      if (this.activeJobs.has(jobEntry.record.jobId) && jobEntry.waiterCount === 0) {
        void this.abortJobEntry(jobEntry, {
          reason: "orphan_timeout",
          message: `Detached worker was not awaited for ${graceSec}s and was auto-aborted.`,
          warning: `Detached worker exceeded orphan grace (${graceSec}s) with no pi_wait/pi_steer; sending abort.`
        });
      }
    }, this.orphanGraceMs);
    jobEntry.orphanTimer.unref?.();
  }

  async abortJobEntry(jobEntry, { reason = "explicit", message = null, warning = null, graceMs = this.abortGraceMs } = {}) {
    if (!jobEntry.abortRequested) {
      jobEntry.abortRequested = true;
      jobEntry.abortReason = reason;
      jobEntry.abortMessage = message;
      if (warning) {
        jobEntry.extraWarnings.push(warning);
      }
      jobEntry.abortController.abort();
    }
    if (jobEntry.worker.isBusy) {
      return jobEntry.worker.abortAndWait(graceMs, jobEntry.worker.activeTurn, {
        reason,
        message,
        warning
      });
    }
    return { settled: true, forcedClose: false };
  }

  buildDetachedCheckpoint(jobEntry, waitedMs) {
    const snap = jobEntry.worker.getActiveTurnSnapshot();
    const record = jobEntry.record;
    const recentEvents = snap?.recentEvents ?? record.recentEvents ?? [];
    const warnings = [...new Set([...jobEntry.preWarnings, ...jobEntry.extraWarnings, ...(snap?.warnings ?? [])])];
    const toolSummary = mergeToolSummaries(jobEntry.accumulatedToolSummary, snap?.toolSummary);
    const touchedFiles = [...new Set([...jobEntry.accumulatedTouchedFiles, ...(snap?.touchedFiles ?? [])])];

    return {
      status: "running",
      detached: true,
      aborted: false,
      error: null,
      jobId: record.jobId,
      sessionId: record.sessionId,
      sessionFile: record.sessionFile,
      cwd: record.cwd,
      mode: record.mode,
      model: record.model,
      thinkingLevel: record.thinkingLevel,
      reusedWarm: record.reusedWarm,
      coldResumed: record.coldResumed,
      elapsedMs: Date.now() - jobEntry.startedAtMs,
      waitedMs,
      warnings,
      lastEvents: recentEvents.slice(-MAX_LAST_EVENTS),
      toolSummary,
      touchedFiles,
      orphanAutoAbortSeconds: Math.round(this.orphanGraceMs / 1000),
      nextAction:
        "Worker is still actively running. Call pi_wait(jobId) to keep waiting without interruption, pi_steer(jobId, ...) to guide it, or pi_abort(jobId) to stop it."
    };
  }

  async driveJobToCompletion(jobEntry, initialPrompt, { transientRetries }) {
    const { worker, record, config, preWarnings, heldSessionLocks, heldFileLocks } = jobEntry;

    if (this.maxLifetimeMs > 0) {
      const maxSec = Math.max(1, Math.round(this.maxLifetimeMs / 1000));
      jobEntry.maxLifetimeTimer = setTimeout(() => {
        jobEntry.maxLifetimeTimer = null;
        if (this.activeJobs.has(record.jobId)) {
          void this.abortJobEntry(jobEntry, {
            reason: "max_lifetime",
            message: `Worker exceeded maximum lifetime (${maxSec}s) and was aborted.`,
            warning: `Worker reached max lifetime (${maxSec}s); sending abort.`
          });
        }
      }, this.maxLifetimeMs);
      jobEntry.maxLifetimeTimer.unref?.();
    }

    let lastPersistMs = Date.now();
    let currentPrompt = initialPrompt;
    let retriesRemaining = transientRetries;
    let lastResult = null;
    let allRecentEvents = [];

    const persistProgress = () => {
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
      record.toolSummary = mergeToolSummaries(jobEntry.accumulatedToolSummary, snapshot.toolSummary);
      record.touchedFiles = [...new Set([...jobEntry.accumulatedTouchedFiles, ...snapshot.touchedFiles])];
      record.warnings = [...new Set([...preWarnings, ...jobEntry.extraWarnings, ...snapshot.warnings])];
      record.updatedAt = new Date().toISOString();
      this.stateStore.upsertJob(record);
    };

    try {
      while (true) {
        const result = await worker.runPrompt(currentPrompt, {
          timeoutMs: 0,
          onUpdate: persistProgress
        });

        jobEntry.accumulatedToolSummary = mergeToolSummaries(
          jobEntry.accumulatedToolSummary,
          result.toolSummary
        );
        for (const f of result.touchedFiles ?? []) {
          jobEntry.accumulatedTouchedFiles.add(f);
        }
        for (const w of result.warnings ?? []) {
          if (!jobEntry.extraWarnings.includes(w)) {
            jobEntry.extraWarnings.push(w);
          }
        }
        allRecentEvents = [...allRecentEvents, ...(result.recentEvents ?? [])].slice(-30);
        lastResult = result;

        // Cooldown retry once on transient upstream network errors if worker is healthy and lifetime allows.
        const elapsedMs = Date.now() - jobEntry.startedAtMs;
        const remainingLifetimeMs = this.maxLifetimeMs > 0 ? this.maxLifetimeMs - elapsedMs : Infinity;
        const shouldRetryTransient =
          result.status === "failed" &&
          !jobEntry.abortRequested &&
          worker.isAlive &&
          retriesRemaining > 0 &&
          isTransientNetworkError(result.error) &&
          remainingLifetimeMs > this.transientRetryCooldownMs + 15_000;

        if (!shouldRetryTransient) {
          break;
        }

        retriesRemaining -= 1;
        const cooldownSec = Math.max(1, Math.round(this.transientRetryCooldownMs / 1000));
        const retryWarning = `Transient upstream error (${result.error}); cooling down ${cooldownSec}s before retrying in the same Pi session.`;
        jobEntry.extraWarnings.push(retryWarning);
        allRecentEvents = [
          ...allRecentEvents,
          { at: new Date().toISOString(), type: "transient_retry", summary: retryWarning }
        ].slice(-30);
        record.warnings = [...preWarnings, ...jobEntry.extraWarnings];
        record.recentEvents = allRecentEvents;
        record.updatedAt = new Date().toISOString();
        this.stateStore.upsertJob(record);

        const slept = await sleepAbortable(this.transientRetryCooldownMs, jobEntry.abortController.signal);
        if (!slept || jobEntry.abortRequested || !worker.isAlive) {
          lastResult = {
            ...result,
            status: "aborted",
            aborted: true,
            error: jobEntry.abortMessage || "Aborted during transient-error retry cooldown."
          };
          break;
        }
        currentPrompt = TRANSIENT_RESUME_PROMPT;
      }

      const finishedAt = new Date().toISOString();
      const finalStatus =
        jobEntry.abortRequested && lastResult?.status !== "completed"
          ? "aborted"
          : lastResult?.status ?? "failed";
      const finalError =
        finalStatus === "aborted"
          ? lastResult?.error || jobEntry.abortMessage || "Turn was aborted."
          : lastResult?.error ?? null;

      Object.assign(record, {
        sessionId: lastResult?.sessionId ?? record.sessionId,
        sessionFile: lastResult?.sessionFile ?? record.sessionFile,
        model: lastResult?.model ?? record.model,
        thinkingLevel: lastResult?.thinkingLevel ?? record.thinkingLevel,
        status: finalStatus,
        aborted: finalStatus === "aborted",
        output: lastResult?.output ?? "",
        error: finalError,
        stats: lastResult?.stats ?? null,
        toolSummary: jobEntry.accumulatedToolSummary,
        touchedFiles: [...jobEntry.accumulatedTouchedFiles],
        recentEvents: allRecentEvents,
        warnings: [...preWarnings, ...jobEntry.extraWarnings],
        durationMs: Date.now() - jobEntry.startedAtMs,
        finishedAt,
        updatedAt: finishedAt
      });

      const finalPayload = formatFinalPayload(record, {
        reusedWarm: record.reusedWarm,
        coldResumed: record.coldResumed
      });

      this.clearJobTimers(jobEntry);
      this.activeJobs.delete(record.jobId);
      this.stateStore.upsertJob(record);
      this.rememberCompleted(record.jobId, finalPayload);

      // Retain healthy workers for warm follow-up:
      // - completed: full idleTtlMs (default 5m)
      // - gracefully aborted or transient network failure (worker still alive): short abortedIdleTtlMs (default 90s)
      if (worker.isAlive && !config.ephemeral) {
        if (finalStatus === "completed") {
          this.parkWarmWorker(worker, { ttlMs: this.idleTtlMs });
        } else if (finalStatus === "aborted" || isTransientNetworkError(finalError)) {
          this.parkWarmWorker(worker, { ttlMs: this.abortedIdleTtlMs });
        } else {
          await worker.close().catch(() => {});
        }
      } else {
        await worker.close().catch(() => {});
      }

      return finalPayload;
    } catch (err) {
      const finishedAt = new Date().toISOString();
      Object.assign(record, {
        status: "failed",
        aborted: false,
        error: err instanceof Error ? err.message : String(err),
        toolSummary: jobEntry.accumulatedToolSummary,
        touchedFiles: [...jobEntry.accumulatedTouchedFiles],
        recentEvents: allRecentEvents,
        warnings: [...preWarnings, ...jobEntry.extraWarnings],
        durationMs: Date.now() - jobEntry.startedAtMs,
        finishedAt,
        updatedAt: finishedAt
      });
      const finalPayload = formatFinalPayload(record);
      this.clearJobTimers(jobEntry);
      this.activeJobs.delete(record.jobId);
      this.stateStore.upsertJob(record);
      this.rememberCompleted(record.jobId, finalPayload);
      await worker.close().catch(() => {});
      return finalPayload;
    } finally {
      for (const sessionId of heldSessionLocks) {
        this.busySessions.delete(sessionId);
      }
      for (const fileKey of heldFileLocks) {
        this.busySessionFiles.delete(fileKey);
      }
    }
  }

  async waitForJobSlice(
    jobEntry,
    { timeoutMs, onTimeout, signal, abortWorkerOnSignal, softDeadlineLeadMs }
  ) {
    const waitStartMs = Date.now();
    jobEntry.waiterCount += 1;
    if (jobEntry.orphanTimer) {
      clearTimeout(jobEntry.orphanTimer);
      jobEntry.orphanTimer = null;
    }

    let sliceTimer = null;
    let softTimer = null;
    let sliceResolved = false;

    let resolveInterrupt;
    const interruptPromise = new Promise((resolve) => {
      resolveInterrupt = resolve;
    });

    const onSignalAbort = () => {
      if (sliceResolved) {
        return;
      }
      if (abortWorkerOnSignal) {
        void this.abortJobEntry(jobEntry, {
          reason: "signal",
          message: "Aborted due to caller/MCP request cancellation.",
          warning: "Received caller/MCP cancellation signal; sending abort."
        });
      } else {
        sliceResolved = true;
        resolveInterrupt({ kind: "detach" });
      }
    };

    if (signal) {
      if (signal.aborted) {
        onSignalAbort();
      } else {
        signal.addEventListener("abort", onSignalAbort, { once: true });
      }
    }

    if (!sliceResolved && timeoutMs > 0) {
      if (onTimeout === "abort") {
        const effectiveSoftLeadMs =
          typeof softDeadlineLeadMs === "number"
            ? softDeadlineLeadMs
            : typeof this.defaultSoftDeadlineLeadMs === "number"
              ? this.defaultSoftDeadlineLeadMs
              : timeoutMs >= 60_000
                ? Math.min(75_000, Math.max(20_000, Math.round(timeoutMs * 0.12)))
                : 0;

        if (effectiveSoftLeadMs > 0 && effectiveSoftLeadMs < timeoutMs) {
          softTimer = setTimeout(() => {
            if (!sliceResolved && this.activeJobs.has(jobEntry.record.jobId) && jobEntry.worker.isBusy) {
              const remainSec = Math.max(1, Math.round(effectiveSoftLeadMs / 1000));
              const softWarning = `Soft deadline notice sent (~${remainSec}s remaining); asked worker to summarize and wrap up.`;
              jobEntry.extraWarnings.push(softWarning);
              void jobEntry.worker
                .steer(
                  `[pi-bridge time budget] About ${remainSec}s remaining before hard timeout. Stop starting new explorations or edits; immediately summarize completed work, touched files, verification results, and remaining items so the caller can resume cleanly if needed.`,
                  "steer"
                )
                .catch(() => {});
            }
          }, timeoutMs - effectiveSoftLeadMs);
          softTimer.unref?.();
        }

        sliceTimer = setTimeout(() => {
          if (!sliceResolved && this.activeJobs.has(jobEntry.record.jobId)) {
            const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
            void this.abortJobEntry(jobEntry, {
              reason: "timeout",
              message: `Turn timed out after ${timeoutSec}s and was aborted.`,
              warning: `Turn exceeded timeout (${timeoutSec}s); sending abort.`
            });
          }
        }, timeoutMs);
        sliceTimer.unref?.();
      } else {
        sliceTimer = setTimeout(() => {
          if (!sliceResolved) {
            sliceResolved = true;
            resolveInterrupt({ kind: "detach" });
          }
        }, timeoutMs);
        sliceTimer.unref?.();
      }
    }

    try {
      const winner = await Promise.race([
        jobEntry.donePromise.then((payload) => ({ kind: "done", payload })),
        interruptPromise
      ]);

      sliceResolved = true;
      if (winner.kind === "done") {
        return winner.payload;
      }
      return this.buildDetachedCheckpoint(jobEntry, Date.now() - waitStartMs);
    } finally {
      sliceResolved = true;
      if (softTimer) {
        clearTimeout(softTimer);
      }
      if (sliceTimer) {
        clearTimeout(sliceTimer);
      }
      if (signal) {
        signal.removeEventListener("abort", onSignalAbort);
      }
      jobEntry.waiterCount = Math.max(0, jobEntry.waiterCount - 1);
      if (jobEntry.waiterCount === 0 && this.activeJobs.has(jobEntry.record.jobId)) {
        this.armOrphanTimer(jobEntry);
      }
    }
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

    const timeoutMs = this.parseTimeoutMs(args.timeoutSeconds, runtimeOptions.timeoutMs);
    const onTimeout = this.parseOnTimeout(args.onTimeout, "detach");

    const transientRetriesRaw =
      args.transientRetries === undefined ? DEFAULT_TRANSIENT_RETRIES : Number(args.transientRetries);
    if (!Number.isInteger(transientRetriesRaw) || transientRetriesRaw < 0 || transientRetriesRaw > 3) {
      throw new Error("`transientRetries` must be an integer between 0 and 3.");
    }

    if (runtimeOptions.signal?.aborted) {
      throw new Error("Request was cancelled before starting Pi worker.");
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
          `Session '${sessionId}' is currently running in job '${active.record.jobId}'. Use pi_wait, pi_steer, or pi_abort instead.`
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
          `Session file '${filePath}' is currently running in job '${active.record.jobId}'. Use pi_wait, pi_steer, or pi_abort instead.`
        );
      }
      if (this.busySessionFiles.has(fileKey)) {
        throw new Error(`Session file '${filePath}' is currently busy.`);
      }
      this.busySessionFiles.add(fileKey);
      heldFileLocks.add(fileKey);
    };

    const releaseStartupLocks = () => {
      for (const sessionId of heldSessionLocks) {
        this.busySessions.delete(sessionId);
      }
      for (const fileKey of heldFileLocks) {
        this.busySessionFiles.delete(fileKey);
      }
    };

    const jobId = generateJobId();
    const createdAt = new Date().toISOString();
    let worker = null;
    let launched = false;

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

      if (runtimeOptions.signal?.aborted) {
        throw new Error("Request was cancelled before prompt was dispatched.");
      }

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

      const jobEntry = {
        record,
        worker,
        config,
        preWarnings,
        extraWarnings: [],
        accumulatedToolSummary: {},
        accumulatedTouchedFiles: new Set(),
        heldSessionLocks,
        heldFileLocks,
        startedAtMs: Date.now(),
        waiterCount: 0,
        orphanTimer: null,
        maxLifetimeTimer: null,
        abortRequested: false,
        abortReason: null,
        abortMessage: null,
        abortController: new AbortController(),
        donePromise: null
      };

      this.activeJobs.set(jobId, jobEntry);
      this.stateStore.upsertJob(record);

      // Transfer ownership of worker & locks to driveJobToCompletion.
      launched = true;
      jobEntry.donePromise = this.driveJobToCompletion(jobEntry, prompt, {
        transientRetries: transientRetriesRaw
      });

      return await this.waitForJobSlice(jobEntry, {
        timeoutMs,
        onTimeout,
        signal: runtimeOptions.signal,
        abortWorkerOnSignal: true,
        softDeadlineLeadMs: runtimeOptions.softDeadlineLeadMs
      });
    } catch (err) {
      if (!launched) {
        this.activeJobs.delete(jobId);
        if (worker) {
          await worker.close().catch(() => {});
        }
        releaseStartupLocks();
      }
      throw err;
    }
  }

  async waitJob(args = {}, runtimeOptions = {}) {
    const jobId = trimToNull(args.jobId);
    if (!jobId) {
      throw new Error("`jobId` is required.");
    }

    const timeoutMs = this.parseTimeoutMs(args.timeoutSeconds, runtimeOptions.timeoutMs);
    const onTimeout = this.parseOnTimeout(args.onTimeout, "detach");

    const active = this.activeJobs.get(jobId);
    if (active) {
      return this.waitForJobSlice(active, {
        timeoutMs,
        onTimeout,
        signal: runtimeOptions.signal,
        abortWorkerOnSignal: false,
        softDeadlineLeadMs: runtimeOptions.softDeadlineLeadMs
      });
    }

    const cached = this.recentCompleted.get(jobId);
    if (cached) {
      return cached;
    }

    this.stateStore.reconcileStaleJobs(this.activeJobs, process.pid);
    const stored = this.stateStore.getJob(jobId);
    if (!stored) {
      throw new Error(`Job not found: ${jobId}`);
    }
    return formatFinalPayload(stored);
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
          toolSummary: mergeToolSummaries(live.accumulatedToolSummary, snap?.toolSummary),
          touchedFiles: [...new Set([...live.accumulatedTouchedFiles, ...(snap?.touchedFiles ?? [])])],
          warnings: [...new Set([...live.preWarnings, ...live.extraWarnings, ...(snap?.warnings ?? [])])],
          elapsedMs: Date.now() - live.startedAtMs,
          detached: live.waiterCount === 0,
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
        detached: false,
        live: false,
        warmWorkerCached: Boolean(stored.sessionId && this.warmWorkers.has(stored.sessionId))
      };
    }

    const conversationId = trimToNull(args.conversationId);
    const rawCwd = trimToNull(args.cwd);
    const cwd = rawCwd ? path.resolve(rawCwd) : null;
    const includeCompleted = args.includeCompleted !== false;

    const rawLimit = args.limit === undefined ? DEFAULT_STATUS_LIMIT : Number(args.limit);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(MAX_STATUS_LIMIT, Math.max(1, Math.floor(rawLimit)))
      : DEFAULT_STATUS_LIMIT;

    const storedJobs = this.stateStore.listJobs({ conversationId, cwd, includeCompleted });
    const sliced = storedJobs.slice(0, limit);
    const jobs = sliced.map((job) => {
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
          detached: live.waiterCount === 0,
          promptPreview: live.record.promptPreview,
          createdAt: live.record.createdAt,
          updatedAt: live.record.updatedAt,
          elapsedMs: Date.now() - live.startedAtMs,
          recentEvents: (snap?.recentEvents ?? live.record.recentEvents).slice(-5),
          toolSummary: mergeToolSummaries(live.accumulatedToolSummary, snap?.toolSummary),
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
      totalMatched: storedJobs.length,
      returnedCount: jobs.length,
      limit,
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

    // Reset orphan grace timer when the caller actively steers a detached worker.
    if (active.waiterCount === 0) {
      this.armOrphanTimer(active);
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

    const outcome = await this.abortJobEntry(active, {
      reason: "explicit",
      message: "Aborted via pi_abort."
    });
    if (active.donePromise) {
      await Promise.race([
        active.donePromise.catch(() => {}),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 2_000);
          t.unref?.();
        })
      ]);
    }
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
        abortedIdleTtlSeconds: Math.round(this.abortedIdleTtlMs / 1000),
        mcpTimeoutSeconds: this.mcpTimeoutSeconds,
        maxTimeoutSeconds: this.maxTimeoutSeconds,
        orphanGraceSeconds: Math.round(this.orphanGraceMs / 1000),
        stateDir: this.stateStore.stateDir
      }
    };
  }

  async close() {
    const closingTasks = [];
    for (const [, active] of this.activeJobs) {
      this.clearJobTimers(active);
      closingTasks.push(
        this.abortJobEntry(active, {
          reason: "signal",
          message: "Aborted because MCP server is shutting down.",
          graceMs: 1_500
        })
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
