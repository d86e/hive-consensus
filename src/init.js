import fs from "node:fs";
import path from "node:path";
import { writeConfig } from "./config.js";
import { ensureState } from "./repo.js";

const MARKER = "# hive-consensus";

/** Every hook hive installs, in the order git runs them for a commit. */
export const HOOKS = ["pre-commit", "pre-merge-commit", "reference-transaction"];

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
  "## Coordination (hive)",
  "",
  "This repository uses hive for agent coordination. State lives in git refs",
  "(refs/hive/v1/**) and in .hive/lessons; there is no server.",
  "",
  "- Before editing files, claim them: hive claim <path> --task <what you are doing>",
  "- Exit code 2 means someone else holds it: run hive board and pick other work",
  "- Renew long tasks: hive renew (default lease is 5 minutes)",
  "- When done: hive release",
  "- Record what you learned: hive lesson add --scope <glob> --evidence <ref> <text>",
  "- Need prior knowledge about a path? hive recall <path>",
  "<!-- hive-consensus:end -->",
].join("\n");

/**
 * The hook must survive a moved clone, another node and a global install, so it
 * resolves the CLI at commit time instead of embedding this checkout:
 * repository node_modules, then PATH, then npx (which may download the package).
 * Nothing here is a machine path; the previous hook is found next to this one.
 *
 * hive is a gate, so it runs before the hook it replaced. Other tools install
 * themselves the other way round (previous first, then itself), so the normal
 * order is: hive -> tool. The previous file is tool-name qualified
 * ("<hook>.hive-consensus-previous") and is the only file this shim chains.
 *
 * Two hard stops keep a wrapper chain finite:
 * - init refuses to chain a file that would take the chain past
 *   MAX_CHAIN_DEPTH or that already loops back to hive;
 * - the generated shim refuses to run when it is already two hive shims deep,
 *   so a foreign tool re-pointing its own previous file cannot fork forever.
 *
 * An unresolvable CLI is fail-closed: the hook exits 1 with a repair command
 * instead of letting the commit through unchecked. HIVE_DISABLE=1 is handled by
 * the CLI itself (and recorded as a commit_bypass event); it cannot be used when
 * the CLI cannot be resolved at all - use --no-verify for that one-off.
 */
const SHIM = `#!/bin/sh
# hive-consensus
# Portable: the CLI is resolved at run time, never pinned to one machine.
# Fail-closed: if it cannot be resolved, the hook refuses instead of skipping.

# Break a hook loop: hive never runs more than two shims deep, so a foreign
# wrapper that chains back here terminates instead of forking forever.
hook_chain_depth=\${HIVE_HOOK_CHAIN_DEPTH:-0}
case "$hook_chain_depth" in
  ""|*[!0-9]*) hook_chain_depth=0 ;;
esac
if [ "$hook_chain_depth" -ge 2 ]; then
  echo "[hive] the __HOOK__ hook chain loops back to hive-consensus; refusing to recurse." >&2
  echo "[hive] fix: run: hive init (or remove the stale __HOOK__.*-previous wrapper)." >&2
  exit 1
fi
HIVE_HOOK_CHAIN_DEPTH=$((hook_chain_depth + 1))
export HIVE_HOOK_CHAIN_DEPTH

run_hive() {
  root=$(git rev-parse --show-toplevel 2>/dev/null) || root=
  if [ -n "$root" ] && [ -x "$root/node_modules/.bin/hive-consensus" ]; then
    "$root/node_modules/.bin/hive-consensus" hook __HOOK__ "$@"
    return $?
  fi
  if [ -n "$root" ] && [ -x "$root/node_modules/.bin/hive" ]; then
    "$root/node_modules/.bin/hive" hook __HOOK__ "$@"
    return $?
  fi
  if command -v hive-consensus >/dev/null 2>&1; then
    hive-consensus hook __HOOK__ "$@"
    return $?
  fi
  if command -v hive >/dev/null 2>&1; then
    hive hook __HOOK__ "$@"
    return $?
  fi
  if command -v npx >/dev/null 2>&1; then
    # --yes keeps the fallback non-interactive; npm noise is silenced so only
    # the tool output is replayed. A failed download is not a skip: the gate
    # stays closed and the user gets the repair command below.
    output=$(npm_config_loglevel=silent npx --yes hive-consensus@latest hook __HOOK__ "$@" 2>&1)
    status=$?
    if [ "$status" -eq 0 ]; then
      [ -n "$output" ] && echo "$output" >&2
      return 0
    fi
    case "$output" in
      *"[hive]"*)
        echo "$output" >&2
        return "$status"
        ;;
    esac
    echo "[hive] npx could not run hive-consensus for the __HOOK__ hook (network or registry failure)." >&2
    echo "[hive] fix: npm install --save-dev hive-consensus, then run: hive init" >&2
    echo "[hive] refusing to skip the lease check (fail-closed); one-off override: git commit --no-verify" >&2
    return 1
  fi
  echo "[hive] the __HOOK__ hook cannot run: hive-consensus is not in node_modules, not on PATH, and npx is unavailable." >&2
  echo "[hive] fix: npm install --save-dev hive-consensus (or install it globally), then run: hive init" >&2
  echo "[hive] refusing to skip the lease check (fail-closed); one-off override: git commit --no-verify" >&2
  return 1
}

__BUFFER__
__RUN__
previous="$(dirname "$0")/__HOOK__.hive-consensus-previous"
if [ -x "$previous" ]; then
  "$previous" "$@"__REDIRECT__
  exit $?
fi
exit 0
`;

function shim(hookName) {
  const referenceTransaction = hookName === "reference-transaction";
  // reference-transaction receives the ref updates on stdin; buffer it so both
  // hive and a chained previous hook see the same input. Hive's own refs
  // (refs/hive/**, refs/notes/**) never carry a refs/heads/ line, so the CLI is
  // only resolved when the transaction can actually land source changes. This
  // keeps "hive claim/release/board" working even when the hook CLI cannot be
  // resolved (and avoids a node process per state ref write).
  const buffer = referenceTransaction
    ? [
        'stdin_copy="/tmp/hive-ref-tx.$$' + '"',
        'cat > "$stdin_copy" || { echo "[hive] cannot buffer the reference-transaction input; refusing (fail-closed)" >&2; exit 1; }',
        "trap 'rm -f \"$stdin_copy\"' EXIT",
        "has_branch=0",
        'while IFS= read -r line; do',
        '  case "$line" in',
        '    *" refs/heads/"*) has_branch=1 ;;',
        '  esac',
        'done < "$stdin_copy"',
      ].join("\n")
    : "";
  const run = referenceTransaction
    ? [
        'if [ "$has_branch" -eq 1 ]; then',
        '  run_hive "$@" < "$stdin_copy"',
        '  status=$?',
        '  if [ "$status" -ne 0 ]; then exit "$status"; fi',
        "fi",
      ].join("\n")
    : [
        'run_hive "$@"',
        'status=$?',
        'if [ "$status" -ne 0 ]; then exit "$status"; fi',
      ].join("\n");
  const redirect = referenceTransaction ? ' < "$stdin_copy"' : "";
  // Function replacements: a plain replacement string would expand "$$" in the
  // buffered stdin path to "$".
  return SHIM.replaceAll("__HOOK__", hookName)
    .replace("__BUFFER__", () => buffer)
    .replace("__RUN__", () => run)
    .replaceAll("__REDIRECT__", () => redirect);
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

function installHook(hooksDir, hookName, force) {
  fs.mkdirSync(hooksDir, { recursive: true });
  const target = path.join(hooksDir, hookName);
  const previousPath = path.join(hooksDir, hookName + "." + PREVIOUS_SUFFIX);
  const legacyPath = path.join(hooksDir, hookName + "." + LEGACY_SUFFIX);
  const warnings = [];
  let previous = null;
  let mode = "created";

  // 1.4.0 and earlier used an unversioned backup ("<hook>.hive-previous"). It is
  // ours, it is not chained by 1.4.1, and stale copies are exactly what let the
  // alternating-init repro build a loop, so init always removes it.
  if (dropFile(legacyPath)) {
    warnings.push(
      "removed legacy " + path.basename(legacyPath) +
        " (unversioned previous hooks are not chained; re-run the other tool's init to chain it again)",
    );
  }

  if (force) {
    dropFile(previousPath);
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
      if (dropFile(previousPath)) {
        warnings.push(
          "dropped " + path.basename(previousPath) + " so the hook chain stays at most " +
            MAX_CHAIN_DEPTH + " deep" + (chain.cycle ? " (the chain loops)" : ""),
        );
      }
      writeShim(hooksDir, hookName, target);
      return { hook: hookName, installed: target, previous: null, mode: "updated", warnings };
    }
    if (isHiveHook(hooksDir, path.basename(previousPath))) {
      dropFile(previousPath);
      warnings.push("dropped " + path.basename(previousPath) + ": a hive shim cannot be chained to itself");
    } else if (fs.existsSync(previousPath)) {
      previous = previousPath;
    }
    writeShim(hooksDir, hookName, target);
    return { hook: hookName, installed: target, previous, mode: "updated", warnings };
  }

  // A foreign wrapper already wraps a hive shim. Do not stack another wrapper on
  // top: refresh the inner shim in place so the chain stays two wrappers deep
  // (foreign -> hive) and the foreign tool keeps working.
  if (chain.hiveFiles.length > 0) {
    const inner = chain.hiveFiles.filter((name) => name !== hookName);
    const loopsInside = inner.some((name) => path.basename(name) === path.basename(previousPath));
    if (!unsafe && !loopsInside) {
      for (const name of inner) writeShim(hooksDir, hookName, path.join(hooksDir, name));
      if (dropFile(previousPath)) {
        warnings.push("removed stale " + path.basename(previousPath) + " (the chain already has its previous hook)");
      }
      return { hook: hookName, installed: target, previous: null, mode: "kept-chain", warnings };
    }
    dropFile(previousPath);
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
    dropFile(previousPath);
    fs.renameSync(target, previousPath);
    fs.chmodSync(previousPath, 0o755);
    writeShim(hooksDir, hookName, target);
    return { hook: hookName, installed: target, previous: previousPath, mode: "chained", warnings };
  }

  dropFile(previousPath);
  writeShim(hooksDir, hookName, target);
  warnings.push(
    "replaced the existing hook chain (" + chain.files.join(" -> ") + "): " +
      (chain.cycle ? "it loops" : "it would exceed depth " + MAX_CHAIN_DEPTH) +
      "; re-run the other tool's init to chain it again",
  );
  return { hook: hookName, installed: target, previous: null, mode: "flattened", warnings };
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
 * Install the hooks, directories, the AGENTS.md section and the portable install
 * record. Idempotent. --pin is the only way an absolute path reaches config.json.
 *
 * Hook installation is chain-aware: it never creates a chain deeper than
 * MAX_CHAIN_DEPTH, never chains a wrapper that loops back to hive, and removes
 * the unversioned backups left by 1.4.0 and earlier.
 */
export function init(repo, { force = false, pin = null } = {}) {
  ensureState(repo);
  const results = HOOKS.map((hookName) => installHook(path.join(repo.gitDir, "hooks"), hookName, force));
  const agents = ensureAgentsSection(repo);
  const ignored = ensureIgnored(repo);
  const config = writeConfig(repo, { pin });
  return { results, agents, ignored, config };
}
