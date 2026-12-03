import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CLI, CONFIG, git, hive, makeRepo, readConfig, runRealGit, toolsWithoutHive, write } from "./helpers.mjs";

const PKG = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function events(dir) {
  const file = path.join(dir, ".hive", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("init writes a portable config record and no machine paths", () => {
  const dir = makeRepo();
  const config = readConfig(dir);
  assert.deepEqual(Object.keys(config).sort(), ["hive", "installedAt", "schemaVersion", "version"]);
  assert.equal(config.schemaVersion, 2);
  assert.equal(config.hive, "hive-consensus");
  assert.equal(config.version, PKG.version);
  assert.ok(!Number.isNaN(Date.parse(config.installedAt)), config.installedAt);
  for (const value of Object.values(config)) {
    if (typeof value === "string") {
      assert.ok(!path.isAbsolute(value), "config must not hold a machine path: " + value);
    }
  }
  const raw = fs.readFileSync(path.join(dir, CONFIG), "utf8");
  assert.ok(!raw.includes("\"cli\""), raw);
  assert.ok(!raw.includes("\"node\""), raw);
});

test("a legacy config is migrated once on read, preserving installedAt", () => {
  const dir = makeRepo();
  const legacy = {
    version: 1,
    installedAt: "2026-01-02T03:04:05.000Z",
    cli: "/Users/someone/hive-consensus/bin/hive.js",
    node: "/Users/someone/.nvm/versions/node/v24.14.0/bin/node",
  };
  fs.writeFileSync(path.join(dir, CONFIG), JSON.stringify(legacy, null, 2) + "\n");

  const first = hive(dir, ["doctor"]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /warn config: migrated legacy fields \(cli, node\)/);
  assert.match(first.stdout, /fix: hive init/);

  const config = readConfig(dir);
  assert.equal(config.schemaVersion, 2);
  assert.equal(config.hive, "hive-consensus");
  assert.equal(config.version, PKG.version);
  assert.equal(config.installedAt, legacy.installedAt);
  assert.ok(!("cli" in config));
  assert.ok(!("node" in config));

  const migrations = events(dir).filter((event) => event.kind === "migrate");
  assert.equal(migrations.length, 1);
  assert.equal(migrations[0].from, "legacy");
  assert.deepEqual(migrations[0].fields, ["cli", "node"]);

  const after = fs.readFileSync(path.join(dir, CONFIG), "utf8");
  const second = hive(dir, ["doctor"]);
  assert.equal(second.status, 0, second.stderr);
  assert.doesNotMatch(second.stdout, /migrated legacy/);
  assert.equal(events(dir).filter((event) => event.kind === "migrate").length, 1);
  assert.equal(fs.readFileSync(path.join(dir, CONFIG), "utf8"), after, "migration must write back once");
});

test("init --pin is the only way to record an absolute path", () => {
  const dir = makeRepo();
  const pinned = hive(dir, ["init", "--pin", CLI]);
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.match(pinned.stdout, /pinned to /);
  let config = readConfig(dir);
  assert.equal(config.pin, CLI);
  assert.ok(path.isAbsolute(config.pin));
  assert.deepEqual(Object.keys(config).sort(), ["hive", "installedAt", "pin", "schemaVersion", "version"]);

  const doctor = hive(dir, ["doctor"]);
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.match(doctor.stdout, /warn config: pinned to .*local machine only; re-run hive init on another machine/);

  const relative = hive(dir, ["init", "--pin", "src/auth.ts"]);
  assert.equal(relative.status, 0, relative.stderr);
  assert.equal(readConfig(dir).pin, path.join(fs.realpathSync(dir), "src", "auth.ts"));

  const plain = hive(dir, ["init"]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(!("pin" in readConfig(dir)), "a plain re-init drops a stale pin");

  assert.equal(hive(dir, ["init", "--pin"]).status, 2, "--pin without a value is a usage error");
});

test("doctor warns when the pinned path no longer exists", () => {
  const dir = makeRepo();
  const missing = path.join(dir, "tools", "hive.js");
  assert.equal(hive(dir, ["init", "--pin", missing]).status, 0);

  const result = hive(dir, ["doctor"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /warn config: pinned path does not exist: /);
  assert.match(result.stdout, /fix: hive init --pin <path>/);
});

test("the announce-only pre-commit shim resolves hive portably and embeds no machine path", () => {
  const dir = makeRepo();
  const hook = fs.readFileSync(path.join(dir, ".git", "hooks", "pre-commit"), "utf8");
  for (const forbidden of ["/Users/", ".nvm", "process.execPath", "--no-install"]) {
    assert.ok(!hook.includes(forbidden), "the hook must not contain " + forbidden + ":\n" + hook);
  }
  const order = [
    "node_modules/.bin/hive-consensus",
    "node_modules/.bin/hive\"",
    "command -v hive-consensus",
    "command -v hive >/dev/null",
    "command -v npx",
    "npx --yes hive-consensus@latest hook pre-commit",
  ].map((marker) => hook.indexOf(marker));
  assert.ok(order.every((index) => index >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "resolution order must be local -> PATH -> npx");
  assert.match(hook, /previous="\$\(dirname "\$0"\)\/pre-commit\.hive-consensus-previous"/);
  assert.match(hook, /npx --yes hive-consensus@latest hook pre-commit/, "the npx fallback must mirror merge-on-commit");
  assert.doesNotMatch(hook, /refusing to skip|fail-closed/);
  for (const retired of ["pre-merge-commit", "reference-transaction"]) {
    assert.equal(fs.existsSync(path.join(dir, ".git", "hooks", retired)), false, retired + " must not be installed");
  }
});

test("an unresolvable CLI skips the announcement and lets the commit through", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  const hook = path.join(dir, ".git", "hooks", "pre-commit");
  const result = spawnSync("/bin/sh", [hook], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: toolsWithoutHive(dir), HOME: process.env.HOME },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /pre-commit announcement skipped/);
  assert.match(result.stderr, /and npx is unavailable/);
  assert.match(result.stderr, /the commit continues/);
});

test("without node_modules on PATH, the hook announces the commit through npx", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  const bin = toolsWithoutHive(dir);
  // The npx fallback the hook is expected to use. It drops the npx flags and the
  // package spec, then runs the real CLI: exactly what the downloaded package
  // would execute.
  const npx = path.join(bin, "npx");
  fs.writeFileSync(
    npx,
    "#!/bin/sh\nshift 2\nexec " + JSON.stringify(process.execPath) + " " + JSON.stringify(CLI) + ' "$@"\n',
  );
  fs.chmodSync(npx, 0o755);

  write(dir, "npx-edit.txt", "announced through npx\n");
  git(dir, ["add", "npx-edit.txt"]);
  const committed = runRealGit(dir, ["commit", "-qm", "npx edit"], {
    PATH: bin,
    HIVE_AGENT: "agent-B",
    HOME: process.env.HOME,
  });
  assert.equal(committed.status, 0, committed.stderr);
  assert.doesNotMatch(committed.stderr, /announcement skipped/, "the npx fallback must announce, not skip");

  const announced = events(dir).filter((event) => event.kind === "commit_announce");
  assert.equal(announced.length, 1, JSON.stringify(events(dir)));
  assert.equal(announced[0].actor, "agent-B");
  assert.deepEqual(announced[0].paths, ["npx-edit.txt"]);
});

test("doctor reports announcements, not lease interception, on a fresh repository", () => {
  const dir = makeRepo();
  const result = hive(dir, ["doctor"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /announcements: 0 live/);
  assert.match(result.stdout, /mode: free/);
  assert.doesNotMatch(result.stdout, /lease/);
});
