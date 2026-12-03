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

/** The lease for a path: the path itself, else the closest parent directory. */
export function findLeaseFor(repo, path, leases = listLeases(repo)) {
  const parts = path.split("/").filter(Boolean);
  for (let i = parts.length; i > 0; i--) {
    const key = toRefKey(parts.slice(0, i).join("/"));
    const hit = leases.find((lease) => lease.key === key);
    if (hit) return hit;
  }
  return null;
}

export function listLeases(repo) {
  return listRefs(repo, "lease").filter((entry) => entry.value);
}

export function describeDenied(lease, now = Date.now()) {
  return lease.agent + " holds it, " + formatDuration(remainingMs(lease, now)) + " left" + (lease.task ? " (" + lease.task + ")" : "");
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
export function claim(repo, { keys, agent, task, intent, ttlMs = DEFAULT_TTL_MS }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const now = Date.now();
    const updates = [];
    const denied = [];

    for (const rawKey of keys) {
      const key = toRefKey(rawKey);
      const ref = refName("lease", key);
      const entry = readRefEntry(repo, ref);
      const current = entry.value;
      if (current && !isExpired(current, now) && current.agent !== agent) {
        denied.push({ key, lease: current });
        continue;
      }
      updates.push({
        ref,
        old: entry.exists ? entry.sha : null,
        value: {
          v: 1,
          agent,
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
export function renew(repo, { keys, agent, ttlMs = DEFAULT_TTL_MS }) {
  const now = Date.now();
  const updates = [];
  const missing = [];
  for (const rawKey of keys) {
    const key = toRefKey(rawKey);
    const ref = refName("lease", key);
    const entry = readRefEntry(repo, ref);
    const current = entry.value;
    if (!current || current.agent !== agent || isExpired(current, now)) {
      missing.push({ key, lease: current });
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
export function release(repo, { keys, agent }) {
  const released = [];
  const notMine = [];
  for (const rawKey of keys) {
    const key = toRefKey(rawKey);
    const ref = refName("lease", key);
    const entry = readRefEntry(repo, ref);
    if (!entry.exists) continue;
    const current = entry.value;
    if (!current || current.agent !== agent) { notMine.push({ key, lease: current }); continue; }
    if (deleteRef(repo, ref, entry.sha)) { released.push(key); continue; }
    const after = readRefEntry(repo, ref);
    notMine.push({ key, lease: after.value, changed: true });
  }
  return { released, notMine };
}
