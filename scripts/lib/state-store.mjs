import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { isProcessAlive } from "./process.mjs";

const STATE_VERSION = 1;
const MAX_JOBS = 100;

function defaultStateDir() {
  const explicit = process.env.PI_BRIDGE_STATE_DIR?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const pluginData = process.env.ANTIGRAVITY_PLUGIN_DATA?.trim();
  if (pluginData) {
    return path.join(path.resolve(pluginData), "pi-bridge");
  }
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : null;
  const rawUser = uid ?? os.userInfo?.().username ?? process.env.USER ?? process.env.USERNAME ?? "user";
  const safeUser = String(rawUser).replace(/[^a-zA-Z0-9._-]+/g, "_") || "user";
  return path.join(os.tmpdir(), `pi-bridge-agy-${safeUser}`);
}

export class PiStateStore {
  constructor(options = {}) {
    this.stateDir = options.stateDir ? path.resolve(options.stateDir) : defaultStateDir();
    this.stateFile = path.join(this.stateDir, "state.json");
    this.maxJobs = options.maxJobs ?? MAX_JOBS;
  }

  readState() {
    try {
      const raw = fs.readFileSync(this.stateFile, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.jobs)) {
        return { version: STATE_VERSION, jobs: parsed.jobs };
      }
    } catch {
      // Missing or corrupt state resets cleanly to empty state.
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
    fs.writeFileSync(tmpFile, `${JSON.stringify(trimmed, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpFile, this.stateFile);
  }

  upsertJob(jobRecord) {
    const state = this.readState();
    const filtered = state.jobs.filter((job) => job.jobId !== jobRecord.jobId);
    filtered.unshift({ ...jobRecord });
    filtered.sort((a, b) => String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? "")));
    this.writeState({ jobs: filtered });
    return jobRecord;
  }

  getJob(jobId) {
    const state = this.readState();
    return state.jobs.find((job) => job.jobId === jobId) ?? null;
  }

  findJobBySessionId(sessionId) {
    const state = this.readState();
    return state.jobs.find((job) => job.sessionId === sessionId) ?? null;
  }

  listJobs(filters = {}) {
    const { conversationId, cwd, includeCompleted = true } = filters;
    const normalizedCwd = cwd ? path.resolve(cwd) : null;
    const state = this.readState();
    return state.jobs.filter((job) => {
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

  reconcileStaleJobs(activeJobIds = new Set(), currentPid = process.pid) {
    const state = this.readState();
    let changed = false;
    const now = new Date().toISOString();
    const nextJobs = state.jobs.map((job) => {
      if (job.status !== "starting" && job.status !== "running") {
        return job;
      }
      const isActiveHere = job.ownerPid === currentPid && activeJobIds.has(job.jobId);
      if (isActiveHere) {
        return job;
      }
      const ownerAlive = job.ownerPid && job.ownerPid !== currentPid && isProcessAlive(job.ownerPid);
      if (ownerAlive) {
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
