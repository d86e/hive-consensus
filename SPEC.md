# hive-consensus protocol

Status: 1.0.0. Reference implementation: this repository.

## 1. Scope

hive coordinates agents that share one git repository. It defines:

- where coordination state lives (git refs, files under .hive/);
- how a claim is taken, renewed and released (compare-and-swap);
- what the installed hooks enforce;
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
{ "v": 1, "agent": "agent-A", "instance": "worker-1", "task": "refactor auth",
  "intent": "", "key": "src/auth.ts", "startedAt": "2026-12-03T15:09:51.369Z",
  "expiresAt": "2026-12-03T15:14:51.369Z" }
```

A lease belongs to the pair (agent, instance). `instance` distinguishes processes
that share one `HIVE_AGENT` (a shared DSH runner identity, for example): set
`HIVE_INSTANCE` per worker. When it is unset the instance is the agent, so one
name per worker keeps working unchanged. Leases written by 1.3.0 or earlier have
no `instance` field; they are read as `instance = agent`.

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

A claim over a set of keys succeeds only if, for every key:

- the current lease on that key is absent, expired, or owned by the claimant
  (same agent and same instance);
- no live lease on an ancestor or descendant key belongs to another identity
  (see "Coverage" below).

Algorithm:

1. read every requested lease exactly once, returning both its sha and its blob;
2. if a lease is live and owned by another (agent, instance), fail with exit code 2;
3. if a live lease on a related key is owned by another identity, fail with exit code 2;
4. build one update transaction from the sha read in step 1:
   - start
   - update refs/hive/v1/lease/<key>/__key__ <new-blob> <old-sha-or-zeros> for each key
   - prepare
   - commit
5. on transaction failure, re-read and retry (bounded, 5 attempts).

The sha used as the old value MUST come from the same read that decided the lease
was free (or expired): a second read would let a lease reclaimed in between be
silently overwritten instead of failing the compare-and-swap.

An expired lease is NOT a refusal: the claimant replaces it. Clients MUST NOT treat
expiry as permission to write; expiry only means the next claim may take over.

### 4.1 Coverage

Keys are repository-relative paths compared segment by segment. A lease on
`src` covers every path below it (`src/auth.ts`, `src/db/schema.ts`), and a lease
on `src/auth.ts` is a descendant of the lease on `src`. Two keys are in conflict
when they are the same path or one is an ancestor of the other; a directory lease
and a file lease inside it are therefore mutually exclusive. `srcfoo` is not below
`src`.

Claim checks both directions: claiming `src/auth.ts` while another identity holds
`src` fails, and claiming `src` while another identity holds `src/auth.ts` fails.
Expired leases are ignored by the coverage check. The compare-and-swap itself only
covers one ref per key, so a claim that races another claim on a related key is
narrowed, not atomically excluded; run the conflicting claims in one `hive claim`
call when both keys must be exclusive.


## 5. TTL, renew and release

- Default 300 seconds; configurable per claim (--ttl 90s, 5m, 1h).
- Expiry is evaluated locally from expiresAt. Implementations MUST use UTC and MUST
  NOT rely on filesystem mtimes. (No clock-skew tolerance is defined; leases are
  meaningful on one machine by default, see §12.)
- Renewal rewrites the blob with a new expiresAt and the same key; only the holder
  (same agent and instance) may renew. Renewal is a compare-and-swap against the sha
  read before the decision. If another process moved the lease in between, renewal
  MUST fail (exit 2) and MUST NOT overwrite the newer lease.
- Release deletes the ref with a compare-and-swap delete (`git update-ref -d <ref>
  <old-sha>`). The old sha is the one that proved ownership. A lease reclaimed by
  another agent between the read and the delete MUST survive: the delete fails and
  the command reports `held by <holder>` instead of retrying.
- A key is immediately claimable once its lease ref is deleted or expired.

### 5.1 Lease state machine

| State | Definition | claim | renew | release | hook |
| --- | --- | --- | --- | --- | --- |
| absent | no ref | granted (old=zeros) | fail (exit 2) | no-op | allows |
| live, same identity | not expired, same (agent, instance) | granted, refreshes | rewrites expiresAt | CAS delete | allows |
| live, other identity | not expired, other (agent, instance) | refused (exit 2) | fail (exit 2) | refused, reports holder | refuses |
| expired | expiresAt <= now | taken over (CAS on its sha) | fail (exit 2) | CAS delete if still the same holder | allows |
| unreadable | ref exists, blob unreadable | transaction retries then fails | fail | no-op | allows for now (MAJOR limitation, see docs/CONSENSUS-AUDIT.md M7) |

### 5.2 Identity resolution

One resolver is used by claim, renew, release, guard and the hooks:

1. `HIVE_AGENT` (trimmed), else `git config hive.agent`;
2. the instance is `HIVE_INSTANCE` (trimmed), else the agent itself;
3. CLI-only fallback when neither is configured: `<host>:<pid>` (volatile, see §12);
   the guard and the hooks use `toolguard@<host>`.

Claim, renew, release and the guards treat a lease as self-held only when both agent
and instance match. Several workers that must share one `HIVE_AGENT` therefore MUST
each set a distinct `HIVE_INSTANCE`; otherwise they are one holder by definition.


## 6. Hooks

`hive init` installs three hooks. Together they gate every way a commit or branch
update can land changed paths, not only `git commit`.

| Hook | Invoked by | Paths checked | Can abort? |
| --- | --- | --- | --- |
| pre-commit | `git commit` (including `--amend`), `git commit -- <paths>` | staged index (`git diff --cached --name-only -z`) | yes (exit 1) |
| pre-merge-commit | `git merge` that creates a merge commit | the merge index (same staged check) | yes (exit 1) |
| reference-transaction | every `refs/heads/*` update: fast-forward merge, cherry-pick, revert, rebase, reset, branch -f, ... | `git diff --name-only old new` of the commit range (or `git ls-tree` for an initial commit) | yes in the `prepared` phase (exit 1) |

A reference-transaction that carries no `refs/heads/*` line (hive's own lease,
board and mode refs, git notes) is passed through without resolving the CLI: state
ref writes must not depend on the hook installation, and they cannot change source
paths.

The hooks share one gate, in this order:

1. `HIVE_DISABLE=1`: allow, append one `commit_bypass` event (the index hooks also
   print why; the reference-transaction hook records silently to avoid a duplicate
   line for the same git command).
2. Resolve the identity: `HIVE_AGENT`, then `git config hive.agent`.
   If neither is set, the gate is conditionally fail-closed: it allows the operation
   only when no live lease covers any checked path (a plain human commit in an
   untended repository keeps working), and refuses with exit 1 otherwise. The refusal
   prints the holders and the repair command (`export HIVE_AGENT=...` or
   `git config hive.agent ...`).
3. Collect the paths: the staged index for the two commit hooks; for the
   reference-transaction hook, every `refs/heads/*` line of the prepared transaction
   contributes the changed paths between its old and new commit. Non-branch refs,
   branch deletions and no-op updates are ignored.
4. For each path, collect every covering lease: the exact key and every ancestor
   directory (a lease on `src` covers `src/auth.ts`). A covering lease that is live
   and not owned by the committer (same agent and instance) refuses the operation:
   print the holder, the remaining time and the task, then exit 1.
5. All-or-nothing: one blocking lease refuses the whole transaction; no ref moves.

Refusal exit codes are captured by git: the commit/merge does not happen, and a
reference-transaction refusal aborts the ref update in the `prepared` phase (git
reports `update aborted by the reference-transaction hook`). The hook never modifies
the index or source files. A fast-forward merge may already have checked out the new
tree before the ref update is aborted; the change is then staged but cannot be
committed until the lease is free.

`.git/**` and `.hive/**` are not leases; the hooks do not read or write them beyond
the telemetry append.

### 6.1 Hook chaining

hive installs its shim as `<hook>` and chains at most one previous hook, stored as
`<hook>.hive-consensus-previous` (tool-qualified, so another tool renaming its own
previous file cannot silently steal it, and vice versa). The unversioned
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

The generated shim also counts its own invocations (`HIVE_HOOK_CHAIN_DEPTH`) and exits 1
when a chain reaches it a second time, so a foreign tool re-pointing its previous file
into a loop cannot fork a process per generation: `git commit` fails fast with a repair
hint instead of hanging. `hive doctor` reports the chain depth and loops for each hook.



## 7. Exit codes

| Command | 0 | 1 | 2 |
| --- | --- | --- | --- |
| claim | granted | internal error | held by someone else |
| renew / release | done | internal error | not yours or expired |
| board / mode / lesson / recall | done | internal error | invalid usage |
| doctor | healthy | a check failed | invalid usage |
| hook pre-commit | allow commit | refuse commit | n/a |
| hook pre-merge-commit | allow merge commit | refuse merge commit | n/a |
| hook reference-transaction | allow ref update | refuse ref update | n/a |

## 8. Events

Every command appends one JSON line to .hive/events.jsonl (best effort; never fatal):

```json
{ "ts": "2026-12-03T15:09:51.369Z", "actor": "agent-A", "kind": "claim",
  "keys": ["src/auth.ts"], "ttlMs": 300000 }
```

kind is one of claim, claim_failed, renew, release, mode, lesson, guard,
guard_failed, commit_blocked, commit_bypass, migrate.

`commit_blocked` carries `op` (commit, merge or reference-transaction) and
`reason` (held or no_identity). `commit_bypass` carries `op`, `reason`
(HIVE_DISABLE) and the checked paths. The file is local telemetry: it is gitignored
and not part of the protocol state.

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

- git >= 2.40 (update-ref --stdin transactions and the reference-transaction hook).
- A filesystem with atomic rename (any POSIX filesystem).
- No network access is required. The installed hooks may fall back to `npx`, which
  contacts the npm registry, only when hive-consensus is neither in the repository's
  node_modules nor on PATH.

## 12. Security

- The hooks run with the privileges of whoever runs the git command.
- Leases are advisory: a malicious actor can push refs directly, and
  `--no-verify` / libgit2 clients bypass local hooks. The gate is a coordination
  device, not a security boundary.
- Identity is enforced per process: each worker SHOULD have its own `HIVE_AGENT`.
  Workers that share one agent name MUST set a distinct `HIVE_INSTANCE`; otherwise
  they are indistinguishable and count as the same holder.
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
  "version": "1.4.1",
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

The installed hooks are portable `sh` scripts; they are not bound to the machine
that ran `hive init`. At hook time they resolve the CLI in this order:

1. `<repo>/node_modules/.bin/hive-consensus` (then `<repo>/node_modules/.bin/hive`);
2. a global `hive-consensus` (then `hive`) on PATH;
3. `npx --yes hive-consensus@latest hook <hook> "$@"`, which may download the package
   when it is not installed;
4. otherwise the hook prints a repair command (install the package, or put it on PATH,
   then `hive init`) and **exits 1**: an unresolvable CLI refuses the operation
   instead of skipping the gate. A repository whose hooks cannot run is not silently
   unprotected. Use `git commit --no-verify` as the explicit one-off bypass;
   `HIVE_DISABLE=1` is only handled by the CLI itself (and recorded), so it does not
   apply when the CLI cannot be resolved at all.

A hook that replaced a previous hook chains it after hive (from
`<hook>.hive-consensus-previous`, at most one wrapper; the chain is bounded and
loop-guarded as described in §6.1);
for the reference-transaction hook the stdin transaction is buffered and replayed to
both, so a chained hook sees the same input.

