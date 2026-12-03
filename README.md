# hive-consensus

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/d86e/hive-consensus/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-consensus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![git](https://img.shields.io/badge/git-%3E%3D2.40-orange.svg)](https://git-scm.com/)

**When several agents work in one git repository, nothing stops two of them from doing the same job, or from quietly undoing each other. hive-consensus gives them a shared, serverless coordination layer — leases, a presence board, a freeze mode and shared lessons — stored entirely in git refs.**

No server. No lock service. No database. Every piece of state is a ref or a file in the repository you already have:

```
refs/hive/v1/lease/<path>      who may write this path, until when
refs/hive/v1/board/<agent>     what each agent is doing right now
refs/hive/v1/mode              free, or freeze while tests are red
.hive/lessons/*.md             what one agent learned, for the next one
```

Because it is git, a git push carries the leases with the code, and any agent that fetches sees the same board.

> ~700 lines, zero dependencies, git >= 2.40

**Built for**: several agents (or agents and humans) sharing one checkout; swarms that must not duplicate work; teams that want coordination without standing up infrastructure.

**Not built for**: strong mutual exclusion (a lease is a courtesy, not a lock); cross-machine fleet coordination (refs need a push/fetch loop); projects with a single agent.

---

## The problem

Two agents read src/auth.ts, both start refactoring it, both commit. One of them loses, silently — or worse, they spend ten minutes each and produce a conflict nobody asked for.

Nothing in git knows that someone else is working. There is no "who is doing what", no "may I touch this", no "stop, tests are red".

## What it does

| Command | Effect |
| --- | --- |
| hive claim src/auth.ts --task "refactor auth" | lease the path for 5 minutes; exit 2 if someone else holds it |
| hive board | who is working on what, and how long their lease has left |
| hive renew / hive release | extend or drop leases |
| hive mode freeze --reason "tests red" | stop new claims until the pipeline recovers |
| hive lesson add --scope "src/**" --evidence <sha> "..." | record something learned |
| hive recall src/auth.ts | what earlier agents learned about this path |
| hive verdict <sha> --result pass\|fail --note "..." | attach a test verdict to a commit, in git notes |
| hive claim conflict/<id> | take ownership of a merge conflict recorded by merge-on-commit |

## Install

```bash
npx hive-consensus init        # installs the pre-commit hook, creates .hive/, appends AGENTS.md
npx hive-consensus doctor      # checks git, the hook, the mode and the install record
```

### The install record

`hive init` writes `.hive/config.json` — a portable record, not coordination state:

```json
{ "schemaVersion": 2, "hive": "hive-consensus", "version": "1.3.0", "installedAt": "2026-12-04T00:00:00.000Z" }
```

It stores no node or checkout path, so it is safe to commit: a clone or a global
install keeps working. Files written by 1.2.0 or earlier (absolute `cli`/`node`
paths) are migrated in place on the next read and recorded as a `migrate` event;
`hive init` rewrites the record. If you really want a machine-local path recorded,
`hive init --pin <path>` is the explicit opt-in — `hive doctor` then reminds you
that the repository needs a re-init on another machine.

The installed pre-commit hook is portable too: it resolves hive-consensus at commit
time (repository `node_modules/.bin`, then PATH, then `npx --yes hive-consensus@latest`)
instead of embedding the installing machine's paths, and skips with a hint rather
than blocking when nothing can run it.

## 60-second demo

```bash
# agent A
HIVE_AGENT=agent-A hive claim src/auth.ts --task "refactor auth"
# granted agent-A src/auth.ts for 5m00s

# agent B
HIVE_AGENT=agent-B hive claim src/auth.ts
# hive: src/auth.ts — agent-A holds it, 4m58s left (refactor auth)
# exit 2

HIVE_AGENT=agent-B hive board
# AGENT    STATE    TASK           FILES        AGE
# agent-A  working  refactor auth  src/auth.ts  2s ago
```

And the part that makes it stick: **the pre-commit hook refuses commits to a path you do not hold.**

```bash
HIVE_AGENT=agent-B git commit -am "also refactor auth"
# [hive] src/auth.ts is leased to agent-A (298s left): refactor auth
# [hive] commit refused. Wait for expiry, use another path, or set HIVE_DISABLE=1 to override.
```

Enforcement needs an identity: export HIVE_AGENT (or run git config hive.agent). With no identity the hook warns and allows the commit — blocking a human by default would be hostile.

## Judge and CI

The test runner is not part of hive: CI (or a judge agent) records the verdict on the
commit and flips the mode. Nothing writes code, nothing rewrites history — a verdict
is a git note, the mode is one ref.

~~~bash
if npm test; then
  hive verdict HEAD --result pass
else
  hive verdict HEAD --result fail --note "see CI job 4712"
  hive mode freeze --reason "red build"
fi
~~~

Clear the freeze once the tree is green again:

~~~bash
hive mode free
~~~

## How claim works

A lease is a JSON blob in refs/hive/v1/lease/<path>. Claiming is a compare-and-swap:

1. read the current lease;
2. if it is live and owned by someone else, refuse (exit 2);
3. otherwise take the ref with git update-ref <ref> <new> <old>, where old is what you just read (all zeros when the ref does not exist);
4. several paths are claimed in one update-ref --stdin transaction, so it is all-or-nothing.

Keys are encoded into the ref path with a fixed leaf component: a lease on src/auth.ts
lives at refs/hive/v1/lease/src/auth.ts/__key__. The leaf is what keeps a lease on a
directory (src) from colliding with a lease on a file inside it — git would otherwise
refuse to create a ref where a ref file already occupies a directory.

An expired lease is taken over freely: **the lease is an efficiency device, not a lock.** If two agents do write anyway, the code is not lost — merge-on-commit merges it.

## Coordination state is not code

Leases, board entries, the mode and the events log never touch your working tree. They are refs and files under .hive/, so they do not create conflicts and do not appear in git status as modified sources.

## Next to merge-on-commit

Both tools install .git/hooks/pre-commit, and they are designed to run in this order:

1. **hive** — identity and lease gate; a commit to someone else's path stops here;
2. **merge-on-commit** — three-way merges stale content into the commit.

hive init prepends itself to the hook it replaces; merge-on-commit appends itself after
the hook it replaces. Whichever you install second, the order is the same, and removing
one leaves the other working.

## Limits

- **Not a mutual-exclusion primitive.** Leases expire; a slow agent can outlive its lease.
- **Single machine by default.** Refs travel with git push, but nothing fetches automatically.
- **The hook is bypassable** (--no-verify, IDE commits via libgit2). hive doctor and hive board are the audit trail.
- **Lessons are text.** No embeddings, no ranking beyond scope match and recency.

## Design notes

- [SPEC.md](SPEC.md) — ref layout, blob schema, CAS and TTL semantics, exit codes, event schema.
- Every write goes through git update-ref; there is no state outside git.
- hive never reads or writes your source files.

## License

MIT
