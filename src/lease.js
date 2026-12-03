import { deleteRef, listRefs, readRefEntry, refName, toRefKey, writeRefs } from "./refs.js";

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
 * A lease belongs to an identity pair (agent, instance). Instances let several
 * processes share one HIVE_AGENT (the common DSH runner case) without sharing
 * leases. Leases written before instances existed are read as instance = agent.
 */
export function isMine(lease, identity) {
  if (!lease || !identity || lease.agent !== identity.agent) return false;
  return (lease.instance || lease.agent) === (identity.instance || identity.agent);
}

/** Holder text for messages, including the instance when it is not the agent. */
export function describeHolder(lease) {
  if (!lease) return "another process";
  if (lease.instance && lease.instance !== lease.agent) return lease.agent + " (" + lease.instance + ")";
  return lease.agent;
}

export function isExpired(lease, now = Date.now()) {
  return !lease || !lease.expiresAt || Date.parse(lease.expiresAt) <= now;
}

export function remainingMs(lease, now = Date.now()) {
  return Math.max(0, Date.parse(lease.expiresAt) - now);
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? minutes + "m" + String(seconds).padStart(2, "0") + "s" : seconds + "s";
}

/**
 * True when two keys are the same path or one is a directory ancestor of the
 * other. `src` and `src/auth.ts` are related; `src/auth.ts` and `src/db.ts`
 * are not. Comparison is segment-wise, so "srcfoo" never matches "src".
 */
export function relatedKeys(a, b) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

/**
 * Every lease that covers a file path: the exact key and every ancestor
 * directory (a directory lease on src covers src/auth.ts). Unlike a
 * closest-match lookup, this never hides a parent lease behind a child one.
 */
export function leasesCovering(path, leases = []) {
  let key;
  try {
    key = toRefKey(path);
  } catch {
    return [];
  }
  return leases.filter((entry) => entry.value && (entry.key === key || key.startsWith(entry.key + "/")));
}

export function listLeases(repo) {
  return listRefs(repo, "lease").filter((entry) => entry.value);
}

export function describeDenied(lease, now = Date.now()) {
  return describeHolder(lease) + " holds it, " + formatDuration(remainingMs(lease, now)) + " left" + (lease.task ? " (" + lease.task + ")" : "");
}

/**
 * Claim every key or none of them. Expired leases are taken over freely.
 *
 * Each attempt reads a ref exactly once and reuses that observation's sha as the
 * CAS old value; there is no second read between the decision and the write, so a
 * lease reclaimed by another process in that window makes the transaction fail
 * instead of being silently overwritten.
 *
 * Returns { granted, denied, retries }.
 */
export function claim(repo, { keys, identity, task, intent, ttlMs = DEFAULT_TTL_MS }) {
  const agent = identity.agent;
  for (let attempt = 0; attempt < 5; attempt++) {
    const now = Date.now();
    const live = listLeases(repo);
    const updates = [];
    const denied = [];

    for (const rawKey of keys) {
      const key = toRefKey(rawKey);
      const ref = refName("lease", key);
      const entry = readRefEntry(repo, ref);
      const current = entry.value;
      if (current && !isExpired(current, now) && !isMine(current, identity)) {
        denied.push({ key, lease: current, reason: current.agent === agent ? "instance" : "holder" });
        continue;
      }
      // A lease on src and a lease on src/auth.ts are mutually exclusive: a
      // directory lease means the directory, not just that exact ref.
      let overlap = null;
      for (const other of live) {
        if (!other.value || other.key === key || !relatedKeys(key, other.key)) continue;
        if (isExpired(other.value, now) || isMine(other.value, identity)) continue;
        overlap = other;
        break;
      }
      if (overlap) {
        denied.push({ key, lease: overlap.value, reason: "overlap", conflict: overlap.key });
        continue;
      }
      updates.push({
        ref,
        old: entry.exists ? entry.sha : null,
        value: {
          v: 1,
          agent,
          instance: identity.instance || agent,
          task: task || "",
          intent: intent || "",
          key,
          startedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + ttlMs).toISOString(),
        },
      });
    }

    if (denied.length > 0) return { granted: false, denied, retries: attempt };
    const result = writeRefs(repo, updates);
    if (result.ok) return { granted: true, denied: [], retries: attempt };
  }
  return { granted: false, denied: [{ key: "*", lease: null }], retries: 5 };
}

/**
 * Extend leases the agent already owns. Writes are compare-and-swap against the sha
 * read before the decision: if another process reclaimed or released the lease in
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
 * Drop leases the agent owns. The deletion is a compare-and-swap on the sha that
 * proved ownership, so a lease reclaimed by another agent between the read and the
 * delete is left alone and reported as notMine.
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
