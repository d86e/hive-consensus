import fs from "node:fs";
import path from "node:path";
import { writeConfig } from "./config.js";
import { ensureState } from "./repo.js";

const MARKER = "# hive-consensus";

/** Every hook hive installs, in the order git runs them for a commit. */
export const HOOKS = ["pre-commit", "pre-merge-commit", "reference-transaction"];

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
 * hive is a gate, so it runs before any hook it replaced. merge-on-commit
 * installs itself the other way round (previous first, then itself), so in both
 * install orders the order is: hive -> merge-on-commit.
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
previous="$(dirname "$0")/__HOOK__.hive-previous"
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

function installHook(hooksDir, hookName, force) {
  fs.mkdirSync(hooksDir, { recursive: true });
  const target = path.join(hooksDir, hookName);
  const backup = path.join(hooksDir, hookName + ".hive-previous");
  let previous = null;

  if (fs.existsSync(target)) {
    const existing = fs.readFileSync(target, "utf8");
    if (!existing.includes(MARKER)) {
      if (force) {
        fs.rmSync(target, { force: true });
      } else {
        fs.rmSync(backup, { force: true });
        fs.renameSync(target, backup);
        fs.chmodSync(backup, 0o755);
        previous = backup;
      }
    } else if (fs.existsSync(backup)) {
      previous = backup;
    }
  }

  fs.writeFileSync(target, shim(hookName));
  fs.chmodSync(target, 0o755);
  return { hook: hookName, installed: target, previous };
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
 */
export function init(repo, { force = false, pin = null } = {}) {
  ensureState(repo);
  const results = HOOKS.map((hookName) => installHook(path.join(repo.gitDir, "hooks"), hookName, force));
  const agents = ensureAgentsSection(repo);
  const ignored = ensureIgnored(repo);
  const config = writeConfig(repo, { pin });
  return { results, agents, ignored, config };
}
