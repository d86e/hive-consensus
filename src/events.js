import fs from "node:fs";
import path from "node:path";

/** Older event-log backups beyond this many are removed after a successful prune. */
export const MAX_BACKUPS = 10;

/** Cross-process lock guarding .hive/events.jsonl (prune vs append). */
const LOCK_NAME = "events.lock";
const LOCK_STALE_MS = 10_000;
const LOCK_DEAD_OWNER_GRACE_MS = 500;
const PRUNE_LOCK_TIMEOUT_MS = 5_000;
const APPEND_LOCK_TIMEOUT_MS = 2_000;
const LOCK_RETRY_MIN_MS = 2;
const LOCK_RETRY_JITTER_MS = 8;

const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(LOCK_WAIT, 0, 0, ms);
}

/** Absolute path of the local event log. */
export function eventsPath(repo) {
  return path.join(repo.stateDir, "events.jsonl");
}

/** Absolute path of the event-log lock file. */
export function lockPath(repo) {
  return path.join(repo.stateDir, LOCK_NAME);
}

/**
 * Strict ISO-8601 instant: full date and time with an explicit UTC designator or
 * offset, and real calendar components. Returns epoch milliseconds, or null for
 * anything lenient ("0", "12-31-2025", "Dec 31 2025", "2026-12-01", a rolled-over
 * 2026-02-30, numbers, ...). The event log uses this for row timestamps: a row
 * whose ts is not a strict instant is a bad row and is never deleted by prune.
 */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

export function strictInstantMs(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const match = ISO_INSTANT.exec(text);
  if (!match) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) return null;
  const offsetMinutes = match[8] === "Z" ? 0 : (match[9] === "-" ? -1 : 1) * (Number(match[10]) * 60 + Number(match[11]));
  const wall = new Date(ms + offsetMinutes * 60000).toISOString().slice(0, 19);
  const expected = [
    match[1], "-", match[2], "-", match[3], "T", match[4], ":", match[5], ":",
    match[6] || "00",
  ].join("");
  return wall === expected ? ms : null;
}

export function parseBefore(input) {
  const text = input === undefined || input === null ? "" : String(input).trim();
  if (text === "") throw new Error("--before needs an ISO-8601 timestamp");
  const ms = strictInstantMs(text);
  if (ms === null) {
    throw new Error(
      "invalid --before time: " + JSON.stringify(text) +
        " (expected a strict ISO-8601 instant with a timezone, e.g. 2026-12-01T00:00:00Z)",
    );
  }
  return new Date(ms);
}

function lockTimeoutMs(kind) {
  const env = Number(process.env.HIVE_EVENTS_LOCK_TIMEOUT_MS);
  if (Number.isFinite(env) && env >= 0) return Math.min(env, 60000);
  return kind === "append" ? APPEND_LOCK_TIMEOUT_MS : PRUNE_LOCK_TIMEOUT_MS;
}

/** True when the lock names a pid that is definitely gone on this host. */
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

/**
 * Remove a lock left behind by a dead or hung writer. A lock is stale when it is
 * older than LOCK_STALE_MS, or when it names a dead pid and is older than the
 * short creation grace (a just-created lock may be empty while it is written).
 */
function removeStaleLock(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return false;
  }
  const age = Date.now() - stat.mtimeMs;
  const stale = age > LOCK_STALE_MS || (age > LOCK_DEAD_OWNER_GRACE_MS && lockOwnerIsDead(file));
  if (!stale) return false;
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}
/**
 * Acquire the event-log lock. Throws an EEVENTS_LOCKED error when the lock stays
 * held past the timeout; stale locks (dead writer / old lock) are broken first.
 */
export function acquireEventsLock(repo, { timeoutMs = PRUNE_LOCK_TIMEOUT_MS } = {}) {
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const file = lockPath(repo);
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
    if (removeStaleLock(file)) continue;
    if (Date.now() >= deadline) {
      const error = new Error(
        "event log is locked by another process (" + path.basename(file) + "); retry after it finishes",
      );
      error.code = "EEVENTS_LOCKED";
      throw error;
    }
    sleepSync(LOCK_RETRY_MIN_MS + Math.floor(Math.random() * LOCK_RETRY_JITTER_MS));
  }
}

/** Release a lock only when it still carries the token this process wrote. */
export function releaseEventsLock(lock) {
  if (!lock) return;
  try {
    const meta = JSON.parse(fs.readFileSync(lock.file, "utf8"));
    if (meta && meta.token === lock.token) fs.rmSync(lock.file, { force: true });
  } catch {
    // Already gone or replaced by another writer: nothing to release.
  }
}
/**
 * Append one coordination event to .hive/events.jsonl. Best effort: telemetry must
 * never break a command. The append is serialized with prune through the lock and
 * never follows a symlinked log (a symlink target is never modified).
 */
export function append(repo, event) {
  let lock = null;
  try {
    const file = eventsPath(repo);
    fs.mkdirSync(repo.stateDir, { recursive: true });
    lock = acquireEventsLock(repo, { timeoutMs: lockTimeoutMs("append") });
    const line = JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n";
    const flags =
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(file, flags, 0o644);
    try {
      fs.writeSync(fd, line);
    } finally {
      fs.closeSync(fd);
    }
    return true;
  } catch {
    return false;
  } finally {
    releaseEventsLock(lock);
  }
}
/** fsync a file that is already closed; best effort for optional artifacts. */
function fsyncPath(file) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // durability of an optional backup is best effort
  }
}

/** Copy the log to a unique .bak-<timestamp> file without clobbering or following links. */
function createBackup(file, now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  for (let attempt = 0; attempt < 1000; attempt++) {
    const candidate = file + ".bak-" + stamp + (attempt === 0 ? "" : "-" + attempt);
    try {
      fs.copyFileSync(file, candidate, fs.constants.COPYFILE_EXCL);
      fsyncPath(candidate);
      return candidate;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  throw new Error("could not create a unique .hive/events.jsonl backup");
}

/** Keep only the newest MAX_BACKUPS backups (names embed the ISO timestamp). */
function pruneBackups(file) {
  const dir = path.dirname(file);
  const prefix = path.basename(file) + ".bak-";
  let names;
  try {
    names = fs.readdirSync(dir).filter((name) => name.startsWith(prefix)).sort();
  } catch {
    return;
  }
  let excess = names.length - MAX_BACKUPS;
  for (const name of names) {
    if (excess <= 0) break;
    try {
      fs.rmSync(path.join(dir, name), { force: true });
      excess -= 1;
    } catch {
      // a backup that cannot be removed is not worth failing the prune for
    }
  }
}

/** Write body to a temporary sibling, fsync it, then rename it over `file`. */
function replaceAtomically(file, body) {
  const temp = file + ".tmp-" + process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  const fd = fs.openSync(temp, "wx", 0o644);
  try {
    fs.writeSync(fd, body);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    try {
      fs.chmodSync(temp, fs.statSync(file).mode);
    } catch {
      // keep the default mode
    }
    fs.renameSync(temp, file);
  } finally {
    try {
      if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
    } catch {
      // the temporary file is gone
    }
  }
  // Persist the rename itself; directories cannot be fsynced everywhere.
  try {
    const dirFd = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // platform without directory fsync
  }
}
/**
 * Classify one line of the event log for pruning:
 * - `isEvent`: a JSON object line (an event row); blank and malformed lines are not
 *   events and are always kept (they cannot be judged);
 * - `timestamp`: a strict ISO-8601 instant for its `ts`, or null when the timestamp
 *   is lenient/invalid (a bad row, always kept).
 */
function classifyLine(line, index) {
  const trimmed = line.trim();
  let event = null;
  if (trimmed !== "") {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) event = parsed;
    } catch {
      event = null;
    }
  }
  const isEvent = event !== null;
  const timestamp = isEvent && typeof event.ts === "string" ? strictInstantMs(event.ts) : null;
  return { index, line, isEvent, timestamp };
}

function pruneLocked(file, { before, keep, dryRun, now }) {
  const exists = fs.existsSync(file);
  if (exists) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) {
      throw new Error("refusing to prune " + file + ": it is a symlink (a symlink target is never modified)");
    }
    if (!stat.isFile()) throw new Error("refusing to prune " + file + ": it is not a regular file");
  }
  const raw = exists ? fs.readFileSync(file, "utf8") : "";
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const cutoff = before.getTime();
  const rows = lines.map((line, index) => classifyLine(line, index));
  const eventRows = rows.filter((row) => row.isEvent);
  const keepFrom = keep === null ? eventRows.length : Math.max(0, eventRows.length - keep);
  const tail = new Set(eventRows.slice(keepFrom).map((row) => row.index));
  const kept = [];
  for (const row of rows) {
    if (!row.isEvent) {
      kept.push(row.line);
      continue;
    }
    if (row.timestamp === null) {
      kept.push(row.line);
      continue;
    }
    if (row.timestamp >= cutoff || tail.has(row.index)) kept.push(row.line);
  }
  const result = {
    file,
    exists,
    before: before.toISOString(),
    keep,
    dryRun,
    total: lines.length,
    removed: lines.length - kept.length,
    kept: kept.length,
    backup: null,
  };
  if (dryRun || result.removed === 0) return result;

  // Write order matters: the exact original bytes are saved and fsynced before the
  // log is replaced, then the new content is fsynced before the rename.
  result.backup = createBackup(file, now);
  const body = kept.length > 0 ? kept.join("\n") + "\n" : "";
  replaceAtomically(file, body);
  pruneBackups(file);
  return result;
}

/**
 * Prune .hive/events.jsonl only: no refs, no working tree, no source files.
 *
 * The whole read-filter-replace runs under a cross-process lock shared with append,
 * so an event appended while a prune is running is never lost to the replacement file.
 * A line is kept when its strict ISO `ts` is at or after `before`, when it is one of
 * the newest `keep` event rows, or when it is not a judgeable event row (blank,
 * malformed JSON, or a lenient/invalid timestamp): unjudgeable rows are never
 * deleted and are not counted by `--keep`. The original bytes go to a timestamped
 * backup first; backups are capped at MAX_BACKUPS; the new content is written to a
 * temporary sibling, fsynced and renamed over the log. `dryRun` changes nothing.
 */
export function prune(repo, { before, keep = null, dryRun = false, now = Date.now() } = {}) {
  if (!(before instanceof Date) || !Number.isFinite(before.getTime())) {
    throw new Error("prune needs a valid cutoff time");
  }
  if (keep !== null && (!Number.isInteger(keep) || keep < 0)) {
    throw new Error("keep must be a non-negative integer");
  }
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const lock = acquireEventsLock(repo, { timeoutMs: lockTimeoutMs("prune") });
  try {
    return pruneLocked(eventsPath(repo), { before, keep, dryRun, now });
  } finally {
    releaseEventsLock(lock);
  }
}