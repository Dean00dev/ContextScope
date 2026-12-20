# Changelog

All notable changes to ContextScope are documented here.

## [0.3.0] - 2026-12-20

### Added

- `contextscope blast-radius --base <rev> [--head <rev>] [--merge-base]`: for every tracked file at the head commit, reports per agent whether its effective instructions changed (`text`), whether unread outside-repository sources changed (`unverifiable`), whether only the source files moved (`provenance`), or whether only not-proven-active rules changed (`conditional`). Text, JSON (`schemaVersion: 1`) and Markdown output; `--fail-on-change` exits 1 when any agent is affected.
- Read-only commit views built from `git ls-tree` and `git cat-file`. Nothing is checked out, and no hooks, filters or diff drivers run.
- One engine: every profile now reads through a repository view, so `explain` and `blast-radius` share the same rules.
- Differential oracles (`test/oracle.test.js`): the commit view must match the working-tree engine on clean checkouts, and the blast radius must match a naive per-file comparison, across seeded hostile random repositories. `ORACLE_SEEDS` scales the run.
- Mutation harness (`npm run mutation`): 28 planted faults, each of which must make the suite fail.
- Specification with a post-freeze change log: `docs/BLAST_RADIUS.md`.

### Security

- `explain`, `matrix` and `diff` read instruction files that were symlinks to files outside the repository, and `explain --json` printed their contents. For example, an `AGENTS.md` linked to a private key would be copied into the report. Every profile now refuses to read or list anything whose real path leaves the repository, and reports it under `unsafeSources`. `scan` and the GitHub Action were not affected, because they skip symlinks.

### Fixed

- An `@` reference to a directory (for example `@docs`) crashed `explain`, `matrix` and `diff` with `EISDIR` and passed `scan` silently. It is now a missing reference ("not a file") and a `scan` warning.
- A file or directory named like an instruction file but of the wrong type (for example a directory called `AGENTS.md`) no longer crashes the profile that probes it.
- SARIF output now reports the running ContextScope version instead of a hard-coded `0.1.0`.

## [0.2.0] - 2026-08-18

### Added

- frictionless `npx --yes github:Dean00dev/ContextScope ...` usage for first-run evaluation;
- a five-minute quickstart covering local inspection, cross-agent comparison, repository scanning and CI adoption;
- release badge and clearer zero-account/zero-API-key onboarding.

### Changed

- GitHub Action examples now target `v0.2.0`;
- README positioning and command discovery are optimized for first-time visitors;
- roadmap numbering reflects the onboarding release before PR impact analysis.

### Preserved

- no runtime dependencies, telemetry, model calls or API keys;
- explicit exact/partial/conditional certainty boundaries;
- existing five-agent analysis semantics.

## [0.1.0] - 2026-08-17

### Added

- path-aware effective instruction reconstruction for Codex, Claude Code, GitHub Copilot, Cursor and Gemini CLI;
- `explain`, `matrix`, `diff`, `scan`, and `doctor` CLI commands;
- repository-local `@` reference validation for Claude/Gemini-style context files;
- exact-line instruction parity comparison;
- static repository findings for missing references, reference escapes, duplicates and multi-agent instruction surfaces;
- JSON, Markdown, SARIF and JUnit evidence formats;
- zero-runtime-dependency GitHub Action;
- cross-platform Node 20/24 CI.
