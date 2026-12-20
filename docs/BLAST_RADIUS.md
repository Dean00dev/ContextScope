# Blast radius (v0.3) — specification

Status: frozen before implementation. Changes after the freeze are listed at the end with a reason.

## Question answered

Given two commits, which tracked file paths get a different effective instruction set from each agent profile?

Target output:

> `.github/instructions/security.instructions.md` changed. Effective Copilot instructions changed for 47 tracked files. Codex unaffected. Claude unaffected.

## Command

```text
contextscope blast-radius --base <rev> [--head <rev>] [--merge-base]
                          [--format text|json|markdown] [--output FILE]
                          [--fail-on-change]
```

- `--base` is required. `--head` defaults to `HEAD`.
- `--merge-base` replaces the base with `git merge-base <base> <head>`, which matches a pull request's three-dot diff.
- Both revisions must resolve to commits. Anything else is an error (exit 2).

## Reading commits

Both commits are read straight from Git objects. Nothing is checked out.

- The tree is listed with `git ls-tree -r -z --full-tree`. Blobs are read with `git cat-file blob`.
- Every git call uses an argument array. No shell is involved, and revisions are passed after `--end-of-options`.
- No hooks run. No smudge or clean filters, `export-ignore` or line-ending conversion apply. The analysis sees the committed bytes.
- Submodule entries (mode 160000) are not part of the tree view.
- Symlink entries (mode 120000) are followed inside the tree, up to 40 hops. A link that leaves the repository is treated as `unsafe`, whether or not the outside file exists on this machine. The working-tree analysis can't make that call deterministically.
- The working tree and the index are never read. Uncommitted changes are invisible to this command.

## Single engine

The five profiles are not reimplemented. They take a repository view: a working-tree view for `explain`, `matrix`, `diff` and `scan`, and a commit view for `blast-radius`. A view provides existence, directory test, file read, realpath and the regular-file listing used by the Cursor profile. Because of this, a profile rule changed for `explain` changes the same way for `blast-radius`.

The commit view must reproduce the working-tree view's results for every tracked path of a commit checked out cleanly on Linux. The only exception is the outside-link rule above. This is gate G-2.

## Target set

The targets are every tracked path at the head commit, except submodules.

Each target path is resolved at both commits. A path that doesn't exist at base is still resolved there: the question is what instructions that path would have had. Targets are known to be files, so the extension heuristic in `targetDirectory` isn't used.

Comparison is per path. A file moved from `src/a.ts` to `lib/a.ts` is compared as `lib/a.ts` at both commits. Paths that exist only at base aren't targets. They are counted as `removedTargets` and not analysed.

## Change classification

For each target and agent, the classification is the first of these that holds:

1. `text`: the effective text (the same `effectiveText` used by `explain`) differs.
2. `provenance`: the text is identical but the ordered list of source paths differs. Example: an instruction file renamed with identical content.
3. `conditional`: the applied sources are identical but the set of conditional (not proven active) Copilot or Cursor sources differs by path or content.
4. `unchanged`.

An agent is "affected" if at least one target is `text` or `provenance`. `conditional`-only changes are reported but don't make an agent affected.

## Instruction files changed

The output lists instruction-surface files changed between the commits, from `git diff --name-status -z -M --no-ext-diff --no-textconv`, filtered by the same classifier `scan` uses. Rename pairs keep both paths.

This list is informational. Classification never depends on it: an edit to a file imported with `@docs/style.md` changes Claude's effective text even though `docs/style.md` isn't an instruction-surface file.

## Outputs

- `text`: a summary sentence, a per-agent table, and up to 20 example paths per affected agent.
- `json`: `schemaVersion: 1`, both resolved commit IDs, every changed target per agent with its classification, the counts and the instruction-file changes.
- `markdown`: suitable for a pull-request comment, ending with the same claim boundary as `scan`.

Exit codes: 0 completed, 1 completed with `--fail-on-change` and at least one affected agent, 2 error.

## Pre-existing defect fixed in this release

An `@` reference that resolves to a directory made `explain`, `matrix` and `diff` crash with `EISDIR`, while `scan` passed it silently. Blast radius runs every profile on every path, so one such reference would abort the whole run.

Fix: a reference that resolves to something other than a regular file is reported as missing, with the reason "not a file". `scan` reports it as a `missing-reference` warning.

## Limits

- Per-path comparison, not per file identity (see Target set).
- Profiles marked `partial` or `conditional` stay so. A change detected in a modelled instruction set isn't proof the agent behaves differently, and "unaffected" is only as complete as the profile.
- Case-insensitive filesystems: the commit view is case-sensitive, like Git.
- Anything outside the repository is never read, so a change *behind* an unchanged outside link or home reference is invisible. Only adding, removing or retargeting such sources is reported (`unverifiable`).
- Blobs over 16 MiB that a profile needs to read are an error, not a silent truncation.

## Acceptance gate (self-review edition)

- G-1: `npm run verify` passes. All twelve existing tests still pass unchanged.
- G-2: Differential oracle. For randomised and hand-built repositories, the commit view returns the same `explain` result as the working-tree engine run on a clean checkout of that commit, for every tracked path and every agent. The outside-link rule is the only declared exclusion.
- G-3: Brute-force oracle. The blast-radius classification equals a naive implementation that checks out both commits and calls `explain` per path per agent, with no caching.
- G-4: A named test for each case: edit, add, delete and rename of each instruction family, import-only change, provenance-only rename, conditional-only change, glob newly matching, override shadowing, the directory-reference fix, and bad or missing revisions.
- G-5: Mutation pass. Planted single faults in classification, caching, symlink resolution and view plumbing must each make at least one test fail. Survivors are fixed or argued as equivalent in writing.
- G-6: Hostile self-review written to `docs/releases/v0.3.0-review.md`. Each finding ends fixed or narrowed.

## Changes after freeze

1. **Outside-repository instruction sources (security).** Found while designing the view layer: when an instruction file such as `AGENTS.md`, `CLAUDE.md` or `.github/copilot-instructions.md` was a symlink to a file outside the repository, `explain`, `matrix` and `diff` read it, and `explain --json` printed its contents. `scan` and the GitHub Action weren't affected because they skip symlinks.

   New rule, enforced in both views: a file a profile would read, or a directory it would list, whose real path leaves the repository isn't read. It's reported in the profile's `unsafeSources` with reason "resolves outside repository". The outside-link rule for the commit view now covers instruction sources as well as `@` references.

2. **Outside-link rule narrowed (found by the G-2 oracle).** As first written, the commit view treated *any* path that resolved outside the repository as present. Through a symlinked directory pointing outside (`linkdir -> ../docs`), that made every probe below it, such as `linkdir/AGENTS.override.md`, show up as an unsafe source even though nothing is there. The working tree showed them as absent.

   Refined rule: a tracked symlink that itself points outside, directly or through further links, is present and unsafe. A path whose own components continue below an outside directory is absent, because the commit says nothing about it.

   Remaining declared divergence: such a path is absent in the commit view, while on a machine where the outside file exists, the working-tree view reports it as unsafe. Neither view reads outside content. G-2 checks that property on every comparison.

3. **`unverifiable` class (found in hostile self-review).** After change 1, a pull request that added `AGENTS.md` as a symlink to a file outside the repository was correctly not read, but it was reported as "Codex unaffected". The real agent may follow that link. Reporting "unaffected" for something the tool deliberately didn't look at is false assurance.

   New class, checked right after `text`: `unverifiable`. The set of unread sources (`unsafeSources`) or unread references (`unsafeReferences`, including `~/` home references and references that leave the repository) differs. It counts as affected. The order is now `text`, `unverifiable`, `provenance`, `conditional`, `unchanged`. A reference whose target changes outside the repository while its own text doesn't is still invisible. That's stated under Limits.

4. **G-1 count correction.** G-1 says "all twelve existing tests". There were 11. `node --test` reported 12 because it also loads `test/helpers.js` as a test file. The gate is unchanged: all 11 still pass, unmodified.
