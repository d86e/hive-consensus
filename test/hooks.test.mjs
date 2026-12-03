import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { board, git, head, hive, makeRepo, readEvents, runRealGit, toolsWithoutHive, write } from "./helpers.mjs";

const NL = String.fromCharCode(10);

/** Stage one file and commit it with the real git binary. */
function commitReal(dir, message, env = {}) {
  git(dir, ["add", "-A"]);
  return runRealGit(dir, ["commit", "-qm", message], env);
}

test("a commit is never blocked by another agent's live announcement", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "B edit" + NL);
  git(dir, ["add", "-A"]);
  const before = head(dir);
  const ok = runRealGit(dir, ["commit", "-qm", "B edit"], { HIVE_AGENT: "agent-B" });
  assert.equal(ok.status, 0, ok.stderr);
  assert.notEqual(head(dir), before, "the commit must land");
});

test("a commit announces the changed paths and the committer on the board", () => {
  const dir = makeRepo();
  write(dir, "src/auth.ts", "edit" + NL);
  const committed = commitReal(dir, "edit", { HIVE_AGENT: "agent-B" });
  assert.equal(committed.status, 0, committed.stderr);

  const announced = readEvents(dir).filter((event) => event.kind === "commit_announce");
  assert.equal(announced.length, 1, JSON.stringify(readEvents(dir)));
  assert.equal(announced[0].actor, "agent-B");
  assert.deepEqual(announced[0].paths, ["src/auth.ts"]);

  const rows = board(dir);
  const row = rows.find((entry) => entry.agent === "agent-B");
  assert.ok(row, JSON.stringify(rows));
  assert.deepEqual(row.files, ["src/auth.ts"]);
});

test("a commit prints one overlap hint when someone else announced a staged path", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "B edit" + NL);
  const committed = commitReal(dir, "B edit", { HIVE_AGENT: "agent-B" });
  assert.equal(committed.status, 0, committed.stderr);
  assert.match(committed.stderr, /also announced by agent-A/);
});

test("a commit proceeds when the hive CLI cannot be resolved (fail-open announcement)", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  write(dir, "other.txt", "no cli" + NL);
  git(dir, ["add", "-A"]);
  const before = head(dir);
  const committed = runRealGit(dir, ["commit", "-qm", "no cli"], {
    PATH: toolsWithoutHive(dir),
    HIVE_AGENT: "agent-B",
  });
  assert.equal(committed.status, 0, committed.stderr);
  assert.match(committed.stderr, /pre-commit announcement skipped/);
  assert.notEqual(head(dir), before);
});

test("no identity is needed to commit, and no refusal event is recorded", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "anonymous edit" + NL);
  const committed = commitReal(dir, "anonymous edit", { HIVE_AGENT: "", HIVE_DISABLE: "" });
  assert.equal(committed.status, 0, committed.stderr);
  const events = readEvents(dir);
  assert.equal(events.some((event) => event.kind === "commit_blocked"), false);
  assert.equal(events.some((event) => event.kind === "commit_bypass"), false);
  assert.ok(events.some((event) => event.kind === "commit_announce"));
});

test("merge, fast-forward, cherry-pick, revert and rebase are never refused by consensus", () => {
  const dir = makeRepo();
  git(dir, ["checkout", "-qb", "side"]);
  write(dir, "src/auth.ts", "side" + NL);
  assert.equal(commitReal(dir, "side change").status, 0);
  git(dir, ["checkout", "-q", "main"]);
  write(dir, "other.txt", "main" + NL);
  assert.equal(commitReal(dir, "main change").status, 0);

  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);

  // Non-fast-forward merge creates a merge commit: pre-commit announces, nobody blocks.
  const merged = runRealGit(dir, ["merge", "side", "-m", "merge side"], { HIVE_AGENT: "agent-B" });
  assert.equal(merged.status, 0, merged.stderr);

  // Revert of the side commit.
  const reverted = runRealGit(dir, ["revert", "--no-edit", "HEAD~1"], { HIVE_AGENT: "agent-B" });
  assert.equal(reverted.status, 0, reverted.stderr);

  // Cherry-pick a fresh commit that touches the announced path.
  git(dir, ["checkout", "-qb", "topic"]);
  write(dir, "src/auth.ts", "topic" + NL);
  assert.equal(commitReal(dir, "topic change").status, 0);
  git(dir, ["checkout", "-q", "main"]);
  const picked = runRealGit(dir, ["cherry-pick", "topic"], { HIVE_AGENT: "agent-B" });
  assert.equal(picked.status, 0, picked.stderr);
});

test("a fast-forward merge moves the branch while a file is announced", () => {
  const dir = makeRepo();
  git(dir, ["checkout", "-qb", "ff"]);
  write(dir, "src/auth.ts", "ff" + NL);
  assert.equal(commitReal(dir, "ff change").status, 0);
  git(dir, ["checkout", "-q", "main"]);
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  const before = head(dir);
  const merged = runRealGit(dir, ["merge", "--ff-only", "ff"], { HIVE_AGENT: "agent-B" });
  assert.equal(merged.status, 0, merged.stderr);
  assert.notEqual(head(dir), before);
});
