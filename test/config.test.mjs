import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CLI, CONFIG, hive, makeRepo, readConfig, toolsWithoutHive } from "./helpers.mjs";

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

const HOOKS = ["pre-commit", "pre-merge-commit", "reference-transaction"];

test("every installed hook resolves hive portably and embeds no machine path", () => {
  const dir = makeRepo();
  for (const name of HOOKS) {
    const hook = fs.readFileSync(path.join(dir, ".git", "hooks", name), "utf8");
    for (const forbidden of ["/Users/", ".nvm", "process.execPath", "--no-install"]) {
      assert.ok(!hook.includes(forbidden), name + " must not contain " + forbidden + ":\n" + hook);
    }
    assert.match(hook, /node_modules\/\.bin\/hive-consensus/);
    assert.match(hook, /node_modules\/\.bin\/hive"/);
    assert.match(hook, /command -v hive-consensus/);
    assert.match(hook, new RegExp("npx --yes hive-consensus@latest hook " + name));
    assert.match(hook, new RegExp('previous="\\$\\(dirname "\\$0"\\)\\/' + name + '\\.hive-consensus-previous"'));
    const order = [
      "node_modules/.bin/hive-consensus",
      "node_modules/.bin/hive\"",
      "command -v hive-consensus",
      "command -v hive >/dev/null",
      "npx --yes",
    ].map((marker) => hook.indexOf(marker));
    assert.ok(order.every((index) => index >= 0), name + ": " + JSON.stringify(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order, "resolution order must be local -> PATH -> npx");
  }
  const refHook = fs.readFileSync(path.join(dir, ".git", "hooks", "reference-transaction"), "utf8");
  assert.match(refHook, /stdin_copy=/, "reference-transaction must buffer stdin for hive and a chained hook");
  assert.match(refHook, /run_hive "\$@" < "\$stdin_copy"/);
  assert.match(refHook, /"\$previous" "\$@" < "\$stdin_copy"/);
});

test("an unresolvable CLI makes the hook fail closed with a repair command", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  const hook = path.join(dir, ".git", "hooks", "pre-commit");
  const result = spawnSync("/bin/sh", [hook], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: toolsWithoutHive(dir), HOME: process.env.HOME },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /refusing to skip the lease check \(fail-closed\)/);
  assert.match(result.stderr, /npm install --save-dev hive-consensus/);
});

test("a failed npx fallback also fails closed", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  const bin = toolsWithoutHive(dir);
  const fakeNpx = path.join(bin, "npx");
  fs.writeFileSync(fakeNpx, "#!/bin/sh\necho 'npm ERR! network unreachable' >&2\nexit 1\n");
  fs.chmodSync(fakeNpx, 0o755);
  const hook = path.join(dir, ".git", "hooks", "pre-commit");
  const result = spawnSync("/bin/sh", [hook], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: bin, HOME: process.env.HOME },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /npx could not run hive-consensus/);
});
