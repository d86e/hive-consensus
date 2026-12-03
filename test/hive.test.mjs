import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CLI, board, git, hive, makeRepo, write } from "./helpers.mjs";

test("claim grants, second agent is denied with exit 2", () => {
  const dir = makeRepo();
  const first = hive(dir, ["claim", "src/auth.ts", "--task", "refactor"], { agent: "agent-A" });
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /granted agent-A/);

  const second = hive(dir, ["claim", "src/auth.ts"], { agent: "agent-B" });
  assert.equal(second.status, 2);
  assert.match(second.stderr, /agent-A/);

  const rows = board(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agent, "agent-A");
  assert.deepEqual(rows[0].files, ["src/auth.ts"]);
});

test("claiming two paths is all-or-nothing", () => {
  const dir = makeRepo();
  write(dir, "src/db.ts", "db\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "db"]);
  assert.equal(hive(dir, ["claim", "src/db.ts"], { agent: "agent-A" }).status, 0);

  const result = hive(dir, ["claim", "src/auth.ts", "src/db.ts"], { agent: "agent-B" });
  assert.equal(result.status, 2);
  assert.equal(git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]), "refs/hive/v1/lease/src/db.ts/__key__");
});

test("release frees the path", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(hive(dir, ["release", "src/auth.ts"], { agent: "agent-A" }).status, 0);
  assert.equal(hive(dir, ["claim", "src/auth.ts"], { agent: "agent-B" }).status, 0);
});

test("an expired lease can be taken over", async () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts", "--ttl", "1s"], { agent: "agent-A" });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const result = hive(dir, ["claim", "src/auth.ts"], { agent: "agent-B" });
  assert.equal(result.status, 0, result.stderr);
});

test("pre-commit blocks a non-holder and allows the holder", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts", "--task", "refactor"], { agent: "agent-A" });
  write(dir, "src/auth.ts", "hacked\n");
  git(dir, ["add", "-A"]);

  const blocked = spawnSync("git", ["commit", "-qm", "B edit"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, HIVE_AGENT: "agent-B" },
  });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /leased to agent-A/);

  const allowed = spawnSync("git", ["commit", "-qm", "A edit"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, HIVE_AGENT: "agent-A" },
  });
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("HIVE_DISABLE bypasses the hook", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  write(dir, "src/auth.ts", "bypass\n");
  git(dir, ["add", "-A"]);
  const result = spawnSync("git", ["commit", "-qm", "bypass"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, HIVE_AGENT: "agent-B", HIVE_DISABLE: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
});

test("freeze mode refuses new claims unless forced", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["mode", "freeze", "--reason", "red tests"]).status, 0);
  const denied = hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /freeze/);
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--force"], { agent: "agent-A" }).status, 0);
  assert.equal(hive(dir, ["mode", "free"]).status, 0);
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

test("doctor reports a healthy install", () => {
  const dir = makeRepo();
  const result = hive(dir, ["doctor"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /hook installed: true/);
  assert.match(result.stdout, /pre-merge-commit=yes/);
  assert.match(result.stdout, /reference-transaction=yes/);
});

test("verdict notes attach to a commit without changing it", () => {
  const dir = makeRepo();
  const before = git(dir, ["rev-parse", "HEAD"]);
  const added = hive(dir, ["verdict", "HEAD", "--result", "fail", "--note", "2 tests"]);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /fail: 2 tests/);
  assert.equal(git(dir, ["rev-parse", "HEAD"]), before);

  const shown = hive(dir, ["verdict", "show"]);
  assert.match(shown.stdout, /fail: 2 tests/);
  const listed = hive(dir, ["verdict", "list"]);
  assert.match(listed.stdout, /fail/);
});

test("a conflict id is claimable like a path", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "conflict/6195547c6ba1"], { agent: "agent-A" }).status, 0);
  assert.equal(hive(dir, ["claim", "conflict/6195547c6ba1"], { agent: "agent-B" }).status, 2);
  const rows = board(dir);
  assert.deepEqual(rows[0].files, ["conflict/6195547c6ba1"]);
});

test("a directory lease excludes leases below it", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src"], { agent: "agent-A" }).status, 0);
  const child = hive(dir, ["claim", "src/auth.ts"], { agent: "agent-B" });
  assert.equal(child.status, 2);
  assert.match(child.stderr, /conflicts with the live lease on src/);
  assert.ok(git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]).split("\n").every((ref) => ref === "refs/hive/v1/lease/src/__key__"));
});

test("a child lease excludes a lease on its parent directory", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts"], { agent: "agent-B" }).status, 0);
  const parent = hive(dir, ["claim", "src"], { agent: "agent-A" });
  assert.equal(parent.status, 2);
  assert.match(parent.stderr, /conflicts with the live lease on src\/auth.ts/);
});

test("a replaced pre-commit hook runs after hive, and not when hive blocks", () => {
  const dir = makeRepo();
  const hookPath = path.join(dir, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hookPath, "#!/bin/sh\necho ran >> .git/previous-ran\n");
  fs.chmodSync(hookPath, 0o755);

  const init = hive(dir, ["init"]);
  assert.equal(init.status, 0, init.stderr);
  const shim = fs.readFileSync(hookPath, "utf8");
  assert.ok(shim.indexOf("hook pre-commit") < shim.indexOf("hive-consensus-previous"), "hive must run first");

  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  write(dir, "src/auth.ts", "blocked\n");
  git(dir, ["add", "-A"]);
  const blocked = spawnSync("git", ["commit", "-qm", "x"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, HIVE_AGENT: "agent-B" },
  });
  assert.notEqual(blocked.status, 0);
  assert.ok(!fs.existsSync(path.join(dir, ".git", "previous-ran")), "previous hook must not run when hive blocks");

  hive(dir, ["release", "src/auth.ts"], { agent: "agent-A" });
  const allowed = spawnSync("git", ["commit", "-qm", "x"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, HIVE_AGENT: "agent-B" },
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.ok(fs.existsSync(path.join(dir, ".git", "previous-ran")), "previous hook must run when hive allows");
});
function hiveStdin(cwd, args, stdin, agent, extra = {}) {
  const env = { ...process.env, ...extra };
  if (agent) env.HIVE_AGENT = agent;
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    input: stdin,
    env,
  });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

test("guard grants and auto-signs from a Claude Code PreToolUse payload", () => {
  const dir = makeRepo();
  const payload = JSON.stringify({ tool_name: "Write", tool_input: { file_path: "src/auth.ts" } });
  const result = hiveStdin(dir, ["guard", "--from-stdin"], payload, "agent-A");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /guarded agent-A src\/auth.ts/);

  const rows = board(dir);
  assert.equal(rows[0].agent, "agent-A");
  assert.deepEqual(rows[0].files, ["src/auth.ts"]);
});

test("guard blocks with exit 2 and names the holder", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  const payload = JSON.stringify({ tool_input: { file_path: "src/auth.ts" } });
  const result = hiveStdin(dir, ["guard", "--from-stdin"], payload, "agent-B");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /agent-A/);
  assert.equal(board(dir).length, 1);
});

test("guard refuses paths outside the repository", () => {
  const dir = makeRepo();
  const payload = JSON.stringify({ tool_input: { file_path: "../../etc/passwd" } });
  const result = hiveStdin(dir, ["guard", "--from-stdin"], payload, "agent-A");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /outside the repository/);
});

test("guard collapses a huge multi-file payload onto the common directory", () => {
  const dir = makeRepo();
  const paths = Array.from({ length: 40 }, (_, index) => "src/pkg/f" + index + ".ts");
  const payload = JSON.stringify({ tool_input: { paths } });
  const result = hiveStdin(dir, ["guard", "--from-stdin", "--max-leases", "8"], payload, "agent-A");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /guarded agent-A src\/pkg/);
});
test("guard keeps one stable identity across hook processes", () => {
  const dir = makeRepo();
  for (const file of ["src/auth.ts", "src/other.ts"]) {
    const payload = JSON.stringify({ tool_input: { file_path: file } });
    const result = hiveStdin(dir, ["guard", "--from-stdin"], payload, null, { HIVE_AGENT: "" });
    assert.equal(result.status, 0, result.stderr);
  }
  const rows = board(dir);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.match(rows[0].agent, /^toolguard@/);
});
