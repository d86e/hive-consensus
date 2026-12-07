# hive-consensus

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/d86e/hive-consensus/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-consensus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![git](https://img.shields.io/badge/git-%3E%3D2.40-orange.svg)](https://git-scm.com/)

**Consensus is shared state plus collective memory.** When several agents work in one
git repository, hive-consensus gives all of them the same source of truth: an
announcement board of who is doing what and which files they are writing, and a
collective memory of lessons, roles and verdicts. Everything lives in git refs and
files under `.hive/` — no server, no service, no database.

```
refs/hive/v1/lease/<path>      who announced they are writing this path, until when
refs/hive/v1/board/<agent>     what each agent is doing right now
refs/hive/v1/mode              free, or freeze while tests are red (advisory)
.hive/lessons/*.md             what one agent learned, for the next one
```

The `lease/` segment is a historical ref name: it holds an announcement, never an
exclusive claim.

Because it is git, a push carries the announcements with the code, and any agent that
fetches sees the same board and the same memory.

> ~1.9k lines of source, zero dependencies, git >= 2.40

**Built for**: several agents (or agents and humans) sharing one checkout; swarms that
should see each other's work without serializing; teams that want coordination without
standing up infrastructure.

**Not built for**: keeping agents away from a file (nobody is kept away — concurrent
edits are reconciled at commit time); cross-machine fleet coordination (refs need a
push/fetch loop); projects with a single agent.

---

## The problem

Two agents read src/auth.ts, both start refactoring it, both commit. One of them loses
the race silently — or they spend ten minutes each producing a conflict nobody asked
for. And when one of them discovers how the code really behaves, that knowledge dies
with the session.

Git knows nothing about who is working, what they are touching, or what was learned
last time.

## The board: concurrency first

The consensus layer does not get between an agent and its work. It is a notice board:

- an agent **announces** the paths it is about to write (`hive claim` / `hive guard`);
- the announcement is visible to everyone (`hive board`, the event log, the panel);
- **several agents may write the same file at the same time.** An announcement never
  refuses another agent's write;
- when the paths overlap, the announcing agent sees the other announcements as
  `overlaps` — useful information, not a stop sign;
- when both commit, **merge-on-commit** performs a three-way merge at commit time.
  A real conflict is preserved as conflict markers in the file; nothing is silently
  discarded. The agent resolves it the normal way and commits again.

So the common case — two agents editing different parts of the same file — just works.
The rare case — the same lines changed twice — surfaces as an explicit conflict instead
of a lost update. Neither case waits for another agent.

## What it does

| Command | Effect |
| --- | --- |
| hive claim src/auth.ts --task "refactor auth" | announce that you are writing this path; always succeeds, reports overlaps |
| hive guard src/auth.ts | announce a tool call's paths (always succeeds, never blocks the tool) |
| hive board | who is working on what right now |
| hive renew / hive release | keep your announcement fresh, or clear it |
| hive mode freeze --reason "tests red" | ask the runner to pause dispatch (advisory; never blocks writes) |
| hive lesson add --scope "src/**" --evidence <sha> "..." | record something learned |
| hive lesson record --lessons <ids> --outcome pass\|fail [--task T] | score remembered lessons after a task (atomic counters + event) |
| hive lesson stale [--days 90] [--json] | list lessons whose advice decayed (read-only) |
| hive recall src/auth.ts | read what earlier agents learned about this path |
| hive verdict <sha> --result pass\|fail --note "..." | attach a test verdict to a commit, in git notes |
| hive claim conflict/<id> | announce that you are handling a merge conflict recorded by merge-on-commit |
| hive events prune --before <ISO8601> [--keep N] [--dry-run] | drop old event-log rows; backup first, atomic replace |

## Install

```bash
npx hive-consensus init        # install the announce-only pre-commit hook, create .hive/, append AGENTS.md
npx hive-consensus doctor      # check git, the hook, the current announcements and the install record
```

`hive init` is idempotent and safe to re-run after an upgrade. It installs exactly one
hook, `pre-commit`, plus the repository state. The hook's only job is to announce the
commit: it publishes the staged paths on the board, appends a `commit_announce` event
and prints a one-line overlap hint when someone else is writing one of those paths. It
**always exits 0** and never edits the index or the source files. At commit time it
resolves hive-consensus exactly like the merge-on-commit hook does — repository
`node_modules/.bin`, then PATH, then `npx --yes hive-consensus@latest`; if all three
fail it prints the concrete reason and the commit continues.

The hook chains the hook it replaced (normally merge-on-commit) and stays at most two
wrappers deep; if another tool later wraps hive, `hive init` refreshes hive in place.
Installs from 1.4.x are cleaned up: the old `pre-merge-commit` and
`reference-transaction` shims are removed (a foreign hook they had replaced is handed
back), and the unversioned `*.hive-previous` backups are deleted. Since 1.5.0
hive-consensus does not intercept commits, merges or ref updates at all.

### The install record

`hive init` writes `.hive/config.json` — a portable record, not consensus state:

```json
{ "schemaVersion": 2, "hive": "hive-consensus", "version": "1.5.0", "installedAt": "2026-12-04T00:00:00.000Z" }
```

It stores no node or checkout path, so it is safe to commit. Files written by 1.2.0 or
earlier (absolute `cli`/`node` paths) are migrated in place on the next read and
recorded as a `migrate` event. If you really want a machine-local path recorded,
`hive init --pin <path>` is the explicit opt-in.

## 60-second demo

Two agents, one file, no waiting:

```bash
# agent A announces first
HIVE_AGENT=agent-A hive claim src/auth.ts --task "refactor auth"
# announced agent-A src/auth.ts for 5m00s

# agent B announces the same path: this succeeds
HIVE_AGENT=agent-B hive claim src/auth.ts --task "add tests"
# announced agent-B src/auth.ts for 5m00s
# [hive] also announced by agent-A: src/auth.ts (refactor auth) — continuing; merge-on-commit reconciles the change

HIVE_AGENT=agent-B hive board
# AGENT    STATE    TASK           FILES        AGE
# agent-A  working  refactor auth  src/auth.ts  2s ago
# agent-B  working  add tests      src/auth.ts  0s ago
```

Both commit. merge-on-commit three-way merges at commit time; if the edits really
collide, the conflict is materialized as markers in the file and the agent resolves it —
nothing is lost silently.

```bash
HIVE_AGENT=agent-B git commit -am "add tests"
# [hive] commit announced 1 path(s); also announced by agent-A — continuing, merge-on-commit reconciles the change
```

## Shared knowledge and experience (collective memory)

The board tells agents what is happening *now*; the memory tells them what happened
*before*. Both are part of the consensus, and the workflow treats them as a pair:
**write when you finish, read when you start.**

```bash
# when you finish a task / a session, record what you learned
hive lesson add --scope "src/auth/**" --evidence 4a1f2c \
  "Tokens are read once in the middleware; the handler never sees them."
hive lesson add --scope "**/*.test.ts" "Focused test first: npm test -- --grep <name>."

# when you start, read what earlier agents already learned
hive recall src/auth.ts         # lessons whose scope matches this path
hive recall "token middleware"  # lessons that mention this text
```

Lessons are small markdown files under `.hive/lessons/`, with a scope, an evidence
reference and a status (hypothesis, confirmed, stale, promoted). They travel with the
repository. Roles and their contracts (`.hive/roles/*.md`), the verdict notes on
commits and the mode ref complete the collective memory: an agent that joins later
inherits the same facts instead of rediscovering them.

Every lesson also carries an experience record in its frontmatter: `recalls`, `wins`,
`losses` and `lastUsedAt`. `hive recall` counts the recall and prefers lessons with a
better win/loss record; outcomes are recorded explicitly:

```bash
# after the task, score the lessons that were recalled
hive lesson record --lessons <id[,id...]> --outcome pass --task <task-id>
hive lesson record --lessons <id> --outcome fail
# retrying the same --task and outcome is a no-op: a re-run never double-counts

# which advice has decayed? (read-only: nothing is edited or deleted)
hive lesson stale --days 90
hive lesson stale --json
```

`hive lesson stale` lists lessons with at least two losses and no wins, or a lesson
that has not been used for more than N days (a lesson that was never used falls back
to its file mtime). `recall` orders matches by `wins - losses`, then by the most recent
use, and records a `lesson_recalled` event. `lesson record` validates the whole set
before writing, updates the counters atomically (a cross-process lock plus atomic file
replace, with rollback if a later write fails) and appends one `lesson_outcome` event.

The day-two operations map (archiving settled tasks, cross-repo read-only watches) is in
[hive docs/OPERATIONS.md](https://github.com/d86e/hive/blob/main/docs/OPERATIONS.md).

## How announcements work

An announcement is a JSON blob in refs/hive/v1/lease/<path>: the announcing agent (and
its instance), the task, and an expiry. Announcing is a compare-and-swap write:

1. read the current announcement **once**, sha and blob together;
2. compute `overlaps`: every live announcement whose key is the same path or a
   directory ancestor/descendant, other than your own work item (same agent and same
   task — a retry never reports itself; a different task by the same agent still
   counts). Overlaps are returned to the caller (and printed as a hint); they never
   refuse the announcement;
3. write the new announcement with `git update-ref`, so a concurrent announcement is
   replaced cleanly rather than corrupting the ref;
4. several paths are written in one `update-ref --stdin` transaction; a bounded retry
   loop then a last-writer-wins write means announcing cannot fail.

renew and release are compare-and-swaps too: renew rewrites `expiresAt` against the sha
it read, and release deletes with `git update-ref -d <ref> <old-sha>`. A stale process
therefore cannot clear or extend an announcement another agent has just replaced. An
expired announcement is ignored and is replaced the next time the key is announced; a
released one is deleted. Nothing waits for it.

Keys are encoded into the ref path with a fixed leaf component: an announcement for
src/auth.ts lives at refs/hive/v1/lease/src/auth.ts/__key__. The leaf is what keeps a
directory announcement (src) from colliding with a file announcement inside it — git
would otherwise refuse to create a ref where a ref file already occupies a directory.

## Scope enforcement (opt-in, fail-open)

A runner can hand a task-card worker a hard boundary. The pre-commit hook then refuses
staged paths that are outside the task, while a human, the queen or any unset
environment keeps the announce-only behavior:

```bash
# exported by the runner for a card worker (not by humans)
export HIVE_TASK_ID=card-42
export HIVE_TASK_SCOPE='["src/auth/**","tests/auth/**"]'
export HIVE_SCOPE_ALLOW='["docs/generated/**"]'   # optional, JSON array or comma list
export HIVE_SCOPE_ENFORCE=0                          # explicit off switch
```

- Every staged path is matched against `HIVE_TASK_SCOPE`. A plain entry is a directory
  prefix (`src` covers `src/auth.ts` and `src/db/schema.ts`); `*` matches inside one path
  segment, `**` crosses segments, `?` matches one character. Matching is plain
  JavaScript, no dependency, and runs in milliseconds before merge-on-commit and before
  the re-normalization.
- `.hive/` and `HIVE_SCOPE_ALLOW` entries are always allowed.
- A violation refuses the commit with exit 1 and prints the task id, the out-of-scope
  paths, the declared scope and a suggestion (unstage the files or ask the queen to
  extend the task scope).
- No `HIVE_TASK_ID`, an empty or unparsable scope, `HIVE_SCOPE_ENFORCE=0`, or any
  internal error all skip the check (fail open): an announcement must never break a
  commit because of a broken environment variable.

## Judge and CI

The test runner is not part of hive: CI (or a judge agent) records the verdict on the
commit and flips the mode. Nothing writes code, nothing rewrites history — a verdict is
a git note, the mode is one ref.

~~~bash
if npm test; then
  hive verdict HEAD --result pass
else
  hive verdict HEAD --result fail --note "see CI job 4712"
  hive mode freeze --reason "red build"
fi
~~~

Freeze is an advisory dispatch policy: the supervisor stops starting new tasks, but it
never stops anyone from writing files. Clear it once the tree is green again:

~~~bash
hive mode free
~~~

## Next to merge-on-commit

The two tools divide the job: hive-consensus **announces**, merge-on-commit
**reconciles**.

1. `pre-commit` (hive): announce the staged paths on the board; never blocks unless an
   opt-in task scope refuses a staged path (see above).
2. `pre-commit` (merge-on-commit, chained): three-way merge stale content into the
   commit; a real conflict is committed with its markers, and the agent resolves it in a
   follow-up commit.

`hive init` installs its hook and chains the hook it replaced (hive -> previous);
merge-on-commit installs itself as the hook and chains the hook it replaced. The
resulting chain is at most two wrappers:

- installed `moc` first, then `hive`: hive chains moc (hive -> moc);
- installed hive first, then moc: moc chains hive (moc -> hive). Running `hive init`
  again detects that hive already lives inside the moc wrapper and refreshes it in
  place — it never stacks another wrapper or re-points moc's previous file;
- a chain that would loop or grow deeper is flattened with a warning, and the runtime
  guard skips the announcement (exit 0) instead of forking or blocking.

merge-on-commit owns the commit path now; hive-consensus no longer installs
pre-merge-commit or reference-transaction hooks.

## Limits

- **Not a way to keep another agent away from a file.** It is an announcement board;
  several announcements for one file are normal.
- **Single machine by default.** Refs travel with git push, but nothing fetches
  automatically.
- **Identity must be unique per worker.** Use one HIVE_AGENT per worker; if a runner
  must reuse one agent name, give each worker a distinct HIVE_INSTANCE so their
  announcements are distinguishable.
- **The hooks are bypassable** (--no-verify, IDE commits via libgit2, directly pushed
  refs). `hive board` and the event log are the audit trail.
- **Lessons are text.** No embeddings, no ranking beyond scope match and recency.

## Design notes

- [SPEC.md](SPEC.md) — ref layout, blob schema, announcement/overlap semantics, exit codes, event schema.
- Every write goes through git update-ref; there is no state outside git.
- hive never reads or writes your source files.

## License

MIT
