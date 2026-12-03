import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, head, hive, makeRepo, runRealGit, toolsWithoutHive, write } from "./helpers.mjs";

const NL = String.fromCharCode(10);

/** A setup commit: no lease exists yet, so the hooks must let it through. */
function setupCommit(dir, message) {
  git(dir, ["add", "-A"]);
  const result = runRealGit(dir, ["commit", "-qm", message]);
  assert.equal(result.status, 0, result.stderr);
}

function claimAuth(dir) {
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
}

test("a commit to a file inside another agent directory lease is refused", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "B edit" + NL);
  git(dir, ["add", "-A"]);
  const before = head(dir);
  const blocked = runRealGit(dir, ["commit", "-qm", "B edit"], { HIVE_AGENT: "agent-B" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /covered by a live lease on src/);
  assert.match(blocked.stderr, /agent-A/);
  assert.equal(head(dir), before);
});

test("an unrelated commit still passes next to a live lease", () => {
  const dir = makeRepo();
  claimAuth(dir);
  write(dir, "other.txt", "unrelated" + NL);
  git(dir, ["add", "-A"]);
  const allowed = runRealGit(dir, ["commit", "-qm", "other"], { HIVE_AGENT: "agent-B" });
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("a non-fast-forward merge is refused while the file is leased", () => {
  const dir = makeRepo();
  git(dir, ["checkout", "-qb", "side"]);
  write(dir, "src/auth.ts", "side" + NL);
  setupCommit(dir, "side change");
  git(dir, ["checkout", "-q", "main"]);
  write(dir, "other.txt", "main" + NL);
  setupCommit(dir, "main change");
  claimAuth(dir);
  const before = head(dir);
  const blocked = runRealGit(dir, ["merge", "side", "-m", "merge side"], { HIVE_AGENT: "agent-B" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /merge refused/);
  assert.match(blocked.stderr, /leased to agent-A/);
  assert.equal(head(dir), before, "the merge commit must not land");
});

test("a fast-forward merge is refused by the reference-transaction hook", () => {
  const dir = makeRepo();
  git(dir, ["checkout", "-qb", "side"]);
  write(dir, "src/auth.ts", "ff" + NL);
  setupCommit(dir, "ff change");
  git(dir, ["checkout", "-q", "main"]);
  claimAuth(dir);
  const before = head(dir);
  const blocked = runRealGit(dir, ["merge", "--ff-only", "side"], { HIVE_AGENT: "agent-B" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /reference-transaction refused/);
  assert.equal(head(dir), before, "the branch ref must not move");
  // git checks the new tree out before updating the ref, so the working tree may
  // hold the ff content. It must still be unable to land it:
  git(dir, ["add", "-A"]);
  const followUp = runRealGit(dir, ["commit", "-qm", "land ff"], { HIVE_AGENT: "agent-B" });
  assert.notEqual(followUp.status, 0);
  assert.match(followUp.stderr, /leased to agent-A/);
  assert.equal(head(dir), before);
});

test("a cherry-pick is refused by the reference-transaction hook", () => {
  const dir = makeRepo();
  git(dir, ["checkout", "-qb", "topic"]);
  write(dir, "src/auth.ts", "cp" + NL);
  setupCommit(dir, "cp change");
  git(dir, ["checkout", "-q", "main"]);
  claimAuth(dir);
  const before = head(dir);
  const blocked = runRealGit(dir, ["cherry-pick", "topic"], { HIVE_AGENT: "agent-B" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /reference-transaction refused/);
  assert.equal(head(dir), before);
});

test("a revert is refused by the reference-transaction hook", () => {
  const dir = makeRepo();
  write(dir, "src/auth.ts", "rev" + NL);
  setupCommit(dir, "rev change");
  claimAuth(dir);
  const before = head(dir);
  const blocked = runRealGit(dir, ["revert", "--no-edit", "HEAD"], { HIVE_AGENT: "agent-B" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /reference-transaction refused/);
  assert.equal(head(dir), before);
});

test("a rebase that would change a leased file is refused", () => {
  const dir = makeRepo();
  git(dir, ["checkout", "-qb", "rb"]);
  write(dir, "rb.txt", "rb" + NL);
  setupCommit(dir, "rb work");
  git(dir, ["checkout", "-q", "main"]);
  write(dir, "src/auth.ts", "mainchange" + NL);
  setupCommit(dir, "main change");
  git(dir, ["checkout", "-q", "rb"]);
  claimAuth(dir);
  const before = git(dir, ["rev-parse", "refs/heads/rb"]);
  const blocked = runRealGit(dir, ["rebase", "main"], { HIVE_AGENT: "agent-B" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /reference-transaction refused/);
  assert.equal(git(dir, ["rev-parse", "refs/heads/rb"]), before, "the branch ref must not move");
});

test("an unresolvable CLI refuses a real commit with the repair command", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  write(dir, "other.txt", "no cli" + NL);
  git(dir, ["add", "-A"]);
  const before = head(dir);
  const blocked = runRealGit(dir, ["commit", "-qm", "no cli"], {
    PATH: toolsWithoutHive(dir),
    HIVE_AGENT: "",
  });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /refusing to skip the lease check/);
  assert.match(blocked.stderr, /npm install --save-dev hive-consensus/);
  assert.equal(head(dir), before);
});
test("a replaced reference-transaction hook is chained with the same stdin", () => {
  const dir = makeRepo();
  const hookPath = path.join(dir, ".git", "hooks", "reference-transaction");
  const log = path.join(dir, ".git", "previous-tx.log");
  fs.writeFileSync(hookPath, "#!/bin/sh" + NL + "cat >> .git/previous-tx.log" + NL);
  fs.chmodSync(hookPath, 0o755);

  const init = hive(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  assert.ok(fs.existsSync(path.join(dir, ".git", "hooks", "reference-transaction.hive-consensus-previous")));

  write(dir, "other.txt", "chained" + NL);
  git(dir, ["add", "-A"]);
  const commit = runRealGit(dir, ["commit", "-qm", "chained"]);
  assert.equal(commit.status, 0, commit.stderr);
  const seen = fs.readFileSync(log, "utf8");
  assert.match(seen, /refs\/heads\/main/, "the chained hook must receive the ref update lines");
});
test("hive state refs do not need the hook CLI to be resolvable", () => {
  const dir = makeRepo();
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true, force: true });
  const env = { PATH: toolsWithoutHive(dir) };
  const claim = hive(dir, ["claim", "src/auth.ts", "--ttl", "2m"], { agent: "agent-A", env });
  assert.equal(claim.status, 0, claim.stderr);
  assert.match(claim.stdout, /granted agent-A/);
  const release = hive(dir, ["release", "src/auth.ts"], { agent: "agent-A", env });
  assert.equal(release.status, 0, release.stderr);
  assert.match(release.stdout, /released src\/auth.ts/);
});
