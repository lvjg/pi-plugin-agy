import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export function isMainModule(importMetaUrl) {
  if (!process.argv[1]) {
    return false;
  }
  const modulePath = fileURLToPath(importMetaUrl);
  const entryPath = path.resolve(process.argv[1]);
  try {
    return fs.realpathSync(modulePath) === fs.realpathSync(entryPath);
  } catch {
    return path.resolve(modulePath) === entryPath;
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function safeErrorMessage(err) {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
