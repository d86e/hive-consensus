import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { MAX_CHAIN_DEPTH, analyzeHookChain } from "../src/init.js";
import { git, hive, makeRepo, runRealGit, write } from "./helpers.mjs";

const NL = String.fromCharCode(10);
const MOC_MARKER = "# merge-on-commit";
const HOOKS = ["pre-commit", "pre-merge-commit", "reference-transaction"];

function hooksDir(dir) {
  return path.join(dir, ".git", "hooks");
}

function hookChain(dir, name = "pre-commit") {
  return analyzeHookChain(hooksDir(dir), name);
}

/** Every installed hook must be present, loop-free and at most MAX_CHAIN_DEPTH wrappers deep. */
function assertSaneChain(dir, label) {
  for (const name of HOOKS) {
    const chain = hookChain(dir, name);
    assert.equal(chain.cycle, false, label + ": " + name + " loops: " + chain.files.join(" -> "));
    assert.ok(chain.depth > 0, label + ": " + name + " is missing");
    assert.ok(
      chain.depth <= MAX_CHAIN_DEPTH,
      label + ": " + name + " depth " + chain.depth + " > " + MAX_CHAIN_DEPTH + ": " + chain.files.join(" -> "),
    );
    assert.ok(chain.hiveFiles.length > 0, label + ": " + name + " has no hive shim: " + chain.files.join(" -> "));
  }
}

/** One distinct staged change so every commit call has something to do. */
let commitCounter = 0;
function commitSomething(dir, env = {}) {
  commitCounter += 1;
  write(dir, "other.txt", "change " + commitCounter + NL);
  git(dir, ["add", "other.txt"]);
  return runRealGit(dir, ["commit", "-qm", "change " + commitCounter], env);
}

/**
 * The install logic of merge-on-commit (the sibling tool): if its own hook is
 * on top it is idempotent; otherwise it backs the current hook up to
 * "<hook>.moc-previous" and chains it before running moc itself.
 */
function mocInstall(dir, hookName = "pre-commit") {
  const target = path.join(hooksDir(dir), hookName);
  const backup = path.join(hooksDir(dir), hookName + ".moc-previous");
  let previous = null;
  if (fs.existsSync(target)) {
    const existing = fs.readFileSync(target, "utf8");
    if (existing.includes(MOC_MARKER)) {
      if (fs.existsSync(backup)) previous = path.basename(backup);
    } else {
      fs.rmSync(backup, { force: true });
      fs.renameSync(target, backup);
      fs.chmodSync(backup, 0o755);
      previous = path.basename(backup);
    }
  }
  const lines = ["#!/bin/sh", MOC_MARKER];
  if (previous) {
    lines.push('previous="$(dirname "$0")/' + previous + '"');
    lines.push('if [ -x "$previous" ]; then');
    lines.push('  "$previous" "$@"');
    lines.push("  status=$?");
    lines.push('  if [ "$status" -ne 0 ]; then exit "$status"; fi');
    lines.push("fi");
  }
  lines.push("exit 0");
  fs.writeFileSync(target, lines.join(NL) + NL);
  fs.chmodSync(target, 0o755);
  return target;
}

function writeHook(dir, name, lines) {
  const file = path.join(hooksDir(dir), name);
  fs.writeFileSync(file, lines.join(NL) + NL);
  fs.chmodSync(file, 0o755);
  return file;
}

test("alternating hive and a wrapping tool never stacks the hook chain", () => {
  const dir = makeRepo();
  mocInstall(dir);
  assertSaneChain(dir, "after moc");

  for (let round = 0; round < 3; round++) {
    const reinit = hive(dir, ["init"]);
    assert.equal(reinit.status, 0, reinit.stderr);
    assertSaneChain(dir, "hive round " + round);
    mocInstall(dir);
    assertSaneChain(dir, "moc round " + round);
  }

  assert.equal(hive(dir, ["init"]).status, 0);
  assertSaneChain(dir, "final");
  const doctor = hive(dir, ["doctor"]);
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  assert.match(doctor.stdout, /hook chains: .*depth=1/);

  const started = Date.now();
  const commit = commitSomething(dir);
  assert.equal(commit.status, 0, commit.stderr);
  assert.ok(Date.now() - started < 15000, "commit must not recurse through the hook chain");
});

test("the hive gate still runs inside a tool that wraps it", () => {
  const dir = makeRepo();
  mocInstall(dir);
  assert.equal(hive(dir, ["init"]).status, 0);
  mocInstall(dir);
  assertSaneChain(dir, "wrapped");

  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "B edit" + NL);
  git(dir, ["add", "src/auth.ts"]);
  const blocked = runRealGit(dir, ["commit", "-qm", "B edit"], { HIVE_AGENT: "agent-B" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /leased to agent-A/);
  const allowed = runRealGit(dir, ["commit", "-qm", "A edit"], { HIVE_AGENT: "agent-A" });
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("init repairs the loop from the alternating-1.4.0 repro instead of forking", () => {
  const dir = makeRepo();
  const target = path.join(hooksDir(dir), "pre-commit");
  const hiveShim = fs.readFileSync(target, "utf8");
  mocInstall(dir);

  // Replay the second install of the old (1.4.0) layout: a hive shim that chains an
  // unversioned ".hive-previous" file, which is the moc wrapper.
  fs.renameSync(target, path.join(hooksDir(dir), "pre-commit.hive-previous"));
  fs.chmodSync(path.join(hooksDir(dir), "pre-commit.hive-previous"), 0o755);
  fs.writeFileSync(target, hiveShim.replaceAll("hive-consensus-previous", "hive-previous"));
  fs.chmodSync(target, 0o755);

  // Replay the third moc init: it wraps the consensus wrapper and its own previous
  // file now points back at the wrapper, which references the old moc wrapper.
  mocInstall(dir);

  const broken = hookChain(dir);
  assert.equal(broken.cycle, true, "the repro state must be a loop: " + broken.files.join(" -> "));
  const doctor = hive(dir, ["doctor"]);
  assert.equal(doctor.status, 1, doctor.stdout);
  assert.match(doctor.stdout, /loops: /);

  const started = Date.now();
  const blocked = commitSomething(dir);
  assert.notEqual(blocked.status, 0, "a looped chain must not let the commit through");
  assert.match(blocked.stderr, /refusing to recurse/);
  assert.ok(Date.now() - started < 15000, "the runtime guard must stop the loop quickly");

  const repaired = hive(dir, ["init"]);
  assert.equal(repaired.status, 0, repaired.stderr);
  assertSaneChain(dir, "after repair");
  assert.equal(hive(dir, ["doctor"]).status, 0);
  const commit = commitSomething(dir);
  assert.equal(commit.status, 0, commit.stderr);
});

test("legacy unversioned previous files are removed and never chained", () => {
  const dir = makeRepo();
  const log = path.join(dir, "legacy-ran");
  const legacy = path.join(hooksDir(dir), "pre-commit.hive-previous");
  fs.writeFileSync(legacy, "#!/bin/sh" + NL + "touch " + JSON.stringify(log) + NL + "exit 0" + NL);
  fs.chmodSync(legacy, 0o755);

  const init = hive(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.ok(!fs.existsSync(legacy), "the 1.4.0 backup must be cleaned up");
  assert.match(init.stdout + init.stderr, /removed legacy pre-commit\.hive-previous/);
  assert.equal(commitSomething(dir).status, 0);
  assert.ok(!fs.existsSync(log), "a legacy backup must not run");
});

test("a foreign chain deeper than one wrapper is flattened, not stacked on", () => {
  const dir = makeRepo();
  writeHook(dir, "pre-commit", ['#!/bin/sh', 'exec "$(dirname "$0")/pre-commit.other-previous" "$@"']);
  writeHook(dir, "pre-commit.other-previous", ["#!/bin/sh", "exit 0"]);

  const init = hive(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout + init.stderr, /replaced the existing hook chain/);
  const chain = hookChain(dir);
  assert.equal(chain.cycle, false);
  assert.equal(chain.depth, 1, chain.files.join(" -> "));
  assert.equal(commitSomething(dir).status, 0);
});

test("re-running init keeps one chained previous hook", () => {
  const dir = makeRepo();
  const log = path.join(dir, "previous-ran");
  writeHook(dir, "pre-commit.hive-consensus-previous", ["#!/bin/sh", "touch " + JSON.stringify(log), "exit 0"]);

  assert.equal(hive(dir, ["init"]).status, 0);
  const chain = hookChain(dir);
  assert.equal(chain.depth, 2, chain.files.join(" -> "));
  assert.equal(chain.cycle, false);
  assert.equal(hive(dir, ["init"]).status, 0);
  assert.equal(hookChain(dir).depth, 2);
  assert.equal(commitSomething(dir).status, 0);
  assert.ok(fs.existsSync(log), "the chained previous hook must still run");
});

test("plain repeated init is idempotent and never stacks wrappers", () => {
  const dir = makeRepo();
  for (let index = 0; index < 3; index++) assert.equal(hive(dir, ["init"]).status, 0);
  for (const name of HOOKS) {
    const chain = hookChain(dir, name);
    assert.equal(chain.depth, 1, name + ": " + chain.files.join(" -> "));
    assert.equal(chain.cycle, false);
  }
  assert.equal(commitSomething(dir).status, 0);
});
