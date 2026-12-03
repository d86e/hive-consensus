import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CLI = path.resolve(import.meta.dirname, "..", "bin", "hive.js");

export function git(cwd, args, options = {}) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", ...options });
  if (result.status !== 0 && !options.allowFail) {
    throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || result.stdout));
  }
  return result.stdout.trim();
}

export function hive(cwd, args, { agent, env } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...(agent ? { HIVE_AGENT: agent } : {}), ...(env || {}) },
  });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

export function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hive-test-"));
  git(dir, ["init", "-q", "."]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "auth.ts"), "auth\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  const init = hive(dir, ["init"]);
  if (init.status !== 0) throw new Error("hive init failed: " + init.stderr);
  return dir;
}

export function write(dir, file, content) {
  const abs = path.join(dir, file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

export function board(dir) {
  return JSON.parse(hive(dir, ["board", "--json"]).stdout);
}
