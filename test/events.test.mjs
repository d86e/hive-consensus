import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { MAX_BACKUPS } from "../src/events.js";
import { hive, makeRepo } from "./helpers.mjs";

const EVENTS = path.join(".hive", "events.jsonl");
const T0 = Date.parse("2026-12-01T00:00:00Z");
const NL = String.fromCharCode(10);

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

  for (const bad of ["nope", "0", "12-31-2025", "Dec 31 2025", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z", "2026-12-01", ""]) {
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

test("lenient or impossible row timestamps are bad rows and are kept", () => {
  const dir = makeRepo();
  const old = ev(Date.parse("2020-06-01T00:00:00Z"), "old");
  const offsetOld = JSON.stringify({ ts: "2020-01-01T08:00:00+08:00", kind: "offset-old" });
  const offsetFresh = JSON.stringify({ ts: "2026-12-01T08:00:00+08:00", kind: "offset-fresh" });
  const badRows = [
    JSON.stringify({ ts: "0", kind: "lenient-zero" }),
    JSON.stringify({ ts: "12-31-2025", kind: "lenient-date" }),
    JSON.stringify({ ts: "Dec 31 2025", kind: "lenient-text" }),
    JSON.stringify({ ts: "2026-02-30T00:00:00.000Z", kind: "impossible" }),
    JSON.stringify({ ts: 0, kind: "numeric" }),
    JSON.stringify({ kind: "missing-ts" }),
  ];
  writeEvents(dir, [old, offsetOld, offsetFresh, ...badRows]);

  const result = hive(dir, ["events", "prune", "--before", "2026-01-01T00:00:00Z"]);
  assert.equal(result.status, 0, result.stderr);
  // A strict ISO instant with an offset is datable and comparable; the older one
  // is removed. Every lenient/impossible/numeric/missing ts is a bad row and stays.
  assert.deepEqual(readLines(dir), [offsetFresh, ...badRows]);
  assert.match(result.stdout, /removed 2 of 9 events \(kept 7\)/);
});

test("--keep counts event rows; blank and malformed lines do not consume the count", () => {
  const dir = makeRepo();
  const older = ev(Date.parse("2020-01-01T00:00:00Z"), "a");
  const mid = ev(Date.parse("2020-01-02T00:00:00Z"), "b");
  const newer = ev(Date.parse("2020-01-03T00:00:00Z"), "c");
  writeEvents(dir, [older, "", "not json", mid, "   ", newer]);

  const result = hive(dir, ["events", "prune", "--before", "2030-01-01T00:00:00Z", "--keep", "2"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /removed 1 of 6 events \(kept 5\)/);
  assert.deepEqual(readLines(dir), ["", "not json", mid, "   ", newer]);
});

test("old backups are pruned down to the retention limit", () => {
  const dir = makeRepo();
  writeEvents(dir, [ev(T0 - 2000), ev(T0 + 1000)]);
  const stateDir = path.join(dir, ".hive");
  const fake = [];
  for (let index = 0; index < MAX_BACKUPS + 3; index++) {
    const name = "events.jsonl.bak-2020-01-01T00-00-" + String(index).padStart(2, "0") + "-000Z";
    fs.writeFileSync(path.join(stateDir, name), "older backup");
    fake.push(name);
  }

  assert.equal(hive(dir, ["events", "prune", "--before", BEFORE]).status, 0);
  const found = backups(dir);
  assert.equal(found.length, MAX_BACKUPS, JSON.stringify(found));
  assert.equal(found.filter((name) => !fake.includes(name)).length, 1, "the new backup must be kept");
  for (const name of fake.slice(0, 4)) assert.ok(!found.includes(name), name + " is one of the oldest backups");
  for (const name of fake.slice(4)) assert.ok(found.includes(name), name + " should be kept");
});

test("a stale event lock is broken instead of blocking the log", () => {
  const dir = makeRepo();
  writeEvents(dir, [ev(T0 - 2000), ev(T0 + 1000)]);
  const lock = path.join(dir, ".hive", "events.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999, token: "stale" }));
  const longAgo = new Date(Date.now() - 60000);
  fs.utimesSync(lock, longAgo, longAgo);

  const result = hive(dir, ["events", "prune", "--before", BEFORE]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(lock), false, "the stale lock must be removed");
  assert.deepEqual(readLines(dir), [ev(T0 + 1000)]);
});

test("prune gives up on a live lock and append stays best-effort", () => {
  const dir = makeRepo();
  writeEvents(dir, [ev(T0 - 2000), ev(T0 + 1000)]);
  const original = fs.readFileSync(eventsFile(dir), "utf8");
  const lock = path.join(dir, ".hive", "events.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: "live" }));

  const blocked = hive(dir, ["events", "prune", "--before", BEFORE], { env: { HIVE_EVENTS_LOCK_TIMEOUT_MS: "150" } });
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /locked/);
  assert.equal(fs.readFileSync(eventsFile(dir), "utf8"), original);
  assert.ok(fs.existsSync(lock), "a live lock must not be stolen");

  const claim = hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A", env: { HIVE_EVENTS_LOCK_TIMEOUT_MS: "100" } });
  assert.equal(claim.status, 0, claim.stderr);
  assert.equal(fs.readFileSync(eventsFile(dir), "utf8"), original, "append must not write under a foreign lock");
  fs.rmSync(lock, { force: true });
});

test("prune refuses a symlinked log and leaves the target untouched", () => {
  const dir = makeRepo();
  const victim = path.join(dir, "outside-events.jsonl");
  fs.writeFileSync(victim, "ORIGINAL" + NL);
  fs.symlinkSync(victim, eventsFile(dir));

  const result = hive(dir, ["events", "prune", "--before", BEFORE]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /symlink/);
  assert.equal(fs.readFileSync(victim, "utf8"), "ORIGINAL" + NL);
  assert.ok(fs.lstatSync(eventsFile(dir)).isSymbolicLink());
});

test("append never follows a symlinked log", () => {
  const dir = makeRepo();
  const victim = path.join(dir, "outside-events.jsonl");
  fs.writeFileSync(victim, "ORIGINAL" + NL);
  fs.symlinkSync(victim, eventsFile(dir));

  const claim = hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(claim.status, 0, claim.stderr);
  assert.equal(fs.readFileSync(victim, "utf8"), "ORIGINAL" + NL);
  assert.ok(fs.lstatSync(eventsFile(dir)).isSymbolicLink());
});


test("concurrent appends are never lost to a concurrent prune", async () => {
  const dir = makeRepo();
  const oldLines = Array.from({ length: 40 }, (_, index) =>
    ev(Date.parse("2020-01-01T00:00:00Z") + index * 1000, "old"),
  );
  writeEvents(dir, oldLines);
  const stateDir = path.join(dir, ".hive");
  const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "..", "src", "events.js")).href;
  const workerPath = path.join(dir, "append-worker.mjs");
  fs.writeFileSync(
    workerPath,
    [
      "import { append } from " + JSON.stringify(moduleUrl) + ";",
      "const stateDir = process.argv[2];",
      "const worker = process.argv[3];",
      "const count = Number(process.argv[4]);",
      "const repo = { stateDir };",
      "for (let i = 0; i < count; i++) {",
      "  append(repo, { actor: 'worker-' + worker, kind: 'concurrent', seq: i });",
      "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);",
      "}",
      "",
    ].join("\n"),
  );

  const workers = [];
  for (let worker = 0; worker < 5; worker++) {
    workers.push(
      new Promise((resolve) => {
        const child = spawn(process.execPath, [workerPath, stateDir, String(worker), "40"], {
          cwd: dir,
          env: { ...process.env, HIVE_EVENTS_LOCK_TIMEOUT_MS: "15000" },
        });
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => resolve({ code, stderr }));
      }),
    );
  }
  for (let round = 0; round < 5; round++) {
    const prune = hive(dir, ["events", "prune", "--before", "2025-01-01T00:00:00Z"]);
    assert.equal(prune.status, 0, prune.stderr);
  }
  const finished = await Promise.all(workers);
  for (const worker of finished) assert.equal(worker.code, 0, worker.stderr);

  const lines = readLines(dir);
  const events = lines.map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.kind === "old").length, 0, "old rows are pruned");
  const appended = events.filter((event) => event.kind === "concurrent");
  assert.equal(appended.length, 5 * 40, "every concurrent append must survive");
  assert.equal(new Set(appended.map((event) => event.actor + ":" + event.seq)).size, 5 * 40);
  assert.equal(fs.existsSync(path.join(stateDir, "events.lock")), false, "the lock must be released");
});
