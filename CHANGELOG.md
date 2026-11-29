# Changelog

## [Unreleased]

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
