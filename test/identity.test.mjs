import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { CLI, board, git, head, hive, makeRepo, readLease, write } from "./helpers.mjs";

const NL = String.fromCharCode(10);

/** An environment that definitely carries no hive identity unless extra says so. */
function envWith(extra = {}) {
  const env = { ...process.env, ...extra };
  if (!Object.hasOwn(extra, "HIVE_AGENT")) env.HIVE_AGENT = "";
  if (!Object.hasOwn(extra, "HIVE_INSTANCE")) env.HIVE_INSTANCE = "";
  return env;
}

function commitWith(dir, message, extra = {}) {
  return spawnSync("git", ["commit", "-qm", message], { cwd: dir, encoding: "utf8", env: envWith(extra) });
}

function guardWith(dir, file, extra = {}) {
  return spawnSync(process.execPath, [CLI, "guard", "--from-stdin"], {
    cwd: dir,
    encoding: "utf8",
    input: JSON.stringify({ tool_name: "Write", tool_input: { file_path: file } }),
    env: envWith(extra),
  });
}

test("claim uses HIVE_AGENT, then git config hive.agent when the environment is empty", () => {
  const viaConfig = makeRepo();
  git(viaConfig, ["config", "hive.agent", "agent-B"]);
  const claimed = hive(viaConfig, ["claim", "src/auth.ts"], { env: { HIVE_AGENT: "" } });
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.match(claimed.stdout, /announced agent-B/);
  assert.equal(readLease(viaConfig, "src/auth.ts").agent, "agent-B");

  const viaEnv = makeRepo();
  git(viaEnv, ["config", "hive.agent", "agent-B"]);
  const explicit = hive(viaEnv, ["claim", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(readLease(viaEnv, "src/auth.ts").agent, "agent-A", "HIVE_AGENT wins over git config");
});

test("a commit never needs an identity, even while a live announcement covers the path", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "B edit" + NL);
  git(dir, ["add", "-A"]);
  const before = head(dir);
  const committed = commitWith(dir, "B edit");
  assert.equal(committed.status, 0, committed.stderr);
  assert.notEqual(head(dir), before);
});

test("two workers sharing HIVE_AGENT with distinct instances see each other as overlaps", () => {
  const dir = makeRepo();
  const a = { agent: "dsh", env: { HIVE_INSTANCE: "worker-a" } };
  const b = { agent: "dsh", env: { HIVE_INSTANCE: "worker-b" } };
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--task", "card-a", "--ttl", "5m"], a).status, 0);

  // Different task, same agent: two concurrent cards of one runner, a real overlap.
  const second = hive(dir, ["claim", "src/auth.ts", "--task", "card-b", "--json", "--ttl", "5m"], b);
  assert.equal(second.status, 0, second.stderr);
  const payload = JSON.parse(second.stdout);
  assert.equal(payload.overlaps[0].agent, "dsh");
  assert.equal(payload.overlaps[0].task, "card-a");
  assert.match(second.stderr, /also announced by dsh/);
  assert.equal(readLease(dir, "src/auth.ts").instance, "worker-b", "the latest announcement wins");

  const staleRenew = hive(dir, ["renew", "src/auth.ts"], a);
  assert.equal(staleRenew.status, 2, "the older instance may not renew a re-announced key");
  assert.equal(hive(dir, ["renew", "src/auth.ts"], b).status, 0);

  const guarded = guardWith(dir, "src/auth.ts", { HIVE_AGENT: "dsh", HIVE_INSTANCE: "worker-c" });
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.match(guarded.stderr, /also being written by dsh/);
});

test("the same worker may re-announce and re-guard its key without overlapping itself", () => {
  const dir = makeRepo();
  const env = { agent: "dsh", env: { HIVE_INSTANCE: "worker-a" } };
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "1h"], env).status, 0);
  const again = hive(dir, ["claim", "src/auth.ts", "--ttl", "2h", "--json"], env);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).overlaps, []);
  const guarded = guardWith(dir, "src/auth.ts", { HIVE_AGENT: "dsh", HIVE_INSTANCE: "worker-a" });
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.match(guarded.stdout, /announced dsh src\/auth\.ts/);
});

test("guard falls back to one stable toolguard identity when no identity is configured", () => {
  const dir = makeRepo();
  for (const file of ["src/auth.ts", "src/other.ts"]) {
    const guarded = guardWith(dir, file);
    assert.equal(guarded.status, 0, guarded.stderr);
  }
  const rows = board(dir);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.match(rows[0].agent, /^toolguard@/);
});
