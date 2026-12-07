import fs from "node:fs";
import path from "node:path";
import { writeConfig } from "./config.js";
import { ensureState } from "./repo.js";

const MARKER = "# hive-consensus";

/** The one hook hive installs: an announce-only pre-commit wrapper. */
export const HOOKS = ["pre-commit"];

/** Hooks 1.4.x installed to intercept commits. 1.5 removes them on init. */
export const RETIRED_HOOKS = ["pre-merge-commit", "reference-transaction"];

/** Suffix of the foreign hook hive chains after itself. */
export const PREVIOUS_SUFFIX = "hive-consensus-previous";

/** Suffix used by 1.4.0 and earlier. Never chained, always cleaned up. */
export const LEGACY_SUFFIX = "hive-previous";

/**
 * A hook invocation runs at most this many wrappers: the hive shim (1) plus
 * one previous hook it chains (2). Anything deeper is flattened by init, so a
 * foreign wrapper that shuffles previous files cannot grow a loop.
 */
export const MAX_CHAIN_DEPTH = 2;

/** A wrapper chain deeper than this is treated as a loop instead of walking it. */
const CHAIN_WALK_LIMIT = 8;

const SNIPPET = [
  "<!-- hive-consensus:start -->",
  "## Consensus (hive)",
  "",
  "This repository uses hive for agent consensus. State lives in git refs",
  "(refs/hive/v1/**) and in .hive/lessons; there is no server.",
  "",
  "- Consensus is a shared announcement board plus collective memory: everyone",
  "  sees who is doing what, which files they are writing, and what was learned.",
  "- Before editing, announce the paths you are writing:",
  "  hive guard <path> --task <what you are doing>. It always succeeds; other",
  "  agents may be writing the same paths. Announcements expire after 5 minutes.",
  "- Check the shared state with hive board, and keep long tasks fresh with hive renew.",
  "- Commit normally: the pre-commit hook announces the changed files and never",
  "  blocks. merge-on-commit three-way merges concurrent edits at commit time.",
  "- When done: hive release (only clears your own announcements).",
  "- Record what you learned: hive lesson add --scope <glob> --evidence <ref> <text>",
  "- Need prior knowledge about a path? hive recall <path>",
  "<!-- hive-consensus:end -->",
].join("\n");

/**
 * The pre-commit hook announces by default: the staged paths and one commit_announce
 * event are written by `hive hook pre-commit`, and the commit continues. The single
 * exception is opt-in: a worker that exports HIVE_TASK_ID + HIVE_TASK_SCOPE gets a
 * hard task boundary, and an out-of-scope staged path refuses the commit (exit 1).
 * Otherwise the hook resolves the CLI like the merge-on-commit hook does
 * (repository node_modules/.bin, then PATH, then npx --yes hive-consensus@latest),
 * prints the concrete reason when all three fail, and stays fail-open. The hook
 * it replaced (merge-on-commit, normally) is chained after it, so that tool keeps
 * running exactly as before.
 *
 * Two hard stops keep a wrapper chain finite:
 * - init refuses to chain a file that would take the chain past
 *   MAX_CHAIN_DEPTH or that already loops back to hive;
 * - the generated shim breaks a chain that reaches it a second time by skipping
 *   the announcement (exit 0), never by blocking the commit.
 */
const SHIM = `#!/bin/sh
# hive-consensus
# Announce-only pre-commit: reports the staged paths on the consensus board and
# never blocks the commit, except when an explicit task scope (HIVE_TASK_ID and
# HIVE_TASK_SCOPE) refuses an out-of-scope staged path. The hook this one replaced
# is chained after it.
# Portable: the CLI is resolved at run time, never pinned to one machine:
# repository node_modules, then PATH, then npx --yes hive-consensus@latest.
# Fail-open: if none of them resolves, the reason is printed and the commit proceeds.

hook_chain_depth=\${HIVE_HOOK_CHAIN_DEPTH:-0}
case "$hook_chain_depth" in
  ""|*[!0-9]*) hook_chain_depth=0 ;;
esac
if [ "$hook_chain_depth" -ge 2 ]; then
  echo "[hive] the pre-commit hook chain loops back to hive-consensus; skipping the commit announcement." >&2
  exit 0
fi
HIVE_HOOK_CHAIN_DEPTH=$((hook_chain_depth + 1))
export HIVE_HOOK_CHAIN_DEPTH

run_hive() {
  root=$(git rev-parse --show-toplevel 2>/dev/null) || root=
  if [ -n "$root" ] && [ -x "$root/node_modules/.bin/hive-consensus" ]; then
    "$root/node_modules/.bin/hive-consensus" hook pre-commit "$@"
    return $?
  fi
  if [ -n "$root" ] && [ -x "$root/node_modules/.bin/hive" ]; then
    "$root/node_modules/.bin/hive" hook pre-commit "$@"
    return $?
  fi
  if command -v hive-consensus >/dev/null 2>&1; then
    hive-consensus hook pre-commit "$@"
    return $?
  fi
  if command -v hive >/dev/null 2>&1; then
    hive hook pre-commit "$@"
    return $?
  fi
  # Same last resort as the merge-on-commit hook: npx may fetch the package once
  # when it is neither installed in the repository nor on PATH.
  if command -v npx >/dev/null 2>&1; then
    output=$(npm_config_loglevel=silent npx --yes hive-consensus@latest hook pre-commit "$@" 2>&1)
    status=$?
    if [ "$status" -eq 0 ]; then
      [ -n "$output" ] && printf '%s\\n' "$output" >&2
      return 0
    fi
    printf '%s\\n' "$output" >&2
    if [ "$status" -eq 1 ]; then
      # The only status the shim must not swallow: an explicit task-scope refusal.
      return 1
    fi
    echo "[hive] npx could not run hive-consensus for the pre-commit announcement (network or registry failure); the commit continues." >&2
    return 0
  fi
  echo "[hive] pre-commit announcement skipped: hive-consensus is not in node_modules, not on PATH, and npx is unavailable." >&2
  echo "[hive] the commit continues; install hive-consensus and run hive init." >&2
  return 0
}

# An announcement must never block a commit. The one exception is an explicit task
# scope refusal (exit 1): propagate it so git aborts the commit. Every other status,
# including a CLI that failed to run, stays fail-open.
run_hive "$@"
status=$?
if [ "$status" -eq 1 ]; then
  exit 1
fi
previous="$(dirname "$0")/__HOOK__.__PREVIOUS__"
if [ -x "$previous" ]; then
  "$previous" "$@"
  exit $?
fi
exit 0
`;

function shim(hookName) {
  return SHIM.replaceAll("__HOOK__", hookName).replaceAll("__PREVIOUS__", PREVIOUS_SUFFIX);
}

function isHiveHook(hooksDir, name) {
  try {
    return fs.readFileSync(path.join(hooksDir, name), "utf8").includes(MARKER);
  } catch {
    return false;
  }
}

/**
 * Sibling hook files a wrapper mentions by path, so a chain can be followed
 * without pretending to parse sh. Names are only returned when the file
 * actually exists in the hooks directory.
 */
function referencedHooks(hooksDir, text) {
  const names = [];
  for (const match of text.matchAll(/\/([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
    const name = match[1];
    if (names.includes(name)) continue;
    try {
      if (!fs.statSync(path.join(hooksDir, name)).isFile()) continue;
    } catch {
      continue;
    }
    names.push(name);
  }
  return names;
}

/**
 * Walk the wrapper chain git would execute for one hook: the hook file, then
 * every sibling wrapper it references by name. A repeated file, a self
 * reference or a chain that never ends within CHAIN_WALK_LIMIT counts as a
 * loop. The chain is reported in execution order, together with the files that
 * carry the hive marker.
 */
export function analyzeHookChain(hooksDir, hookName) {
  const files = [];
  const seen = new Set();
  const queue = [hookName];
  let cycle = false;
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) {
      cycle = true;
      break;
    }
    if (files.length >= CHAIN_WALK_LIMIT) {
      cycle = true;
      break;
    }
    let text;
    try {
      text = fs.readFileSync(path.join(hooksDir, name), "utf8");
    } catch {
      continue;
    }
    seen.add(name);
    files.push(name);
    for (const ref of referencedHooks(hooksDir, text)) {
      if (ref === name) {
        cycle = true;
        break;
      }
      queue.push(ref);
    }
    if (cycle) break;
  }
  return {
    files,
    cycle,
    depth: files.length,
    hiveFiles: files.filter((name) => isHiveHook(hooksDir, name)),
  };
}

function writeShim(hooksDir, hookName, file) {
  fs.writeFileSync(file, shim(hookName));
  fs.chmodSync(file, 0o755);
}

function dropFile(file) {
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file, { force: true });
  return true;
}

function previousPath(hooksDir, hookName, suffix) {
  return path.join(hooksDir, hookName + "." + suffix);
}

function installHook(hooksDir, hookName, force) {
  fs.mkdirSync(hooksDir, { recursive: true });
  const target = path.join(hooksDir, hookName);
  const previousPathQualified = previousPath(hooksDir, hookName, PREVIOUS_SUFFIX);
  const legacyPath = previousPath(hooksDir, hookName, LEGACY_SUFFIX);
  const warnings = [];
  let previous = null;
  let mode = "created";

  // 1.4.0 and earlier used an unversioned backup ("<hook>.hive-previous"). It is
  // ours, it is not chained by 1.5, and stale copies are exactly what let the
  // alternating-init repro build a loop, so init always removes it.
  if (dropFile(legacyPath)) {
    warnings.push(
      "removed legacy " + path.basename(legacyPath) +
        " (unversioned previous hooks are not chained; re-run the other tool's init to chain it again)",
    );
  }

  if (force) {
    dropFile(previousPathQualified);
    writeShim(hooksDir, hookName, target);
    return { hook: hookName, installed: target, previous: null, mode: "forced", warnings };
  }

  if (!fs.existsSync(target)) {
    writeShim(hooksDir, hookName, target);
    return { hook: hookName, installed: target, previous: null, mode, warnings };
  }

  const chain = analyzeHookChain(hooksDir, hookName);
  const topIsHive = isHiveHook(hooksDir, hookName);
  const unsafe = chain.cycle || chain.depth > MAX_CHAIN_DEPTH;

  // Our shim is already on top: refresh it. Keep chaining one previous hook only
  // when the resulting chain stays within MAX_CHAIN_DEPTH and has no loop.
  if (topIsHive) {
    if (unsafe) {
      if (dropFile(previousPathQualified)) {
        warnings.push(
          "dropped " + path.basename(previousPathQualified) + " so the hook chain stays at most " +
            MAX_CHAIN_DEPTH + " deep" + (chain.cycle ? " (the chain loops)" : ""),
        );
      }
      writeShim(hooksDir, hookName, target);
      return { hook: hookName, installed: target, previous: null, mode: "updated", warnings };
    }
    if (isHiveHook(hooksDir, path.basename(previousPathQualified))) {
      dropFile(previousPathQualified);
      warnings.push("dropped " + path.basename(previousPathQualified) + ": a hive shim cannot be chained to itself");
    } else if (fs.existsSync(previousPathQualified)) {
      previous = previousPathQualified;
    }
    writeShim(hooksDir, hookName, target);
    return { hook: hookName, installed: target, previous, mode: "updated", warnings };
  }

  // A foreign wrapper already wraps a hive shim. Do not stack another wrapper on
  // top: refresh the inner shim in place so the chain stays two wrappers deep
  // (foreign -> hive) and the foreign tool keeps working.
  if (chain.hiveFiles.length > 0) {
    const inner = chain.hiveFiles.filter((name) => name !== hookName);
    const loopsInside = inner.some((name) => path.basename(name) === path.basename(previousPathQualified));
    if (!unsafe && !loopsInside) {
      for (const name of inner) writeShim(hooksDir, hookName, path.join(hooksDir, name));
      if (dropFile(previousPathQualified)) {
        warnings.push("removed stale " + path.basename(previousPathQualified) + " (the chain already has its previous hook)");
      }
      return { hook: hookName, installed: target, previous: null, mode: "kept-chain", warnings };
    }
    dropFile(previousPathQualified);
    writeShim(hooksDir, hookName, target);
    warnings.push(
      "replaced the existing hook chain (" + chain.files.join(" -> ") + "): " +
        (chain.cycle ? "it loops" : "it would exceed depth " + MAX_CHAIN_DEPTH) +
        "; re-run the other tool's init to chain it again",
    );
    return { hook: hookName, installed: target, previous: null, mode: "flattened", warnings };
  }

  // A foreign hook that does not involve hive. Chain it only when the resulting
  // chain is exactly two wrappers deep (hive -> that hook); otherwise flatten it,
  // because stacking on top of an existing chain is how loops grow.
  if (!unsafe && chain.depth === 1) {
    dropFile(previousPathQualified);
    fs.renameSync(target, previousPathQualified);
    fs.chmodSync(previousPathQualified, 0o755);
    writeShim(hooksDir, hookName, target);
    return { hook: hookName, installed: target, previous: previousPathQualified, mode: "chained", warnings };
  }

  dropFile(previousPathQualified);
  writeShim(hooksDir, hookName, target);
  warnings.push(
    "replaced the existing hook chain (" + chain.files.join(" -> ") + "): " +
      (chain.cycle ? "it loops" : "it would exceed depth " + MAX_CHAIN_DEPTH) +
      "; re-run the other tool's init to chain it again",
  );
  return { hook: hookName, installed: target, previous: null, mode: "flattened", warnings };
}

/**
 * Remove a hook that hive-consensus no longer installs. A hive shim is unwrapped:
 * the hook it chained is restored as the hook, or the file is deleted when there
 * was none. Foreign hooks are left untouched.
 */
function cleanupRetiredHook(hooksDir, hookName) {
  const target = path.join(hooksDir, hookName);
  const qualified = previousPath(hooksDir, hookName, PREVIOUS_SUFFIX);
  const legacy = previousPath(hooksDir, hookName, LEGACY_SUFFIX);
  const warnings = [];
  let action = "none";
  let previous = null;

  if (fs.existsSync(target) && isHiveHook(hooksDir, hookName)) {
    const candidates = [qualified, legacy].filter((file) => fs.existsSync(file) && !isHiveHook(hooksDir, path.basename(file)));
    if (candidates.length > 0) {
      previous = candidates[0];
      fs.copyFileSync(previous, target);
      fs.chmodSync(target, 0o755);
      action = "restored";
    } else {
      fs.rmSync(target, { force: true });
      action = "removed";
    }
  }

  for (const file of [qualified, legacy]) {
    if (dropFile(file) && action === "none") {
      warnings.push("removed stale " + path.basename(file) + " (hive-consensus no longer installs " + hookName + ")");
    }
  }
  return { hook: hookName, installed: target, previous, action, warnings };
}

function ensureAgentsSection(repo) {
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    const file = path.join(repo.top, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    if (text.includes("<!-- hive-consensus:start -->")) return { file, changed: false };
    fs.writeFileSync(file, text.replace(/\s*$/, "") + "\n\n" + SNIPPET);
    return { file, changed: true };
  }
  const file = path.join(repo.top, "AGENTS.md");
  fs.writeFileSync(file, SNIPPET);
  return { file, changed: true };
}

function ensureIgnored(repo) {
  const file = path.join(repo.top, ".gitignore");
  const line = ".hive/events.jsonl";
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (current.split("\n").some((entry) => entry.trim() === line)) return false;
  fs.writeFileSync(file, current.replace(/\s*$/, "") + (current ? "\n" : "") + line + "\n");
  return true;
}

/**
 * Install the announce-only pre-commit hook, remove the retired interception
 * hooks, write the directory/AGENTS/.gitignore state and the portable install
 * record. Idempotent. --pin is the only way an absolute path reaches config.json.
 *
 * Hook installation is chain-aware: it never creates a chain deeper than
 * MAX_CHAIN_DEPTH, never chains a wrapper that loops back to hive, and removes
 * the unversioned backups left by 1.4.0 and earlier.
 */
export function init(repo, { force = false, pin = null } = {}) {
  ensureState(repo);
  const hooksDir = path.join(repo.gitDir, "hooks");
  const results = [];
  for (const hookName of HOOKS) results.push(installHook(hooksDir, hookName, force));
  for (const hookName of RETIRED_HOOKS) results.push(cleanupRetiredHook(hooksDir, hookName));
  const agents = ensureAgentsSection(repo);
  const ignored = ensureIgnored(repo);
  const config = writeConfig(repo, { pin });
  return { results, agents, ignored, config };
}