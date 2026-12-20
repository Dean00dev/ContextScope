# Threat model

ContextScope reads repository text and emits static reports. It does not execute repository instruction files and does not call a model.

## Trusted boundary

The CLI itself and its Node.js runtime are trusted. Repository contents are untrusted input.

## Defences

- analysis targets must remain inside the Git repository;
- repository-local `@` references are resolved as files, never executed;
- references leaving the repository are reported rather than followed;
- instruction files and directories whose real path leaves the repository (for example an `AGENTS.md` symlinked to a file elsewhere on disk) are never read and are reported as unsafe sources. Before v0.3.0, `explain`, `matrix` and `diff` read them, and `explain --json` printed their contents;
- `blast-radius` reads commits through `git ls-tree`, `git cat-file`, `git rev-parse`, `git merge-base` and `git diff --name-status` only. It uses argument arrays with no shell, passes revisions after `--end-of-options`, passes `--no-ext-diff --no-textconv`, and never checks out, so repository hooks, filters and diff drivers don't run;
- repository-controlled path names are escaped in text and Markdown output, so control characters can't forge lines or terminal state and backticks can't break out of Markdown code spans;
- no shell command is constructed from repository content;
- reports do not contain environment variables or model/API credentials;
- no network calls are made by ContextScope at runtime.

## Residual risks

- very large repositories/instruction files can consume memory or time;
- repository-local references are canonicalized with `realpath`; references resolving through symlinks outside the repository are rejected;
- product discovery rules can change upstream, so stale profile semantics are a correctness risk until documentation/tests are updated;
- `explain`, `diff` and `scan` text output still echo some repository-controlled text (paths, instruction lines) without escaping; `blast-radius` output is escaped;
- `blast-radius` honours the caller's Git environment (for example `GIT_DIR`); run it in the repository you intend to analyse;
- “no model calls” does not make downstream GitHub workflows safe if they execute unrelated repository commands.

## Security reporting

Please open a private GitHub security advisory for vulnerabilities that would allow path escape, unintended code execution, secret disclosure, or unsafe GitHub Action behaviour.
