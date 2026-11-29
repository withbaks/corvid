import { GITHUB_SERVER_URL } from "../../api/config";

const CORVID_ICON_URL =
  "https://raw.githubusercontent.com/withbaks/corvid/main/assets/corvid-icon.svg";
const CORVID_REPO_URL = "https://github.com/withbaks/corvid";

function brandedHeader(label: string): string {
  return (
    `<a href="${CORVID_REPO_URL}"><img src="${CORVID_ICON_URL}" height="20" align="left" alt="corvid"></a>` +
    `&nbsp;**corvid** &nbsp;·&nbsp; _${label}_`
  );
}

export function createJobRunLink(
  owner: string,
  repo: string,
  runId: string,
): string {
  const jobRunUrl = `${GITHUB_SERVER_URL}/${owner}/${repo}/actions/runs/${runId}`;
  return `[View job run](${jobRunUrl})`;
}

export function createBranchLink(
  owner: string,
  repo: string,
  branchName: string,
): string {
  const branchUrl = `${GITHUB_SERVER_URL}/${owner}/${repo}/tree/${branchName}`;
  return `\n[View branch](${branchUrl})`;
}

export type FinishedLane = {
  kind: string;
  reviewId: number;
  findings: number;
  coverageComplete: boolean;
};

const LANE_LABEL: Record<string, string> = {
  code: "Code review",
  security: "Security review",
  policy: "Policy review",
};

/**
 * Replaces the "working…" tracking comment once reviews are posted, so the PR
 * shows what finished, with links, instead of a comment that never stops working.
 */
export function createFinishedBody(args: {
  owner: string;
  repo: string;
  prNumber: number;
  runId: string;
  lanes: FinishedLane[];
  failures: { kind: string; message: string }[];
  durationMs?: number;
}): string {
  const base = `${GITHUB_SERVER_URL}/${args.owner}/${args.repo}`;
  const lines = args.lanes.map((lane) => {
    const url = `${base}/pull/${args.prNumber}#pullrequestreview-${lane.reviewId}`;
    const found =
      lane.findings === 0
        ? "no findings"
        : `${lane.findings} finding${lane.findings === 1 ? "" : "s"}`;
    return `- ✅ [${LANE_LABEL[lane.kind] ?? lane.kind}](${url}): ${found}${lane.coverageComplete ? "" : " (coverage incomplete)"}`;
  });
  for (const failure of args.failures)
    lines.push(
      `- ❌ ${LANE_LABEL[failure.kind] ?? failure.kind} failed: ${failure.message.replace(/\s+/g, " ").slice(0, 300)}`,
    );
  const seconds = args.durationMs ? Math.round(args.durationMs / 1000) : 0;
  const took = seconds
    ? ` in ${seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`}`
    : "";
  const label = args.failures.length
    ? args.lanes.length
      ? "partly finished"
      : "failed"
    : "finished";
  return `${brandedHeader(`review ${label}`)}

${args.failures.length ? "Some reviews could not finish" : "Reviews posted"}${took}.

${lines.join("\n")}

${createJobRunLink(args.owner, args.repo, args.runId)}`;
}

export type CommentType =
  | "default"
  | "benchmark"
  | "security"
  | "review_and_security"
  | "fix_ci"
  | "resolve";

export function createCommentBody(
  jobRunLink: string,
  branchLink: string = "",
  type: CommentType = "default",
): string {
  let label: string;
  let message: string;
  if (type === "review_and_security") {
    label = "code + security review";
    message = "Reviewing code and running a security check…";
  } else if (type === "benchmark") {
    label = "benchmark review";
    message = "Running a fresh review without prior PR comments…";
  } else if (type === "fix_ci") {
    label = "fix CI";
    message = "Reading the failed checks and working on a fix…";
  } else if (type === "resolve") {
    label = "resolve conflicts";
    message = "Merging the base branch and resolving conflicts…";
  } else if (type === "security") {
    label = "security review";
    message = "Running a security check…";
  } else {
    label = "code review";
    message = "Working on this PR…";
  }

  return `${brandedHeader(label)}

${message}

${jobRunLink}${branchLink}`;
}
