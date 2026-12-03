import { findLeaseFor, isExpired, listLeases } from "./lease.js";
import { agentId } from "./board.js";
import { git } from "./git.js";
import { append } from "./events.js";

function stagedPaths(repo) {
  const raw = git(["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "-z"], { cwd: repo.top }).stdout;
  return raw.split("\u0000").filter(Boolean);
}

/**
 * git pre-commit: refuse a commit when the paths it touches are leased to
 * another agent. Fails open when no identity is configured, because blocking
 * a human by default would be hostile.
 */
export function preCommit(repo) {
  if (process.env.HIVE_DISABLE === "1") return 0;

  const configured = (process.env.HIVE_AGENT || "").trim();
  if (!configured) {
    process.stderr.write("[hive] HIVE_AGENT is not set: lease enforcement skipped for this commit\n");
    return 0;
  }

  const agent = agentId(repo);
  const leases = listLeases(repo);
  const blocked = [];

  for (const path of stagedPaths(repo)) {
    const entry = findLeaseFor(repo, path, leases);
    if (!entry || !entry.value) continue;
    const lease = entry.value;
    if (isExpired(lease)) continue;
    if (lease.agent === agent) continue;
    blocked.push({ path, lease });
  }

  if (blocked.length === 0) return 0;

  for (const entry of blocked) {
    const left = Math.max(0, Date.parse(entry.lease.expiresAt) - Date.now());
    process.stderr.write(
      "[hive] " + entry.path + " is leased to " + entry.lease.agent +
        " (" + Math.round(left / 1000) + "s left)" + (entry.lease.task ? ": " + entry.lease.task : "") + "\n",
    );
  }
  process.stderr.write("[hive] commit refused. Wait for expiry, use another path, or set HIVE_DISABLE=1 to override.\n");
  append(repo, { actor: agent, kind: "commit_blocked", paths: blocked.map((entry) => entry.path) });
  return 1;
}
