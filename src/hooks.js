import { append } from "./events.js";
import { git } from "./git.js";
import { configuredIdentity, eventActor, stableAgent } from "./identity.js";
import { listLeases, overlapsFor } from "./lease.js";
import { publish } from "./board.js";
import { checkScope, parseScope } from "./scope.js";

function stagedPaths(repo) {
  const raw = git(["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "-z"], { cwd: repo.top }).stdout;
  return raw.split("\u0000").filter(Boolean);
}

function warn(message) {
  process.stderr.write("[hive] " + message + "\n");
}

/**
 * Optional hard boundary for task-scoped workers: HIVE_TASK_ID + HIVE_TASK_SCOPE.
 * Returns 1 when a staged path is outside the declared scope, 0 otherwise. Anything
 * that cannot be read is fail-open (the announce-only hook continues); no task id or
 * an empty scope means the check does not apply at all.
 */
function scopeGate(repo) {
  const scope = parseScope(process.env, { repoTop: repo.top });
  if (!scope) return 0;
  if (scope.failOpen) {
    warn("scope check skipped: " + scope.error + " (the commit continues)");
    return 0;
  }
  const { blocked } = checkScope(stagedPaths(repo), scope);
  if (blocked.length === 0) return 0;
  warn("task " + scope.taskId + ": staged paths outside the declared scope; the commit was refused.");
  for (const file of blocked) process.stderr.write("[hive]   outside scope: " + file + "\n");
  warn("declared scope: " + scope.patterns.join(", "));
  warn("suggestion: unstage those files (git restore --staged <path>), or ask the queen to extend the task scope for " + scope.taskId + ".");
  return 1;
}

/**
 * git pre-commit: announce the change. An optional task scope (HIVE_TASK_ID +
 * HIVE_TASK_SCOPE) is the one exception: a staged path outside it refuses the commit
 * with exit 1. Everything else — no task id, an empty or unreadable scope, a tool
 * failure — keeps the announce-only behavior.
 *
 * The staged paths are published on the board (so other agents can see what this
 * commit is touching), one commit_announce event is appended, and a live
 * announcement by someone else on one of those paths is printed as a one-line
 * overlap hint. Commits are reconciled by merge-on-commit at merge time, so this
 * hook always returns 0 — including when the hive CLI itself cannot be resolved
 * (the shim prints a skip line and continues to the chained previous hook).
 */
export function preCommit(repo) {
  try {
    const refusal = scopeGate(repo);
    if (refusal !== 0) return refusal;
  } catch (error) {
    warn("scope check skipped: " + (error && error.message ? error.message : String(error)) + " (the commit continues)");
  }
  try {
    const paths = stagedPaths(repo);
    if (paths.length === 0) return 0;
    const configured = configuredIdentity(repo);
    const agent = configured ? configured.agent : stableAgent(repo);
    const identity = configured || { agent, instance: agent };
    const overlaps = overlapsFor(paths, listLeases(repo), identity);
    publish(repo, { agent, task: "", state: "working", files: paths });
    append(repo, {
      actor: eventActor(agent),
      kind: "commit_announce",
      op: "commit",
      paths,
      overlaps: overlaps.map((entry) => ({ key: entry.key, agent: entry.agent, task: entry.task })),
    });
    if (overlaps.length > 0) {
      const who = [...new Set(overlaps.map((entry) => entry.agent))].join(", ");
      warn("commit announced " + paths.length + " path(s); also announced by " + who + " — continuing, merge-on-commit reconciles the change");
    }
  } catch (error) {
    warn("commit announcement skipped: " + (error && error.message ? error.message : String(error)));
  }
  return 0;
}

/** Legacy hook entry points. hive-consensus 1.5 installs only pre-commit; an old shim that still calls these must never block. */
export function preMergeCommit() {
  return 0;
}

export function referenceTransaction() {
  return 0;
}