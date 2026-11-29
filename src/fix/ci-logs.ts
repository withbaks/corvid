import type { Octokit } from "@octokit/rest";

export type FailedCheck = {
  name: string;
  url?: string;
  conclusion: string;
  /** Tail of the job log, or the check's own summary when no log exists. */
  excerpt: string;
};

const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
const MAX_EXCERPT = 12_000;
const MAX_CHECKS = 6;
// Actions log lines start with an ISO timestamp that only costs tokens.
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
const ERROR_LINE = /error|fail|exception|traceback|panic|✗|×|assert/i;

/**
 * Keeps what a person would read first: lines near errors, then the end of the
 * log. Raw logs can be many megabytes; the model gets at most MAX_EXCERPT chars.
 */
export function excerptLog(raw: string, limit = MAX_EXCERPT): string {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(TIMESTAMP, ""))
    .filter((line) => !/^##\[(?:group|endgroup)\]/.test(line));
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    if (!ERROR_LINE.test(line)) return;
    for (
      let i = Math.max(0, index - 3);
      i <= Math.min(lines.length - 1, index + 6);
      i++
    )
      keep.add(i);
  });
  const tail = Math.max(0, lines.length - 80);
  for (let i = tail; i < lines.length; i++) keep.add(i);

  const out: string[] = [];
  let previous = -1;
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (previous !== -1 && index !== previous + 1) out.push("…");
    out.push(lines[index]!);
    previous = index;
  }
  const text = out.join("\n");
  return text.length <= limit ? text : `…${text.slice(text.length - limit)}`;
}

/** Failed check runs on a commit, with the Actions job log where one exists. */
export async function collectFailedChecks(args: {
  octokit: Octokit;
  owner: string;
  repo: string;
  sha: string;
}): Promise<FailedCheck[]> {
  const { octokit, owner, repo, sha } = args;
  const runs = await octokit.paginate(octokit.rest.checks.listForRef, {
    owner,
    repo,
    ref: sha,
    per_page: 100,
  });
  const failed = runs
    .filter((run) => run.conclusion && FAILED.has(run.conclusion))
    // corvid's own job failing is not something to fix in the code.
    .filter((run) => !/corvid/i.test(run.name))
    .slice(0, MAX_CHECKS);

  const checks: FailedCheck[] = [];
  for (const run of failed) {
    let excerpt = [run.output?.title, run.output?.summary, run.output?.text]
      .filter(Boolean)
      .join("\n");
    if (run.app?.slug === "github-actions") {
      try {
        const log = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
          owner,
          repo,
          job_id: run.id,
        });
        excerpt = excerptLog(String(log.data));
      } catch (error) {
        console.warn(
          `corvid: could not download the log for ${run.name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    checks.push({
      name: run.name,
      url: run.html_url ?? undefined,
      conclusion: run.conclusion ?? "failure",
      excerpt: excerpt.slice(0, MAX_EXCERPT) || "(no log or summary available)",
    });
  }
  return checks;
}
