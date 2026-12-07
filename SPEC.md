# hive-consensus protocol

Status: 1.5.0. Reference implementation: this repository.

## 1. Scope

hive coordinates agents that share one git repository. Consensus has two halves:

- **shared state** — an announcement board of who is doing what and which files they
  are writing, the presence board, the advisory mode, and commit verdicts;
- **collective memory** — lessons, role contracts and recorded conclusions, so an agent
  that joins later inherits the same facts instead of rediscovering them.

This document defines where that state lives (git refs, files under .hive/), how an
agent announces paths (compare-and-swap), how overlaps are reported, what the installed
hook does, and the shape of lesson files and the event log.

It does NOT define a merge strategy, a scheduler, or a transport to other machines.
Concurrent edits are reconciled by merge-on-commit at commit time: real conflicts are
materialised as conflict markers in the working tree, never silently discarded.

## 2. Namespace

All refs live under:

```
refs/hive/v1/
```

The v1 segment is the protocol version. Implementations MUST reject refs from a
different major version rather than guessing.

| Ref | Value | Written by |
| --- | --- | --- |
| refs/hive/v1/lease/<key>/__key__ | announcement blob | the announcing agent, via CAS |
| refs/hive/v1/board/<agent-key>/__key__ | board blob | that agent only |
| refs/hive/v1/mode | mode blob | the coordinator or CI |

<key> is a repository-relative path with forward slashes, or a synthetic key such
as conflict/<id>. Each path segment is percent-encoded; a segment that would start
with a dot is prefixed with %2E, and a segment ending in .lock has that dot encoded.

Every keyed ref ends with the literal component __key__. It makes every ref a leaf:
without it, an announcement on src (ref refs/hive/v1/lease/src) and an announcement on
src/auth.ts (which needs src to be a directory) cannot both exist in the loose ref
store, and git refuses the layout. Implementations MUST append the
leaf and MUST ignore refs under the namespace that do not end with it.

The ref name is historical: it stores an announcement, not an exclusive claim.

## 3. Blobs

Announcement:

```json
{ "v": 1, "agent": "agent-A", "instance": "worker-1", "task": "refactor auth",
  "intent": "", "key": "src/auth.ts", "startedAt": "2026-12-03T15:09:51.369Z",
  "expiresAt": "2026-12-03T15:14:51.369Z" }
```

An announcement belongs to the pair (agent, instance). `instance` distinguishes
processes that share one `HIVE_AGENT` (a shared DSH runner identity, for example): set
`HIVE_INSTANCE` per worker. When it is unset the instance is the agent. Announcements
written by 1.3.0 or earlier have no `instance` field; they are read as
`instance = agent`.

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

state is written as `working` by every command that publishes presence; the board renders a
row as `offline` when `updatedAt` is more than 15 minutes old (`hive board --all` includes
those rows). mode is one of free, freeze. Timestamps are UTC ISO-8601 with milliseconds.

## 4. Announce

Announcing never fails and never excludes anyone. For a set of keys, a call:

1. reads every live announcement in the namespace (sha and blob together);
2. computes `overlaps`: every live announcement whose key is the same path or a
   directory ancestor/descendant of a requested key (see "Coverage") and that is not
   the caller's own work — an announcement by the same agent for the same task is
   skipped even when the instance differs (a retry, or hive-tasks announcing a task's
   paths before the guard); a different task by the same agent is still reported;
3. writes one new announcement per requested key in a single
   `git update-ref --stdin` transaction, using the sha read in step 1 as the
   compare-and-swap old value (all zeros when the ref does not exist);
4. on transaction failure, re-reads and retries (bounded); the final attempt is a
   last-writer-wins write, so an announcement is always recorded;
5. returns `{ granted: true, keys, overlaps: [{ key, agent, task, expiresAt }] }`.

An existing live announcement by another identity is replaced by the new one: the ref
holds the latest announcement for that key, and the previous announcer is reported in
`overlaps`. An expired announcement is not an overlap.

Announcing MUST NOT be treated as permission to write, and an overlap MUST NOT be
treated as a refusal. Files may be written by several agents at once; merge-on-commit
reconciles the commit.

### 4.1 Coverage

Keys are repository-relative paths compared segment by segment. An announcement on
`src` covers every path below it (`src/auth.ts`, `src/db/schema.ts`), and an
announcement on `src/auth.ts` is a descendant of the announcement on `src`. Two keys
overlap when they are the same path or one is an ancestor of the other; `srcfoo` is not
below `src`.

Coverage affects only the `overlaps` list returned to the caller. It never changes
whether an announcement is written and never blocks a commit or a ref update. The
caller's own announcements (same agent and instance) and announcements for the same
agent and task are excluded from the list, so a retry never reports itself.

## 5. TTL, renew and release

- Default 300 seconds; configurable per announcement (--ttl 90s, 5m, 1h).
- Expiry is evaluated locally from expiresAt. Implementations MUST use UTC and MUST NOT
  rely on filesystem mtimes. An expired announcement is ignored and disappears the next
  time the key is announced.
- Renewal rewrites the blob with a new expiresAt and the same key; only the announcer
  (same agent and instance) may renew. Renewal is a compare-and-swap against the sha
  read before the decision. If another process re-announced the key in between, renewal
  MUST fail (exit 2) and MUST NOT overwrite the newer announcement.
- Release deletes the ref with a compare-and-swap delete
  (`git update-ref -d <ref> <old-sha>`). The old sha is the one that proved ownership.
  An announcement re-written by another agent between the read and the delete MUST
  survive: the delete fails and the command reports `announced by <announcer>` instead
  of retrying.
- Neither renew nor release is required for correctness; they only keep the board
  accurate for the next agent.

### 5.1 Announcement state machine

| State | Definition | announce | renew | release | pre-commit hook |
| --- | --- | --- | --- | --- | --- |
| absent | no ref | writes the announcement | fail (exit 2) | no-op | announces the commit |
| live, same identity | not expired, same (agent, instance) | replaces, refreshes expiry | rewrites expiresAt | CAS delete | announces the commit |
| live, other identity | not expired, other (agent, instance) | replaces it, reports an overlap | fail (exit 2) | not deleted, reports the announcer (exit 0) | announces the commit + overlap hint |
| expired | expiresAt <= now | replaces it, no overlap | fail (exit 2) | CAS delete if still the same announcer | announces the commit |
| unreadable | ref exists, blob unreadable | replaced by the transaction | fail | reports another process (exit 0) | announces the commit |

### 5.2 Identity resolution

One resolver is used by announce, renew, release, guard and the hook:

1. `HIVE_AGENT` (trimmed), else `git config hive.agent`;
2. the instance is `HIVE_INSTANCE` (trimmed), else the agent itself;
3. CLI-only fallback when neither is configured: `<host>:<pid>` (volatile, see §12);
   the guard and the hook use `toolguard@<host>`.

An announcement is self-held only when both agent and instance match. Several workers
that must share one `HIVE_AGENT` therefore MUST each set a distinct `HIVE_INSTANCE`;
otherwise their announcements are indistinguishable and overlaps between them are not
reported.

## 6. Hooks

`hive init` installs exactly one hook, `pre-commit`. It is announce-only by default, with
one opt-in exception: a worker that exports `HIVE_TASK_ID` and `HIVE_TASK_SCOPE` gets a
hard task boundary (`§6.2`).

| Hook | Invoked by | Behaviour | Can abort? |
| --- | --- | --- | --- |
| pre-commit | `git commit` (including --amend and partial commits) | run `git diff --cached --name-only -z`, match the paths against the optional task scope, publish them on the board, append one `commit_announce` event, print one overlap hint when another identity's live announcement covers a staged path | only when the opt-in task scope refuses an out-of-scope path (exit 1); otherwise exit 0 |

The hook never edits the index or the source files and never gates the commit unless the
task scope is explicitly armed. A commit that lands concurrently with another agent's edit
is reconciled by merge-on-commit, which is chained after the announcement (see §6.1). If
the hive CLI cannot be resolved at hook time, the shim prints one skip line and the commit
continues (`HIVE_DISABLE=1` is no longer meaningful; it is accepted and ignored).

`hive init` also removes the hooks 1.4.x installed to intercept commits:
`pre-merge-commit` and `reference-transaction`. A hive shim found at either name is
unwrapped — the hook it chained is restored, or the file is deleted when there was none —
so a foreign hook is never lost. Legacy unversioned `<hook>.hive-previous` backups are
deleted and never chained.

The CLI still accepts `hive hook pre-commit|pre-merge-commit|reference-transaction`. The
scope gate can make `pre-commit` exit 1, but a shim installed by an older release ignores
any CLI status, so it cannot block a commit during an upgrade before `hive init` is
run again.

### 6.1 Hook chaining

hive installs its pre-commit shim as `<hook>` and chains at most one previous hook,
stored as `<hook>.hive-consensus-previous` (tool-qualified, so another tool renaming its
own previous file cannot silently steal it, and vice versa). The unversioned
`<hook>.hive-previous` backup written by 1.4.0 and earlier is obsolete: `hive init`
removes it and never chains it.

`hive init` resolves the existing wrapper chain before installing, following the
sibling hook files the existing shim references by name (`$(dirname "$0")/...`):

- if the hook on top is hive, it refreshes it and keeps one previous file only when the
  chain stays within `MAX_CHAIN_DEPTH`;
- if hive already lives inside a foreign wrapper (`foreign -> hive`), it refreshes the
  hive shim in place and keeps the foreign wrapper, so the chain stays two wrappers
  deep and further inits of the foreign tool stay idempotent;
- if the chain loops back to hive, is deeper than `MAX_CHAIN_DEPTH`, or the hook being
  installed is already referenced by an existing file, it flattens: the existing hook
  is replaced by a single hive shim and the output warns that the other tool must be
  re-inited;
- otherwise it chains the replaced hook (`hive -> foreign`, two wrappers).

The generated shim also counts its own invocations (`HIVE_HOOK_CHAIN_DEPTH`) and, when a
chain reaches it a second time, skips the announcement and exits 0: a foreign tool
re-pointing its previous file into a loop can neither fork forever nor block the commit.
`hive doctor` reports the chain depth and loops.

### 6.2 Scope enforcement (opt-in)

A runner that hands out task cards exports the task boundary to the worker; everything
stays local to the pre-commit environment:

- `HIVE_TASK_ID` — the task the worker is executing. Without it the check is skipped
  (a human, the queen or an unscoped worker behaves exactly as before).
- `HIVE_TASK_SCOPE` — a JSON array of repository-relative paths/globs. An empty array,
  an unparsable value or a non-array value is fail-open: the commit proceeds and, for a
  parse error, one `scope check skipped: ...` line is printed.
- `HIVE_SCOPE_ALLOW` — optional extra allowed entries (JSON array or comma-separated).
- `HIVE_SCOPE_ENFORCE=0` (also `false`, `off`, `no`) disables the gate explicitly.

Matching is pure JavaScript, no dependency: a plain entry is a directory prefix (`src`
covers `src/auth.ts` and `src/db/schema.ts`), `*` matches inside one path segment, `**`
matches across segments, and `?` matches one character. `.hive/` is always allowed (it is
coordination metadata, not task output). Every staged path must be covered; a subset is
not enough. On a violation the hook prints the task id, the out-of-scope paths, the
declared scope and a suggestion (unstage the files or ask the queen to extend the
scope), then exits 1. The installed shim propagates exactly that status; any other
failure of the hook or of its CLI resolution stays fail-open.

## 7. Exit codes

| Command | 0 | 1 | 2 |
| --- | --- | --- | --- |
| claim | announced (overlaps reported) | internal error | invalid usage |
| guard | announced (overlaps reported) | internal error | invalid usage |
| renew | renewed | internal error | not yours, expired, or changed |
| release | done (a foreign announcement is reported on stderr, never removed) | internal error | invalid usage |
| board / mode / lesson / recall | done | internal error | invalid usage |
| events prune | pruned (or dry-run report) | internal error | invalid usage or timestamp |
| doctor | healthy | a check failed | invalid usage |
| hook pre-commit | always (announcement best effort) | n/a | n/a |
| hook pre-merge-commit / reference-transaction | always (legacy shim compatibility) | n/a | n/a |

## 8. Events

Every command appends one JSON line to .hive/events.jsonl (best effort; never fatal):

```json
{ "ts": "2026-12-03T15:09:51.369Z", "actor": "agent-A", "kind": "claim",
  "keys": ["src/auth.ts"], "ttlMs": 300000 }
```

kind is one of claim, claim_overlap, renew, release, mode, lesson, lesson_recalled,
lesson_outcome, verdict, guard, commit_announce, migrate.

`claim_overlap` carries the `overlaps` entries (`key`, `agent`, `task`, `expiresAt`).
`lesson_recalled` carries the `query` and the returned lesson `lessons` ids.
`lesson_outcome` carries the updated lesson `lessons` ids, `outcome` (pass or fail) and
the optional `task` id. `commit_announce` carries `op` (commit), the staged `paths` and
the same `overlaps` shape for paths another agent is writing. The file is local telemetry: it is gitignored
and not part of the protocol state.


### 8.1 Pruning the event log

`hive events prune --before <ISO-8601> [--keep N] [--dry-run] [--json]` rewrites
`.hive/events.jsonl` and nothing else (no refs, no source files).

- keeps every event row whose `ts` is a strict ISO-8601 instant at or after `--before`;
- additionally keeps the newest `N` **event rows** with `--keep N`, even when they are
  older than the cutoff. Only JSON object lines are event rows: blank lines and
  malformed lines are always kept and do not consume the `--keep` count;
- always keeps an event row whose `ts` is not a strict ISO-8601 instant (lenient forms
  such as `"0"`, `"12-31-2025"` or `"Dec 31 2025"`, impossible dates such as
  `2026-02-30T00:00:00Z`, numeric or missing `ts`): a record that cannot be judged is
  never deleted;
- serializes writers: `append` and `prune` take `.hive/events.lock` (a lock file with
  stale detection — a dead owner or a lock older than 10 s is broken), so a prune can
  never replace the log with a snapshot that misses an event appended during the
  rewrite. A prune blocked by a live lock gives up and exits 1; append is best effort
  and skips that one event instead of failing the command;
- replaces the file atomically: the exact original bytes are first copied to
  `.hive/events.jsonl.bak-<UTC timestamp>` (fsynced), then the kept lines are written
  to a temporary sibling, fsynced, and renamed over the log (the directory is fsynced
  best effort). At most the newest 10 backups are kept; older ones are removed;
- never follows a symlink: if `.hive/events.jsonl` is a symlink, prune refuses with
  exit 1 and append skips the event, so the symlink target is never modified;
- `--dry-run` only reports what would happen and changes nothing;
- prints the removed and kept counts, or with `--json` one object carrying `before`,
  `keep`, `dryRun`, `total`, `removed`, `kept`, `backup` (null on dry-run or when
  nothing is removed), `file` and `exists`.

An invalid `--before` value (not a strict ISO-8601 instant, or not a real calendar
date such as 2026-02-30; lenient forms such as `0` or `12-31-2025`) is a usage error
(exit 2) and leaves the log untouched.

## 9. Verdicts

A test verdict is a git note under refs/notes/hive/verdict, attached to a commit
without changing its tree or its history:

~~~bash
hive verdict <sha> --result pass|fail [--note text]
hive verdict show [<sha>]
hive verdict list
~~~

The note body is pass or fail, optionally followed by ": " and free text. The verdict is
advisory: hive never blocks a commit because of it. A judge (CI or an agent) is expected
to combine it with the mode:

- fail -> hive mode freeze --reason <text>
- pass -> hive mode free (when the tree is green again)

freeze is advisory dispatch policy: a supervisor may pause starting new work, but the
consensus layer never blocks a write.

## 10. Lessons

One file per lesson under .hive/lessons/, named <iso-timestamp>-<hash>.md:

```
---
scope: src/**
evidence: 4a1f2c
status: hypothesis
recalls: 0
wins: 0
losses: 0
lastUsedAt: 
---
Text of the lesson.
```

status is hypothesis, confirmed, stale or promoted. Only confirmed and promoted
lessons are returned by recall with a ranking bonus; stale lessons are never returned.
scope accepts comma-separated globs where ** matches across directories. Unknown
frontmatter keys written by other tools are preserved on update.

### 10.1 Experience counters

- `recalls` counts how often the lesson was returned by `hive recall`;
- `wins` / `losses` count pass/fail outcomes recorded with `hive lesson record`;
- `lastUsedAt` is the ISO instant of the last recall or recorded outcome (empty when
  the lesson was never used).

`hive lesson record --lessons <id[,id...]> --outcome pass|fail [--task id]` validates
every id before writing anything, then updates the selected lessons as one batch: a
`.hive/lessons.lock` cross-process lock plus a per-file atomic replace, with a rollback
of already written files if a later write fails. A pass increments `wins`, a fail
increments `losses`, both set `lastUsedAt`, and one `lesson_outcome` event is appended.
With `--task` the record is idempotent: an existing `lesson_outcome` with the same
task, outcome and lesson set makes the command a no-op, so a retried pipeline cannot
double-count. Without `--task` every call counts.

`hive lesson stale [--json] [--days 90]` lists lessons whose experience has decayed:
`losses >= 2` with `wins == 0`, or `lastUsedAt` older than N days (a lesson without
`lastUsedAt` uses its file mtime). Reasons are `losses` and `unused`. The command is
read-only: it never edits or deletes a lesson.

### 10.2 Recall ranking

`hive recall` first filters by relevance (scope glob match, text match, status bonus),
then orders the matching lessons by `wins - losses` (descending), then by the most
recent `lastUsedAt`, then by raw relevance. Each returned lesson increments `recalls`,
sets `lastUsedAt`, and the command emits one `lesson_recalled` event with the query and
the returned ids.

Lessons are the memory half of the consensus and are meant to be used as a pair with
the announcement board: write one when a task finishes, read them when a new task
starts on the same scope, and record whether the advice helped.

## 11. Requirements

- git >= 2.40 (update-ref --stdin transactions; no special hook API is required by
  1.5.0).
- A filesystem with atomic rename (any POSIX filesystem).
- No network access is required for normal operation. The installed hook resolves the
  CLI from the repository's node_modules, then PATH, and only then falls back to
  `npx --yes hive-consensus@latest` (the same chain as the merge-on-commit hook); a
  failed fallback prints the reason and the commit continues.

## 12. Security

- The hooks run with the privileges of whoever runs the git command.
- Announcements are advisory: a malicious actor can push refs directly, and
  `--no-verify` / libgit2 clients bypass local hooks. The board is a coordination
  device, not a security boundary, and it never prevents a write.
- Identity is attributed per process: each worker SHOULD have its own `HIVE_AGENT`.
  Workers that share one agent name MUST set a distinct `HIVE_INSTANCE` so their
  announcements are distinguishable.
- No secrets are stored in refs; treat the board as public within the repository.

## 13. Local install record

`.hive/config.json` is a local record, not consensus state and not an input to
binary resolution: commands are resolved by whichever tool invokes hive (an
environment override, the repository's node_modules, then PATH). It is safe to
commit. The current schema is:

```json
{
  "schemaVersion": 2,
  "hive": "hive-consensus",
  "version": "1.5.0",
  "installedAt": "2026-12-04T00:00:00.000Z"
}
```

It MUST NOT contain the node binary, the checkout path or any other machine-specific
value. `hive init --pin <path>` is the only opt-in exception and adds `pin`: an
absolute path the user explicitly asked to pin; `hive doctor` warns that such a
repository must be re-inited on another machine.

Files written by 1.2.0 or earlier used `{ "version": 1, "installedAt", "cli", "node" }`.
On read, hive migrates such a file in place exactly once: `installedAt` is kept,
`version` becomes the package version, `cli` and `node` are dropped, and a
`migrate` event is appended to .hive/events.jsonl. `hive init` rewrites the record
unconditionally.

## 14. Hook resolution

The installed pre-commit hook is a portable `sh` script; it is not bound to the machine
that ran `hive init`. At hook time it resolves the CLI in this order:

1. `<repo>/node_modules/.bin/hive-consensus` (then `<repo>/node_modules/.bin/hive`);
2. a global `hive-consensus` (then `hive`) on PATH;
3. `npx --yes hive-consensus@latest hook pre-commit "$@"`, which may fetch the package
   once when it is installed nowhere (the same last resort as merge-on-commit);
4. otherwise it prints the concrete reason (no install, no PATH entry, no npx) and the
   commit continues — an announce-only hook must never block a commit because its CLI
   is missing. The only status the shim propagates is 1 from an explicit task-scope
   refusal; every other nonzero status is fail-open.

A hook that replaced a previous hook chains it after the announcement (from
`<hook>.hive-consensus-previous`, at most one wrapper; the chain is bounded and
loop-guarded as described in §6.1).
