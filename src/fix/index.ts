import type { Octokit } from "@octokit/rest";
import { runAgent } from "../runtime/run-agent";
import { collectFailedChecks, type FailedCheck } from "./ci-logs";
import {
  FIX_TRAILER,
  changedPaths,
  checkoutHeadBranch,
  commitAll,
  configureIdentity,
  conflictedFiles,
  diffStat,
  fetchBase,
  forbiddenPaths,
  git,
  hasConflictMarkers,
  headCommitMessage,
  isBinaryConflict,
  pushHead,
  startMerge,
} from "./git";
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
  runVerifyCommand,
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
  verifyCommand?: string;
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

async function verifyOrExplain(
  options: FixOptions,
): Promise<{ ok: boolean; note: string }> {
  if (!options.verifyCommand) return { ok: true, note: "" };
  const result = await runVerifyCommand(options.verifyCommand, options.cwd);
  const ok = result.exitCode === 0 && !result.timedOut;
  const tail = result.output.trim().split("\n").slice(-25).join("\n");
  return {
    ok,
    note: ok
      ? `\n\n✅ \`${options.verifyCommand}\` passes on the result.`
      : `\n\n❌ \`${options.verifyCommand}\` still fails${result.timedOut ? " (timed out)" : ""}, so nothing was pushed:\n\n\`\`\`\n${tail}\n\`\`\``,
  };
}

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
      hasVerify: Boolean(options.verifyCommand),
      source: options.source,
    }),
    model: options.model,
    tools: [
      ...createFixTools({ cwd, verifyCommand: options.verifyCommand }),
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

  const paths = changedPaths(cwd);
  const forbidden = forbiddenPaths(paths);
  if (forbidden.length)
    throw new Error(
      `corvid: refusing to push changes to protected paths: ${forbidden.join(", ")}`,
    );
  if (paths.length === 0 || !fix.confident) {
    git(["checkout", "--", "."], { cwd, allowFail: true });
    git(["clean", "-fd"], { cwd, allowFail: true });
    await options.report(
      `${header(label)}\n\n${diagnosis}\n\nNo commit was pushed${fix.confident ? "" : " because corvid was not confident in a fix"}.`,
    );
    return { status: "needs_human", reason: fix.rootCause };
  }

  const verified = await verifyOrExplain(options);
  if (!verified.ok) {
    await options.report(`${header(label)}\n\n${diagnosis}${verified.note}`);
    return { status: "needs_human", reason: "verify command failed" };
  }

  const sha = commitAll(
    `${fix.commitTitle.slice(0, 72)}\n\n${fix.summary}\n\n${FIX_TRAILER}: ${production ? "prod" : "ci"}`,
    cwd,
  );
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
        hasVerify: Boolean(options.verifyCommand),
      }),
      model: options.model,
      tools: [
        ...createFixTools({ cwd, verifyCommand: options.verifyCommand }),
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
    const forbidden = forbiddenPaths(changedPaths(cwd));
    if (unresolved.length || forbidden.length || !resolution!.confident) {
      git(["merge", "--abort"], { cwd, allowFail: true });
      const reason = unresolved.length
        ? `conflict markers remain in ${unresolved.join(", ")}`
        : forbidden.length
          ? `the resolution touched protected paths: ${forbidden.join(", ")}`
          : "corvid was not confident the resolution keeps both sides' intent";
      await options.report(
        `${header("resolve conflicts")}\n\n${resolution!.summary}\n\nNothing was pushed: ${reason}.${renderFiles(resolution!)}`,
      );
      return { status: "needs_human", reason };
    }
  }

  const verified = await verifyOrExplain(options);
  if (!verified.ok) {
    git(["merge", "--abort"], { cwd, allowFail: true });
    await options.report(
      `${header("resolve conflicts")}\n\n${resolution?.summary ?? "The merge was clean."}${verified.note}`,
    );
    return { status: "needs_human", reason: "verify command failed" };
  }

  const body = resolution
    ? `${resolution.summary}\n\n${FIX_TRAILER}: resolve`
    : `${FIX_TRAILER}: resolve`;
  const sha = commitAll(`${mergeTitle}\n\n${body}`, cwd);
  if (conflictedFiles(cwd).length)
    throw new Error("corvid: merge commit still has unmerged paths.");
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
