import fs from "node:fs";
import path from "node:path";

const WAIT = new Int32Array(new SharedArrayBuffer(4));
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_STALE_MS = 10000;
const DEAD_OWNER_GRACE_MS = 500;

function sleepSync(ms) {
  Atomics.wait(WAIT, 0, 0, ms);
}

function lockOwnerIsDead(file) {
  try {
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!meta || !Number.isInteger(meta.pid) || meta.pid <= 0) return false;
    try {
      process.kill(meta.pid, 0);
      return false;
    } catch (error) {
      return error.code === "ESRCH";
    }
  } catch {
    return false;
  }
}

function removeStaleLock(file, staleMs) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return false;
  }
  const age = Date.now() - stat.mtimeMs;
  const stale = age > staleMs || (age > DEAD_OWNER_GRACE_MS && lockOwnerIsDead(file));
  if (!stale) return false;
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Cross-process advisory lock inside .hive, shared by the lesson files (and usable
 * for other single-writer state). A lock names its pid and a random token; a lock
 * older than staleMs, or one whose owner is dead for longer than the creation grace,
 * is treated as abandoned and broken. Returns null when the timeout expires.
 */
export function acquireLock(repo, name, { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {}) {
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const file = path.join(repo.stateDir, name + ".lock");
  const token = process.pid + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(file, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    if (fd !== null) {
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() }));
      } finally {
        fs.closeSync(fd);
      }
      return { file, token };
    }
    if (removeStaleLock(file, staleMs)) continue;
    if (Date.now() >= deadline) return null;
    sleepSync(2 + Math.floor(Math.random() * 8));
  }
}

/** Release a lock only when it still carries the token this process wrote. */
export function releaseLock(lock) {
  if (!lock) return;
  try {
    const meta = JSON.parse(fs.readFileSync(lock.file, "utf8"));
    if (meta && meta.token === lock.token) fs.rmSync(lock.file, { force: true });
  } catch {
    // already gone or replaced by another holder
  }
}

/** Run fn while holding the named lock; throws if the lock cannot be acquired. */
export function withLock(repo, name, fn, options = {}) {
  const lock = acquireLock(repo, name, options);
  if (!lock) throw new Error("timed out waiting for .hive/" + name + ".lock");
  try {
    return fn();
  } finally {
    releaseLock(lock);
  }
}

/** Path of the named lock file (for diagnostics and tests). */
export function lockPath(repo, name) {
  return path.join(repo.stateDir, name + ".lock");
}
