import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { safeErrorMessage } from "./process.mjs";

export function resolvePiBin(explicitBin) {
  if (typeof explicitBin === "string" && explicitBin.trim()) {
    return { command: explicitBin.trim(), source: "option" };
  }
  const envBin = process.env.PI_BIN?.trim();
  if (envBin) {
    return { command: envBin, source: "PI_BIN" };
  }
  return { command: "pi", source: "PATH" };
}

export function resolvePiAgentDir(explicitAgentDir) {
  if (typeof explicitAgentDir === "string" && explicitAgentDir.trim()) {
    return path.resolve(explicitAgentDir.trim());
  }
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.join(os.homedir(), ".pi", "agent");
}

function execFileAsync(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        encoding: "utf8",
        timeout: options.timeoutMs ?? 15_000,
        maxBuffer: options.maxBuffer ?? 2 * 1024 * 1024,
        env: options.env ?? process.env,
        cwd: options.cwd
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            code: typeof err.code === "number" ? err.code : null,
            error: safeErrorMessage(err),
            stdout: stdout ?? "",
            stderr: stderr ?? ""
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          stdout: stdout ?? "",
          stderr: stderr ?? ""
        });
      }
    );
  });
}

export function readPiDefaults(agentDir = resolvePiAgentDir()) {
  const settingsPath = path.join(agentDir, "settings.json");
  try {
    const raw = fs.readFileSync(settingsPath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      settingsPath,
      defaultProvider: typeof parsed.defaultProvider === "string" ? parsed.defaultProvider : null,
      defaultModel: typeof parsed.defaultModel === "string" ? parsed.defaultModel : null,
      defaultThinkingLevel: typeof parsed.defaultThinkingLevel === "string" ? parsed.defaultThinkingLevel : null
    };
  } catch {
    return {
      settingsPath,
      defaultProvider: null,
      defaultModel: null,
      defaultThinkingLevel: null
    };
  }
}

export function parseListModelsOutput(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const models = [];
  for (const line of lines) {
    if (/^provider\s+model\b/i.test(line)) {
      continue;
    }
    const cols = line.split(/\s+/);
    if (cols.length < 2) {
      continue;
    }
    const [provider, id, context, maxOut, thinking, images] = cols;
    models.push({
      provider,
      id,
      fullId: `${provider}/${id}`,
      context: context ?? null,
      maxOut: maxOut ?? null,
      thinking: thinking === "yes" ? true : thinking === "no" ? false : null,
      images: images === "yes" ? true : images === "no" ? false : null
    });
  }
  return models;
}

export async function inspectPiSetup(options = {}) {
  const resolvedBin = resolvePiBin(options.piBin);
  const prefix = Array.isArray(options.piBinArgsPrefix) ? [...options.piBinArgsPrefix] : [];
  const agentDir = resolvePiAgentDir(options.agentDir);
  const defaults = readPiDefaults(agentDir);
  const errors = [];

  const versionResult = await execFileAsync(resolvedBin.command, [...prefix, "--version"], {
    timeoutMs: 10_000,
    env: options.env
  });
  const version = versionResult.ok ? versionResult.stdout.trim() : null;
  if (!versionResult.ok) {
    errors.push(`Failed to run '${resolvedBin.command} --version': ${versionResult.error}`);
  }

  let availableModels = [];
  if (versionResult.ok) {
    const modelsArgs = [...prefix, "--list-models"];
    if (options.agentDir) {
      modelsArgs.splice(prefix.length, 0, "--agent-dir", agentDir);
    }
    const modelsResult = await execFileAsync(resolvedBin.command, modelsArgs, {
      timeoutMs: 15_000,
      env: options.env
    });
    if (modelsResult.ok) {
      availableModels = parseListModelsOutput(modelsResult.stdout);
    } else {
      errors.push(`Failed to list models: ${modelsResult.stderr.trim() || modelsResult.error}`);
    }
  }

  let defaultProviderAuth = null;
  if (versionResult.ok && defaults.defaultProvider) {
    const authArgs = [
      ...prefix,
      "auth",
      "check",
      "--provider",
      defaults.defaultProvider,
      "--no-refresh",
      "--json"
    ];
    if (options.agentDir) {
      authArgs.splice(prefix.length, 0, "--agent-dir", agentDir);
    }
    const authResult = await execFileAsync(resolvedBin.command, authArgs, {
      timeoutMs: 10_000,
      env: options.env
    });
    const combined = authResult.stdout.trim();
    try {
      const parsed = JSON.parse(combined);
      defaultProviderAuth = {
        provider: defaults.defaultProvider,
        status: parsed.status ?? (authResult.ok ? "ready" : "not_ready")
      };
    } catch {
      defaultProviderAuth = {
        provider: defaults.defaultProvider,
        status: authResult.ok ? "ready" : "not_ready"
      };
    }
  }

  return {
    ready: Boolean(versionResult.ok && availableModels.length > 0),
    piBin: resolvedBin.command,
    piBinSource: resolvedBin.source,
    version,
    agentDir,
    defaults: {
      provider: defaults.defaultProvider,
      model: defaults.defaultModel,
      fullModel:
        defaults.defaultProvider && defaults.defaultModel
          ? `${defaults.defaultProvider}/${defaults.defaultModel}`
          : defaults.defaultModel,
      thinkingLevel: defaults.defaultThinkingLevel
    },
    defaultProviderAuth,
    availableModelsCount: availableModels.length,
    availableModels,
    errors
  };
}
