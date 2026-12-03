import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CLI, board, git, hive, makeRepo, putLease, readEvents, readLease, write } from "./helpers.mjs";

function atOffset(ms) {
  return new Date(Date.now() + ms).toISOString();
}

function hiveStdin(cwd, args, stdin, agent, extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.HIVE_INSTANCE;
  if (agent) env.HIVE_AGENT = agent;
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", input: stdin, env });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

test("two agents may announce the same path: both succeed and the second sees the overlap", () => {
  const dir = makeRepo();
  const first = hive(dir, ["claim", "src/auth.ts", "--task", "refactor", "--ttl", "5m"], { agent: "agent-A" });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /announced agent-A src\/auth\.ts/);

  const second = hive(dir, ["claim", "src/auth.ts", "--task", "polish", "--json", "--ttl", "5m"], { agent: "agent-B" });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /also announced by agent-A: src\/auth\.ts/);
  const payload = JSON.parse(second.stdout);
  assert.equal(payload.granted, true);
  assert.deepEqual(payload.keys, ["src/auth.ts"]);
  assert.equal(payload.overlaps.length, 1);
  assert.equal(payload.overlaps[0].key, "src/auth.ts");
  assert.equal(payload.overlaps[0].agent, "agent-A");
  assert.equal(payload.overlaps[0].task, "refactor");
  assert.ok(Date.parse(payload.overlaps[0].expiresAt) > Date.now());

  assert.equal(readLease(dir, "src/auth.ts").agent, "agent-B", "the latest announcement is on the ref");
  assert.equal(board(dir).length, 2, "both agents are on the board");
});

test("a claim without any other announcement reports an empty overlaps list", () => {
  const dir = makeRepo();
  const result = hive(dir, ["claim", "src/auth.ts", "--json"], { agent: "agent-A" });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.granted, true);
  assert.deepEqual(payload.overlaps, []);
});

test("announcement events are appended, including claim_overlap", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-B" });
  const events = readEvents(dir);
  assert.ok(events.some((event) => event.kind === "claim" && event.actor === "agent-A"));
  const overlap = events.find((event) => event.kind === "claim_overlap");
  assert.ok(overlap, JSON.stringify(events));
  assert.equal(overlap.actor, "agent-B");
  assert.deepEqual(overlap.overlaps.map((entry) => entry.agent), ["agent-A"]);
});

test("a directory and a file below it overlap in both directions", () => {
  const dir = makeRepo();
  write(dir, "src/db.ts", "db\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "db"]);

  assert.equal(hive(dir, ["claim", "src"], { agent: "agent-A" }).status, 0);
  const child = hive(dir, ["claim", "src/auth.ts", "--json"], { agent: "agent-B" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout).overlaps.map((entry) => entry.key), ["src"]);

  // The other direction: A's own child announcement now overlaps a claim on src.
  assert.equal(hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" }).status, 0);
  const parent = hive(dir, ["claim", "src/db.ts", "--json"], { agent: "agent-C" });
  assert.equal(parent.status, 0, parent.stderr);
  assert.ok(JSON.parse(parent.stdout).overlaps.some((entry) => entry.key === "src"));
});

test("an expired announcement is not an overlap and is replaced freely", async () => {
  const dir = makeRepo();
  putLease(dir, "src/auth.ts", {
    v: 1,
    agent: "agent-A",
    task: "stale",
    key: "src/auth.ts",
    startedAt: atOffset(-600000),
    expiresAt: atOffset(-300000),
  });
  const result = hive(dir, ["claim", "src/auth.ts", "--json"], { agent: "agent-B" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).overlaps, []);
  assert.equal(readLease(dir, "src/auth.ts").agent, "agent-B");
});

test("the same agent and the same task never overlap with themselves", () => {
  const dir = makeRepo();
  const now = Date.now();
  // hive-tasks announces a card's scope in the legacy shape (no instance field);
  // the runner's guard then repeats it with the card id as instance and task.
  putLease(dir, "README.md", {
    v: 1,
    agent: "dsh",
    task: "readme-bfee",
    key: "README.md",
    startedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 300000).toISOString(),
  });

  const guarded = hive(dir, ["guard", "README.md", "--agent", "dsh", "--task", "readme-bfee", "--json"], {
    env: { HIVE_INSTANCE: "readme-bfee" },
  });
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.deepEqual(JSON.parse(guarded.stdout).overlaps, [], "the same work item must not overlap with itself");
  assert.doesNotMatch(guarded.stderr, /also being written by dsh/);

  // A different task of the same agent is a genuine concurrent writer.
  const other = hive(dir, ["claim", "README.md", "--agent", "dsh", "--task", "other-card", "--json"], {
    env: { HIVE_INSTANCE: "other-card" },
  });
  assert.equal(other.status, 0, other.stderr);
  const payload = JSON.parse(other.stdout);
  assert.equal(payload.overlaps.length, 1, JSON.stringify(payload));
  assert.equal(payload.overlaps[0].agent, "dsh");
  assert.equal(payload.overlaps[0].task, "readme-bfee");
});

test("release drops only the caller's latest announcement", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  const released = hive(dir, ["release", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(released.status, 0, released.stderr);
  assert.equal(readLease(dir, "src/auth.ts"), null);
  const clear = hive(dir, ["claim", "src/auth.ts", "--json"], { agent: "agent-B" });
  assert.deepEqual(JSON.parse(clear.stdout).overlaps, []);
});

test("release does not delete an announcement another agent re-announced", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-B" });
  const released = hive(dir, ["release", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(released.status, 0, released.stderr);
  assert.match(released.stderr, /announced by agent-B/);
  assert.equal(readLease(dir, "src/auth.ts").agent, "agent-B", "the newer announcement survives");
});

test("freeze mode is advisory: claim and guard still announce", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["mode", "freeze", "--reason", "release window"]).status, 0);
  const claimed = hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.match(claimed.stdout, /announced agent-A/);
  const guarded = hiveStdin(dir, ["guard", "--from-stdin"], JSON.stringify({ tool_input: { file_path: "README.md" } }), "agent-B");
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.match(guarded.stdout, /announced agent-B README\.md/);
  assert.equal(hive(dir, ["mode", "free"]).status, 0);
});

test("guard announces a tool call's paths and publishes the board", () => {
  const dir = makeRepo();
  const payload = JSON.stringify({ tool_name: "Write", tool_input: { file_path: "src/auth.ts" } });
  const result = hiveStdin(dir, ["guard", "--from-stdin"], payload, "agent-A");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /announced agent-A src\/auth\.ts/);
  const rows = board(dir);
  assert.equal(rows[0].agent, "agent-A");
  assert.deepEqual(rows[0].files, ["src/auth.ts"]);
});

test("guard always exits 0 when another agent is writing the same path", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  const payload = JSON.stringify({ tool_input: { file_path: "src/auth.ts" } });
  const result = hiveStdin(dir, ["guard", "--from-stdin", "--json"], payload, "agent-B");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /also being written by agent-A/);
  const payloadOut = JSON.parse(result.stdout);
  assert.equal(payloadOut.granted, true);
  assert.equal(payloadOut.overlaps[0].agent, "agent-A");
  assert.ok(readEvents(dir).some((event) => event.kind === "claim_overlap"));
});

test("guard ignores paths outside the repository with a warning and still exits 0", () => {
  const dir = makeRepo();
  const payload = JSON.stringify({ tool_input: { file_path: "../../etc/passwd" } });
  const result = hiveStdin(dir, ["guard", "--from-stdin"], payload, "agent-A");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /outside the repository/);
});

test("guard without paths does nothing and always exits 0", () => {
  const dir = makeRepo();
  const payload = JSON.stringify({ tool_input: { command: "ls" } });
  const result = hiveStdin(dir, ["guard", "--from-stdin"], payload, "agent-A");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /no paths to announce/);
  assert.equal(board(dir).length, 0);
});

test("guard collapses a huge multi-file payload onto the common directory", () => {
  const dir = makeRepo();
  const paths = Array.from({ length: 40 }, (_, index) => "src/pkg/f" + index + ".ts");
  const payload = JSON.stringify({ tool_input: { paths } });
  const result = hiveStdin(dir, ["guard", "--from-stdin", "--max-leases", "8"], payload, "agent-A");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /announced agent-A src\/pkg/);
});

test("lessons are recorded and recalled by scope", () => {
  const dir = makeRepo();
  const added = hive(dir, ["lesson", "add", "--scope", "src/**", "--evidence", "abc123", "token is required"]);
  assert.equal(added.status, 0, added.stderr);

  const hit = hive(dir, ["recall", "src/auth.ts"]);
  assert.match(hit.stdout, /token is required/);
  const miss = hive(dir, ["recall", "docs/readme.md"]);
  assert.match(miss.stdout, /Nothing relevant/);
});

test("doctor reports the announce-only hook, live/expired announcements and config", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" });
  putLease(dir, "src/db.ts", {
    v: 1,
    agent: "agent-A",
    task: "stale",
    key: "src/db.ts",
    startedAt: atOffset(-600000),
    expiresAt: atOffset(-300000),
  });
  const result = hive(dir, ["doctor"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /pre-commit hook: installed \(announce-only/);
  assert.match(result.stdout, /announcements: 1 live, 1 expired/);
  assert.doesNotMatch(result.stdout, /pre-merge-commit=yes/);
  assert.doesNotMatch(result.stdout, /reference-transaction=yes/);
});

test("verdict notes attach to a commit without changing it", () => {
  const dir = makeRepo();
  const before = git(dir, ["rev-parse", "HEAD"]);
  const added = hive(dir, ["verdict", "HEAD", "--result", "fail", "--note", "2 tests"]);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /fail: 2 tests/);
  assert.equal(git(dir, ["rev-parse", "HEAD"]), before);
  assert.match(hive(dir, ["verdict", "show"]).stdout, /fail: 2 tests/);
});

test("a conflict id is announceable like a path", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "conflict/6195547c6ba1"], { agent: "agent-A" }).status, 0);
  const second = hive(dir, ["claim", "conflict/6195547c6ba1", "--json"], { agent: "agent-B" });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).overlaps[0].agent, "agent-A");
});
