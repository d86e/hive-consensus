import fs from "node:fs";
import path from "node:path";

/** Append one coordination event to .hive/events.jsonl. Best effort. */
export function append(repo, event) {
  try {
    const file = eventsPath(repo);
    fs.mkdirSync(repo.stateDir, { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  } catch {
    // telemetry must never break a command
  }
}

/** Absolute path of the local event log. */
export function eventsPath(repo) {
  return path.join(repo.stateDir, "events.jsonl");
}

/**
 * Strict ISO-8601 instant for `events prune --before`: full date and time, an
 * explicit UTC designator or offset, and real calendar components (2026-02-30 is
 * rejected instead of being rolled over to March 2).
 */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

export function parseBefore(input) {
  const text = input === undefined || input === null ? "" : String(input).trim();
  if (text === "") throw new Error("--before needs an ISO-8601 timestamp");
  const match = ISO_INSTANT.exec(text);
  if (!match) {
    throw new Error("invalid --before time: " + JSON.stringify(text) + " (expected ISO-8601, e.g. 2026-12-01T00:00:00Z)");
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) {
    throw new Error("invalid --before time: " + JSON.stringify(text) + " (not a real instant)");
  }
  const offsetMinutes = match[8] === "Z" ? 0 : (match[9] === "-" ? -1 : 1) * (Number(match[10]) * 60 + Number(match[11]));
  const wall = new Date(ms + offsetMinutes * 60000).toISOString().slice(0, 19);
  const expected = [
    match[1], "-", match[2], "-", match[3], "T", match[4], ":", match[5], ":",
    match[6] || "00",
  ].join("");
  if (wall !== expected) {
    throw new Error("invalid --before time: " + JSON.stringify(text) + " (not a real calendar date)");
  }
  return new Date(ms);
}

/** First free backup path next to the event log: events.jsonl.bak-<utc timestamp>. */
function backupPath(file, now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  let candidate = file + ".bak-" + stamp;
  let counter = 1;
  while (fs.existsSync(candidate)) candidate = file + ".bak-" + stamp + "-" + counter++;
  return candidate;
}

/**
 * Prune .hive/events.jsonl only: no refs, no working tree, no source files.
 *
 * A line is kept when its `ts` is at or after `before`, when it is one of the
 * newest `keep` lines, or when its timestamp cannot be parsed (a record that
 * cannot be dated is never deleted). Rewriting is atomic: the original bytes are
 * copied to a backup first, then the new content goes to a temporary file in the
 * same directory and is renamed over the log. `dryRun` changes nothing.
 */
export function prune(repo, { before, keep = null, dryRun = false, now = Date.now() } = {}) {
  if (!(before instanceof Date) || !Number.isFinite(before.getTime())) {
    throw new Error("prune needs a valid cutoff time");
  }
  if (keep !== null && (!Number.isInteger(keep) || keep < 0)) {
    throw new Error("keep must be a non-negative integer");
  }
  const file = eventsPath(repo);
  const exists = fs.existsSync(file);
  const raw = exists ? fs.readFileSync(file, "utf8") : "";
  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  const keepFrom = keep === null ? total : Math.max(0, total - keep);
  const cutoff = before.getTime();
  const kept = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    let timestamp = Number.NaN;
    const trimmed = line.trim();
    if (trimmed !== "") {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.ts === "string") timestamp = Date.parse(parsed.ts);
      } catch {
        timestamp = Number.NaN;
      }
    }
    const datable = Number.isFinite(timestamp);
    const inWindow = datable && timestamp >= cutoff;
    const inTail = index >= keepFrom;
    if (inWindow || inTail || !datable) kept.push(line);
  }
  const result = {
    file,
    exists,
    before: before.toISOString(),
    keep,
    dryRun,
    total,
    removed: total - kept.length,
    kept: kept.length,
    backup: null,
  };
  if (dryRun || result.removed === 0) return result;

  // Write order matters: the exact original bytes are saved before the log is
  // replaced, so a crash leaves either the old log or both the backup and the
  // new log, never an unrecoverable file.
  result.backup = backupPath(file, now);
  fs.copyFileSync(file, result.backup);
  const body = kept.length > 0 ? kept.join("\n") + "\n" : "";
  const temp = file + ".tmp-" + process.pid + "-" + now;
  try {
    fs.writeFileSync(temp, body);
    try {
      fs.chmodSync(temp, fs.statSync(file).mode);
    } catch {
      // a mode we cannot copy is not worth failing the prune for
    }
    fs.renameSync(temp, file);
  } finally {
    try {
      if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
    } catch {
      // the temporary file is gone or the filesystem refuses to remove it
    }
  }
  return result;
}
