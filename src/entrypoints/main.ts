#!/usr/bin/env bun

/**
 * Single unified entrypoint. Handles the full corvid pipeline in one process:
 * env validation → context parse → trigger detection → dispatch → run reviews
 * (code + security + configured policy review in parallel) → post.
 *
 * Inputs (env):
 *   - OPENAI_API_KEY            (required)
 *   - OVERRIDE_GITHUB_TOKEN     (custom GitHub App token; falls back to runner token)
 *   - REVIEW_MODEL              (default "gpt-5.5")
 *   - SECURITY_MODEL            (same default as REVIEW_MODEL)
 *   - CORVID_REASONING_EFFORT   (minimal | low | medium | high | xhigh, default medium)
 *   - REVIEW_SKILL_PATH         (optional consumer override)
 *   - SECURITY_SKILL_PATH       (optional consumer override)
 *   - POLICY_REVIEW_SKILL_PATH  (optional repository-owned policy prompt; empty disables)
 *   - POLICY_REVIEW_MODEL       (empty inherits REVIEW_MODEL)
 *   - ENABLE_VALIDATOR          ("true" | "false", default "false") — Pass 2
 *   - RUN_SECURITY              ("true" | "false", default "true")  — auto-run security on PR events
 *   - GITHUB_ACTION_PATH        (set by runner; bundled skills live here)
 *   - GITHUB_WORKSPACE          (set by runner; consumer skill overrides resolve here)
 *   - RUNNER_TEMP               (set by runner; artifacts go under <RUNNER_TEMP>/corvid-prompts/)
 */

import * as core from "@actions/core";
import { basename, join } from "path";
import { setupGitHubToken } from "../github/token";
import { checkWritePermissions } from "../github/validation/permissions";
import { createOctokit } from "../github/api/client";
import { parseGitHubContext, isEntityContext } from "../github/context";
import { fetchPRBranchData } from "../github/data/pr-fetcher";
import { computeReviewArtifacts } from "../github/data/review-artifacts";
import { checkoutPullRequestHead } from "../github/data/pr-checkout";
import { loadRequiredRepositorySkill, loadSkill } from "../skills/loader";
import { shouldTriggerTag, prepareTagExecution } from "../tag";
import {
  runCodeReview,
  runPolicyReview,
  runSecurityReview,
  type ReviewKind,
  type RunReviewResult,
} from "../tag/commands/review";
import {
  postReviewFromValidated,
  CORVID_REVIEW_MARKER,
  CORVID_POLICY_MARKER,
  CORVID_SECURITY_MARKER,
} from "../post";
import { postHelpReply } from "../post/help";
import {
  recordPosted,
  serialized,
  withoutPostedDuplicates,
  type PostedAnchor,
} from "../post/dedupe";
import type { Candidate } from "../runtime/schemas";
import type { PreparedContext } from "../prompts/types";
import { fetchCorvidComment } from "../github/operations/comments/fetch-corvid-comment";
import { updateCorvidComment } from "../github/operations/comments/update-corvid-comment";
import {
  createFinishedBody,
  type FinishedLane,
} from "../github/operations/comments/common";
import { updateCommentBody } from "../github/operations/comment-logic";
import { GITHUB_SERVER_URL } from "../github/api/config";
import {
  type ReviewLane,
  isForkPullRequestPayload,
  selectReviewKinds,
  settleReviewLanes,
} from "./review-lanes";
import {
  inspectCheckpoint,
  reuseEligibilityReason,
  checkpointSnapshotMatches,
  prepareReviewContext,
  prepareIncrementalScope,
  reviewConfigHash,
  runtimeFingerprint,
  type ReviewCheckpoint,
  type PostedReview,
} from "../github/data/review-context";
import { reasoningEffortFromEnv } from "../runtime/run-agent";
import { runFixCi, runResolveConflicts } from "../fix";
import { readFile } from "fs/promises";
import {
  changedFilesFromDiff,
  collectSignals,
  hasSources,
  renderSignalsForPrompt,
  sourcesFromEnv,
} from "../signals";
import {
  flushDiagnostics,
  initializeDiagnostics,
  recordDiagnostic,
  updateDiagnosticsIdentity,
} from "../runtime/diagnostics";

const DEFAULT_MODEL = "gpt-5.5";

function sandboxMode(
  raw: string | undefined,
  fallback: "host" | "docker" | "auto",
): "host" | "docker" | "auto" {
  const value = raw?.trim().toLowerCase();
  if (!value) return fallback;
  if (value === "host" || value === "docker" || value === "auto") return value;
  throw new Error(
    `corvid: sandbox must be host, docker or auto (got "${raw}").`,
  );
}

function envFlag(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw === "") return defaultValue;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

function validateEnv(): void {
  if (!process.env.OPENAI_API_KEY?.trim()) {
    throw new Error(
      "corvid could not find OPENAI_API_KEY. " +
        "Cause: the secret is not set on this repo or not passed to the action. " +
        "Fix: Settings → Secrets and variables → Actions → New repository secret " +
        "→ name OPENAI_API_KEY (from https://platform.openai.com/api-keys), then pass it as openai_api_key.",
    );
  }
  // Throws on an unknown level before any GitHub call is made.
  reasoningEffortFromEnv();
}

async function markTrackingCommentFailed(args: {
  octokit: ReturnType<typeof createOctokit>;
  context: ReturnType<typeof parseGitHubContext>;
  trackingCommentId?: number;
  errorMessage: string;
}): Promise<void> {
  const { octokit, context, trackingCommentId, errorMessage } = args;
  if (!trackingCommentId || !isEntityContext(context)) return;

  try {
    const { owner, repo } = context.repository;
    const fetched = await fetchCorvidComment(octokit, {
      owner,
      repo,
      commentId: trackingCommentId,
      isPullRequestReviewCommentEvent:
        context.eventName === "pull_request_review_comment",
    });

    const jobUrl = `${GITHUB_SERVER_URL}/${owner}/${repo}/actions/runs/${context.runId}`;
    const nextBody = updateCommentBody({
      currentBody: fetched.comment.body ?? "",
      actionFailed: true,
      executionDetails: null,
      jobUrl,
      errorDetails: errorMessage,
    });

    await updateCorvidComment(octokit.rest, {
      owner,
      repo,
      commentId: trackingCommentId,
      body: nextBody,
      isPullRequestReviewComment: fetched.isPRReviewComment,
    });
    console.log(
      `corvid: updated tracking comment ${trackingCommentId} with failure details`,
    );
  } catch (updateError) {
    console.warn(
      `corvid: failed to update tracking comment ${trackingCommentId} after error: ${
        updateError instanceof Error ? updateError.message : String(updateError)
      }`,
    );
  }
}

/** Rewrites the tracking comment with what finished, linking each posted review. */
async function markTrackingCommentFinished(args: {
  octokit: ReturnType<typeof createOctokit>;
  context: ReturnType<typeof parseGitHubContext>;
  trackingCommentId?: number;
  lanes: FinishedLane[];
  failures: { kind: string; message: string }[];
  durationMs: number;
}): Promise<boolean> {
  const { octokit, context, trackingCommentId } = args;
  if (!trackingCommentId || !isEntityContext(context)) return false;
  try {
    const { owner, repo } = context.repository;
    const fetched = await fetchCorvidComment(octokit, {
      owner,
      repo,
      commentId: trackingCommentId,
      isPullRequestReviewCommentEvent:
        context.eventName === "pull_request_review_comment",
    });
    const policyNote = (fetched.comment.body ?? "").match(
      /^> Policy review was skipped[^\n]*$/m,
    )?.[0];
    const body = createFinishedBody({
      owner,
      repo,
      prNumber: context.entityNumber,
      runId: context.runId,
      lanes: args.lanes,
      failures: args.failures,
      durationMs: args.durationMs,
    });
    await updateCorvidComment(octokit.rest, {
      owner,
      repo,
      commentId: trackingCommentId,
      body: policyNote ? `${body}\n\n${policyNote}` : body,
      isPullRequestReviewComment: fetched.isPRReviewComment,
    });
    return true;
  } catch (error) {
    console.warn(
      `corvid: failed to update tracking comment ${trackingCommentId} after reviews: ${getErrorMessage(error)}`,
    );
    return false;
  }
}

async function markTrackingCommentPolicySkipped(args: {
  octokit: ReturnType<typeof createOctokit>;
  context: ReturnType<typeof parseGitHubContext>;
  trackingCommentId?: number;
}): Promise<void> {
  const { octokit, context, trackingCommentId } = args;
  if (!trackingCommentId || !isEntityContext(context)) return;

  try {
    const { owner, repo } = context.repository;
    const fetched = await fetchCorvidComment(octokit, {
      owner,
      repo,
      commentId: trackingCommentId,
      isPullRequestReviewCommentEvent:
        context.eventName === "pull_request_review_comment",
    });
    const notice =
      "> Policy review was skipped because the configured prompt would be loaded from a fork-owned PR HEAD. Code and security review continue normally.";
    const currentBody = fetched.comment.body ?? "";
    if (currentBody.includes(notice)) return;
    await updateCorvidComment(octokit.rest, {
      owner,
      repo,
      commentId: trackingCommentId,
      body: `${currentBody.trim()}\n\n${notice}`.trim(),
      isPullRequestReviewComment: fetched.isPRReviewComment,
    });
  } catch (error) {
    console.warn(
      `corvid: failed to add the fork policy-skip notice: ${getErrorMessage(error)}`,
    );
  }
}

async function run(): Promise<void> {
  let parsedContext: ReturnType<typeof parseGitHubContext> | null = null;
  let octokit: ReturnType<typeof createOctokit> | null = null;
  let trackingCommentId: number | undefined;
  let trackingFinalized = false;
  const coverageByKind = new Map<string, boolean>();
  const diagnosticsEnabled = envFlag("CORVID_DIAGNOSTICS", true);
  const runnerTemp = process.env.RUNNER_TEMP || "/tmp";
  const diagnosticsDirectory =
    process.env.CORVID_DIAGNOSTICS_DIR ||
    join(
      runnerTemp,
      `corvid-diagnostics-${process.env.GITHUB_RUN_ID || "local"}-${process.env.GITHUB_RUN_ATTEMPT || "1"}`,
    );
  initializeDiagnostics({
    enabled: diagnosticsEnabled,
    directory: diagnosticsDirectory,
    payloads: envFlag("CORVID_DIAGNOSTIC_PAYLOADS", false),
    identity: {
      repository: process.env.GITHUB_REPOSITORY,
      runId: process.env.GITHUB_RUN_ID,
      runAttempt: process.env.GITHUB_RUN_ATTEMPT,
      commit: process.env.GITHUB_SHA,
      workflow: process.env.GITHUB_WORKFLOW,
    },
  });
  if (diagnosticsEnabled)
    core.setOutput("diagnostics_path", diagnosticsDirectory);
  if (diagnosticsEnabled)
    core.setOutput("diagnostics_name", basename(diagnosticsDirectory));
  const preparationStartedAt = Date.now();

  try {
    validateEnv();

    const defaultModel = DEFAULT_MODEL;
    const reviewModel = process.env.REVIEW_MODEL || defaultModel;
    const securityModel = process.env.SECURITY_MODEL || defaultModel;
    const policyModel = process.env.POLICY_REVIEW_MODEL || reviewModel;
    const reviewSkillPath = process.env.REVIEW_SKILL_PATH || "";
    const securitySkillPath = process.env.SECURITY_SKILL_PATH || "";
    const policySkillPath = process.env.POLICY_REVIEW_SKILL_PATH || "";
    const enableValidator = envFlag("ENABLE_VALIDATOR", false);
    const runSecurity = envFlag("RUN_SECURITY", true);

    const actionPath = process.env.GITHUB_ACTION_PATH || process.cwd();
    const workspacePath = process.env.GITHUB_WORKSPACE || process.cwd();
    const promptsDir = join(runnerTemp, "corvid-prompts");

    const context = parseGitHubContext();
    parsedContext = context;
    recordDiagnostic({ phase: "preparation", status: "started" });
    const githubToken = await setupGitHubToken();
    octokit = createOctokit(githubToken);
    const fixDefaults = {
      octokit: octokit.rest,
      model: process.env.FIX_MODEL || reviewModel,
      githubToken,
      usingWorkflowToken:
        !process.env.OVERRIDE_GITHUB_TOKEN ||
        process.env.OVERRIDE_GITHUB_TOKEN ===
          process.env.DEFAULT_WORKFLOW_TOKEN,
      cwd: workspacePath,
      verifyCommand: process.env.VERIFY_COMMAND?.trim() || undefined,
      discoverChecks: envFlag("DISCOVER_CHECKS", true),
      sandbox: sandboxMode(process.env.CORVID_SANDBOX, "host"),
      maxDiffBytes: Number(process.env.MAX_DIFF_BYTES) || undefined,
      serverUrl: GITHUB_SERVER_URL,
    };

    if (context.eventName === "workflow_run") {
      await handleWorkflowRun(context, fixDefaults);
      return;
    }

    if (isEntityContext(context)) {
      const tokenProvided = !!process.env.OVERRIDE_GITHUB_TOKEN;
      const ok = await checkWritePermissions(
        octokit.rest,
        context,
        context.inputs.allowedNonWriteUsers,
        tokenProvided,
      );
      if (!ok) {
        throw new Error(
          "corvid: actor does not have write permissions on this repository. " +
            "Cause: triggering user is not a maintainer/collaborator. " +
            "Fix: ask a collaborator with write access to run the command.",
        );
      }
    }

    const containsTrigger = shouldTriggerTag(context);
    console.log(`corvid trigger detected: ${containsTrigger}`);
    core.setOutput("contains_trigger", containsTrigger.toString());

    if (!containsTrigger) {
      console.log("No corvid trigger in this event, skipping.");
      return;
    }

    const dispatch = await prepareTagExecution({
      context,
      octokit,
      githubToken,
    });
    trackingCommentId = dispatch.trackingCommentId;
    console.log(`corvid dispatch: ${dispatch.command}`);
    if (dispatch.reason) console.log(`Reason: ${dispatch.reason}`);

    if (!isEntityContext(context)) {
      console.log("corvid: non-entity context post-dispatch; skipping.");
      return;
    }

    if (dispatch.command === "skip") return;

    if (dispatch.command === "help" || dispatch.command === "status") {
      await postHelpReply({
        octokit,
        context,
        command: dispatch.command,
      });
      return;
    }

    if (dispatch.command === "fix-ci" || dispatch.command === "resolve") {
      if (!context.isPR)
        throw new Error(
          `corvid: /${dispatch.command} only works on pull requests.`,
        );
      const { owner, repo } = context.repository;
      const restOctokit = octokit.rest;
      const commentId = trackingCommentId;
      const isReviewCommentEvent =
        context.eventName === "pull_request_review_comment";
      const report = async (body: string) => {
        if (!commentId) {
          await restOctokit.issues.createComment({
            owner,
            repo,
            issue_number: context.entityNumber,
            body,
          });
          return;
        }
        await updateCorvidComment(restOctokit, {
          owner,
          repo,
          commentId,
          body,
          isPullRequestReviewComment: isReviewCommentEvent,
        });
      };
      const options = {
        ...fixDefaults,
        owner,
        repo,
        prNumber: context.entityNumber,
        report,
      };
      const outcome =
        dispatch.command === "fix-ci"
          ? await runFixCi(options)
          : await runResolveConflicts(options);
      console.log(`corvid: /${dispatch.command} → ${outcome.status}`);
      core.setOutput("fix_status", outcome.status);
      if (outcome.status === "pushed")
        core.setOutput("fix_commit", outcome.sha);
      return;
    }

    if (!context.isPR) {
      throw new Error(
        "corvid: review commands only run on PR events. " +
          "Cause: triggering event was not a PR. " +
          "Fix: trigger via a pull_request event or @corvid on a PR comment.",
      );
    }

    const isForkPR = isForkPullRequestPayload(context.payload);
    const selection = selectReviewKinds({
      command: dispatch.command,
      runSecurity,
      policySkillPath,
      isForkPR,
    });
    const benchmarkMode = dispatch.command === "benchmark";

    if (selection.policySkippedReason === "fork_prompt") {
      console.warn(
        "corvid: policy review skipped because its prompt would come from fork-owned PR HEAD.",
      );
      await markTrackingCommentPolicySkipped({
        octokit,
        context,
        trackingCommentId,
      });
    }

    if (selection.kinds.length === 0) {
      console.log("corvid: nothing to run for this dispatch.");
      return;
    }

    const { owner, repo } = context.repository;
    const prBranch = await fetchPRBranchData({
      octokits: octokit,
      repository: { owner, repo },
      prNumber: context.entityNumber,
    });
    if (!prBranch) {
      throw new Error(
        `corvid: could not fetch PR data for #${context.entityNumber}.`,
      );
    }

    console.log(
      `corvid: fetching PR data for ${owner}/${repo}#${context.entityNumber}...`,
    );
    checkoutPullRequestHead({
      prNumber: context.entityNumber,
      headSha: prBranch.headRefOid,
    });
    const reviewArtifacts = await computeReviewArtifacts({
      baseRef: prBranch.baseRefName,
      tempDir: runnerTemp,
      octokit,
      owner,
      repo,
      prNumber: context.entityNumber,
      title: prBranch.title,
      body: prBranch.body,
      githubToken,
      expectedBaseSha: prBranch.baseRefOid,
      expectedHeadSha: prBranch.headRefOid,
      ignoreExistingComments: benchmarkMode,
    });
    recordDiagnostic({
      phase: "preparation",
      status: "completed",
      scope: benchmarkMode ? "benchmark" : "review",
      durationMs: Date.now() - preparationStartedAt,
    });
    updateDiagnosticsIdentity({ reviewedHead: prBranch.headRefOid });
    // GitHub's diff endpoint follows the live PR. Never bind that diff to a
    // checkpoint if the PR moved while artifacts were being fetched.
    const artifactSnapshot = await fetchPRBranchData({
      octokits: octokit,
      repository: { owner, repo },
      prNumber: context.entityNumber,
    });
    const checkpointSnapshotSafe = checkpointSnapshotMatches(
      prBranch,
      artifactSnapshot,
    );
    if (!checkpointSnapshotSafe) {
      console.warn(
        "corvid: base moved during artifact preparation; continuing with a full review without checkpoint reuse or publication.",
      );
    }
    const fullPreparedContext = await prepareReviewContext(
      reviewArtifacts,
      workspacePath,
      prBranch.headRefOid,
    );
    const signalsSection = await productionSignalsSection(
      reviewArtifacts.diffPath,
    );
    const incrementalEnabled =
      checkpointSnapshotSafe &&
      envFlag("INCREMENTAL_REVIEW", true) &&
      !benchmarkMode &&
      !isForkPR;
    const canReuse =
      incrementalEnabled &&
      dispatch.command === "auto" &&
      "action" in context.payload &&
      context.payload.action === "synchronize";
    let previousReviews: PostedReview[] = [];
    let checkpointLookupFailed = false;
    let runtime = "";
    try {
      runtime = await runtimeFingerprint(actionPath);
    } catch {
      console.warn("corvid: runtime fingerprint unavailable.");
    }
    if (incrementalEnabled) {
      try {
        if (canReuse)
          previousReviews = await octokit.rest.paginate(
            octokit.rest.pulls.listReviews,
            {
              owner,
              repo,
              pull_number: context.entityNumber,
              per_page: 100,
            },
          );
      } catch {
        checkpointLookupFailed = true;
        console.warn(
          "corvid: review checkpoints unavailable; using full review.",
        );
      }
    }
    updateDiagnosticsIdentity({
      runtime,
      actionRef: process.env.GITHUB_ACTION_REF,
    });
    const checkpoints = new Map<ReviewKind, ReviewCheckpoint>();
    const priorFindings = new Map<ReviewKind, Candidate[]>();
    const postedAnchors: PostedAnchor[] = [];

    if (benchmarkMode) {
      console.log(
        "corvid: benchmark mode enabled; existing PR comments are omitted from the review prompt.",
      );
    }

    const buildContext = async (
      skillContent: string,
      includeSuggestions: boolean,
      kind: ReviewKind,
      model: string,
    ): Promise<PreparedContext> => {
      const contextStartedAt = Date.now();
      const expected = {
        repository: `${owner}/${repo}`,
        prNumber: context.entityNumber,
        kind,
        base: prBranch.baseRefOid ?? "",
        config: reviewConfigHash(
          skillContent,
          model,
          enableValidator,
          runtime,
          process.env.CORVID_REASONING_EFFORT?.trim(),
        ),
      };
      const eligibilityReason = reuseEligibilityReason({
        enabled: envFlag("INCREMENTAL_REVIEW", true),
        snapshotSafe: checkpointSnapshotSafe,
        benchmark: benchmarkMode,
        fork: isForkPR,
        command: dispatch.command,
        eventAction:
          "action" in context.payload
            ? String(context.payload.action)
            : undefined,
        runtime,
        actorId: dispatch.postingActorId,
        lookupFailed: checkpointLookupFailed,
      });
      const checkpointDecision = eligibilityReason
        ? {
            reason: eligibilityReason,
            checkpoint: undefined,
            checkpointHead: undefined,
          }
        : inspectCheckpoint(previousReviews, expected, dispatch.postingActorId);
      const scope = await prepareIncrementalScope({
        checkpoint: checkpointDecision.checkpoint,
        fallbackReason: checkpointDecision.reason,
        checkpointHead: checkpointDecision.checkpointHead,
        cwd: workspacePath,
        head: prBranch.headRefOid,
        base: expected.base,
        artifacts: reviewArtifacts,
        kind,
        promptsDir,
      });
      if (scope.incremental && checkpointDecision.checkpoint)
        priorFindings.set(kind, checkpointDecision.checkpoint.findings);
      const scopedArtifacts = {
        ...reviewArtifacts,
        fullDiffPath: reviewArtifacts.diffPath,
        diffPath: scope.diffPath ?? reviewArtifacts.diffPath,
      };
      scopedArtifacts.preparedContext = scope.incremental
        ? await prepareReviewContext(
            scopedArtifacts,
            workspacePath,
            prBranch.headRefOid,
          )
        : await fullPreparedContext;
      if (
        incrementalEnabled &&
        runtime &&
        /^[a-f0-9]{40}$/.test(expected.base)
      ) {
        checkpoints.set(kind, {
          version: 1,
          ...expected,
          head: prBranch.headRefOid,
          findings: [],
        });
      }
      console.log(
        `corvid:${kind}: ${scope.incremental ? "incremental" : "full"} review scope; ${scope.priorFindingCount} prior findings to recheck; reason=${scope.reason}; checkpoint=${scope.checkpointHead ?? "none"}`,
      );
      recordDiagnostic({
        kind,
        phase: "preparation",
        status: "completed",
        scope: scope.incremental ? "incremental" : "full",
        model,
        durationMs: Date.now() - contextStartedAt,
        priorFindingCount: scope.priorFindingCount,
        reason: scope.reason,
        checkpointHead: scope.checkpointHead,
        eventName: context.eventName,
        eventAction:
          "action" in context.payload
            ? String(context.payload.action)
            : undefined,
      });
      return {
        repository: `${owner}/${repo}`,
        triggerPhrase: "@corvid",
        githubContext: context,
        prBranchData: {
          headRefName: prBranch.headRefName,
          headRefOid: prBranch.headRefOid,
        },
        reviewArtifacts: scopedArtifacts,
        skillContent,
        includeSuggestions,
        reviewScope:
          kind === "policy"
            ? scope.scope
            : `${scope.scope}\n\n${signalsSection}`.trim(),
        priorFindingCount: scope.priorFindingCount,
        eventData: {
          eventName: "pull_request",
          isPR: true,
          prNumber: String(context.entityNumber),
          baseBranch: prBranch.baseRefName,
        },
      };
    };

    const selectedKinds = new Set(selection.kinds);
    const lanes: ReviewLane<RunReviewResult, ReviewKind>[] = [];
    const withLaneDiagnostics = (
      kind: ReviewKind,
      execute: () => Promise<RunReviewResult>,
    ): ReviewLane<RunReviewResult, ReviewKind> => ({
      kind,
      execute: async () => {
        const startedAt = Date.now();
        try {
          const result = await execute();
          recordDiagnostic({
            kind,
            phase: "execute",
            status: "completed",
            durationMs: Date.now() - startedAt,
            coverage: result.validated.coverageComplete
              ? "complete"
              : "incomplete",
          });
          return result;
        } catch (error) {
          recordDiagnostic({
            kind,
            phase: "execute",
            status: "failed",
            coverage: "incomplete",
            durationMs: Date.now() - startedAt,
            error: getErrorMessage(error),
          });
          throw error;
        }
      },
    });

    if (selectedKinds.has("code")) {
      lanes.push(
        withLaneDiagnostics("code", async () => {
          const skill = await loadSkill({
            kind: "review",
            overridePath: reviewSkillPath,
            actionPath,
            workspacePath,
            isForkPR,
          });
          logSkill("review", reviewSkillPath, skill);
          return runCodeReview({
            preparedContext: await buildContext(
              skill.content,
              true,
              "code",
              reviewModel,
            ),
            workingDir: workspacePath,
            reviewModel,
            promptsDir,
            enableValidator,
          });
        }),
      );
    }

    if (selectedKinds.has("security")) {
      lanes.push(
        withLaneDiagnostics("security", async () => {
          const skill = await loadSkill({
            kind: "security-review",
            overridePath: securitySkillPath,
            actionPath,
            workspacePath,
            isForkPR,
          });
          logSkill("security", securitySkillPath, skill);
          return runSecurityReview({
            preparedContext: await buildContext(
              skill.content,
              false,
              "security",
              securityModel,
            ),
            workingDir: workspacePath,
            securityModel,
            promptsDir,
            enableValidator,
          });
        }),
      );
    }

    if (selectedKinds.has("policy")) {
      lanes.push(
        withLaneDiagnostics("policy", async () => {
          const skill = await loadRequiredRepositorySkill({
            skillPath: policySkillPath,
            workspacePath,
            label: "policy review skill",
          });
          console.log(
            `corvid: loaded policy review prompt from PR HEAD at ${skill.source}`,
          );
          return runPolicyReview({
            preparedContext: await buildContext(
              skill.content,
              false,
              "policy",
              policyModel,
            ),
            workingDir: workspacePath,
            policyModel,
            promptsDir,
            enableValidator,
          });
        }),
      );
    }

    console.log(
      `corvid: running ${lanes.length} review(s) in parallel ` +
        `(validator ${enableValidator ? "on" : "off"})`,
    );
    const restOctokit = octokit.rest;
    // Lanes finish concurrently; one at a time keeps dedupe's view of posted anchors current.
    const settled = await settleReviewLanes(
      lanes,
      serialized(async (result: RunReviewResult) => {
        const startedAt = Date.now();
        try {
          const prior = priorFindings.get(result.kind) ?? [];
          const carriedFindings = (
            result.candidates.priorFindingDispositions ?? []
          )
            .filter((d) => d.status === "still_present")
            .flatMap((d) => (prior[d.index] ? [prior[d.index]!] : []));
          const validated = withoutPostedDuplicates(
            result.validated,
            result.kind,
            postedAnchors,
          );
          const post = await postReviewFromValidated({
            validated,
            carriedFindings,
            octokit: restOctokit,
            owner,
            repo,
            prNumber: context.entityNumber,
            marker: markerForKind(result.kind),
            inlineCap: 20,
            checkpoint: checkpoints.get(result.kind),
          });
          recordPosted(validated, result.kind, postedAnchors);
          coverageByKind.set(result.kind, result.validated.coverageComplete);
          console.log(
            `corvid: posted ${result.kind} review #${post.reviewId} immediately after lane completion`,
          );
          core.setOutput(`${result.kind}_review_id`, String(post.reviewId));
          recordDiagnostic({
            kind: result.kind,
            phase: "post",
            status: "completed",
            durationMs: Date.now() - startedAt,
            coverage: result.validated.coverageComplete
              ? "complete"
              : "incomplete",
          });
          return post;
        } catch (error) {
          recordDiagnostic({
            kind: result.kind,
            phase: "post",
            status: "failed",
            durationMs: Date.now() - startedAt,
            error: getErrorMessage(error),
          });
          throw error;
        }
      }),
    );

    for (const entry of settled.posted) {
      const { kind, post } = entry;
      console.log(
        `corvid: posted ${kind} review #${post.reviewId} — ` +
          `${post.inlinePosted} inline, ${post.summarized} summarized, ` +
          `${post.totalApproved} approved total.`,
      );
    }

    trackingFinalized = await markTrackingCommentFinished({
      octokit,
      context,
      trackingCommentId,
      lanes: settled.posted.map(({ kind, post }) => ({
        kind,
        reviewId: post.reviewId,
        findings: post.totalApproved,
        coverageComplete: coverageByKind.get(kind) ?? true,
      })),
      failures: settled.errors.map((failure) => ({
        kind: failure.kind,
        message: `${failure.phase}: ${getErrorMessage(failure.error)}`,
      })),
      durationMs: Date.now() - preparationStartedAt,
    });

    if (settled.errors.length > 0) {
      throw new Error(
        `corvid: ${settled.errors.length} review lane(s) failed after successful lanes were preserved: ` +
          settled.errors
            .map(
              (failure) =>
                `${failure.kind} ${failure.phase}: ${getErrorMessage(failure.error)}`,
            )
            .join("; "),
      );
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    recordDiagnostic({
      phase: "action",
      status: "failed",
      error: errorMessage,
    });
    // A partly finished run already wrote its outcome; don't overwrite the review links.
    if (octokit && parsedContext && !trackingFinalized) {
      await markTrackingCommentFailed({
        octokit,
        context: parsedContext,
        trackingCommentId,
        errorMessage,
      });
    }
    core.setFailed(`corvid failed: ${errorMessage}`);
  } finally {
    await flushDiagnostics();
  }
}

type FixDefaults = Omit<
  Parameters<typeof runFixCi>[0],
  "owner" | "repo" | "prNumber" | "report"
>;

/**
 * Automatic CI repair. Runs from a workflow triggered by `workflow_run` when a
 * watched workflow fails on a same-repository pull request branch.
 */
async function handleWorkflowRun(
  context: ReturnType<typeof parseGitHubContext>,
  defaults: FixDefaults,
): Promise<void> {
  if (!envFlag("AUTO_FIX_CI", false)) {
    console.log("corvid: workflow_run event but auto_fix_ci is off; skipping.");
    return;
  }
  const run = (context.payload as { workflow_run?: any }).workflow_run;
  const { owner, repo } = context.repository;
  if (!run || run.conclusion !== "failure") {
    console.log("corvid: workflow run did not fail; nothing to fix.");
    return;
  }
  if (run.head_repository?.full_name !== `${owner}/${repo}`) {
    console.log(
      "corvid: failed run is from a fork; auto-fix only runs on this repository's branches.",
    );
    return;
  }
  const prNumber: number | undefined = run.pull_requests?.[0]?.number;
  if (!prNumber) {
    console.log("corvid: failed run is not attached to an open pull request.");
    return;
  }
  const report = async (body: string) => {
    await defaults.octokit.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    });
  };
  const outcome = await runFixCi({
    ...defaults,
    owner,
    repo,
    prNumber,
    report,
    auto: true,
  });
  console.log(`corvid: auto fix-ci → ${outcome.status}`);
  core.setOutput("fix_status", outcome.status);
  if (outcome.status === "pushed") core.setOutput("fix_commit", outcome.sha);
}

/**
 * Recent production errors (ProdTruth, PostHog) that touch the changed code.
 * Optional and best effort: a failing source never blocks the review.
 */
async function productionSignalsSection(diffPath: string): Promise<string> {
  const sources = sourcesFromEnv();
  if (!hasSources(sources)) return "";
  try {
    const diff = await readFile(diffPath, "utf8");
    const report = await collectSignals({
      sources,
      changedFiles: changedFilesFromDiff(diff),
      diff,
      days: Number(process.env.SIGNALS_DAYS) || 7,
    });
    for (const failure of report.errors)
      console.warn(
        `corvid: ${failure.source} signals unavailable: ${failure.message}`,
      );
    console.log(
      `corvid: production signals: ${report.related.length} related to this PR, ${report.other.length} other.`,
    );
    recordDiagnostic({
      phase: "signals",
      status: report.errors.length ? "partial" : "completed",
      related: report.related.length,
      other: report.other.length,
    });
    return renderSignalsForPrompt(report);
  } catch (error) {
    console.warn(
      `corvid: production signals skipped: ${getErrorMessage(error)}`,
    );
    return "";
  }
}

function markerForKind(kind: ReviewKind): string {
  if (kind === "security") return CORVID_SECURITY_MARKER;
  if (kind === "policy") return CORVID_POLICY_MARKER;
  return CORVID_REVIEW_MARKER;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logSkill(
  kind: string,
  overridePath: string,
  skill: { source: string; refusedForkOverride?: boolean },
): void {
  if (skill.refusedForkOverride) {
    console.warn(
      `corvid: ignoring ${kind}_skill_path on fork PR; using bundled skill at ${skill.source}`,
    );
  } else if (overridePath) {
    console.log(`corvid: loaded ${kind} skill from override ${skill.source}`);
  } else {
    console.log(`corvid: loaded bundled ${kind} skill from ${skill.source}`);
  }
}

if (import.meta.main) {
  run();
}
