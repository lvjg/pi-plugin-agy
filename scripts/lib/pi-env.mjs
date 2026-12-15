import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { safeErrorMessage, trimToNull } from "./process.mjs";

export function resolvePiBin(explicitBin) {
  const fromOption = trimToNull(explicitBin);
  if (fromOption) {
    return { command: fromOption, source: "option" };
  }
  const fromEnv = trimToNull(process.env.PI_BIN);
  if (fromEnv) {
    return { command: fromEnv, source: "PI_BIN" };
  }
  return { command: "pi", source: "PATH" };
}

export function resolvePiAgentDir(explicitAgentDir) {
  const fromOption = trimToNull(explicitAgentDir);
  if (fromOption) {
    return path.resolve(fromOption);
  }
  const fromEnv = trimToNull(process.env.PI_CODING_AGENT_DIR);
  if (fromEnv) {
    return path.resolve(fromEnv);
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
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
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
  const models = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^provider\s+model\b/i.test(line)) {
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
  let defaultProviderAuth = null;

  if (versionResult.ok) {
    const agentFlag = options.agentDir ? ["--agent-dir", agentDir] : [];
    const modelsPromise = execFileAsync(
      resolvedBin.command,
      [...prefix, ...agentFlag, "--list-models"],
      { timeoutMs: 15_000, env: options.env }
    );
    const authPromise = defaults.defaultProvider
      ? execFileAsync(
          resolvedBin.command,
          [...prefix, ...agentFlag, "auth", "check", "--provider", defaults.defaultProvider, "--no-refresh", "--json"],
          { timeoutMs: 10_000, env: options.env }
        )
      : Promise.resolve(null);

    const [modelsResult, authResult] = await Promise.all([modelsPromise, authPromise]);

    if (modelsResult.ok) {
      availableModels = parseListModelsOutput(modelsResult.stdout);
    } else {
      errors.push(`Failed to list models: ${modelsResult.stderr.trim() || modelsResult.error}`);
    }

    if (authResult) {
      let status = authResult.ok ? "ready" : "not_ready";
      try {
        const parsed = JSON.parse(authResult.stdout.trim());
        if (typeof parsed?.status === "string" && parsed.status) {
          status = parsed.status;
        }
      } catch {
        // Non-JSON fallback uses exit status.
      }
      defaultProviderAuth = { provider: defaults.defaultProvider, status };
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
