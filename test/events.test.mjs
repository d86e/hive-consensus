import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { hive, makeRepo } from "./helpers.mjs";

const EVENTS = path.join(".hive", "events.jsonl");
const T0 = Date.parse("2026-12-01T00:00:00Z");

function eventsFile(dir) {
  return path.join(dir, EVENTS);
}

/** Write raw lines (strings are used verbatim, objects are serialised). */
function writeEvents(dir, lines) {
  fs.writeFileSync(eventsFile(dir), lines.length > 0 ? lines.join("\n") + "\n" : "");
}

function readLines(dir) {
  const raw = fs.readFileSync(eventsFile(dir), "utf8");
  if (raw === "") return [];
  return raw.replace(/\n$/, "").split("\n");
}

function backups(dir) {
  const stateDir = path.join(dir, ".hive");
  return fs.readdirSync(stateDir).filter((name) => name.startsWith("events.jsonl.bak-"));
}

function ev(at, kind = "claim", extra = {}) {
  return JSON.stringify({ ts: new Date(at).toISOString(), actor: "agent-A", kind, ...extra });
}

const BEFORE = "2026-12-01T00:00:00Z";

test("the boundary keeps events with ts >= before", () => {
  const dir = makeRepo();
  const lines = [ev(T0 - 2000, "old2"), ev(T0 - 1000, "old1"), ev(T0, "edge"), ev(T0 + 1000, "new1")];
  writeEvents(dir, lines);

  const result = hive(dir, ["events", "prune", "--before", BEFORE]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /removed 2 of 4 events \(kept 2\)/);
  assert.deepEqual(readLines(dir), [lines[2], lines[3]]);
});

test("prune copies the original log to a timestamped backup before replacing it", () => {
  const dir = makeRepo();
  const lines = [ev(T0 - 2000), ev(T0 + 1000)];
  writeEvents(dir, lines);
  const original = fs.readFileSync(eventsFile(dir), "utf8");

  const result = hive(dir, ["events", "prune", "--before", BEFORE]);
  assert.equal(result.status, 0, result.stderr);
  const found = backups(dir);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0], /^events\.jsonl\.bak-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
  assert.equal(fs.readFileSync(path.join(dir, ".hive", found[0]), "utf8"), original);
  assert.deepEqual(readLines(dir), [lines[1]]);
  assert.match(result.stdout, new RegExp("backup: .*" + found[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("--dry-run reports the counts and changes nothing", () => {
  const dir = makeRepo();
  const lines = [ev(T0 - 2000), ev(T0 - 1000), ev(T0, "edge")];
  writeEvents(dir, lines);
  const original = fs.readFileSync(eventsFile(dir), "utf8");

  const result = hive(dir, ["events", "prune", "--before", BEFORE, "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /dry-run: would remove 2 of 3 events \(kept 1\); no files changed/);
  assert.equal(fs.readFileSync(eventsFile(dir), "utf8"), original);
  assert.deepEqual(backups(dir), []);
});

test("--json reports the counts, cutoff and backup", () => {
  const dir = makeRepo();
  writeEvents(dir, [ev(T0 - 1000), ev(T0 + 1000)]);

  const result = hive(dir, ["events", "prune", "--before", BEFORE, "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.before, "2026-12-01T00:00:00.000Z");
  assert.equal(summary.dryRun, false);
  assert.equal(summary.keep, null);
  assert.equal(summary.total, 2);
  assert.equal(summary.removed, 1);
  assert.equal(summary.kept, 1);
  assert.ok(path.isAbsolute(summary.file));
  assert.ok(summary.backup && fs.existsSync(summary.backup), String(summary.backup));
});

test("--json --dry-run reports without writing", () => {
  const dir = makeRepo();
  writeEvents(dir, [ev(T0 - 1000), ev(T0 + 1000)]);
  const original = fs.readFileSync(eventsFile(dir), "utf8");

  const result = hive(dir, ["events", "prune", "--before", BEFORE, "--dry-run", "--json"]);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.dryRun, true);
  assert.equal(summary.removed, 1);
  assert.equal(summary.backup, null);
  assert.equal(fs.readFileSync(eventsFile(dir), "utf8"), original);
});

test("invalid --before values are refused and leave the log untouched", () => {
  const dir = makeRepo();
  const original = [ev(T0 - 1000), ev(T0 + 1000)];
  writeEvents(dir, original);

  for (const bad of ["nope", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z", "2026-12-01", ""]) {
    const result = hive(dir, ["events", "prune", "--before", bad]);
    assert.equal(result.status, 2, "expected exit 2 for " + JSON.stringify(bad) + ": " + result.stdout + result.stderr);
    assert.match(result.stderr, /invalid --before time|--before needs an ISO-8601/);
    assert.deepEqual(readLines(dir), original);
  }
  assert.deepEqual(backups(dir), []);
});

test("missing or malformed flags are usage errors", () => {
  const dir = makeRepo();
  writeEvents(dir, [ev(T0)]);
  assert.equal(hive(dir, ["events", "prune"]).status, 2);
  assert.match(hive(dir, ["events", "prune"]).stderr, /needs --before/);
  assert.equal(hive(dir, ["events", "prune", "--before"]).status, 2);
  assert.equal(hive(dir, ["events", "prune", "--before", BEFORE, "--keep", "abc"]).status, 2);
  assert.match(hive(dir, ["events", "prune", "--before", BEFORE, "--keep", "abc"]).stderr, /--keep needs a non-negative integer/);
  assert.equal(hive(dir, ["events", "show"]).status, 2);
  assert.deepEqual(readLines(dir), [ev(T0)]);
});

test("--keep retains the most recent n lines", () => {
  const dir = makeRepo();
  const lines = [ev(Date.parse("2020-01-01T00:00:00Z")), ev(Date.parse("2020-01-02T00:00:00Z")), ev(Date.parse("2020-01-03T00:00:00Z"))];
  writeEvents(dir, lines);

  const result = hive(dir, ["events", "prune", "--before", "2030-01-01T00:00:00Z", "--keep", "2"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /removed 1 of 3 events \(kept 2\)/);
  assert.deepEqual(readLines(dir), [lines[1], lines[2]]);
});

test("--keep also protects the newest lines outside the time window", () => {
  const dir = makeRepo();
  const old = ev(Date.parse("2020-01-01T00:00:00Z"));
  const fresh = ev(T0);
  const newestOld = ev(Date.parse("2020-01-02T00:00:00Z"));
  writeEvents(dir, [old, fresh, newestOld]);

  const result = hive(dir, ["events", "prune", "--before", BEFORE, "--keep", "1"]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLines(dir), [fresh, newestOld]);
});

test("lines whose timestamp cannot be parsed are kept", () => {
  const dir = makeRepo();
  const undatedJson = JSON.stringify({ ts: "garbage", kind: "x" });
  const malformed = "not json at all";
  writeEvents(dir, [ev(T0 - 1000), undatedJson, malformed, ev(T0 + 1000)]);

  const result = hive(dir, ["events", "prune", "--before", BEFORE]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readLines(dir), [undatedJson, malformed, ev(T0 + 1000)]);
  assert.match(result.stdout, /removed 1 of 4 events \(kept 3\)/);
});

test("pruning everything leaves an empty log and a full backup", () => {
  const dir = makeRepo();
  const lines = [ev(T0 - 2000), ev(T0 - 1000)];
  writeEvents(dir, lines);
  const original = fs.readFileSync(eventsFile(dir), "utf8");

  const result = hive(dir, ["events", "prune", "--before", "2030-01-01T00:00:00Z"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(eventsFile(dir), "utf8"), "");
  const found = backups(dir);
  assert.equal(found.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, ".hive", found[0]), "utf8"), original);
});

test("nothing to prune writes no backup and keeps the file byte-identical", () => {
  const dir = makeRepo();
  writeEvents(dir, [ev(T0), ev(T0 + 1000)]);
  const original = fs.readFileSync(eventsFile(dir), "utf8");

  const result = hive(dir, ["events", "prune", "--before", "2020-01-01T00:00:00Z"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /nothing to prune: all 2 events are kept/);
  assert.deepEqual(backups(dir), []);
  assert.equal(fs.readFileSync(eventsFile(dir), "utf8"), original);
});

test("a missing event log is a no-op", () => {
  const dir = makeRepo();
  assert.equal(fs.existsSync(eventsFile(dir)), false);
  const result = hive(dir, ["events", "prune", "--before", BEFORE]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /nothing to prune: all 0 events are kept/);
  assert.equal(fs.existsSync(eventsFile(dir)), false);
});

test("the atomic replace leaves no temporary file behind", () => {
  const dir = makeRepo();
  writeEvents(dir, [ev(T0 - 1000), ev(T0 + 1000)]);
  assert.equal(hive(dir, ["events", "prune", "--before", BEFORE]).status, 0);
  const leftovers = fs.readdirSync(path.join(dir, ".hive")).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(leftovers, []);
});
