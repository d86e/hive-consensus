import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { checkScope, matchesPattern, parseScope } from "../src/scope.js";
import { git, makeRepo, readEvents, runRealGit, write } from "./helpers.mjs";

function head(dir) {
  return git(dir, ["rev-parse", "--short", "HEAD"]);
}

function commitEnv(env = {}) {
  return { HIVE_AGENT: "agent-A", ...env };
}

function stage(dir, files) {
  for (const [file, content] of Object.entries(files)) write(dir, file, content);
  git(dir, ["add", "-A"]);
}

function commit(dir, env, message = "scoped commit") {
  return runRealGit(dir, ["commit", "-qm", message], commitEnv(env));
}

test("scope parsing is opt-in and fails open on a broken declaration", () => {
  assert.equal(parseScope({}), null);
  assert.equal(parseScope({ HIVE_TASK_ID: "t1" }), null, "no scope means no enforcement");
  assert.equal(parseScope({ HIVE_TASK_ID: "t1", HIVE_TASK_SCOPE: "[]" }), null, "an empty scope skips");
  assert.equal(parseScope({ HIVE_TASK_ID: "t1", HIVE_TASK_SCOPE: '""' }).failOpen, true, "a non-array declaration fails open");
  assert.equal(parseScope({ HIVE_TASK_ID: "", HIVE_TASK_SCOPE: '["src/**"]' }), null, "no task id means a human");
  assert.equal(
    parseScope({ HIVE_TASK_ID: "t1", HIVE_TASK_SCOPE: '["src/**"]', HIVE_SCOPE_ENFORCE: "0" }),
    null,
    "HIVE_SCOPE_ENFORCE=0 disables the gate",
  );

  const broken = parseScope({ HIVE_TASK_ID: "t1", HIVE_TASK_SCOPE: "not json" });
  assert.equal(broken.failOpen, true);
  const wrongType = parseScope({ HIVE_TASK_ID: "t1", HIVE_TASK_SCOPE: '{"path":"src/"}' });
  assert.equal(wrongType.failOpen, true);

  const parsed = parseScope({ HIVE_TASK_ID: "t1", HIVE_TASK_SCOPE: '["src/**","./tests/","docs/*.md"]' });
  assert.equal(parsed.taskId, "t1");
  assert.deepEqual(parsed.patterns, ["src/**", "tests", "docs/*.md"]);
  assert.deepEqual(parseScope({ HIVE_TASK_ID: "t1", HIVE_TASK_SCOPE: '["."]' }).patterns, ["**"]);
  assert.deepEqual(
    parseScope({ HIVE_TASK_ID: "t1", HIVE_TASK_SCOPE: '["/repo/src/**"]' }, { repoTop: "/repo" }).patterns,
    ["src/**"],
  );
});

test("scope patterns: directory prefixes, single-segment * and multi-segment **", () => {
  assert.equal(matchesPattern("src/auth.ts", "src"), true);
  assert.equal(matchesPattern("src/a/b.ts", "src"), true);
  assert.equal(matchesPattern("src-other/a.ts", "src"), false);
  assert.equal(matchesPattern("src/a/b.ts", "src/*.ts"), false);
  assert.equal(matchesPattern("src/a/b.ts", "src/*"), false, "* must not cross a slash");
  assert.equal(matchesPattern("src/a/b.ts", "src/**"), true);
  assert.equal(matchesPattern("docs/readme.md", "**/*.md"), true);
  assert.equal(matchesPattern("readme.md", "**/*.md"), true);
  assert.equal(matchesPattern("docs/a/b/c.ts", "docs/**/c.ts"), true);
  assert.equal(matchesPattern("docs/a/b/c.ts", "docs/**/*.ts"), true);
  assert.equal(matchesPattern("docs/a/b.js", "docs/**/*.ts"), false);

  const scope = { patterns: ["src/**"], allow: ["docs/allowed.md"] };
  assert.deepEqual(checkScope(["src/a.ts", "docs/allowed.md", ".hive/events.jsonl", "docs/other.md"], scope), {
    ok: false,
    blocked: ["docs/other.md"],
  });
});

test("an in-scope commit passes and is announced", () => {
  const dir = makeRepo();
  stage(dir, { "src/auth.ts": "scoped change\n", "tests/auth.test.ts": "test\n" });
  const result = commit(dir, { HIVE_TASK_ID: "card-1", HIVE_TASK_SCOPE: '["src/**","tests/**"]' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readEvents(dir).filter((event) => event.kind === "commit_announce").length, 1);
});

test("an out-of-scope staged path refuses the commit with the task, files and scope", () => {
  const dir = makeRepo();
  const before = head(dir);
  stage(dir, { "src/auth.ts": "in scope\n", "docs/readme.md": "out of scope\n" });

  const result = commit(dir, { HIVE_TASK_ID: "card-7", HIVE_TASK_SCOPE: '["src/**"]' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /task card-7: staged paths outside the declared scope/);
  assert.match(result.stderr, /outside scope: docs\/readme\.md/);
  assert.match(result.stderr, /declared scope: src\/\*\*/);
  assert.match(result.stderr, /git restore --staged|extend the task scope/);
  assert.doesNotMatch(result.stderr, /outside scope: src\/auth\.ts/);
  assert.equal(head(dir), before, "the commit must not be created");
  assert.equal(git(dir, ["diff", "--cached", "--name-only"]).includes("docs/readme.md"), true);
  assert.equal(readEvents(dir).filter((event) => event.kind === "commit_announce").length, 0);
});

test("a plain directory scope passes descendants and an out-of-tree file is refused", () => {
  const dir = makeRepo();
  stage(dir, { "src/nested/deep/file.ts": "nested\n" });
  const allowed = commit(dir, { HIVE_TASK_ID: "card-2", HIVE_TASK_SCOPE: '["src"]' });
  assert.equal(allowed.status, 0, allowed.stderr);

  stage(dir, { "README.md": "outside\n" });
  const blocked = commit(dir, { HIVE_TASK_ID: "card-2", HIVE_TASK_SCOPE: '["src"]' });
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /outside scope: README\.md/);
});

test("glob scopes distinguish * from **", () => {
  const dir = makeRepo();
  stage(dir, { "src/a/b.ts": "** ok\n" });
  let result = commit(dir, { HIVE_TASK_ID: "card-3", HIVE_TASK_SCOPE: '["src/**"]' });
  assert.equal(result.status, 0, result.stderr);

  stage(dir, { "src/a/b.js": "wrong type\n" });
  result = commit(dir, { HIVE_TASK_ID: "card-3", HIVE_TASK_SCOPE: '["src/**/*.ts"]' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /outside scope: src\/a\/b\.js/);

  stage(dir, { "src/a/b/c.ts": "nested\n" });
  result = commit(dir, { HIVE_TASK_ID: "card-3", HIVE_TASK_SCOPE: '["src/*.ts"]' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /outside scope: src\/a\/b\/c\.ts/, "* must not cross a slash");
});

test("no task id, an empty scope, a disabled gate and a broken declaration all let the commit through", () => {
  const dir = makeRepo();
  for (const [label, env] of [
    ["no task", {}],
    ["empty scope", { HIVE_TASK_ID: "card-4", HIVE_TASK_SCOPE: "[]" }],
    ["disabled", { HIVE_TASK_ID: "card-4", HIVE_TASK_SCOPE: '["src/**"]', HIVE_SCOPE_ENFORCE: "0" }],
  ]) {
    stage(dir, { ["outside-" + label.replaceAll(" ", "-") + ".txt"]: label + "\n" });
    const result = commit(dir, env, label);
    assert.equal(result.status, 0, label + ": " + result.stderr);
  }

  stage(dir, { "broken-declaration.txt": "json error\n" });
  const broken = commit(dir, { HIVE_TASK_ID: "card-4", HIVE_TASK_SCOPE: "not json" });
  assert.equal(broken.status, 0, broken.stderr);
  assert.match(broken.stderr, /scope check skipped: HIVE_TASK_SCOPE is not valid JSON/);
});

test(".hive/ and HIVE_SCOPE_ALLOW are always allowed", () => {
  const dir = makeRepo();
  stage(dir, { ".hive/notes.md": "coordination metadata\n", "src/auth.ts": "in scope\n" });
  let result = commit(dir, { HIVE_TASK_ID: "card-5", HIVE_TASK_SCOPE: '["src/**"]' });
  assert.equal(result.status, 0, result.stderr);

  stage(dir, { "docs/allowed.md": "allowed by env\n" });
  result = commit(dir, {
    HIVE_TASK_ID: "card-5",
    HIVE_TASK_SCOPE: '["src/**"]',
    HIVE_SCOPE_ALLOW: '["docs/allowed.md"]',
  });
  assert.equal(result.status, 0, result.stderr);

  stage(dir, { "docs/other.md": "not allowed\n" });
  result = commit(dir, {
    HIVE_TASK_ID: "card-6",
    HIVE_TASK_SCOPE: '["src/**"]',
    HIVE_SCOPE_ALLOW: "docs/allowed.md,docs/other.md",
  });
  assert.equal(result.status, 0, result.stderr, "comma-separated allow entries are accepted");

  stage(dir, { "docs/denied.md": "not allowed\n" });
  result = commit(dir, {
    HIVE_TASK_ID: "card-6",
    HIVE_TASK_SCOPE: '["src/**"]',
    HIVE_SCOPE_ALLOW: "docs/allowed.md",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /outside scope: docs\/denied\.md/);
});