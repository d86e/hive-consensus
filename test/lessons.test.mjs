import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { hive, hiveAsync, makeRepo, readEvents, write } from "./helpers.mjs";

const LESSONS = path.join(".hive", "lessons");
const DAY = 86400000;

function lessonsDir(dir) {
  return path.join(dir, LESSONS);
}

function addLesson(dir, text, { scope = "src/**", evidence = "e", status } = {}) {
  const args = ["lesson", "add", "--scope", scope, "--evidence", evidence];
  if (status) args.push("--status", status);
  args.push(text);
  const result = hive(dir, args);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().replace(/^lesson /, "");
}

function readLesson(dir, id) {
  const raw = fs.readFileSync(path.join(lessonsDir(dir), id + ".md"), "utf8");
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert.ok(match, "frontmatter expected in " + raw);
  const meta = {};
  for (const line of match[1].split("\n")) {
    const at = line.indexOf(":");
    if (at > 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return { raw, meta, body: match[2].trim() };
}

/** Write a lesson file directly, to control counters and lastUsedAt precisely. */
function putLesson(dir, { id, text, scope = "src/**", status = "hypothesis", wins = 0, losses = 0, recalls = 0, lastUsedAt = "" }) {
  const content = [
    "---",
    "scope: " + scope,
    "evidence: e",
    "status: " + status,
    "recalls: " + recalls,
    "wins: " + wins,
    "losses: " + losses,
    "lastUsedAt: " + lastUsedAt,
    "---",
    text,
    "",
  ].join("\n");
  write(dir, path.join(LESSONS, id + ".md"), content);
  return id;
}

function listJson(dir) {
  const result = hive(dir, ["lesson", "list", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function outcomes(dir) {
  return readEvents(dir).filter((event) => event.kind === "lesson_outcome");
}

test("a new lesson starts with zeroed experience counters", () => {
  const dir = makeRepo();
  const id = addLesson(dir, "alpha lesson");
  const lesson = readLesson(dir, id);
  assert.equal(lesson.meta.recalls, "0");
  assert.equal(lesson.meta.wins, "0");
  assert.equal(lesson.meta.losses, "0");
  assert.equal(lesson.meta.lastUsedAt, "");

  const entry = listJson(dir).find((item) => item.id === id);
  assert.equal(entry.recalls, 0);
  assert.equal(entry.wins, 0);
  assert.equal(entry.losses, 0);
  assert.equal(entry.lastUsedAt, "");
});

test("record updates a batch of counters and touches lastUsedAt", () => {
  const dir = makeRepo();
  const alpha = addLesson(dir, "alpha lesson");
  const beta = addLesson(dir, "beta lesson");

  const pass = hive(dir, ["lesson", "record", "--lessons", alpha + "," + beta, "--outcome", "pass"]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /recorded pass for/);
  for (const id of [alpha, beta]) {
    const lesson = readLesson(dir, id);
    assert.equal(lesson.meta.wins, "1", id);
    assert.equal(lesson.meta.losses, "0", id);
    assert.ok(Number.isFinite(Date.parse(lesson.meta.lastUsedAt)), "lastUsedAt must be an instant");
  }
  assert.equal(outcomes(dir).length, 1);
  assert.deepEqual(outcomes(dir)[0].lessons, [alpha, beta]);
  assert.equal(outcomes(dir)[0].outcome, "pass");

  const fail = hive(dir, ["lesson", "record", "--lessons", beta, "--outcome", "fail", "--task", "task-2"]);
  assert.equal(fail.status, 0, fail.stderr);
  const after = readLesson(dir, beta);
  assert.equal(after.meta.wins, "1");
  assert.equal(after.meta.losses, "1");
  assert.equal(outcomes(dir)[1].task, "task-2");
  assert.equal(outcomes(dir)[1].outcome, "fail");
});

test("a batch with an unknown id is refused before anything is written", () => {
  const dir = makeRepo();
  const id = addLesson(dir, "alpha lesson");
  const before = readLesson(dir, id).raw;

  const result = hive(dir, ["lesson", "record", "--lessons", id + ",missing-id", "--outcome", "pass"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown lesson: missing-id/);
  assert.equal(readLesson(dir, id).raw, before, "no counter may change when the batch is invalid");
  assert.deepEqual(outcomes(dir), []);
});

test("task-scoped record is idempotent; untasked record is not", () => {
  const dir = makeRepo();
  const id = addLesson(dir, "alpha lesson");

  const first = hive(dir, ["lesson", "record", "--lessons", id, "--outcome", "pass", "--task", "task-1"]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readLesson(dir, id).meta.wins, "1");

  const repeat = hive(dir, ["lesson", "record", "--lessons", id, "--outcome", "pass", "--task", "task-1"]);
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.match(repeat.stdout, /already recorded pass/);
  assert.equal(readLesson(dir, id).meta.wins, "1", "a retried task must not double-count");
  assert.equal(outcomes(dir).length, 1);

  assert.equal(hive(dir, ["lesson", "record", "--lessons", id, "--outcome", "pass", "--task", "task-2"]).status, 0);
  assert.equal(readLesson(dir, id).meta.wins, "2");

  assert.equal(hive(dir, ["lesson", "record", "--lessons", id, "--outcome", "pass"]).status, 0);
  assert.equal(hive(dir, ["lesson", "record", "--lessons", id, "--outcome", "pass"]).status, 0);
  assert.equal(readLesson(dir, id).meta.wins, "4", "no task means every call counts");
  assert.equal(outcomes(dir).length, 4);
});

test("recall sorts by wins minus losses, then by most recent use", () => {
  const dir = makeRepo();
  putLesson(dir, { id: "a", text: "alpha lesson", wins: 3, losses: 0 });
  putLesson(dir, { id: "b", text: "bravo lesson", wins: 2, losses: 1 });
  putLesson(dir, { id: "d", text: " delta lesson", lastUsedAt: "2026-01-01T00:00:00.000Z" });
  putLesson(dir, { id: "c", text: "charlie lesson", lastUsedAt: "2020-01-01T00:00:00.000Z" });
  putLesson(dir, { id: "e", text: "echo lesson", scope: "docs/**" });

  const result = hive(dir, ["recall", "src/auth.ts"]);
  assert.equal(result.status, 0, result.stderr);
  const output = result.stdout;
  const positions = ["alpha", "bravo", "delta", "charlie"].map((word) => output.indexOf(word));
  assert.ok(positions.every((index) => index >= 0), output);
  assert.deepEqual([...positions].sort((x, y) => x - y), positions, "order must be alpha, bravo, delta, charlie");
  assert.doesNotMatch(output, /echo/);
});

test("recall counts the recall and records a lesson_recalled event", () => {
  const dir = makeRepo();
  const id = addLesson(dir, "alpha lesson");
  const before = readLesson(dir, id).meta;

  const result = hive(dir, ["recall", "src/auth.ts"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /alpha lesson/);

  const after = readLesson(dir, id).meta;
  assert.equal(Number(after.recalls), Number(before.recalls) + 1);
  assert.ok(Number.isFinite(Date.parse(after.lastUsedAt)));
  const events = readEvents(dir).filter((event) => event.kind === "lesson_recalled");
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].lessons, [id]);
  assert.equal(events[0].query, "src/auth.ts");
});

test("stale lists decayed lessons and deletes nothing", () => {
  const dir = makeRepo();
  const recent = new Date().toISOString();
  const old = new Date(Date.now() - 60 * DAY).toISOString();
  const lossy = putLesson(dir, { id: "lossy", text: "two failures zero wins", losses: 2, lastUsedAt: recent });
  const unused = putLesson(dir, { id: "unused", text: "not used for a while", wins: 1, lastUsedAt: old });
  const healthy = putLesson(dir, { id: "healthy", text: "healthy", wins: 1, losses: 1, lastUsedAt: recent });
  const legacy = putLesson(dir, { id: "legacy", text: "no lastUsedAt at all" });
  const legacyFile = path.join(lessonsDir(dir), legacy + ".md");
  const oldTime = new Date(Date.now() - 120 * DAY);
  fs.utimesSync(legacyFile, oldTime, oldTime);
  const before = new Map([lossy, unused, healthy, legacy].map((id) => [id, fs.readFileSync(path.join(lessonsDir(dir), id + ".md"), "utf8")]));

  const result = hive(dir, ["lesson", "stale", "--days", "30", "--json"]);
  assert.equal(result.status, 0, result.stderr);
  const items = JSON.parse(result.stdout);
  assert.deepEqual(
    items.map((item) => item.id).sort(),
    [legacy, lossy, unused].sort(),
    "only decayed lessons are listed (oldest use first)",
  );
  const byId = new Map(items.map((item) => [item.id, item]));
  assert.deepEqual(byId.get(lossy).reasons, ["losses"]);
  assert.deepEqual(byId.get(unused).reasons, ["unused"]);
  assert.deepEqual(byId.get(legacy).reasons, ["unused"]);
  assert.equal(byId.get(legacy).lastUsedAt, null);

  const again = hive(dir, ["lesson", "stale", "--days", "30", "--json"]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout), items, "listing stale lessons is repeatable");

  for (const [id, content] of before) {
    assert.equal(fs.readFileSync(path.join(lessonsDir(dir), id + ".md"), "utf8"), content, id + " must not be modified");
  }
  const text = hive(dir, ["lesson", "stale", "--days", "30"]);
  assert.match(text.stdout, new RegExp(lossy));
  assert.match(text.stdout, /No stale lessons\b|unused/);
});

test("concurrent record calls are all counted", async () => {
  const dir = makeRepo();
  const id = addLesson(dir, "contended lesson");

  const passes = await Promise.all(Array.from({ length: 6 }, () => hiveAsync(dir, ["lesson", "record", "--lessons", id, "--outcome", "pass"])));
  for (const result of passes) assert.equal(result.status, 0, result.stderr);
  assert.equal(readLesson(dir, id).meta.wins, "6");

  const fails = await Promise.all(Array.from({ length: 4 }, () => hiveAsync(dir, ["lesson", "record", "--lessons", id, "--outcome", "fail"])));
  for (const result of fails) assert.equal(result.status, 0, result.stderr);
  const lesson = readLesson(dir, id);
  assert.equal(lesson.meta.wins, "6");
  assert.equal(lesson.meta.losses, "4");
  assert.equal(outcomes(dir).length, 10);
  assert.ok(Number.isFinite(Date.parse(lesson.meta.lastUsedAt)));
});

test("record and stale validate their flags", () => {
  const dir = makeRepo();
  const id = addLesson(dir, "alpha lesson");
  assert.equal(hive(dir, ["lesson", "record", "--outcome", "pass"]).status, 2);
  assert.match(hive(dir, ["lesson", "record", "--outcome", "pass"]).stderr, /needs --lessons/);
  assert.equal(hive(dir, ["lesson", "record", "--lessons", id]).status, 2);
  assert.match(hive(dir, ["lesson", "record", "--lessons", id]).stderr, /--outcome must be pass or fail/);
  assert.equal(hive(dir, ["lesson", "record", "--lessons", id, "--outcome", "maybe"]).status, 2);
  assert.equal(hive(dir, ["lesson", "stale", "--days", "x"]).status, 2);
  assert.match(hive(dir, ["lesson", "stale", "--days", "x"]).stderr, /--days needs a non-negative integer/);
  assert.equal(hive(dir, ["lesson", "stale", "--days", "-1"]).status, 2);
  assert.equal(readLesson(dir, id).meta.wins, "0");
});
