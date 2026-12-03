import { deleteRef, listRefs, readRefEntry, refName, replaceRef, toRefKey, writeRefs } from "./refs.js";

export const DEFAULT_TTL_MS = 5 * 60 * 1000;

const UNIT = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000 };

/** "90s" | "5m" | "1h" | "300000" -> milliseconds. */
export function parseTtl(input) {
  if (input === undefined || input === null || input === "") return DEFAULT_TTL_MS;
  const match = String(input).trim().match(/^(\d+)([smh])?$/);
  if (!match) throw new Error("invalid ttl: " + input);
  return Number(match[1]) * (UNIT[match[2]] || 1000);
}

/**
 * An announcement belongs to an identity pair (agent, instance). Instances let
 * several processes share one HIVE_AGENT (the common DSH runner case) without
 * being mistaken for one another when their announcements are compared.
 * Announcements written before instances existed are read as instance = agent.
 */
export function isMine(announcement, identity) {
  if (!announcement || !identity || announcement.agent !== identity.agent) return false;
  return (announcement.instance || announcement.agent) === (identity.instance || identity.agent);
}

/** Announcer text for messages, including the instance when it is not the agent. */
export function describeHolder(announcement) {
  if (!announcement) return "another process";
  if (announcement.instance && announcement.instance !== announcement.agent) {
    return announcement.agent + " (" + announcement.instance + ")";
  }
  return announcement.agent;
}

export function isExpired(announcement, now = Date.now()) {
  return !announcement || !announcement.expiresAt || Date.parse(announcement.expiresAt) <= now;
}

export function remainingMs(announcement, now = Date.now()) {
  return Math.max(0, Date.parse(announcement.expiresAt) - now);
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? minutes + "m" + String(seconds).padStart(2, "0") + "s" : seconds + "s";
}

/**
 * True when two keys are the same path or one is a directory ancestor of the
 * other. "src" and "src/auth.ts" are related; "src/auth.ts" and "src/db.ts"
 * are not. Comparison is segment-wise, so "srcfoo" never matches "src".
 */
export function relatedKeys(a, b) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

export function listLeases(repo) {
  return listRefs(repo, "lease").filter((entry) => entry.value);
}

/** "agent-B holds it, 4m00s left (task)" — announcement phrasing, never a refusal. */
export function describeDenied(announcement, now = Date.now()) {
  return describeHolder(announcement) + " announced it, " + formatDuration(remainingMs(announcement, now)) + " left" + (announcement.task ? " (" + announcement.task + ")" : "");
}

/**
 * True when an announcement was written by the same logical work item: the same
 * agent and the same task. A retry, a worker publishing the same card's scope,
 * or hive-tasks announcing a card's paths before the guard must not show up as
 * an overlap of itself. A different task by the same agent is still an overlap
 * (two concurrent cards of one runner are genuinely concurrent writers).
 */
export function isSameWork(announcement, identity, task = "") {
  if (!announcement || !identity) return false;
  if (announcement.agent !== identity.agent) return false;
  return (announcement.task || "") === (task || "");
}

/**
 * Every live announcement by someone else that overlaps one of \`paths\`.
 *
 * The consensus layer is a shared announcement board: an overlapping
 * announcement is information ("someone else says they are writing this too"),
 * never a claim on the path. Related keys (a directory and a file inside it)
 * count as overlapping; the claimant's own announcements (same agent and
 * instance), the same agent's announcements for the same task, and expired
 * announcements do not.
 *
 * Returns [{ key, agent, task, expiresAt }] for the announcement keys.
 */
export function overlapsFor(paths, announcements = [], identity = null, { now = Date.now(), task = "" } = {}) {
  const wanted = [];
  for (const path of paths) {
    let key;
    try {
      key = toRefKey(path);
    } catch {
      continue;
    }
    if (!wanted.includes(key)) wanted.push(key);
  }
  const overlaps = [];
  const seen = new Set();
  for (const entry of announcements) {
    const value = entry.value;
    if (!value || isExpired(value, now) || isMine(value, identity) || isSameWork(value, identity, task)) continue;
    if (!wanted.some((key) => relatedKeys(key, entry.key))) continue;
    const id = entry.key + "\u0000" + value.agent + "\u0000" + (value.instance || "") + "\u0000" + value.expiresAt;
    if (seen.has(id)) continue;
    seen.add(id);
    overlaps.push({
      key: entry.key,
      agent: value.agent,
      task: value.task || "",
      expiresAt: value.expiresAt,
    });
  }
  return overlaps;
}

function announcementBlob({ identity, task, intent, key, now, ttlMs }) {
  const agent = identity.agent;
  return {
    v: 1,
    agent,
    instance: identity.instance || agent,
    task: task || "",
    intent: intent || "",
    key,
    startedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
  };
}

/**
 * Announce every key in one transaction. Announcements never fail: an existing
 * live announcement by another identity is replaced (the board keeps only the
 * latest announcer per key) and reported as an overlap. The caller can always
 * continue working; merge-on-commit reconciles concurrent edits at commit time.
 *
 * Each attempt reads the refs exactly once and reuses that observation's sha as
 * the compare-and-swap old value, so a concurrent announcement is replaced
 * cleanly instead of failing the claim. If contention outlives the bounded
 * retries, the last announcement write wins.
 *
 * Returns { granted: true, keys, overlaps: [{ key, agent, task, expiresAt }], retries }.
 */
export function claim(repo, { keys, identity, task, intent, ttlMs = DEFAULT_TTL_MS }) {
  const wanted = [];
  for (const rawKey of keys) {
    const key = toRefKey(rawKey);
    if (!wanted.includes(key)) wanted.push(key);
  }
  let overlaps = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const now = Date.now();
    const announcements = listLeases(repo);
    overlaps = overlapsFor(wanted, announcements, identity, { now, task });
    const byKey = new Map(announcements.map((entry) => [entry.key, entry]));
    const updates = wanted.map((key) => {
      const current = byKey.get(key);
      return {
        ref: refName("lease", key),
        old: current ? current.sha : null,
        value: announcementBlob({ identity, task, intent, key, now, ttlMs }),
      };
    });
    if (writeRefs(repo, updates).ok) {
      return { granted: true, keys: wanted, overlaps, retries: attempt };
    }
  }
  // Announcements are advisory: after repeated contention, last write wins
  // rather than turning an announcement into a failure.
  const now = Date.now();
  for (const key of wanted) {
    replaceRef(repo, refName("lease", key), announcementBlob({ identity, task, intent, key, now, ttlMs }));
  }
  return { granted: true, keys: wanted, overlaps, retries: 8 };
}

/**
 * Extend announcements the agent already owns. Writes are compare-and-swap against
 * the sha read before the decision: if another process re-announced the same key in
 * between, nothing is overwritten and the caller gets a conflict instead.
 */
export function renew(repo, { keys, identity, ttlMs = DEFAULT_TTL_MS }) {
  const now = Date.now();
  const updates = [];
  const missing = [];
  for (const rawKey of keys) {
    const key = toRefKey(rawKey);
    const ref = refName("lease", key);
    const entry = readRefEntry(repo, ref);
    const current = entry.value;
    if (!current || isExpired(current, now) || !isMine(current, identity)) {
      const expired = !current || isExpired(current, now);
      missing.push({ key, lease: current, reason: !expired && current.agent === identity.agent ? "instance" : "holder" });
      continue;
    }
    updates.push({ ref, old: entry.sha, value: { ...current, expiresAt: new Date(now + ttlMs).toISOString() } });
  }
  if (missing.length > 0) return { renewed: false, missing, conflict: false };
  const result = writeRefs(repo, updates);
  return { renewed: result.ok, missing: [], conflict: !result.ok, stderr: result.stderr };
}

/**
 * Drop announcements the agent owns. The deletion is a compare-and-swap on the sha
 * that proved ownership, so an announcement re-written by another agent between the
 * read and the delete is left alone and reported as notMine.
 */
export function release(repo, { keys, identity }) {
  const released = [];
  const notMine = [];
  for (const rawKey of keys) {
    const key = toRefKey(rawKey);
    const ref = refName("lease", key);
    const entry = readRefEntry(repo, ref);
    if (!entry.exists) continue;
    const current = entry.value;
    if (!current || !isMine(current, identity)) { notMine.push({ key, lease: current }); continue; }
    if (deleteRef(repo, ref, entry.sha)) { released.push(key); continue; }
    const after = readRefEntry(repo, ref);
    notMine.push({ key, lease: after.value, changed: true });
  }
  return { released, notMine };
}
