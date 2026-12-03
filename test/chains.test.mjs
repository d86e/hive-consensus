import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { MAX_CHAIN_DEPTH, analyzeHookChain } from "../src/init.js";
import { git, hive, makeRepo, readEvents, runRealGit, write } from "./helpers.mjs";

const NL = String.fromCharCode(10);
const MOC_MARKER = "# merge-on-commit";

function hooksDir(dir) {
  return path.join(dir, ".git", "hooks");
}

function hookChain(dir, name = "pre-commit") {
  return analyzeHookChain(hooksDir(dir), name);
}

/** The announce-only hook git runs must exist, contain hive, stay shallow and loop-free. */
function assertSaneChain(dir, label) {
  const chain = hookChain(dir);
  assert.equal(chain.cycle, false, label + ": pre-commit loops: " + chain.files.join(" -> "));
  assert.ok(chain.depth > 0, label + ": pre-commit is missing");
  assert.ok(
    chain.depth <= MAX_CHAIN_DEPTH,
    label + ": pre-commit depth " + chain.depth + " > " + MAX_CHAIN_DEPTH + ": " + chain.files.join(" -> "),
  );
  assert.ok(chain.hiveFiles.length > 0, label + ": pre-commit has no hive shim: " + chain.files.join(" -> "));
}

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

test("init installs only the announce-only pre-commit hook", () => {
  const dir = makeRepo();
  const hook = fs.readFileSync(path.join(hooksDir(dir), "pre-commit"), "utf8");
  assert.match(hook, /# hive-consensus/);
  assert.match(hook, /hook pre-commit/);
  assert.match(hook, /never blocks the commit/);
  assert.doesNotMatch(hook, /refusing to skip|fail-closed/);
  for (const retired of ["pre-merge-commit", "reference-transaction"]) {
    assert.equal(fs.existsSync(path.join(hooksDir(dir), retired)), false, retired + " must not be installed");
  }
});

test("init removes the retired pre-merge-commit and reference-transaction shims", () => {
  const dir = makeRepo();
  const hiveShim = fs.readFileSync(path.join(hooksDir(dir), "pre-commit"), "utf8");
  // Simulate a 1.4 install: both retired hooks carry the hive shim; one had
  // replaced a foreign hook and must hand it back.
  const restoredLog = path.join(dir, "restored-hook-ran");
  writeHook(dir, "pre-merge-commit.hive-consensus-previous", ["#!/bin/sh", "touch " + JSON.stringify(restoredLog), "exit 0"]);
  fs.writeFileSync(path.join(hooksDir(dir), "pre-merge-commit"), hiveShim);
  fs.chmodSync(path.join(hooksDir(dir), "pre-merge-commit"), 0o755);
  fs.writeFileSync(path.join(hooksDir(dir), "reference-transaction"), hiveShim);
  fs.chmodSync(path.join(hooksDir(dir), "reference-transaction"), 0o755);

  const init = hive(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /removed legacy \.git\/hooks\/pre-merge-commit/);
  assert.match(init.stdout, /restored pre-merge-commit\.hive-consensus-previous/);
  assert.match(init.stdout, /removed legacy \.git\/hooks\/reference-transaction/);
  assert.equal(fs.existsSync(path.join(hooksDir(dir), "reference-transaction")), false);
  assert.equal(
    fs.readFileSync(path.join(hooksDir(dir), "pre-merge-commit"), "utf8"),
    "#!/bin/sh" + NL + "touch " + JSON.stringify(restoredLog) + NL + "exit 0" + NL,
    "the foreign hook the hive shim replaced is restored",
  );
  assert.equal(fs.existsSync(path.join(hooksDir(dir), "pre-merge-commit.hive-consensus-previous")), false);
});

test("init keeps the hook chained under the announce-only pre-commit shim", () => {
  const dir = makeRepo();
  const log = path.join(dir, "previous-ran");
  writeHook(dir, "pre-commit.hive-consensus-previous", ["#!/bin/sh", "touch " + JSON.stringify(log), "exit 0"]);

  const init = hive(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /chained previous hook/);
  const chain = hookChain(dir);
  assert.equal(chain.depth, 2, chain.files.join(" -> "));
  const commit = commitSomething(dir);
  assert.equal(commit.status, 0, commit.stderr);
  assert.ok(fs.existsSync(log), "the chained previous hook must still run");
});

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
  assert.match(doctor.stdout, /pre-commit chain: /);

  const started = Date.now();
  const commit = commitSomething(dir);
  assert.equal(commit.status, 0, commit.stderr);
  assert.ok(Date.now() - started < 15000, "commit must not recurse through the hook chain");
});

test("the announce-only hook never blocks a commit inside a wrapped chain", () => {
  const dir = makeRepo();
  mocInstall(dir);
  assert.equal(hive(dir, ["init"]).status, 0);
  mocInstall(dir);
  assertSaneChain(dir, "wrapped");

  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "B edit" + NL);
  git(dir, ["add", "src/auth.ts"]);
  const committed = runRealGit(dir, ["commit", "-qm", "B edit"], { HIVE_AGENT: "agent-B" });
  assert.equal(committed.status, 0, committed.stderr);
  assert.match(committed.stderr, /also announced by agent-A/);
  assert.ok(readEvents(dir).some((event) => event.kind === "commit_announce"));
});

test("init repairs the loop from the alternating-1.4.0 repro without blocking commits", () => {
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
  mocInstall(dir);

  const broken = hookChain(dir);
  assert.equal(broken.cycle, true, "the repro state must be a loop: " + broken.files.join(" -> "));
  const doctor = hive(dir, ["doctor"]);
  assert.equal(doctor.status, 1, doctor.stdout);
  assert.match(doctor.stdout, /LOOP/);

  const started = Date.now();
  const allowed = commitSomething(dir);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(allowed.stderr, /loops back to hive-consensus; skipping the commit announcement/);
  assert.ok(Date.now() - started < 15000, "the runtime guard must stop the loop quickly");

  const repaired = hive(dir, ["init"]);
  assert.equal(repaired.status, 0, repaired.stderr);
  assertSaneChain(dir, "after repair");
  assert.equal(hive(dir, ["doctor"]).status, 0);
  assert.equal(commitSomething(dir).status, 0);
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

test("a foreign pre-commit hook is chained and keeps running", () => {
  const dir = makeRepo();
  const log = path.join(dir, "foreign-ran");
  fs.rmSync(path.join(hooksDir(dir), "pre-commit"), { force: true });
  writeHook(dir, "pre-commit", ["#!/bin/sh", "touch " + JSON.stringify(log), "exit 0"]);

  const init = hive(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  const chain = hookChain(dir);
  assert.equal(chain.depth, 2, chain.files.join(" -> "));
  assert.equal(commitSomething(dir).status, 0);
  assert.ok(fs.existsSync(log), "the foreign hook must run after the announcement");
  assert.ok(readEvents(dir).some((event) => event.kind === "commit_announce"));
});

test("plain repeated init is idempotent and keeps a single pre-commit wrapper", () => {
  const dir = makeRepo();
  for (let index = 0; index < 3; index++) assert.equal(hive(dir, ["init"]).status, 0);
  const chain = hookChain(dir);
  assert.equal(chain.depth, 1, chain.files.join(" -> "));
  assert.equal(chain.cycle, false);
  for (const retired of ["pre-merge-commit", "reference-transaction"]) {
    assert.equal(fs.existsSync(path.join(hooksDir(dir), retired)), false);
  }
  assert.equal(commitSomething(dir).status, 0);
});
