import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { CLI, git, head, hive, makeRepo, readEvents, readLease, write } from "./helpers.mjs";

const NL = String.fromCharCode(10);

/** An environment that definitely carries no hive identity unless `extra` says so. */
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

test("a commit without identity is refused when a live lease covers a staged path", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "B edit" + NL);
  git(dir, ["add", "-A"]);
  const before = head(dir);
  const refused = commitWith(dir, "B edit");
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr, /identity is not set/);
  assert.match(refused.stderr, /HIVE_AGENT/);
  assert.equal(head(dir), before, "the commit must not land");
  const blocked = readEvents(dir).filter((event) => event.kind === "commit_blocked");
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].reason, "no_identity");
  assert.deepEqual(blocked[0].paths, ["src/auth.ts"]);
});

test("a commit without identity is allowed when no live lease covers it", () => {
  const dir = makeRepo();
  write(dir, "other.txt", "unrelated" + NL);
  git(dir, ["add", "-A"]);
  const before = head(dir);
  const allowed = commitWith(dir, "unrelated");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.notEqual(head(dir), before);
});

test("git config hive.agent counts as an identity for enforcement", () => {
  const holder = makeRepo();
  git(holder, ["config", "hive.agent", "agent-B"]);
  assert.equal(hive(holder, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(holder, "src/auth.ts", "B edit" + NL);
  git(holder, ["add", "-A"]);
  const refused = commitWith(holder, "B edit");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /leased to agent-A/);

  const owner = makeRepo();
  git(owner, ["config", "hive.agent", "agent-B"]);
  const claimed = hive(owner, ["claim", "src/auth.ts"], { env: { HIVE_AGENT: "" } });
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.match(claimed.stdout, /granted agent-B/);
  write(owner, "src/auth.ts", "B edit" + NL);
  git(owner, ["add", "-A"]);
  const allowed = commitWith(owner, "B edit");
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("two workers sharing HIVE_AGENT stay mutually exclusive", () => {
  const dir = makeRepo();
  const a = { agent: "dsh", env: { HIVE_INSTANCE: "worker-a" } };
  const b = { agent: "dsh", env: { HIVE_INSTANCE: "worker-b" } };
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], a).status, 0);
  assert.equal(hive(dir, ["claim", "src/db.ts", "--ttl", "5m"], b).status, 0, "a second card on another key is fine");

  const stolen = hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], b);
  assert.equal(stolen.status, 2);
  assert.match(stolen.stderr, /another instance of dsh/);
  assert.equal(readLease(dir, "src/auth.ts").instance, "worker-a", "a live lease is never silently overwritten");
  assert.equal(readLease(dir, "src/db.ts").instance, "worker-b");

  const guarded = guardWith(dir, "src/auth.ts", { HIVE_AGENT: "dsh", HIVE_INSTANCE: "worker-b" });
  assert.equal(guarded.status, 2);
  assert.match(guarded.stderr, /another instance of dsh/);

  write(dir, "src/auth.ts", "B edit" + NL);
  git(dir, ["add", "-A"]);
  const blocked = commitWith(dir, "B edit", { HIVE_AGENT: "dsh", HIVE_INSTANCE: "worker-b" });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /leased to dsh/);
  const allowed = commitWith(dir, "A edit", { HIVE_AGENT: "dsh", HIVE_INSTANCE: "worker-a" });
  assert.equal(allowed.status, 0, allowed.stderr);

  write(dir, "src/db.ts", "B db edit" + NL);
  git(dir, ["add", "src/db.ts"]);
  const blockedB = commitWith(dir, "B db edit", { HIVE_AGENT: "dsh", HIVE_INSTANCE: "worker-b" });
  assert.equal(blockedB.status, 0, blockedB.stderr);
  write(dir, "src/db.ts", "A db edit" + NL);
  git(dir, ["add", "src/db.ts"]);
  const cross = commitWith(dir, "A db edit", { HIVE_AGENT: "dsh", HIVE_INSTANCE: "worker-a" });
  assert.notEqual(cross.status, 0, "the same identity on a different instance must not commit the other key");
  assert.match(cross.stderr, /leased to dsh/);
});

test("the same worker may re-claim and re-guard its key", () => {
  const dir = makeRepo();
  const env = { agent: "dsh", env: { HIVE_INSTANCE: "worker-a" } };
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "1h"], env).status, 0);
  const first = readLease(dir, "src/auth.ts");
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "2h"], env).status, 0);
  const second = readLease(dir, "src/auth.ts");
  assert.equal(second.instance, "worker-a");
  assert.ok(Date.parse(second.expiresAt) > Date.parse(first.expiresAt));
  const guarded = guardWith(dir, "src/auth.ts", { HIVE_AGENT: "dsh", HIVE_INSTANCE: "worker-a" });
  assert.equal(guarded.status, 0, guarded.stderr);
  assert.match(guarded.stdout, /guarded dsh src\/auth.ts/);
});

test("HIVE_DISABLE records a commit_bypass event", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" }).status, 0);
  write(dir, "src/auth.ts", "B edit" + NL);
  git(dir, ["add", "-A"]);
  const result = commitWith(dir, "B edit", { HIVE_AGENT: "agent-B", HIVE_DISABLE: "1" });
  assert.equal(result.status, 0, result.stderr);
  const bypass = readEvents(dir).filter((event) => event.kind === "commit_bypass");
  const indexBypass = bypass.filter((event) => event.op === "commit");
  assert.equal(indexBypass.length, 1);
  assert.equal(indexBypass[0].reason, "HIVE_DISABLE");
  assert.ok(indexBypass[0].paths.includes("src/auth.ts"), JSON.stringify(indexBypass[0].paths));
});
