# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Documentation

- README (en + zh): link the lesson-experience section to hive `docs/OPERATIONS.md`, the day-two operations map (archiving, cross-repo watches).

## [1.7.2] - 2026-12-10

### Fixed

- Generated lesson frontmatter no longer ends empty fields with a trailing space ("lastUsedAt:"
  instead of "lastUsedAt: "). The old form tripped whitespace checks in commit hooks.

## [1.7.1] - 2026-12-08

### Documentation

- Terminology unified on "task" in docs, SPEC and hook messages (event format and
  CLI output unchanged). No code or behavior change.
### Published

- npm: `hive-consensus@1.7.1` on 2026-12-08.

## [1.7.0] - 2026-12-08

### Added

- **Opt-in pre-commit task scope.** A worker that exports `HIVE_TASK_ID` and
  `HIVE_TASK_SCOPE` (a JSON array of paths/globs) gets a hard boundary: every staged
  path is matched in pure JavaScript — a plain entry is a directory prefix, `*` stays
  inside one segment, `**` crosses segments, `?` is one character — and `.hive/` plus
  `HIVE_SCOPE_ALLOW` entries are always allowed. A path outside the scope refuses the
  commit with exit 1 and prints the task id, the out-of-scope paths, the declared scope
  and a suggestion to unstage the files or ask the queen to extend the scope.
- Fail-open by design: no `HIVE_TASK_ID`, an empty or unparsable scope, a non-array
  scope, `HIVE_SCOPE_ENFORCE=0`, or any internal error skips the check; humans and the
  queen keep the announce-only hook.
- The installed pre-commit shim now propagates exactly one status — the scope refusal
  (exit 1) — and keeps every other failure fail-open.
- `src/scope.js`: the dependency-free matcher and resolver.

### Documentation

- README (en + zh): "Scope enforcement" section and the hook chain description.
- SPEC §6: the hook matrix, a new §6.2 scope enforcement section, the CLI compatibility
  note and the hook resolution note.

### Tests

- Eight new scope tests: opt-in parsing and fail-open cases, directory prefixes and glob
  rules, an in-scope commit, the out-of-scope refusal (message and no commit), the
  no-task/empty/disabled/broken declarations, `.hive/` and `HIVE_SCOPE_ALLOW`, and the
  `*` versus `**` distinction.
## [1.6.0] - 2026-12-07

### Added

- Lesson experience decay: lesson frontmatter now carries `recalls`, `wins`, `losses`
  and `lastUsedAt`, so the collective memory can tell advice that worked from advice
  that did not.
- `hive lesson record --lessons <id[,id...]> --outcome pass|fail [--task id]` updates
  the experience counters atomically: every id is validated before anything is written,
  the batch runs under `.hive/lessons.lock`, each file is replaced atomically and a
  mid-batch failure rolls the already written files back. A pass increments `wins`, a
  fail increments `losses`, both touch `lastUsedAt`, and one `lesson_outcome` event is
  appended. With `--task` the record is idempotent (the same task, outcome and lesson
  set is a no-op), so retried pipelines cannot double-count.
- `hive lesson stale [--json] [--days 90]`: a read-only list of lessons whose
  experience decayed — `losses >= 2` with `wins == 0` (reason `losses`), or
  `lastUsedAt` older than N days (reason `unused`, falling back to the file mtime when
  the lesson was never used). Nothing is edited or deleted.
- `hive recall` now ranks matches by `wins - losses`, then by the most recent use,
  counts a recall and emits a `lesson_recalled` event.
- Events: `lesson_recalled` and `lesson_outcome` are documented in SPEC section 8.

### Changed

- README (English and 简体中文) documents the experience counters, the record/stale
  commands and the recall ranking.

### Tests

- Nine new lesson tests: counter defaults and updates, batch validation atomicity,
  task-scoped idempotency, recall ordering by wins-losses then recency, recall
  counters/events, stale listing (including the mtime fallback and read-only promise),
  concurrent record counting, and flag validation.
### Published

- npm: `hive-consensus@1.7.0` on 2026-12-08.

## [1.5.3] - 2026-12-06

### Fixed

- Event-log prune/append race (P0-2): `append` and `events prune` now share
  `.hive/events.lock` (lock file plus stale detection: a dead owner or a lock older
  than 10 s is broken). A prune can no longer read, filter and rename a snapshot that
  drops events appended during the rewrite; append stays best-effort and skips one
  event when a foreign live lock holds the log instead of failing the command.
- Strict event timestamps (P0-3): rows are pruned by their `ts` only when it is a
  strict ISO-8601 instant. Lenient or impossible values (`"0"`, `"12-31-2025"`,
  `"Dec 31 2025"`, `2026-02-30T00:00:00Z`, numeric or missing `ts`) are bad rows and
  are always kept; `--before` rejects them as usage errors.
- `--keep N` counts event rows (JSON object lines). Blank and malformed lines are kept
  outside the count, so they can no longer consume the protection meant for events.
- Backups are capped at 10 (`MAX_BACKUPS`): after a successful prune only the newest
  backups remain and older `.hive/events.jsonl.bak-*` files are removed.
- The rewritten log is written to a temporary sibling and fsynced before the atomic
  rename; the backup and the parent directory are fsynced best-effort.
- A symlinked `.hive/events.jsonl` is never followed: prune refuses with exit 1, append
  skips the event, and the symlink target is never modified.

### Added

- Tests: strict vs lenient row timestamps, `--keep` event-row counting, backup
  retention cap, stale and live lock behaviour, symlink refusal for prune and append,
  and a concurrent writer/pruner conservation run. 8 new tests (22 events tests).
### Published

- npm: `hive-consensus@1.5.3` on 2026-12-06.

## [1.5.2] - 2026-12-06

### Added

- `HIVE_EVENT_ACTOR` decouples event attribution from the claim identity: claim
  owners/leases keep `HIVE_AGENT`, while claim/guard/renew/release/commit_announce
  events can be attributed to `worker:<role>` by the runner.

### Published

- npm: `hive-consensus@1.5.2` on 2026-12-06.

## [1.5.1] - 2026-12-04

### Documentation

- README, SPEC and CHANGELOG aligned with the announcement semantics introduced in
  1.5.0.

### CI

- The CI smoke check verifies announcement semantics instead of the retired lease gate.

### Published

- npm: `hive-consensus@1.5.1` on 2026-12-04.

## [1.5.0] - 2026-12-04

Consensus is a shared announcement board plus collective memory, not an exclusive
reservation. Nothing in the consensus layer blocks a write, a commit or a ref update;
concurrent edits are reconciled by merge-on-commit when the commit is created.

### Changed

- **`claim` and `guard` always succeed (breaking).** They still write the announcement
  ref and the board, but an existing live announcement by another identity is no longer
  a refusal: the newest announcement replaces it and the previous announcer is returned
  as `overlaps: [{ key, agent, task, expiresAt }]`. A `claim_overlap` event is appended
  when overlaps exist. Exit code 2 for a held path is gone.
- **`pre-commit` is announce-only (breaking).** It publishes the staged paths on the
  board, appends a `commit_announce` event and prints one overlap hint when someone else
  is writing one of those paths — then always exits 0. The shim resolves the CLI like
  the merge-on-commit hook does (repository node_modules, then PATH, then
  `npx --yes hive-consensus@latest`) and prints the concrete reason only when all three
  fail, still letting the commit continue (fail-open; no fail-closed repair prompt).
- **Retired interception hooks.** `hive init` no longer installs `pre-merge-commit` or
  `reference-transaction`; it removes the shims 1.4.x installed there (restoring the
  foreign hook they had replaced, or deleting the file) and cleans the legacy
  `*.hive-previous` backups. The CLI still answers all three legacy `hook` names with
  exit 0 so an upgrade cannot block commits before init is re-run.
- **`freeze` is advisory.** The mode is kept for supervisors that pause dispatch, but
  it no longer refuses `claim`/`guard` and never blocks a write. `hive mode` says so.
- **`doctor`** no longer fails on lease interception checks: it reports the pre-commit
  announce-only chain, how many announcements are live and how many are expired, the
  advisory mode, leftover retired hooks (warning only) and the portable install record.
- README and SPEC describe consensus as shared state + collective memory (announcement
  board, lessons, roles, verdicts) and the "announce, not wait" workflow; the commit
  hook's announcement role is documented in both languages.

### Fixed

- **An overlap no longer reports the claimer's own work.** An announcement is skipped
  when it was written by the same agent for the same task (a retry, a worker
  re-announcing its card scope, or hive-tasks announcing a card's paths before the
  guard) even when the two records carry different instances. The same agent on a
  different task is still reported: two concurrent cards of one runner genuinely
  overlap.
- **The pre-commit hook resolves the CLI through npx** as its last resort, exactly like
  the merge-on-commit hook, so a repository without a local install and with no hive on
  PATH still announces its commits; only when npx itself fails does it print the reason
  and continue.

### Added

- `overlaps` in the `claim`/`guard --json` output and a one-line stderr hint.
- `commit_announce` events (with `op`, `paths`, `overlaps`) and `claim_overlap` events.
- Announcement/overlap helpers in the protocol layer; a last-writer-wins fallback so a
  heavily contended announcement can never fail.
- Tests: two agents announcing one path both succeed and the second sees the overlap,
  guard always exits 0 with overlap hints, commits/merges/cherry-picks/reverts/rebase
  are never refused by consensus, fail-open hook when the CLI is missing, init removing
  the retired hooks while restoring foreign ones, keep-the-chain upgrades, doctor's
  live/expired announcement report. 57 tests pass.

### Removed

- The lease gate (`check`, refusal events `commit_blocked`/`commit_bypass`,
  `HIVE_DISABLE` semantics), `pre-merge-commit`/`reference-transaction` installation and
  the fail-closed hook resolution path.

### Published

- npm: `hive-consensus@1.5.0` on 2026-12-04.

## [1.4.1] - 2026-12-04

### Fixed

- **Hook chain loops.** Re-running `hive init` on top of a chain that already
  contained hive-consensus (for example after merge-on-commit wrapped it) installed
  another wrapper and re-pointed the same previous file. Alternating `hive init` and
  a wrapping tool could then build a cycle that forked a shell process per generation
  until `git commit` died with EAGAIN (~200 s). `hive init` is now chain-aware: it
  walks the wrapper chain by following the sibling files the wrappers exec,
  - keeps and refreshes hive in place when hive already lives inside a foreign
    wrapper (the chain stays at two wrappers: foreign -> hive);
  - flattens instead of chaining when the chain would loop or exceed
    `MAX_CHAIN_DEPTH` (2), with a warning that the other tool must be re-inited;
  - never chains a file that references the hook being installed.
- **Tool-qualified previous hooks.** hive stores a replaced hook as
  `<hook>.hive-consensus-previous` and chains only that file. The unversioned
  `<hook>.hive-previous` backup written by 1.4.0 and earlier is removed on init and
  is never chained.
- **Runtime recursion guard.** The generated shim refuses to run when it is already
  two hive shims deep (`HIVE_HOOK_CHAIN_DEPTH`): if a foreign tool re-points its own
  previous file into a loop (the reported `moc-previous` rename), the chain exits 1
  with `hook chain loops back to hive-consensus; refusing to recurse` instead of
  forking forever.
- **`hive doctor` checks hook chains.** For every hook it reports the chain depth,
  detects loops, and accepts hive living inside a foreign wrapper instead of calling
  it missing. A depth above 2 or a loop fails with `fix: hive init`.

### Changed

- `hive init` reports `installed`, `kept the existing hook chain`, `flattened` and
  `--force`, and prints chain repairs as warnings.
- Upgrade note: re-run `hive init` after upgrading (it also removes the 1.4.0
  unversioned backups). If a wrapper from another tool was flattened, run that
  tool's init again — the normal two-wrapper chain (foreign -> hive) is re-created
  and stays stable across further inits.

### Added

- Tests: alternating init with a wrapping tool (chain depth <= 2, `git commit` does
  not recurse), the lease gate still running inside a wrapper, repair of the 1.4.0
  loop repro, legacy backup cleanup, flattening a deep foreign chain, a preserved
  chained previous hook, and repeated-init idempotency. 7 new tests (58 total).

## [1.4.0] - 2026-12-04

Consensus hardening: fixes the 7 BLOCKERs and the M1 MAJOR from
`docs/CONSENSUS-AUDIT.md`. Each batch landed with its own tests and a full suite run.

### Fixed

- **B1 — renew works again.** A lease is read once and the renewal is a
  compare-and-swap against that sha instead of writing `old = zeros` ("the ref must
  not exist"), which made every `hive renew` fail with exit 2 and silently turned
  every lease into a hard 5-minute TTL. A renewal that loses the CAS reports the
  conflict instead of overwriting the newer lease.
- **B2 — release is a compare-and-swap delete.** `git update-ref -d <ref> <old-sha>`
  is used with the sha that proved ownership, so a stale holder can no longer delete
  a lease another agent has just taken over (which used to strip the new holder of
  its protection while it was working).
- **M1 — one read, one CAS in claim.** The claim CAS old value comes from the same
  read that decided the lease was free, closing the double-grant window when an
  expired lease is reclaimed concurrently.
- **B3 — a missing identity no longer fails open.** The hooks resolve `HIVE_AGENT`
  then `git config hive.agent` (the config fallback was unreachable before) and, with
  neither set, refuse only when a live lease covers a checked path; a repository with
  no leases still accepts ordinary commits. `HIVE_DISABLE=1` allows and records a
  `commit_bypass` event.
- **B4 — shared identities no longer erase mutual exclusion.** Leases are owned by an
  (agent, instance) pair: `HIVE_INSTANCE` distinguishes several workers that share one
  `HIVE_AGENT`. Claim refuses a live lease held by another instance instead of
  silently overwriting it, the guard only treats a lease as self-held for the same
  identity, and the hooks compare identity (not the agent string alone).
- **B5 — directory leases have coverage semantics.** Claim checks ancestor and
  descendant leases (claiming `src/auth.ts` while another agent holds `src` fails, and
  the reverse), and the hooks consider every covering lease instead of the closest
  one, so a child lease can no longer hide its parent.
- **B6 — merge/cherry-pick/revert/rebase are gated.** `hive init` installs
  `pre-merge-commit` and a `reference-transaction` hook in addition to `pre-commit`.
  The reference-transaction hook checks the changed paths of every `refs/heads/*`
  update in its `prepared` phase, covering fast-forward merges, cherry-pick, revert
  and rebase (which run no pre-commit hook).
- **Reference-transaction fast path.** The hook only resolves the CLI (and
  therefore only fails closed) for transactions that update a `refs/heads/*` ref;
  hive's own ref writes (`refs/hive/**`, `refs/notes/**`) skip it, so
  `hive claim`, `release`, `board` and `verdict` keep working even when the
  hook CLI cannot be resolved, without a node process per state write.
- **B7 — an unresolvable hook CLI fails closed.** The portable hook keeps resolving
  repository node_modules → PATH → `npx --yes hive-consensus@latest`, but when none of
  them works it exits 1 with a repair command instead of skipping the check. A failed
  npx download is likewise an error, not a skip.

### Changed

- `hive init` installs three hooks instead of one; `hive doctor` checks all three and
  prints a `hooks` row. **Upgrade note:** a repository inited by 1.3.0 or earlier has
  only pre-commit; run `hive init` again after upgrading to install
  `pre-merge-commit` and `reference-transaction` (doctor now fails when one is
  missing).
- The reference-transaction hook buffers stdin and replays it to a chained previous
  hook, so replacing another tool hook keeps it working.
- SPEC: claim algorithm (single read, coverage), lease state machine, identity and
  instance resolution, hook matrix, event kinds (`guard`, `guard_failed`,
  `commit_bypass`), and fail-closed hook resolution.

### Added

- Tests: renew TTL extension and renew CAS race; release survives a concurrent
  takeover; 8-process concurrent claims (no double grant); concurrent expired-lease
  reclaim; identity-missing refusals/allowances; git-config identity; two workers
  sharing `HIVE_AGENT`; same-worker re-claim; `commit_bypass` event; directory/file
  containment in claim and hooks; refused non-fast-forward merge, fast-forward merge,
  cherry-pick, revert and rebase; fail-closed hook resolution at commit time.
  A chained reference-transaction hook is tested too (stdin replay), as is
  `hive claim`/`release` with an unresolvable hook CLI.
  27 new tests (51 total).

### Published

- npm: `hive-consensus@1.4.0` on 2026-12-04.

## [1.3.0] - 2026-12-04

### Changed

- `.hive/config.json` is a portable install record now:
  `{ "schemaVersion": 2, "hive": "hive-consensus", "version": "<pkg version>", "installedAt": "<ISO>" }`.
  It no longer stores the checkout path or the node binary, so a config committed to the
  repository keeps working after a clone, on another node, or with a global install.
  The record is not an input to binary resolution; commands are still resolved by the
  caller (environment override, repository node_modules, PATH).
- The installed pre-commit hook resolves hive-consensus at commit time instead of embedding
  the installing machine's paths: repository `node_modules/.bin`, then PATH, then
  `npx --yes hive-consensus@latest hook pre-commit "$@"` (which may download the package).
  When none of them works it prints a hint and lets the commit through, so a missing
  coordinator never blocks a human.
- A config written by 1.2.0 or earlier (`version: 1, installedAt, cli, node`) is migrated in
  place on the next read, exactly once: `installedAt` is preserved, `version` becomes the
  package version, the absolute-path fields are dropped, and a `migrate` event is appended
  to `.hive/events.jsonl`. `hive init` rewrites the record unconditionally.
- `hive init --pin <path>` is the only way to record an absolute path (field `pin`); a plain
  re-init drops a stale pin. `hive doctor` warns that a pinned repository is local to one
  machine and needs a re-init elsewhere.

### Added

- `hive doctor`: a `config` check that warns about a legacy format, a version mismatch, a
  non-absolute pin, or a pinned path that no longer exists — each with its repair command.
- Tests: portable config shape, one-shot legacy migration (file and `migrate` event),
  `--pin` behaviour, doctor warnings for a stale pin, portable hook text (no `/Users/`,
  `nvm` or `process.execPath`; local → PATH → npx order), and hook fail-open.

## [1.2.0] - 2026-12-04

### Added

- hive guard <path...> (and --from-stdin for Claude Code / Cursor / DSH tool payloads):
  a pre-tool-use gate that normalises paths against the repository, collapses oversized
  multi-file edits onto their common directory (--max-leases, default 32), and claims the
  resulting keys through the same compare-and-swap as hive claim. A held path exits 2 so
  the host can block the write and hand the holder to the model; a free path is
  auto-signed, published to the board and recorded as a guard event. Paths outside the
  repository are always refused, and .git/ / .hive/ never mint a lease.
- Guard identity is stable across the per-call hook processes: HIVE_AGENT, then
  git config hive.agent, then toolguard@<host> (the host:pid fallback used to mint a new
  board row on every write).
- Tests for guard path handling, lease signing, held-path exit 2 and identity resolution.

### Published

- npm: `hive-consensus@1.2.0` on 2026-12-04.

## [1.1.2] - 2026-12-03

### Fixed

- Ref layout: every keyed ref now ends with a literal __key__ component. A lease on a
  directory (src) and a lease on a file inside it (src/auth.ts) previously collided in
  the loose ref store ("cannot lock ref ... exists"). Leases created by 1.1.1 and earlier
  live under the old layout: they are ignored by this version and expire on their own.
- pre-commit chaining: hive now runs before the hook it replaces and then chains it, so
  hive + merge-on-commit keep the intended order (gate, then merge) in either install
  order. A blocking gate also prevents the chained hook from running.

### Added

- Tests: directory/file lease coexistence, and hook chaining order.

## [1.1.1] - 2026-12-03

### Changed

- Releases publish from CI with npm trusted publishing (OIDC): no tokens, signed
  provenance on every tarball.

## [1.1.0] - 2026-12-03

### Added

- hive verdict <sha> --result pass|fail [--note text]: attach a test verdict to a
  commit as a git note (refs/notes/hive/verdict), plus hive verdict show/list.
- hive mode integrates with the judge convention: fail -> freeze, pass -> free.
- Conflict records can be claimed with the same primitive: hive claim conflict/<id>.
- SPEC: verdict section and the judge convention.

## [1.0.0] - 2026-12-03

### Added

- claim / renew / release over refs/hive/v1/lease/<path>, with compare-and-swap
  and all-or-nothing multi-path claims.
- Presence board: refs/hive/v1/board/<agent>, hive board (text and --json).
- freeze mode: refs/hive/v1/mode, refuses new claims until the pipeline recovers.
- Shared lessons: .hive/lessons/*.md with scope, evidence and status; hive recall.
- pre-commit hook that refuses commits to paths leased to another agent.
- hive init: installs the hook, creates .hive/, appends the coordination section
  to AGENTS.md or CLAUDE.md.
- hive doctor: checks node, git, hook installation, mode and active leases.
- Local telemetry in .hive/events.jsonl (gitignored).

[1.7.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.7.0
[1.6.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.6.0
[1.5.3]: https://github.com/d86e/hive-consensus/releases/tag/v1.5.3
[1.5.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.5.0
[1.4.1]: https://github.com/d86e/hive-consensus/releases/tag/v1.4.1
[1.4.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.4.0
[1.3.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.3.0
[1.2.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.2.0
[1.1.2]: https://github.com/d86e/hive-consensus/releases/tag/v1.1.2
[1.1.1]: https://github.com/d86e/hive-consensus/releases/tag/v1.1.1
[1.1.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.1.0
[1.0.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.0.0