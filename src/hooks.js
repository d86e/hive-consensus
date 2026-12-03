import { append } from "./events.js";
import { git } from "./git.js";
import { configuredIdentity } from "./identity.js";
import { describeHolder, isExpired, isMine, leasesCovering, listLeases } from "./lease.js";
import { toRefKey } from "./refs.js";

const ZERO_SHA = /^0+$/;

function stagedPaths(repo) {
  const raw = git(["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "-z"], { cwd: repo.top }).stdout;
  return raw.split("\u0000").filter(Boolean);
}

function keyFor(path) {
  try {
    return toRefKey(path);
  } catch {
    return null;
  }
}

/** One human line for a lease that covers `path`, exact or via a directory. */
function describeCovering(path, entry) {
  const left = Math.max(0, Date.parse(entry.value.expiresAt) - Date.now());
  const suffix = " (" + Math.round(left / 1000) + "s left)" + (entry.value.task ? ": " + entry.value.task : "");
  if (keyFor(path) === entry.key) return path + " is leased to " + describeHolder(entry.value) + suffix;
  return path + " is covered by a live lease on " + entry.key + " held by " + describeHolder(entry.value) + suffix;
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
 * A lease is self-held only for the same (agent, instance) pair, and every
 * covering lease is considered (a directory lease on src covers src/auth.ts), so
 * neither a shared identity nor a more specific child lease can hide it.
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
    if (!quiet) process.stderr.write("[hive] HIVE_DISABLE=1: " + op + " lease check skipped (commit_bypass recorded)\n");
    return 0;
  }

  const leases = listLeases(repo);
  const blocked = [];
  for (const path of paths) {
    const covering = leasesCovering(path, leases).sort((a, b) => b.key.length - a.key.length);
    let hit = null;
    for (const entry of covering) {
      if (!entry.value || isExpired(entry.value)) continue;
      if (identity && isMine(entry.value, identity)) continue;
      hit = entry;
      break;
    }
    if (hit) blocked.push({ path, entry: hit });
  }

  if (blocked.length === 0) {
    if (!identity && !quiet) {
      process.stderr.write("[hive] warning: no identity (HIVE_AGENT / hive.agent); no live lease covers this " + op + "\n");
    }
    return 0;
  }

  for (const item of blocked) {
    process.stderr.write("[hive] " + describeCovering(item.path, item.entry) + "\n");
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
    paths: blocked.map((item) => item.path),
  });
  return 1;
}

/** git pre-commit: check the staged index. */
export function preCommit(repo) {
  return check(repo, { op: "commit", paths: stagedPaths(repo) });
}

/** git pre-merge-commit: a merge commit is checked like any other commit. */
export function preMergeCommit(repo) {
  return check(repo, { op: "merge", paths: stagedPaths(repo) });
}

/** Paths changed between two commits (or introduced by an initial commit). */
function changedPaths(repo, oldSha, newSha) {
  const args = ZERO_SHA.test(oldSha)
    ? ["ls-tree", "-r", "--name-only", "-z", newSha]
    : ["diff", "--name-only", "-z", oldSha, newSha];
  const result = git(args, { cwd: repo.top, allowFail: true });
  if (result.status !== 0) return null;
  return result.stdout.split("\u0000").filter(Boolean);
}

/**
 * git reference-transaction: covers every operation that moves a branch ref
 * without running pre-commit - cherry-pick, revert, rebase and fast-forward
 * merges. Only the "prepared" phase may abort; the paths come from the old..new
 * commit diff, so the check sees exactly what the ref update would land.
 */
export function referenceTransaction(repo, { phase, input }) {
  if (phase !== "prepared") return 0;
  const paths = new Set();
  for (const line of String(input || "").split("\n")) {
    const parts = line.trim().split(" ");
    if (parts.length < 3) continue;
    const [oldSha, newSha, ref] = parts;
    if (!ref.startsWith("refs/heads/")) continue;
    if (ZERO_SHA.test(newSha) || oldSha === newSha) continue;
    const changed = changedPaths(repo, oldSha, newSha);
    if (changed === null) {
      process.stderr.write(
        "[hive] cannot compute the paths changed by " + ref + " (" + oldSha.slice(0, 8) + ".." + newSha.slice(0, 8) +
          "); refusing to let it through unchecked (fail-closed).\n",
      );
      return 1;
    }
    for (const path of changed) paths.add(path);
  }
  if (paths.size === 0) return 0;
  return check(repo, { op: "reference-transaction", paths: [...paths], quiet: true });
}
