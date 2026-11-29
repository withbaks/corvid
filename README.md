<p align="center"><img src="assets/corvid-icon.svg" width="72" alt="corvid"></p>

<h1 align="center">corvid</h1>

<p align="center">A GitHub Action that reviews your pull requests, fixes failing CI and resolves merge conflicts, using your own OpenAI key.</p>

---

## What it does

| | Trigger | Result |
|---|---|---|
| **Code review** | Every PR open/push, or `@corvid /review` | Inline comments ranked P0–nit and a merge-readiness summary |
| **Security review** | Every PR (optional), or `@corvid /security` | A separate review that only covers security issues |
| **Policy review** | Every PR, when configured | Checks the PR against your own engineering guide |
| **Fix CI** | `@corvid /fix-ci`, or automatically when CI fails | Reads the failed job logs, fixes the cause, checks it, and pushes a commit |
| **Resolve conflicts** | `@corvid /resolve` | Merges the base branch, resolves each conflict, checks it, and pushes the merge |
| **Production signals** | Every review, when ProdTruth or PostHog is connected | Recent production errors whose stack traces, routes or functions touch the PR are given to the reviewer as evidence. In the dashboard you can fix one or ask about it |
| **Dashboard** | `bun run ui` | Run any of the above on your own computer and review the results privately before anything is posted or pushed. Also has a diff viewer with findings in place and a place to ask questions about a PR |

Comment `@corvid help` on any PR to list the commands.

## Setup

1. Add a repository secret named `OPENAI_API_KEY`.
2. Add `.github/workflows/corvid.yml`:

```yaml
name: corvid

on:
  pull_request:
    types: [opened, synchronize, reopened]
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]

permissions:
  contents: write        # /fix-ci and /resolve push commits
  pull-requests: write
  issues: write
  actions: read          # read failed job logs
  checks: read

concurrency:
  group: corvid-${{ github.event_name }}-${{ github.event.pull_request.number || github.event.issue.number || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  corvid:
    # Comment commands only start a run for the owner, members and collaborators.
    # corvid checks write access again before acting; this skips runs for everyone else.
    if: >-
      github.actor != 'github-actions[bot]' &&
      (github.event_name == 'pull_request' ||
       contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association))
    runs-on: ubuntu-latest
    timeout-minutes: 75
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: withbaks/corvid@v1
        with:
          openai_api_key: ${{ secrets.OPENAI_API_KEY }}
          verify_command: "npm ci && npm test"   # optional, runs before any push
```

3. Open a pull request.

The dashboard's **Setup** tab builds this file for you from the options you pick.

### Automatic CI fixes

Add a second workflow that runs when your CI workflow fails on a pull request:

```yaml
name: corvid auto-fix
on:
  workflow_run:
    workflows: ["ci"]          # the name of your CI workflow
    types: [completed]
permissions: { contents: write, pull-requests: write, issues: write, actions: read, checks: read }
jobs:
  fix:
    if: github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.head_repository.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: withbaks/corvid@v1
        with:
          openai_api_key: ${{ secrets.OPENAI_API_KEY }}
          auto_fix_ci: "true"
```

corvid makes at most one automatic fix per push from a person. If CI still fails after corvid's commit, it comments and stops. You can then run `@corvid /fix-ci` yourself.

### Getting CI to re-run on corvid's commits

GitHub does not start workflows for commits pushed with the default `GITHUB_TOKEN`. To have CI re-run on corvid's fixes, create a GitHub App, generate a token in the job with `actions/create-github-app-token`, and pass it as `github_token`. The Setup tab includes this step when you tick the GitHub App option.

## How fixes stay safe

- **Checks run before and after every fix.** corvid finds the repository's own install, typecheck, lint and test commands from `package.json` (using whichever of npm, pnpm, yarn or bun the lockfile shows), `pyproject.toml` or `requirements.txt` (inside a private virtualenv), `go.mod`, `Cargo.toml` or a `Makefile`. `verify_command` overrides this. Checks run once on the untouched code and again on the result:
  - **Fix CI** is only pushed when the checks pass afterwards.
  - **Merges and production fixes** may also be pushed when the repository was already failing, as long as they don't fail sooner or more. A repository that was already red is never blamed on corvid, and a change that breaks passing checks is never pushed.
  - The report shows a before/after table for each step. The agent can run the same checks while it works, and anything those runs leave behind (coverage files, rewritten lockfiles) is removed so it never gets committed.
- **Safety gates on every change.** Whatever the model says, a fix or resolution is refused if it deletes or renames away a test file, touches `.github/workflows/`, `.git` or `.corvid/`, adds something that looks like a credential (AWS, GitHub, OpenAI-style, Slack, Google or PostHog keys, private keys), or is larger than `max_diff_bytes`. For merges, only what corvid wrote is checked, not what the base branch brought in.
- **Optional Docker sandbox.** With `sandbox: docker` (or `auto`, the dashboard's default), checks run in a throwaway container. Only the checkout is mounted, no environment or credentials are passed in, all capabilities are dropped, and memory, CPU and process counts are capped.
- **No fork pushes, no force-pushes.** corvid only pushes to branches in the same repository and never forces. If the branch moved while it worked, the push is rejected.
- **Workflow files are off-limits.** The agent cannot edit `.git` or `.github/workflows/`, and a result that touches them is never pushed.
- **No weakened checks.** The agent is told never to delete, skip or loosen tests, lint or type checks. When it isn't confident, it explains what it found instead of pushing.
- **Conflicts must be fully resolved.** A resolution is rejected if any conflict marker remains. Binary and workflow-file conflicts are left to a person.
- **No secrets in checks.** On the host, checks run with every token and API key removed from their environment. In Docker they get no environment at all.
- **Only collaborators can trigger it.** Commands only run for users with write access to the repository.

## Production signals (ProdTruth and PostHog)

corvid can read recent production errors and match them to the pull request:

- **Grouping:** it groups repeats of the same error, ignoring ids, numbers and timestamps.
- **Matching:** it relates a group to the PR when its stack trace passes through a changed file (including compiled `dist/` and bundler paths), when the diff touches its route (file-based routes such as `app/settings/page.tsx` count), or when the diff changes a function that appears in its stack.
- **Reviews:** related errors are passed to the reviewer as clearly fenced evidence, so it can say when a change fixes an error, makes one worse, or touches a failing path without handling the failure.

| Source | What corvid reads | Inputs |
|---|---|---|
| ProdTruth | `error` and `fatal` logs (route, status, stack in metadata) and the 24-hour health summary | `prodtruth_url`, `prodtruth_organization_id`, `prodtruth_project_id`, `prodtruth_token` |
| PostHog | `$exception` events from error tracking, through the HogQL query API | `posthog_host`, `posthog_project_id`, `posthog_api_key` (personal key, `query:read`) |

`signals_days` sets the window (default 7). A source that fails is logged and skipped, and the review carries on without it.

For ProdTruth, create a read key (`ltr_...`) in the project's settings and use it as `prodtruth_token`. It can only read that one project's logs and stats, and it doesn't expire. Replace or revoke it there.

ProdTruth stack frames are read from a `stack` or `stackTrace` field in the log metadata. To get file-level matches from ProdTruth, include `error.stack` when you log errors.

## Inputs

| Input | Default | Description |
|---|---|---|
| `openai_api_key` | required | OpenAI API key |
| `review_model` | `gpt-5.5` | Model for code review |
| `security_model` | `gpt-5.5` | Model for security review |
| `policy_review_model` | review model | Model for policy review |
| `fix_model` | review model | Model for `/fix-ci` and `/resolve` |
| `reasoning_effort` | `medium` | `minimal`, `low`, `medium`, `high` or `xhigh` |
| `verify_command` | – | Check command to run before and after a fix. Overrides discovery |
| `discover_checks` | `true` | Find install, typecheck, lint and test commands from the repository |
| `sandbox` | `host` | Where checks run: `host`, `docker` or `auto` |
| `max_diff_bytes` | `200000` | Larger fixes and resolutions are never pushed |
| `auto_fix_ci` | `false` | Fix failing CI on `workflow_run` events |
| `github_token` | workflow token | Token for API calls and pushes. Use an App token to re-trigger CI |
| `run_security` | `true` | Run the security review on every PR |
| `enable_validator` | `false` | Second pass that removes weak findings |
| `incremental_review` | `true` | On new pushes, review only what changed since the last complete review |
| `review_skill_path` / `security_skill_path` | bundled | Your own review instructions in Markdown |
| `policy_review_skill_path` | – | Prompt for the policy review. It can point at your engineering guide |
| `agent_timeout_minutes` | `30` | Time limit per agent pass (max 120) |
| `diagnostics` / `diagnostic_payloads` | `true` / `false` | Job summary and diagnostics artifact |

**Outputs:** `code_review_id`, `security_review_id`, `policy_review_id`, `fix_status` (`pushed`, `no_change`, `skipped`, `needs_human`), `fix_commit`, `diagnostics_path`.

## Customizing reviews

The review instructions are plain Markdown in [`skills/`](skills). To change how corvid reviews, copy them into your repository, for example `.corvid/review.md`, and set `review_skill_path`. For a policy review, write a short prompt that tells corvid which guide to read and how to cite it:

```markdown
Read docs/ENGINEERING.md fully before reviewing.
Cite the rule ID in every finding, e.g. "[API-3] Missing timeout on outbound call".
```

Fork pull requests always use the bundled instructions and skip the policy review.

## Dashboard

```bash
bun install
bun run ui            # http://localhost:4321
```

The dashboard signs in to GitHub through the GitHub CLI (`gh auth login`) or a `GITHUB_TOKEN` environment variable. To run corvid on your own computer, also set `OPENAI_API_KEY`. Bun reads it from a `.env` file next to `package.json`.

**Two places to run.** Each pull request has a switch:

- **This computer** (default): corvid runs on your machine and shows the results in the dashboard. Nothing is posted or pushed unless you choose to.
- **GitHub Actions**: corvid posts an `@corvid` comment, and your repository's workflow does the work.

**What you get for each pull request**

- **Review:** code and security reviews you can read privately, findings sorted by severity, and the candidates corvid dropped on a second look. Use **Publish to GitHub** to post a review once you're happy with it.
- **Fix CI and Resolve conflicts:** corvid does the work in its own copy of the repository and shows you the diff. Then you can **Push** it (refused if the branch moved since the preview), **Download patch**, or **Discard** it.
- **Files:** the full diff, with corvid's findings shown under the lines they refer to, both posted and private. Click any finding to jump to its line.
- **Production:** connect ProdTruth or PostHog for a repository (keys stay in `~/.corvid/connections.json`, readable only by you). You'll see production health and the errors that touch this pull request, with why each one matches. **Fix in this PR** produces a previewed fix, with a test where the repository has them, that you can push or discard. **Ask why it happens** explains the error against this branch.
- **Ask:** ask anything about the pull request, or pick a preset ("Explain this PR", "What could break?", "Missing tests?", "Safe to merge?"). Answers link to files and lines.
- **History and Runs:** every run is saved with its live log, tokens and cost, in this pull request's history and across all repositories.
- **Setup:** generates the workflow files for a repository.

Runs work in temporary copies of the repository under `~/.corvid` (set `CORVID_HOME` to move it), never in your own clones. Settings for runs on your computer:
- `CORVID_MODEL`: default `gpt-5.5`.
- `CORVID_VERIFY_COMMAND`: overrides discovered checks.
- `CORVID_SANDBOX`: `auto` by default, which runs checks in Docker when it's running and on this computer otherwise. Also `docker` or `host`.
- `CORVID_SANDBOX_MEMORY`, `CORVID_SANDBOX_CPUS`, `CORVID_SANDBOX_PIDS`, `CORVID_SANDBOX_NETWORK` (`bridge` or `none`) and `CORVID_SANDBOX_IMAGE`: sandbox limits and image.
- `CORVID_UI_PORT`.

Running checks means running the pull request's code. Leave Docker running when you review pull requests from people you don't trust.

## Development

```bash
bun install
bun run test
bun run typecheck
```

See [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed, see [LICENSE](LICENSE).
