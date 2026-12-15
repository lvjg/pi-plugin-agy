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

export function trimToNull(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Consume complete '\n'-delimited lines from `buffer` using an index cursor
 * (avoiding O(n^2) substring copying on multi-line chunks) and return the
 * remaining incomplete tail.
 */
export function consumeLines(buffer, onLine) {
  let start = 0;
  let nl = buffer.indexOf("\n", start);
  while (nl !== -1) {
    const end = nl > start && buffer.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    onLine(buffer.slice(start, end));
    start = nl + 1;
    nl = buffer.indexOf("\n", start);
  }
  return start === 0 ? buffer : buffer.slice(start);
}
