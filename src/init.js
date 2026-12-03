import fs from "node:fs";
import path from "node:path";
import { writeConfig } from "./config.js";
import { ensureState } from "./repo.js";

const MARKER = "# hive-consensus";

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
 */
function shim(hookName) {
  const lines = ["#!/bin/sh", MARKER];
  lines.push("# Portable: the CLI is resolved at run time, never pinned to one machine.");
  lines.push("");
  lines.push("run_hive() {");
  lines.push('  root=$(git rev-parse --show-toplevel 2>/dev/null) || root=');
  lines.push('  if [ -n "$root" ] && [ -x "$root/node_modules/.bin/hive-consensus" ]; then');
  lines.push('    "$root/node_modules/.bin/hive-consensus" hook ' + hookName + ' "$@"');
  lines.push("    return $?");
  lines.push("  fi");
  lines.push('  if [ -n "$root" ] && [ -x "$root/node_modules/.bin/hive" ]; then');
  lines.push('    "$root/node_modules/.bin/hive" hook ' + hookName + ' "$@"');
  lines.push("    return $?");
  lines.push("  fi");
  lines.push("  if command -v hive-consensus >/dev/null 2>&1; then");
  lines.push("    hive-consensus hook " + hookName + ' "$@"');
  lines.push("    return $?");
  lines.push("  fi");
  lines.push("  if command -v hive >/dev/null 2>&1; then");
  lines.push("    hive hook " + hookName + ' "$@"');
  lines.push("    return $?");
  lines.push("  fi");
  lines.push("  if command -v npx >/dev/null 2>&1; then");
  lines.push("    # --yes keeps the fallback non-interactive; npm noise is silenced so only");
  lines.push("    # the tool's own output is replayed. A failed download must not block a");
  lines.push("    # commit, so it degrades to the same skip as an absent install.");
  lines.push('    output=$(npm_config_loglevel=silent npx --yes hive-consensus@latest hook ' + hookName + ' "$@" 2>&1)');
  lines.push("    status=$?");
  lines.push('    if [ "$status" -eq 0 ]; then');
  lines.push('      [ -n "$output" ] && printf \'%s\\n\' "$output" >&2');
  lines.push("      return 0");
  lines.push("    fi");
  lines.push('    case "$output" in');
  lines.push('      *"[hive]"*)');
  lines.push('        printf \'%s\\n\' "$output" >&2');
  lines.push('        return "$status"');
  lines.push("        ;;");
  lines.push("    esac");
  lines.push('    echo "hive-consensus could not be resolved through npx; skipping its pre-commit check" >&2');
  lines.push("    return 0");
  lines.push("  fi");
  lines.push('  echo "hive-consensus not found; skipping its pre-commit check" >&2');
  lines.push("  return 0");
  lines.push("}");
  lines.push("");
  lines.push('run_hive "$@"');
  lines.push("status=$?");
  lines.push('if [ "$status" -ne 0 ]; then exit "$status"; fi');
  lines.push('previous="$(dirname "$0")/' + hookName + '.hive-previous"');
  lines.push('if [ -x "$previous" ]; then');
  lines.push('  "$previous" "$@"');
  lines.push("  exit $?");
  lines.push("fi");
  lines.push("exit 0");
  return lines.join("\n") + "\n";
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
 * Install the hook, directories, the AGENTS.md section and the portable install
 * record. Idempotent. --pin is the only way an absolute path reaches config.json.
 */
export function init(repo, { force = false, pin = null } = {}) {
  ensureState(repo);
  const results = [installHook(path.join(repo.gitDir, "hooks"), "pre-commit", force)];
  const agents = ensureAgentsSection(repo);
  const ignored = ensureIgnored(repo);
  const config = writeConfig(repo, { pin });
  return { results, agents, ignored, config };
}
