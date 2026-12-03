import { append } from "./events.js";
import { git } from "./git.js";
import { configuredIdentity } from "./identity.js";
import { describeHolder, findLeaseFor, isExpired, isMine, listLeases } from "./lease.js";

function stagedPaths(repo) {
  const raw = git(["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "-z"], { cwd: repo.top }).stdout;
  return raw.split("\u0000").filter(Boolean);
}

/**
 * The lease gate shared by every commit-creating hook.
 *
 * Identity is HIVE_AGENT, then git config hive.agent. With no identity the gate
 * is fail-closed only when it matters: a live lease covers a path in this change.
 * A repository where nobody claimed anything still accepts ordinary commits, so
 * installing hive does not freeze a human workflow; a live lease is never
 * silently overwritten by an unidentified process.
 *
 * A lease is self-held only for the same (agent, instance) pair, so two workers
 * that share one HIVE_AGENT (different HIVE_INSTANCE) still block each other.
 */
export function check(repo, { op, paths, quiet = false }) {
  const identity = configuredIdentity(repo);

  if (process.env.HIVE_DISABLE === "1") {
    append(repo, {
      actor: identity ? identity.agent : "unknown",
      kind: "commit_bypass",
      op,
      reason: "HIVE_DISABLE",
      paths,
    });
    process.stderr.write("[hive] HIVE_DISABLE=1: " + op + " lease check skipped (commit_bypass recorded)\n");
    return 0;
  }

  const leases = listLeases(repo);
  const blocked = [];
  for (const path of paths) {
    const entry = findLeaseFor(repo, path, leases);
    if (!entry || !entry.value || isExpired(entry.value)) continue;
    if (identity && isMine(entry.value, identity)) continue;
    blocked.push({ path, lease: entry.value });
  }

  if (blocked.length === 0) {
    if (!identity && !quiet) {
      process.stderr.write("[hive] warning: no identity (HIVE_AGENT / hive.agent); no live lease covers this " + op + "\n");
    }
    return 0;
  }

  for (const entry of blocked) {
    const left = Math.max(0, Date.parse(entry.lease.expiresAt) - Date.now());
    process.stderr.write(
      "[hive] " + entry.path + " is leased to " + describeHolder(entry.lease) +
        " (" + Math.round(left / 1000) + "s left)" + (entry.lease.task ? ": " + entry.lease.task : "") + "\n",
    );
  }
  if (!identity) {
    process.stderr.write("[hive] identity is not set: neither HIVE_AGENT nor git config hive.agent is configured.\n");
    process.stderr.write("[hive] " + op + " refused: a live lease covers a path in this change and no identity can prove it is yours.\n");
    process.stderr.write("[hive] fix: export HIVE_AGENT=<worker-name> (or: git config hive.agent <worker-name>) and retry.\n");
  } else {
    process.stderr.write("[hive] " + op + " refused. Wait for expiry, use another path, or set HIVE_DISABLE=1 to override.\n");
  }
  append(repo, {
    actor: identity ? identity.agent : "unknown",
    kind: "commit_blocked",
    op,
    reason: identity ? "held" : "no_identity",
    paths: blocked.map((entry) => entry.path),
  });
  return 1;
}

/** git pre-commit: check the staged index. */
export function preCommit(repo) {
  return check(repo, { op: "commit", paths: stagedPaths(repo) });
}
