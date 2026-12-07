# Contributing

## Ground rules

- Zero dependencies. Node built-ins and the git binary only.
- Never write to the working tree or the index from any command.
- Coordination state is refs and files under .hive/ — nothing else.
- Fail open: an internal error in a hook must never block a commit silently.
- Every behavior change needs a test in test/.

## Setup

~~~bash
git clone https://github.com/d86e/hive-consensus
cd hive-consensus
npm test
~~~

Node 22.19 or newer, git 2.40 or newer.

## Try it by hand

~~~bash
dir=$(mktemp -d) && cd "$dir" && git init -q .
mkdir src && echo auth > src/auth.ts && git add -A && git commit -qm base
HIVE_AGENT=agent-A node /path/to/hive-consensus/bin/hive.js claim src/auth.ts --task demo
HIVE_AGENT=agent-A node /path/to/hive-consensus/bin/hive.js board
~~~

## Protocol changes

Changes to ref layout, blob fields, CAS semantics or exit codes are protocol changes:
update SPEC.md in the same pull request, and bump the version segment in the ref
namespace if the change is incompatible.

## Releasing

Publishing runs from CI with npm trusted publishing: no tokens, signed provenance.

1. Bump version in package.json and add a CHANGELOG entry.
2. Commit and push to main: the version change makes .github/workflows/publish.yml run
   the tests and publish that version with provenance (a v* tag, when present, is
   verified against package.json). A version that is already on npm is skipped.
3. Tag the release and push the tag when you want a release tag; a v* tag push triggers
   the same workflow and is a no-op for an already-published version. A GitHub release
   is release notes only and no longer triggers a publish.

The workflow needs a trusted publisher configured on npmjs.com (package settings,
Trusted publishing, GitHub Actions, workflow publish.yml).

## Reporting bugs

Include node -v, git --version, hive doctor output, and the exact commands from both
agents.
