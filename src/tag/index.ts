/**
 * Trigger detection + command dispatch.
 *
 * Trigger surface:
 *   - pull_request (opened/synchronize/reopened) → run code review automatically
 *   - @corvid /review                              → re-run code review
 *   - @corvid /benchmark                           → fresh review ignoring prior comments
 *   - @corvid /security                            → standalone security review
 *   - @corvid /fix-ci                              → fix failing CI and push
 *   - @corvid /resolve                             → resolve merge conflicts and push
 *   - @corvid help | @corvid status | @corvid        → mechanical reply (no LLM)
 *
 * This module decides WHAT to run; runtime/ decides HOW. Command handlers
 * here emit Action outputs (`corvid_command`, `corvid_comment_id`) that the
 * workflow branches on.
 */

import * as core from "@actions/core";
import { checkContainsTrigger } from "../github/validation/trigger";
import { checkHumanActor } from "../github/validation/actor";
import { createInitialComment } from "../github/operations/comments/create-initial";
import { isEntityContext, type ParsedGitHubContext } from "../github/context";
import { extractCommandFromContext } from "../github/utils/command-parser";
import type { GitHubContext } from "../github/context";
import type { Octokits } from "../github/api/client";

const CORVID_REVIEW_MARKER = "<!-- corvid-review -->";
const CORVID_SECURITY_MARKER = "<!-- corvid-security-review -->";

export function shouldTriggerTag(context: GitHubContext): boolean {
  if (!isEntityContext(context)) {
    return false;
  }
  // Auto-trigger on PR events; explicit-trigger on comments via @corvid.
  if (context.eventName === "pull_request" && context.isPR) {
    return true;
  }
  return checkContainsTrigger(context);
}

/**
 * Has a prior corvid review (code or security) been posted for this PR's HEAD?
 * Used so re-runs of `synchronize` events don't double-post when nothing changed.
 */
async function hasExistingCorvidReview(
  octokit: Octokits,
  context: ParsedGitHubContext,
  marker: string,
): Promise<boolean> {
  const { owner, repo } = context.repository;
  try {
    const comments = await octokit.rest.issues.listComments({
      owner,
      repo,
      issue_number: context.entityNumber,
      per_page: 100,
    });
    return comments.data.some((comment) => {
      const isOurBot =
        comment.user?.type === "Bot" &&
        comment.user?.login.toLowerCase().includes("corvid");
      return isOurBot && comment.body?.includes(marker);
    });
  } catch (error) {
    console.warn("Failed to check for existing corvid review:", error);
    return false;
  }
}

export type TagDispatchResult = {
  // "auto" = PR event default (code + optional security in parallel).
  // "review" / "benchmark" / "security" = explicit slash-command, runs only that one.
  command:
    | "auto"
    | "review"
    | "benchmark"
    | "security"
    | "fix-ci"
    | "resolve"
    | "help"
    | "status"
    | "skip";
  trackingCommentId?: number;
  /** Identity returned by our freshly created tracking comment. */
  postingActorId?: number;
  reason?: string;
};

type PrepareTagOptions = {
  context: GitHubContext;
  octokit: Octokits;
  githubToken: string;
};

export async function prepareTagExecution({
  context,
  octokit,
}: PrepareTagOptions): Promise<TagDispatchResult> {
  if (!isEntityContext(context)) {
    throw new Error(
      "corvid: tag execution requires an entity context (PR or issue)",
    );
  }

  await checkHumanActor(octokit.rest, context);

  const commandContext = extractCommandFromContext(context);

  // PR event with no slash command → automatic review (code + security in parallel
  // when run_security input is on, code only otherwise). Resolved downstream.
  if (context.eventName === "pull_request" && context.isPR) {
    if (await hasExistingCorvidReview(octokit, context, CORVID_REVIEW_MARKER)) {
      console.log(
        "corvid: prior code review found on this PR; running again on the new HEAD.",
      );
    }
    const comment = await createInitialComment(
      octokit.rest,
      context,
      "default",
    );
    core.setOutput("corvid_command", "auto");
    core.setOutput("corvid_comment_id", String(comment.id));
    return {
      command: "auto",
      trackingCommentId: comment.id,
      postingActorId:
        !context.inputs.useStickyComment && comment.user?.type === "Bot"
          ? comment.user.id
          : undefined,
    };
  }

  // Slash-command paths (issue_comment / review_comment / review).
  switch (commandContext?.command) {
    case "review": {
      const comment = await createInitialComment(
        octokit.rest,
        context,
        "default",
      );
      core.setOutput("corvid_command", "review");
      core.setOutput("corvid_comment_id", String(comment.id));
      return { command: "review", trackingCommentId: comment.id };
    }
    case "benchmark": {
      const comment = await createInitialComment(
        octokit.rest,
        context,
        "benchmark",
      );
      core.setOutput("corvid_command", "benchmark");
      core.setOutput("corvid_comment_id", String(comment.id));
      return { command: "benchmark", trackingCommentId: comment.id };
    }
    case "security": {
      if (
        await hasExistingCorvidReview(octokit, context, CORVID_SECURITY_MARKER)
      ) {
        console.log("corvid: prior security review found; running again.");
      }
      const comment = await createInitialComment(
        octokit.rest,
        context,
        "security",
      );
      core.setOutput("corvid_command", "security");
      core.setOutput("corvid_comment_id", String(comment.id));
      return { command: "security", trackingCommentId: comment.id };
    }
    case "fix-ci":
    case "resolve": {
      const command = commandContext.command;
      const comment = await createInitialComment(
        octokit.rest,
        context,
        command === "fix-ci" ? "fix_ci" : "resolve",
      );
      core.setOutput("corvid_command", command);
      core.setOutput("corvid_comment_id", String(comment.id));
      return { command, trackingCommentId: comment.id };
    }
    case "help":
    case "default": {
      // @corvid alone or @corvid help → mechanical reply (no LLM, no tracking comment).
      core.setOutput("corvid_command", "help");
      return { command: "help" };
    }
    case "status": {
      core.setOutput("corvid_command", "status");
      return { command: "status" };
    }
    default: {
      core.setOutput("corvid_command", "skip");
      return {
        command: "skip",
        reason: "no recognized @corvid command in event payload",
      };
    }
  }
}
