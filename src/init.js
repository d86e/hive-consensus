import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureState, writeJson } from "./repo.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "bin", "hive.js");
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
 * hive is a gate, so it runs before any hook it replaced. merge-on-commit
 * installs itself the other way round (previous first, then itself), so in both
 * install orders the order is: hive -> merge-on-commit.
 */
function shim(hookName, previousPath) {
  const lines = ["#!/bin/sh", MARKER];
  lines.push(JSON.stringify(process.execPath) + " " + JSON.stringify(CLI) + " hook " + hookName + " \"$@\"");
  lines.push("status=$?");
  lines.push("if [ $status -ne 0 ]; then exit $status; fi");
  if (previousPath) {
    lines.push("if [ -x " + JSON.stringify(previousPath) + " ]; then");
    lines.push("  " + JSON.stringify(previousPath) + " \"$@\"");
    lines.push("  exit $?");
    lines.push("fi");
  }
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

  fs.writeFileSync(target, shim(hookName, previous));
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

/** Install hooks, directories and the AGENTS.md section. Idempotent. */
export function init(repo, { force = false } = {}) {
  ensureState(repo);
  const results = [installHook(path.join(repo.gitDir, "hooks"), "pre-commit", force)];
  const agents = ensureAgentsSection(repo);
  const ignored = ensureIgnored(repo);
  writeJson(path.join(repo.stateDir, "config.json"), {
    version: 1,
    installedAt: new Date().toISOString(),
    cli: CLI,
    node: process.execPath,
  });
  return { results, agents, ignored };
}
