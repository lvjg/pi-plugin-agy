import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { isProcessAlive, trimToNull } from "./process.mjs";

const STATE_VERSION = 1;
const MAX_JOBS = 50;
const MAX_PERSISTED_OUTPUT_CHARS = 64 * 1024;

function defaultStateDir() {
  const explicit = trimToNull(process.env.PI_BRIDGE_STATE_DIR);
  if (explicit) {
    return path.resolve(explicit);
  }
  const pluginData = trimToNull(process.env.ANTIGRAVITY_PLUGIN_DATA);
  if (pluginData) {
    return path.join(path.resolve(pluginData), "pi-bridge");
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : null;
  const rawUser = uid ?? os.userInfo?.().username ?? process.env.USER ?? process.env.USERNAME ?? "user";
  const safeUser = String(rawUser).replace(/[^a-zA-Z0-9._-]+/g, "_") || "user";
  return path.join(os.tmpdir(), `pi-bridge-agy-${safeUser}`);
}

function sanitizePersistedJob(jobRecord) {
  const copy = { ...jobRecord };
  if (typeof copy.output === "string" && copy.output.length > MAX_PERSISTED_OUTPUT_CHARS) {
    copy.output = `${copy.output.slice(0, MAX_PERSISTED_OUTPUT_CHARS)}\n...[truncated in persisted state]`;
    copy.outputTruncated = true;
  }
  return copy;
}

export class PiStateStore {
  constructor(options = {}) {
    this.stateDir = options.stateDir ? path.resolve(options.stateDir) : defaultStateDir();
    this.stateFile = path.join(this.stateDir, "state.json");
    this.maxJobs = options.maxJobs ?? MAX_JOBS;
    this.cache = null; // { ino, mtimeMs, size, state }
  }

  readState() {
    try {
      const stat = fs.statSync(this.stateFile);
      if (
        this.cache &&
        this.cache.ino === stat.ino &&
        this.cache.mtimeMs === stat.mtimeMs &&
        this.cache.size === stat.size
      ) {
        return this.cache.state;
      }
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.jobs)) {
        const state = { version: STATE_VERSION, jobs: parsed.jobs };
        this.cache = { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, state };
        return state;
      }
    } catch {
      this.cache = null;
    }
    return { version: STATE_VERSION, jobs: [] };
  }

  writeState(state) {
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const trimmed = {
      version: STATE_VERSION,
      updatedAt: new Date().toISOString(),
      jobs: state.jobs.slice(0, this.maxJobs)
    };
    const tmpFile = path.join(
      this.stateDir,
      `.state.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
    );
    try {
      fs.writeFileSync(tmpFile, `${JSON.stringify(trimmed)}\n`, { mode: 0o600 });
      fs.renameSync(tmpFile, this.stateFile);
    } catch (err) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Ignore temp cleanup failure.
      }
      throw err;
    }
    try {
      const stat = fs.statSync(this.stateFile);
      this.cache = { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, state: trimmed };
    } catch {
      this.cache = null;
    }
  }

  upsertJob(jobRecord) {
    const state = this.readState();
    const filtered = state.jobs.filter((job) => job.jobId !== jobRecord.jobId);
    filtered.unshift(sanitizePersistedJob(jobRecord));
    filtered.sort((a, b) =>
      String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? ""))
    );
    this.writeState({ jobs: filtered });
    return jobRecord;
  }

  getJob(jobId) {
    return this.readState().jobs.find((job) => job.jobId === jobId) ?? null;
  }

  findJobBySessionId(sessionId) {
    return this.readState().jobs.find((job) => job.sessionId === sessionId) ?? null;
  }

  listJobs(filters = {}) {
    const { conversationId, cwd, includeCompleted = true } = filters;
    const normalizedCwd = cwd ? path.resolve(cwd) : null;
    return this.readState().jobs.filter((job) => {
      if (conversationId && job.conversationId !== conversationId) {
        return false;
      }
      if (normalizedCwd && job.cwd && path.resolve(job.cwd) !== normalizedCwd) {
        return false;
      }
      if (!includeCompleted && job.status !== "starting" && job.status !== "running") {
        return false;
      }
      return true;
    });
  }

  reconcileStaleJobs(activeJobs = new Set(), currentPid = process.pid) {
    const state = this.readState();
    let changed = false;
    const now = new Date().toISOString();
    const nextJobs = state.jobs.map((job) => {
      if (job.status !== "starting" && job.status !== "running") {
        return job;
      }
      if (job.ownerPid === currentPid && activeJobs.has(job.jobId)) {
        return job;
      }
      if (job.ownerPid && job.ownerPid !== currentPid && isProcessAlive(job.ownerPid)) {
        return job;
      }
      changed = true;
      return {
        ...job,
        status: "interrupted",
        error: job.error || "Worker process is no longer running (server exited or crashed).",
        finishedAt: job.finishedAt || now,
        updatedAt: now
      };
    });
    if (changed) {
      this.writeState({ jobs: nextJobs });
    }
    return nextJobs;
  }
}
