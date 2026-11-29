import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";

export const FIX_TRAILER = "Corvid-Fix";
const CONFLICT_MARKER = /^(<{7}|={7}|>{7})(?: |$)/m;

type GitOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  allowFail?: boolean;
};

export function git(args: string[], options: GitOptions = {}): string {
  const result = spawnSync("git", args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 && !options.allowFail) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`git ${args[0]} failed: ${detail.slice(0, 2000)}`);
  }
  return (result.stdout ?? "").trim();
}

/** Commits are attributed to the Actions bot so GitHub shows a verified avatar. */
export function configureIdentity(cwd?: string): void {
  git(["config", "user.name", "corvid"], { cwd });
  git(
    [
      "config",
      "user.email",
      "41898282+github-actions[bot]@users.noreply.github.com",
    ],
    { cwd },
  );
}

/**
 * Checks out the PR head as a local branch. Fails if the fetched head is not the
 * commit corvid was asked to work on, so a racing push never gets overwritten.
 */
export function checkoutHeadBranch(args: {
  headRef: string;
  headSha: string;
  cwd?: string;
  /** Set for fork PRs: their branch lives in another repository, so fetch GitHub's pull ref. */
  pullNumber?: number;
}): void {
  const { headRef, headSha, cwd, pullNumber } = args;
  const source = pullNumber
    ? `refs/pull/${pullNumber}/head`
    : `refs/heads/${headRef}`;
  const local = pullNumber
    ? `refs/remotes/origin/corvid/pr-${pullNumber}`
    : `refs/remotes/origin/${headRef}`;
  git(["fetch", "--no-tags", "origin", `+${source}:${local}`], { cwd });
  const remoteSha = git(["rev-parse", local], { cwd });
  if (remoteSha !== headSha)
    throw new Error(
      `corvid: ${headRef} moved to ${remoteSha.slice(0, 7)} while corvid was starting (expected ${headSha.slice(0, 7)}). Re-run the command on the new head.`,
    );
  git(["checkout", "--detach", "--force", headSha], { cwd });
}

export function fetchBase(baseRef: string, cwd?: string): string {
  git(
    [
      "fetch",
      "--no-tags",
      "origin",
      `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
    ],
    { cwd },
  );
  return git(["rev-parse", `refs/remotes/origin/${baseRef}`], { cwd });
}

export type MergeAttempt =
  | { state: "up_to_date" }
  | { state: "clean" }
  | { state: "conflicts"; files: string[] };

/** Starts a merge of the base into HEAD and leaves it uncommitted. */
export function startMerge(baseRef: string, cwd?: string): MergeAttempt {
  const target = `refs/remotes/origin/${baseRef}`;
  if (isAncestor(target, "HEAD", cwd)) return { state: "up_to_date" };
  git(["merge", "--no-ff", "--no-commit", target], { cwd, allowFail: true });
  const files = conflictedFiles(cwd);
  return files.length ? { state: "conflicts", files } : { state: "clean" };
}

function isAncestor(ancestor: string, commit: string, cwd?: string): boolean {
  const result = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", ancestor, commit],
    {
      cwd,
      encoding: "utf8",
    },
  );
  return result.status === 0;
}

export function conflictedFiles(cwd?: string): string[] {
  const out = git(["diff", "--name-only", "--diff-filter=U", "-z"], {
    cwd,
    allowFail: true,
  });
  return out.split("\0").filter(Boolean);
}

export function isBinaryConflict(path: string, cwd?: string): boolean {
  const out = git(["diff", "--numstat", "--", path], { cwd, allowFail: true });
  return out.split("\n").some((line) => line.startsWith("-\t-\t"));
}

export function hasConflictMarkers(path: string, cwd = process.cwd()): boolean {
  try {
    return CONFLICT_MARKER.test(readFileSync(join(cwd, path), "utf8"));
  } catch {
    return false; // deleted as part of the resolution
  }
}

export function changedPaths(cwd?: string): string[] {
  const out = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd,
  });
  const entries = out.split("\0").filter(Boolean);
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    paths.push(entry.slice(3));
    // Renames carry the original path as the next NUL-separated field.
    if (entry[0] === "R" || entry[0] === "C") i++;
  }
  return paths;
}

/** Workflow edits are refused: a fix must never change what CI is allowed to do. */
export function forbiddenPaths(paths: string[]): string[] {
  return paths.filter(
    (path) =>
      path === ".git" ||
      path.startsWith(".git/") ||
      path.startsWith(".github/workflows/"),
  );
}

export function commitAll(message: string, cwd?: string): string {
  git(["add", "-A"], { cwd });
  git(["commit", "--no-verify", "-m", message], { cwd });
  return git(["rev-parse", "HEAD"], { cwd });
}

export function diffStat(fromRef: string, cwd?: string): string {
  return git(["diff", "--stat", fromRef, "HEAD"], { cwd, allowFail: true });
}

/**
 * Environment that makes git send the token as an HTTP header to the GitHub
 * server, replacing any header a checkout configured. Nothing touches disk.
 */
export function gitAuthEnv(
  token: string,
  serverUrl = "https://github.com",
): Record<string, string> {
  const server = serverUrl.replace(/\/$/, "");
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const key = `http.${server}/.extraheader`;
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: key,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: key,
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${basic}`,
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * Pushes HEAD to the PR branch without force: GitHub rejects the push if the
 * branch moved. The token travels in git's environment-provided config, never
 * in argv, so it does not show up in process listings or error text.
 */
export function pushHead(args: {
  headRef: string;
  token: string;
  serverUrl?: string;
  cwd?: string;
}): void {
  const basic = Buffer.from(`x-access-token:${args.token}`).toString("base64");
  const env = { ...process.env, ...gitAuthEnv(args.token, args.serverUrl) };
  try {
    git(["push", "origin", `HEAD:refs/heads/${args.headRef}`], {
      cwd: args.cwd,
      env,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      message
        .split(args.token)
        .join("[REDACTED]")
        .split(basic)
        .join("[REDACTED]"),
    );
  }
}

export function headCommitMessage(cwd?: string): string {
  return git(["log", "-1", "--format=%B"], { cwd, allowFail: true });
}
