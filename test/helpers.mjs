import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CLI = path.resolve(import.meta.dirname, "..", "bin", "hive.js");

/** Path of the portable install record inside a test repository. */
export const CONFIG = path.join(".hive", "config.json");

export function git(cwd, args, options = {}) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", ...options });
  if (result.status !== 0 && !options.allowFail) {
    throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || result.stdout));
  }
  return result.stdout.trim();
}

/**
 * The ambient identity must not leak into a test: a checkout that runs tests
 * from inside a Hive worker inherits HIVE_AGENT/HIVE_INSTANCE, and a leaked
 * instance would make a claim announce itself under that instance. Tests that
 * need an identity pass it explicitly.
 */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  delete env.HIVE_AGENT;
  delete env.HIVE_INSTANCE;
  delete env.HIVE_DISABLE;
  return { ...env, ...extra };
}

export function hive(cwd, args, { agent, env } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv({ ...(agent ? { HIVE_AGENT: agent } : {}), ...(env || {}) }),
  });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

/** Same as hive(), but non-blocking, so one test can run several processes at once. */
export function hiveAsync(cwd, args, { agent, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env: cleanEnv({ ...(agent ? { HIVE_AGENT: agent } : {}), ...(env || {}) }),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * A repository-local install so the installed git hooks resolve hive
 * without the network, exactly as it would from node_modules in a real checkout.
 */
export function installLocalHive(dir) {
  const bin = path.join(dir, "node_modules", ".bin", "hive-consensus");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(CLI) + ' "$@"\n');
  fs.chmodSync(bin, 0o755);
  return bin;
}

export function readConfig(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, CONFIG), "utf8"));
}

export function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hive-test-"));
  git(dir, ["init", "-q", "-b", "main", "."]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(dir, "src", "auth.ts"), "auth\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  const init = hive(dir, ["init"]);
  if (init.status !== 0) throw new Error("hive init failed: " + init.stderr);
  installLocalHive(dir);
  // Commit the install artifacts with the hook bypassed, so every test starts
  // from a clean tree without a setup commit polluting events or the board.
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "hive init", "--no-verify"]);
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
export function readEvents(dir) {
  const file = path.join(dir, ".hive", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split(String.fromCharCode(10))
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** git commit with a controlled environment; returns the raw result, failures included. */
export function gitCommit(dir, message, env = {}, args = []) {
  return spawnSync("git", ["commit", "-qm", message, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: cleanEnv(env),
  });
}

export function head(dir) {
  return git(dir, ["rev-parse", "HEAD"]);
}

export const LEASE_NS = "refs/hive/v1/lease";

/** The lease blob for one key, or null. */
export function readLease(dir, key) {
  const ref = LEASE_NS + "/" + key + "/__key__";
  const result = spawnSync("git", ["cat-file", "blob", ref], { cwd: dir, encoding: "utf8" });
  if (result.status !== 0) return null;
  return JSON.parse(result.stdout);
}

/** Write a lease blob directly, bypassing hive (used to plant expired leases). */
export function putLease(dir, key, lease) {
  const ref = LEASE_NS + "/" + key + "/__key__";
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: dir,
    encoding: "utf8",
    input: JSON.stringify(lease),
  }).stdout.trim();
  git(dir, ["update-ref", ref, blob]);
  return blob;
}

export function leaseKeys(dir) {
  const raw = spawnSync("git", ["for-each-ref", LEASE_NS, "--format=%(refname)"], { cwd: dir, encoding: "utf8" });
  return (raw.stdout || "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((ref) => ref.slice((LEASE_NS + "/").length, -"/__key__".length));
}

/**
 * A git wrapper on PATH that pauses one call long enough to interleave another
 * process. `match` is "delete" (update-ref -d) or "stdin" (update-ref --stdin).
 */
export function gitWrapper(match, delayMs = 800) {
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hive-gitwrap-"));
  const guard = match === "delete"
    ? '[ "$1" = "update-ref" ] && [ "$2" = "-d" ]'
    : '[ "$1" = "update-ref" ] && [ "$2" = "--stdin" ]';
  const parked = path.join(dir, "parked");
  const script = [
    "#!/bin/sh",
    guard + " && { : > " + JSON.stringify(parked) + "; sleep " + delayMs / 1000 + "; }",
    'exec "' + realGit + '" "$@"',
    "",
  ].join("\n");
  const file = path.join(dir, "git");
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return dir;
}

/** Wait until a gitWrapper has parked its delayed call. */
export async function waitForParked(wrapperDir, timeoutMs = 8000) {
  const parked = path.join(wrapperDir, "parked");
  const started = Date.now();
  while (!fs.existsSync(parked)) {
    if (Date.now() - started > timeoutMs) throw new Error("git wrapper never parked");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Absolute path of the real git binary (for tests that replace PATH). */
export function realGit() {
  return spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
}

/**
 * A PATH directory with the standard tools the hooks need but no hive CLI
 * (git, plus the POSIX utilities the installed sh hooks call).
 */
export function toolsWithoutHive(dir) {
  const bin = path.join(dir, ".tools");
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ["git", "cat", "dirname", "rm", "sh"]) {
    const found = spawnSync("sh", ["-c", "command -v " + name], { encoding: "utf8" }).stdout.trim();
    if (found && !fs.existsSync(path.join(bin, name))) fs.symlinkSync(found, path.join(bin, name));
  }
  return bin;
}

/** Run the real git by absolute path with a controlled environment. */
export function runRealGit(dir, args, env = {}) {
  return spawnSync(realGit(), args, { cwd: dir, encoding: "utf8", env: cleanEnv(env) });
}
