# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.3.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.3.0
[1.2.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.2.0
[1.1.2]: https://github.com/d86e/hive-consensus/releases/tag/v1.1.2
[1.1.1]: https://github.com/d86e/hive-consensus/releases/tag/v1.1.1
[1.1.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.1.0
[1.0.0]: https://github.com/d86e/hive-consensus/releases/tag/v1.0.0
