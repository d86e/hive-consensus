# hive-consensus protocol

Status: 1.0.0. Reference implementation: this repository.

## 1. Scope

hive coordinates agents that share one git repository. It defines:

- where coordination state lives (git refs, files under .hive/);
- how a claim is taken, renewed and released (compare-and-swap);
- what the pre-commit hook enforces;
- the shape of the lesson files and the event log.

It does not define a merge strategy, a scheduler, or a transport to other machines.

## 2. Namespace

All refs live under:

```
refs/hive/v1/
```

The v1 segment is the protocol version. Implementations MUST reject refs from a
different major version rather than guessing.

| Ref | Value | Written by |
| --- | --- | --- |
| refs/hive/v1/lease/<key>/__key__ | lease blob | the holder, via CAS |
| refs/hive/v1/board/<agent-key>/__key__ | board blob | that agent only |
| refs/hive/v1/mode | mode blob | the coordinator or CI |

<key> is a repository-relative path with forward slashes, or a synthetic key such
as conflict/<id>. Each path segment is percent-encoded; a segment that would start
with a dot is prefixed with %2E, and a segment ending in .lock has that dot encoded.

Every keyed ref ends with the literal component __key__. It makes every ref a leaf:
without it, a lease on src (ref refs/hive/v1/lease/src) and a lease on src/auth.ts
(which needs src to be a directory) cannot both exist in the loose ref store, and git
fails with "cannot lock ref ... exists". Implementations MUST append the leaf and MUST
ignore refs under the namespace that do not end with it.

## 3. Blobs

Lease:

```json
{ "v": 1, "agent": "agent-A", "task": "refactor auth", "intent": "",
  "key": "src/auth.ts", "startedAt": "2026-12-03T15:09:51.369Z",
  "expiresAt": "2026-12-03T15:14:51.369Z" }
```

Board:

```json
{ "v": 1, "agent": "agent-A", "task": "refactor auth", "state": "working",
  "files": ["src/auth.ts"], "updatedAt": "2026-12-03T15:09:51.369Z",
  "host": "m2.local", "pid": 1234 }
```

Mode:

```json
{ "v": 1, "mode": "free", "reason": "", "since": "2026-12-03T15:00:00.000Z" }
```

state is one of working, idle, blocked. mode is one of free, freeze.
Timestamps are UTC ISO-8601 with milliseconds.

## 4. Claim

A claim over a set of keys succeeds only if, for every key, the current lease is
absent, expired, or held by the claimant.

Algorithm:

1. read every requested lease;
2. if any lease is live and owned by another agent, fail with exit code 2;
3. build one update transaction:
   - start
   - update refs/hive/v1/lease/<key> <new-blob> <old-sha-or-zeros> for each key
   - prepare
   - commit
4. on transaction failure, re-read and retry (bounded, 5 attempts).

An expired lease is NOT a refusal: the claimant replaces it. Clients MUST NOT treat
expiry as permission to write; expiry only means the next claim may take over.

## 5. TTL

- Default 300 seconds; configurable per claim (--ttl 90s, 5m, 1h).
- Expiry is evaluated locally from expiresAt. Implementations MUST use UTC and MUST
  NOT rely on filesystem mtimes.
- Renewal rewrites the blob with a new expiresAt and the same key; only the holder
  may renew.
- Release deletes the ref. A released key is immediately claimable.

## 6. pre-commit hook

The hook runs on every git commit in the repository where hive init was run.

1. If HIVE_DISABLE=1, exit 0.
2. Resolve the identity: HIVE_AGENT, then git config hive.agent.
   If neither is set, print a warning and exit 0 (fail open: the tool must not block
   a human by default).
3. Collect staged paths (git diff --cached --name-only -z).
4. For each path, find the closest lease: the path itself, then each parent directory.
5. If a lease is live and its agent differs from the committer, refuse: print the
   holder, the remaining time and the task, then exit 1.

The hook never modifies the index or the working tree.

## 7. Exit codes

| Command | 0 | 1 | 2 |
| --- | --- | --- | --- |
| claim | granted | internal error | held by someone else |
| renew / release | done | internal error | not yours or expired |
| board / mode / lesson / recall | done | internal error | invalid usage |
| doctor | healthy | a check failed | invalid usage |
| hook pre-commit | allow commit | refuse commit | n/a |

## 8. Events

Every command appends one JSON line to .hive/events.jsonl (best effort; never fatal):

```json
{ "ts": "2026-12-03T15:09:51.369Z", "actor": "agent-A", "kind": "claim",
  "keys": ["src/auth.ts"], "ttlMs": 300000 }
```

kind is one of claim, claim_failed, renew, release, mode, lesson, commit_blocked,
migrate.
The file is local telemetry: it is gitignored and not part of the protocol state.

## 9. Verdicts

A test verdict is a git note under refs/notes/hive/verdict, attached to a commit
without changing its tree or its history:

~~~bash
hive verdict <sha> --result pass|fail [--note text]
hive verdict show [<sha>]
hive verdict list
~~~

The note body is pass or fail, optionally followed by ": " and free text. The
verdict is advisory: hive never blocks a commit because of it. A judge (CI or an
agent) is expected to combine it with the mode:

- fail -> hive mode freeze --reason <text>
- pass -> hive mode free (when the tree is green again)

## 10. Lessons

One file per lesson under .hive/lessons/, named <iso-timestamp>-<hash>.md:

```
---
scope: src/**
evidence: 4a1f2c
status: hypothesis
---
Text of the lesson.
```

status is hypothesis, confirmed, stale or promoted. Only confirmed and promoted
lessons are returned by recall with a ranking bonus; stale lessons are never
returned. scope accepts comma-separated globs where ** matches across directories.

## 11. Requirements

- git >= 2.40 (update-ref --stdin transactions).
- A filesystem with atomic rename (any POSIX filesystem).
- No network access is required. The installed pre-commit hook may fall back to `npx`,
  which contacts the npm registry, only when hive-consensus is neither in the
  repository's node_modules nor on PATH.

## 12. Security

- The hook runs with the privileges of whoever runs git commit.
- Leases are advisory: a malicious actor can push refs directly.
- No secrets are stored in refs; treat the board as public within the repository.

## 13. Local install record

`.hive/config.json` is a local record, not coordination state and not an input to
binary resolution: commands are resolved by whichever tool invokes hive (an
environment override, the repository's node_modules, then PATH). It is safe to
commit. The current schema is:

```json
{
  "schemaVersion": 2,
  "hive": "hive-consensus",
  "version": "1.3.0",
  "installedAt": "2026-12-04T00:00:00.000Z"
}
```

It MUST NOT contain the node binary, the checkout path or any other
machine-specific value. `hive init --pin <path>` is the only opt-in exception and
adds `pin`: an absolute path the user explicitly asked to pin; `hive doctor`
warns that such a repository must be re-inited on another machine.

Files written by 1.2.0 or earlier used `{ "version": 1, "installedAt", "cli", "node" }`.
On read, hive migrates such a file in place exactly once: `installedAt` is kept,
`version` becomes the package version, `cli` and `node` are dropped, and a
`migrate` event is appended to `.hive/events.jsonl`. `hive init` rewrites the
record unconditionally.

## 14. Hook resolution

The installed pre-commit hook is a portable `sh` script; it is not bound to the
machine that ran `hive init`. At commit time it resolves the CLI in this order:

1. `<repo>/node_modules/.bin/hive-consensus` (then `<repo>/node_modules/.bin/hive`);
2. a global `hive-consensus` (then `hive`) on PATH;
3. `npx --yes hive-consensus@latest hook pre-commit "$@"`, which may download the
   package when it is not installed;
4. otherwise it prints a hint and exits 0, so a missing coordinator never blocks a
   human's commit.

Only a real lease refusal (exit 1) or a tool failure is propagated; an
unresolvable CLI is skipped.
