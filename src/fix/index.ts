import type { Octokit } from "@octokit/rest";
import { runAgent } from "../runtime/run-agent";
import { collectFailedChecks, type FailedCheck } from "./ci-logs";
import {
  FIX_TRAILER,
  checkoutHeadBranch,
  configureIdentity,
  conflictedFiles,
  diffStat,
  fetchBase,
  git,
  hasConflictMarkers,
  headCommitMessage,
  isBinaryConflict,
  pushHead,
  startMerge,
} from "./git";
import {
  acceptable,
  compareChecks,
  excludeScratch,
  renderChecks,
  runChecks,
  withoutArtifacts,
  type CheckRun,
  type FixMode,
} from "./checks";
import { discoverChecks, type CheckPlan } from "./discover";
import { gateStaged } from "./gates";
import { createExecutor, type Executor, type SandboxMode } from "./sandbox";
import {
  FIX_CI_SYSTEM_PROMPT,
  FIX_PROD_SYSTEM_PROMPT,
  RESOLVE_SYSTEM_PROMPT,
  fixCiUserPrompt,
  resolveUserPrompt,
} from "./prompts";
import {
  SubmitFixParameters,
  SubmitResolutionParameters,
  createFixTools,
  createSubmitTool,
  type SubmitFix,
  type SubmitResolution,
} from "./tools";

export type FixOptions = {
  octokit: Octokit;
  owner: string;
  repo: string;
  prNumber: number;
  model: string;
  githubToken: string;
  /** True when the push token is the workflow's own GITHUB_TOKEN. */
  usingWorkflowToken: boolean;
  cwd: string;
  /** An explicit check command. Overrides discovery. */
  verifyCommand?: string;
  /** Work out checks from the repository when no command is set. Default true. */
  discoverChecks?: boolean;
  /** Where checks run: host, docker, or auto (Docker when available). Default host. */
  sandbox?: SandboxMode;
  /** Larger changes are never pushed automatically. */
  maxDiffBytes?: number;
  serverUrl?: string;
  /** Posts or updates corvid's comment on the PR. */
  report: (body: string) => Promise<void>;
  agentRunner?: typeof runAgent;
  /**
   * Preview mode: do all the work and commit locally, but never push. The
   * outcome carries the patch so a person can inspect it and push later.
   */
  dryRun?: boolean;
};

export type FixOutcome =
  | { status: "pushed"; sha: string }
  | {
      status: "ready";
      sha: string;
      /** The PR head the commit sits on; pushing requires the branch to still be here. */
      baseSha: string;
      headRef: string;
      patch: string;
      stat: string;
    }
  | { status: "no_change" | "skipped" | "needs_human"; reason: string };

type PullRequest = Awaited<ReturnType<Octokit["rest"]["pulls"]["get"]>>["data"];

async function loadPullRequest(options: FixOptions): Promise<PullRequest> {
  const { data } = await options.octokit.rest.pulls.get({
    owner: options.owner,
    repo: options.repo,
    pull_number: options.prNumber,
  });
  return data;
}

function isFork(pr: PullRequest): boolean {
  return !pr.head.repo || pr.head.repo.full_name !== pr.base.repo.full_name;
}

function forkReason(pr: PullRequest): string | undefined {
  if (pr.state !== "open") return "the pull request is not open";
  if (!pr.head.repo || pr.head.repo.full_name !== pr.base.repo.full_name)
    return "the pull request comes from a fork, and corvid only pushes to branches in this repository";
  return undefined;
}

const header = (label: string) => `**corvid** · _${label}_`;

function ciTriggerNote(options: FixOptions): string {
  return options.usingWorkflowToken
    ? "\n\n> Commits pushed with the workflow's `GITHUB_TOKEN` do not start new workflow runs. Pass a GitHub App or fine-grained token as `github_token` to have CI re-run automatically, or push any commit to re-run it."
    : "";
}

type Checking = { plan: CheckPlan; executor: Executor; before?: CheckRun };

/** Finds the repository's checks and runs them once on the untouched code. */
async function prepareChecks(options: FixOptions): Promise<Checking> {
  const found = discoverChecks(options.cwd, options.verifyCommand);
  const plan =
    options.discoverChecks === false && !options.verifyCommand?.trim()
      ? { ...found, steps: [], source: "none" }
      : found;
  const executor = createExecutor(options.sandbox ?? "host", plan.image);
  if (!plan.steps.length) return { plan, executor };
  excludeScratch(options.cwd, plan.scratch);
  console.log(
    `corvid: running baseline checks from ${plan.source} ${executor.describe}: ${plan.steps.map((s) => s.name).join(", ")}`,
  );
  const before = await withoutArtifacts(options.cwd, () =>
    runChecks(plan.steps, executor, options.cwd),
  );
  return { plan, executor, before };
}

/** Runs the checks on the committed change and decides whether it may ship. */
async function judge(
  options: FixOptions,
  checking: Checking,
  mode: FixMode,
): Promise<{ ok: boolean; note: string }> {
  const { plan, executor, before } = checking;
  const after = plan.steps.length
    ? await withoutArtifacts(options.cwd, () =>
        runChecks(plan.steps, executor, options.cwd),
      )
    : undefined;
  const verdict = compareChecks(before, after);
  const ok = acceptable(mode, verdict);
  return {
    ok,
    note: renderChecks({ plan, executor, before, after, verdict, pushed: ok }),
  };
}

/** Throws away an uncommitted change (staged or not) and any new files. */
function discardWorkingChanges(cwd: string): void {
  git(["reset", "-q"], { cwd, allowFail: true });
  git(["checkout", "--", "."], { cwd, allowFail: true });
  git(["clean", "-fd"], { cwd, allowFail: true });
}

const blockedNote = (blockers: string[]) =>
  `\n\nNothing was pushed because ${blockers.length === 1 ? blockers[0] : `of these safety checks:\n${blockers.map((b) => `- ${b}`).join("\n")}`}.`;

export async function runFixCi(
  options: FixOptions & {
    auto?: boolean;
    /** Fix these instead of the PR's failed checks, e.g. a production error group. */
    failures?: FailedCheck[];
    source?: "ci" | "production";
  },
): Promise<FixOutcome> {
  const production = options.source === "production";
  const label = production ? "fix production error" : "fix CI";
  const agentRunner = options.agentRunner ?? runAgent;
  const pr = await loadPullRequest(options);
  const refused = options.dryRun ? undefined : forkReason(pr);
  if (refused) {
    await options.report(`${header(label)}\n\nSkipped: ${refused}.`);
    return { status: "skipped", reason: refused };
  }

  const checks =
    options.failures ??
    (await collectFailedChecks({
      octokit: options.octokit,
      owner: options.owner,
      repo: options.repo,
      sha: pr.head.sha,
    }));
  if (checks.length === 0) {
    const reason = `no failed checks on ${pr.head.sha.slice(0, 7)}`;
    await options.report(
      `${header(label)}\n\nNothing to fix: ${reason}. If checks are still running, try again when they finish.`,
    );
    return { status: "no_change", reason };
  }

  const cwd = options.cwd;
  checkoutHeadBranch({
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    cwd,
    pullNumber: isFork(pr) ? options.prNumber : undefined,
  });
  if (options.auto && headCommitMessage(cwd).includes(`${FIX_TRAILER}:`)) {
    const reason =
      "the latest commit is already a corvid fix, so corvid will not try again automatically";
    await options.report(
      `${header(label)}\n\nCI is still failing after corvid's last fix. Stopping here: ${reason}. Comment \`@corvid /fix-ci\` to try once more.`,
    );
    return { status: "skipped", reason };
  }
  configureIdentity(cwd);
  fetchBase(pr.base.ref, cwd);
  const changedFiles = git(
    ["diff", "--stat", `refs/remotes/origin/${pr.base.ref}...HEAD`],
    { cwd, allowFail: true },
  );
  const checking = await prepareChecks(options);

  let submitted: SubmitFix | undefined;
  await agentRunner({
    systemPrompt: production ? FIX_PROD_SYSTEM_PROMPT : FIX_CI_SYSTEM_PROMPT,
    userPrompt: fixCiUserPrompt({
      repo: `${options.owner}/${options.repo}`,
      prNumber: options.prNumber,
      title: pr.title,
      headRef: pr.head.ref,
      baseRef: pr.base.ref,
      checks,
      changedFiles,
      hasVerify: checking.plan.steps.length > 0,
      source: options.source,
    }),
    model: options.model,
    tools: [
      ...createFixTools({
        cwd,
        steps: checking.plan.steps,
        executor: checking.executor,
      }),
      createSubmitTool<SubmitFix>(
        "submit_fix",
        SubmitFixParameters,
        (args) => (submitted = args),
      ),
    ],
    outputToolName: "submit_fix",
    getOutput: () => submitted,
    logPrefix: production ? "fix-prod" : "fix-ci",
  });
  const fix = submitted!;
  const failing = checks.map((check) => `\`${check.name}\``).join(", ");
  const diagnosis = `**${production ? "Error" : "Failing"}:** ${failing}\n\n**Cause:** ${fix.rootCause}\n\n${fix.summary}`;

  git(["add", "-A"], { cwd });
  const staged = git(["diff", "--cached", "--name-only"], { cwd });
  if (!staged || !fix.confident) {
    discardWorkingChanges(cwd);
    await options.report(
      `${header(label)}\n\n${diagnosis}\n\nNo commit was pushed${fix.confident ? "" : " because corvid was not confident in a fix"}.`,
    );
    return { status: "needs_human", reason: fix.rootCause };
  }
  const blockers = gateStaged(cwd, "HEAD", {
    maxDiffBytes: options.maxDiffBytes,
  });
  if (blockers.length) {
    discardWorkingChanges(cwd);
    await options.report(
      `${header(label)}\n\n${diagnosis}${blockedNote(blockers)}`,
    );
    return { status: "needs_human", reason: blockers.join("; ") };
  }

  git(
    [
      "commit",
      "--no-verify",
      "-q",
      "-m",
      `${fix.commitTitle.slice(0, 72)}\n\n${fix.summary}\n\n${FIX_TRAILER}: ${production ? "prod" : "ci"}`,
    ],
    { cwd },
  );
  const sha = git(["rev-parse", "HEAD"], { cwd });
  const verified = await judge(
    options,
    checking,
    production ? "fix-prod" : "fix-ci",
  );
  if (!verified.ok) {
    git(["reset", "-q", "--hard", pr.head.sha], { cwd });
    await options.report(`${header(label)}\n\n${diagnosis}${verified.note}`);
    return { status: "needs_human", reason: "checks did not pass" };
  }
  if (options.dryRun)
    return preview(options, pr, sha, `${diagnosis}${verified.note}`);
  pushHead({
    headRef: pr.head.ref,
    token: options.githubToken,
    serverUrl: options.serverUrl,
    cwd,
  });
  const stat = diffStat(pr.head.sha, cwd);
  await options.report(
    `${header(label)}\n\n${diagnosis}\n\nPushed ${sha.slice(0, 7)} to \`${pr.head.ref}\`:\n\n\`\`\`\n${stat}\n\`\`\`${verified.note}${ciTriggerNote(options)}`,
  );
  return { status: "pushed", sha };
}

function isAncestorOf(ref: string, cwd: string): boolean {
  return (
    git(["rev-list", "--count", `HEAD..${ref}`], { cwd, allowFail: true }) ===
    "0"
  );
}

function commitsTouching(range: string, path: string, cwd: string): string {
  return git(["log", "--format=%h %s", "-n", "8", range, "--", path], {
    cwd,
    allowFail: true,
  });
}

export async function runResolveConflicts(
  options: FixOptions,
): Promise<FixOutcome> {
  const agentRunner = options.agentRunner ?? runAgent;
  const pr = await loadPullRequest(options);
  const refused = options.dryRun ? undefined : forkReason(pr);
  if (refused) {
    await options.report(
      `${header("resolve conflicts")}\n\nSkipped: ${refused}.`,
    );
    return { status: "skipped", reason: refused };
  }

  const cwd = options.cwd;
  checkoutHeadBranch({
    headRef: pr.head.ref,
    headSha: pr.head.sha,
    cwd,
    pullNumber: isFork(pr) ? options.prNumber : undefined,
  });
  configureIdentity(cwd);
  fetchBase(pr.base.ref, cwd);
  const base = `refs/remotes/origin/${pr.base.ref}`;
  const mergeBase = git(["merge-base", "HEAD", base], { cwd });
  // Checked before the baseline so an up-to-date branch costs no check run.
  if (isAncestorOf(base, cwd)) {
    await options.report(
      `${header("resolve conflicts")}\n\n\`${pr.head.ref}\` already contains \`${pr.base.ref}\`. There is nothing to resolve.`,
    );
    return { status: "no_change", reason: "up to date" };
  }
  const checking = await prepareChecks(options);
  const attempt = startMerge(pr.base.ref, cwd);
  const mergeTitle = `Merge ${pr.base.ref} into ${pr.head.ref}`;

  if (attempt.state === "up_to_date") {
    await options.report(
      `${header("resolve conflicts")}\n\n\`${pr.head.ref}\` already contains \`${pr.base.ref}\`. There is nothing to resolve.`,
    );
    return { status: "no_change", reason: "up to date" };
  }

  let resolution: SubmitResolution | undefined;
  if (attempt.state === "conflicts") {
    const blocked = attempt.files.filter(
      (path) =>
        path.startsWith(".github/workflows/") || isBinaryConflict(path, cwd),
    );
    if (blocked.length) {
      git(["merge", "--abort"], { cwd, allowFail: true });
      const reason = `these files need a human: ${blocked.join(", ")} (workflow or binary files)`;
      await options.report(
        `${header("resolve conflicts")}\n\nStopped: ${reason}.`,
      );
      return { status: "needs_human", reason };
    }

    await agentRunner({
      systemPrompt: RESOLVE_SYSTEM_PROMPT,
      userPrompt: resolveUserPrompt({
        repo: `${options.owner}/${options.repo}`,
        prNumber: options.prNumber,
        title: pr.title,
        headRef: pr.head.ref,
        baseRef: pr.base.ref,
        files: attempt.files.map((path) => ({
          path,
          prCommits: commitsTouching(`${mergeBase}..HEAD`, path, cwd),
          baseCommits: commitsTouching(`${mergeBase}..${base}`, path, cwd),
        })),
        hasVerify: checking.plan.steps.length > 0,
      }),
      model: options.model,
      tools: [
        ...createFixTools({
          cwd,
          steps: checking.plan.steps,
          executor: checking.executor,
        }),
        createSubmitTool<SubmitResolution>(
          "submit_resolution",
          SubmitResolutionParameters,
          (args) => (resolution = args),
        ),
      ],
      outputToolName: "submit_resolution",
      getOutput: () => resolution,
      logPrefix: "resolve",
    });

    const conflicted = new Set(attempt.files);
    for (const path of resolution!.deletePaths ?? []) {
      if (!conflicted.has(path)) continue; // only conflicted paths may be deleted
      git(["rm", "-f", "--quiet", "--", path], { cwd, allowFail: true });
    }
    const unresolved = attempt.files.filter((path) =>
      hasConflictMarkers(path, cwd),
    );
    // Gate only what corvid wrote: conflicted files and anything else it edited.
    // What the base branch brings in was already reviewed on the base branch.
    const touched = [
      ...new Set([
        ...attempt.files,
        ...git(["diff", "--name-only"], { cwd, allowFail: true })
          .split("\n")
          .filter(Boolean),
        ...git(["ls-files", "--others", "--exclude-standard"], { cwd })
          .split("\n")
          .filter(Boolean),
      ]),
    ];
    git(["add", "-A"], { cwd });
    const blockers = gateStaged(cwd, pr.head.sha, {
      paths: touched,
      maxDiffBytes: options.maxDiffBytes,
    });
    if (unresolved.length || blockers.length || !resolution!.confident) {
      git(["merge", "--abort"], { cwd, allowFail: true });
      const reason = unresolved.length
        ? `conflict markers remain in ${unresolved.join(", ")}`
        : blockers.length
          ? blockers.join("; ")
          : "corvid was not confident the resolution keeps both sides' intent";
      await options.report(
        `${header("resolve conflicts")}\n\n${resolution!.summary}\n\nNothing was pushed: ${reason}.${renderFiles(resolution!)}`,
      );
      return { status: "needs_human", reason };
    }
  }

  const body = resolution
    ? `${resolution.summary}\n\n${FIX_TRAILER}: resolve`
    : `${FIX_TRAILER}: resolve`;
  git(["add", "-A"], { cwd });
  if (conflictedFiles(cwd).length)
    throw new Error("corvid: merge commit still has unmerged paths.");
  git(["commit", "--no-verify", "-q", "-m", `${mergeTitle}\n\n${body}`], {
    cwd,
  });
  const sha = git(["rev-parse", "HEAD"], { cwd });

  const verified = await judge(options, checking, "resolve");
  if (!verified.ok) {
    git(["reset", "-q", "--hard", pr.head.sha], { cwd });
    await options.report(
      `${header("resolve conflicts")}\n\n${resolution?.summary ?? "The merge was clean."}${verified.note}`,
    );
    return { status: "needs_human", reason: "checks got worse" };
  }
  if (options.dryRun)
    return preview(
      options,
      pr,
      sha,
      `${resolution ? `${resolution.summary}${renderFiles(resolution)}` : `\`${pr.base.ref}\` merges into \`${pr.head.ref}\` without conflicts.`}${verified.note}`,
    );
  pushHead({
    headRef: pr.head.ref,
    token: options.githubToken,
    serverUrl: options.serverUrl,
    cwd,
  });
  const summary = resolution
    ? `${resolution.summary}${renderFiles(resolution)}`
    : `\`${pr.base.ref}\` merged into \`${pr.head.ref}\` without conflicts.`;
  await options.report(
    `${header("resolve conflicts")}\n\nPushed merge commit ${sha.slice(0, 7)} to \`${pr.head.ref}\`.\n\n${summary}${verified.note}${ciTriggerNote(options)}`,
  );
  return { status: "pushed", sha };
}

async function preview(
  options: FixOptions,
  pr: PullRequest,
  sha: string,
  summary: string,
): Promise<FixOutcome> {
  await options.report(summary);
  // First-parent diff: for a merge commit this is everything the PR branch gains.
  const patch = git(["diff", "--no-color", `${pr.head.sha}`, sha], {
    cwd: options.cwd,
  });
  return {
    status: "ready",
    sha,
    baseSha: pr.head.sha,
    headRef: pr.head.ref,
    patch,
    stat: diffStat(pr.head.sha, options.cwd),
  };
}

function renderFiles(resolution: SubmitResolution): string {
  if (!resolution.files.length) return "";
  return `\n\n${resolution.files.map((file) => `- \`${file.path}\`: ${file.resolution}`).join("\n")}`;
}
