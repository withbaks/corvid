/**
 * Mechanical reply to @corvid / @corvid help / @corvid status. No LLM.
 */

import type { Octokits } from "../github/api/client";
import type { ParsedGitHubContext } from "../github/context";

const CORVID_ICON_URL =
  "https://raw.githubusercontent.com/withbaks/corvid/main/assets/corvid-icon.svg";
const CORVID_REPO_URL = "https://github.com/withbaks/corvid";

function brandedHeader(label: string): string {
  return (
    `<a href="${CORVID_REPO_URL}"><img src="${CORVID_ICON_URL}" height="20" align="left" alt="corvid"></a>` +
    `&nbsp;**corvid** &nbsp;·&nbsp; _${label}_`
  );
}

const HELP_BODY = `${brandedHeader("help")}

I review pull requests, fix failing CI, and resolve merge conflicts. Commands:

- \`@corvid /review\` — re-run the code review on the latest commit
- \`@corvid /benchmark\` — run a fresh code review without prior PR comments
- \`@corvid /security\` — run a focused security review (separate thread)
- \`@corvid /fix-ci\` — read the failed checks, fix the cause, and push a commit
- \`@corvid /resolve\` — merge the base branch, resolve conflicts, and push the merge
- \`@corvid help\` — show this message
- \`@corvid status\` — show the most recent run on this PR

Code review also runs automatically when a PR is opened, synchronized, or reopened.`;

const STATUS_BODY = `${brandedHeader("status")}

Live status reporting is coming in a follow-up release. For now, check the **Actions** tab on this repo for the most recent corvid workflow run on this PR.`;

export type PostHelpCommand = "help" | "status" | "default";

export async function postHelpReply(args: {
  octokit: Octokits;
  context: ParsedGitHubContext;
  command: PostHelpCommand;
}): Promise<{ commentId: number }> {
  const { octokit, context, command } = args;
  const { owner, repo } = context.repository;

  const body = command === "status" ? STATUS_BODY : HELP_BODY;
  const response = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: context.entityNumber,
    body,
  });
  console.log(
    `corvid: posted ${command} reply (comment id ${response.data.id})`,
  );
  return { commentId: response.data.id };
}
