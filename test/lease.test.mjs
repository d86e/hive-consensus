import assert from "node:assert/strict";
import test from "node:test";
import {
  gitWrapper,
  hive,
  hiveAsync,
  leaseKeys,
  makeRepo,
  putLease,
  readEvents,
  readLease,
  waitForParked,
} from "./helpers.mjs";

function atOffset(ms) {
  return new Date(Date.now() + ms).toISOString();
}

function expiredLease(agent, key) {
  return {
    v: 1,
    agent,
    task: "stale",
    intent: "",
    key,
    startedAt: atOffset(-600000),
    expiresAt: atOffset(-300000),
  };
}

function wrapperPath(dir) {
  return dir + ":" + process.env.PATH;
}

test("claim writes an announcement blob with the identity, task and expiry", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--task", "refactor", "--ttl", "1h"], { agent: "agent-A" }).status, 0);
  const announcement = readLease(dir, "src/auth.ts");
  assert.equal(announcement.agent, "agent-A");
  assert.equal(announcement.instance, "agent-A");
  assert.equal(announcement.task, "refactor");
  assert.equal(announcement.key, "src/auth.ts");
  assert.ok(Date.parse(announcement.expiresAt) > Date.now() + 3000000);
});

test("a later announcement supersedes the blob and reports the previous announcer", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts", "--ttl", "5m"], { agent: "agent-A" });
  const second = hive(dir, ["claim", "src/auth.ts", "--ttl", "10m", "--task", "b-work", "--json"], { agent: "agent-B" });
  assert.equal(second.status, 0, second.stderr);
  const payload = JSON.parse(second.stdout);
  assert.deepEqual(payload.overlaps.map((entry) => entry.agent), ["agent-A"]);
  const announcement = readLease(dir, "src/auth.ts");
  assert.equal(announcement.agent, "agent-B");
  assert.equal(announcement.task, "b-work");
});

test("renew extends the announcement the caller owns", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "10s"], { agent: "agent-A" }).status, 0);
  const before = readLease(dir, "src/auth.ts");
  const renewed = hive(dir, ["renew", "src/auth.ts", "--ttl", "1h"], { agent: "agent-A" });
  assert.equal(renewed.status, 0, renewed.stderr);
  assert.match(renewed.stdout, /renewed/);
  const after = readLease(dir, "src/auth.ts");
  assert.equal(after.agent, "agent-A");
  assert.ok(
    Date.parse(after.expiresAt) > Date.parse(before.expiresAt) + 3000000,
    "renew must move expiresAt about an hour forward: " + before.expiresAt + " -> " + after.expiresAt,
  );
});

test("renew by a non-holder fails with exit 2 and leaves the announcement alone", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "1h"], { agent: "agent-A" }).status, 0);
  const before = readLease(dir, "src/auth.ts");
  const denied = hive(dir, ["renew", "src/auth.ts", "--ttl", "2h"], { agent: "agent-B" });
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /not yours or already expired/);
  assert.deepEqual(readLease(dir, "src/auth.ts"), before);
});

test("renew after expiry fails instead of resurrecting the announcement", () => {
  const dir = makeRepo();
  putLease(dir, "src/auth.ts", expiredLease("agent-A", "src/auth.ts"));
  const denied = hive(dir, ["renew", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /not yours or already expired/);
});

test("renew is all-or-nothing when one key is not held", () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "1h"], { agent: "agent-A" }).status, 0);
  const before = readLease(dir, "src/auth.ts");
  const denied = hive(dir, ["renew", "src/auth.ts", "src/db.ts"], { agent: "agent-A" });
  assert.equal(denied.status, 2);
  assert.deepEqual(readLease(dir, "src/auth.ts"), before, "a failed renew must not rewrite any key");
});

test("renew loses the compare-and-swap when the announcement moves during the write", async () => {
  const dir = makeRepo();
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "1h"], { agent: "agent-A" }).status, 0);
  const wrapper = gitWrapper("stdin", 900);
  const delayed = hiveAsync(dir, ["renew", "src/auth.ts", "--ttl", "2h"], {
    agent: "agent-A",
    env: { PATH: wrapperPath(wrapper) },
  });
  await waitForParked(wrapper);
  const second = hive(dir, ["renew", "src/auth.ts", "--ttl", "3h"], { agent: "agent-A" });
  assert.equal(second.status, 0, second.stderr);
  const moved = readLease(dir, "src/auth.ts");
  const first = await delayed;
  assert.equal(first.status, 2, first.stdout + first.stderr);
  assert.match(first.stderr, /changed while renewing/);
  assert.deepEqual(readLease(dir, "src/auth.ts"), moved, "the stale renew must not overwrite the newer announcement");
});

test("release does not delete an announcement another agent took over", () => {
  const dir = makeRepo();
  putLease(dir, "src/auth.ts", expiredLease("agent-A", "src/auth.ts"));
  assert.equal(hive(dir, ["claim", "src/auth.ts", "--ttl", "2m"], { agent: "agent-B" }).status, 0);
  const released = hive(dir, ["release", "src/auth.ts"], { agent: "agent-A" });
  assert.equal(released.status, 0, released.stderr);
  assert.match(released.stderr, /announced by agent-B/);
  assert.equal(readLease(dir, "src/auth.ts").agent, "agent-B");
});

test("a stale release loses the compare-and-swap to a concurrent takeover", async () => {
  const dir = makeRepo();
  putLease(dir, "src/auth.ts", expiredLease("agent-A", "src/auth.ts"));
  const wrapper = gitWrapper("delete", 900);
  const releasing = hiveAsync(dir, ["release", "src/auth.ts"], {
    agent: "agent-A",
    env: { PATH: wrapperPath(wrapper) },
  });
  await waitForParked(wrapper);
  const takeover = hive(dir, ["claim", "src/auth.ts", "--ttl", "2m"], { agent: "agent-B" });
  assert.equal(takeover.status, 0, takeover.stderr);
  const released = await releasing;
  assert.equal(released.status, 0, released.stderr);
  const after = readLease(dir, "src/auth.ts");
  assert.ok(after, "the new announcement must survive the stale release");
  assert.equal(after.agent, "agent-B");
});

test("eight concurrent announcements on one key all succeed", async () => {
  const dir = makeRepo();
  for (let round = 0; round < 6; round++) {
    const key = "src/race-" + round + ".ts";
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        hiveAsync(dir, ["claim", key, "--ttl", "2m"], { agent: "agent-" + index }),
      ),
    );
    assert.ok(
      results.every((result) => result.status === 0),
      "round " + round + " must never reject an announcement: " +
        results.map((result) => result.status + ":" + result.stderr.trim()).join(" | "),
    );
    assert.ok(leaseKeys(dir).includes(key));
    const winner = readLease(dir, key).agent;
    assert.ok(/^agent-[0-7]$/.test(winner), "the last writer wins, got " + winner);
  }
});

test("concurrent announcements on an expired key all succeed", async () => {
  const dir = makeRepo();
  for (let round = 0; round < 6; round++) {
    const key = "src/reclaim-" + round + ".ts";
    putLease(dir, key, expiredLease("agent-old", key));
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        hiveAsync(dir, ["claim", key, "--ttl", "2m"], { agent: "agent-" + index }),
      ),
    );
    assert.ok(results.every((result) => result.status === 0), "expired announcements never block");
    assert.match(readLease(dir, key).agent, /^agent-[0-5]$/);
  }
});

test("claim records one claim event per call and a claim_overlap only when needed", () => {
  const dir = makeRepo();
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-A" });
  hive(dir, ["claim", "src/auth.ts"], { agent: "agent-B" });
  const events = readEvents(dir);
  assert.equal(events.filter((event) => event.kind === "claim").length, 2);
  assert.equal(events.filter((event) => event.kind === "claim_overlap").length, 1);
});
