# Changelog

## [Unreleased]

- Fixes are checked before and after: corvid finds install, typecheck, lint and test commands (npm, pnpm, yarn and bun projects, Python, Go, Rust, Makefile) and compares the results. Fix CI ships only when checks pass. Merges and production fixes may ship on an already-failing repository if they don't make it worse. Reports show a before/after table. New `discover_checks` input.
- Safety gates on every AI-written change: blocks deleted tests, workflow, `.git` or `.corvid/` edits, credentials in added lines, and changes over `max_diff_bytes`. For merges only corvid's own edits are gated, which fixes resolutions being refused when the base branch had changed workflow files.
- Optional Docker sandbox for checks (`sandbox: docker|auto`, dashboard default `auto`): no credentials, all capabilities dropped, memory, CPU and process limits.
- Files that checks create during a fix (coverage, rewritten lockfiles, virtualenvs) are cleaned up and never committed.

- Production signals: reviews receive recent ProdTruth errors and PostHog exceptions whose stack traces, routes or functions touch the pull request. New `prodtruth_*`, `posthog_*` and `signals_days` inputs.
- Dashboard Production tab: per-repository connections stored privately on this computer, production health, related and other errors, and "Fix in this PR" / "Ask why it happens" for any error. Fixes are previewed before any push and marked `Corvid-Fix: prod`.

- Dashboard runs on your computer: reviews, CI fixes, conflict resolution and questions run on this machine and stay private. Fixes and merges come as a preview diff that you can push, download or discard. Reviews can be published to GitHub after you read them.
- Ask corvid about a pull request, with presets and answers that link to files and lines.
- Files tab: the pull request diff with posted and private findings shown under their lines.
- Run history with live logs, token counts and cost, for each pull request and across all of them.
- Preview mode (`dryRun`) for `/fix-ci` and `/resolve`, plus support for previewing fork pull requests.

## [1.0.0]

- Code, security and policy reviews on pull requests, powered by OpenAI models (`gpt-5.5` by default) with configurable reasoning effort.
- `@corvid /fix-ci`: reads failed check logs, fixes the cause, optionally verifies with `verify_command`, and pushes a commit. Can run automatically on failed `workflow_run` events (`auto_fix_ci`), at most once per human push.
- `@corvid /resolve`: merges the base branch, resolves conflicts with the model, rejects any leftover markers, verifies, and pushes the merge commit.
- Local dashboard (`bun run ui`) for PR findings, checks, conflicts and one-click commands, plus a workflow generator.
