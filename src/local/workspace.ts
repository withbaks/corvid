import { existsSync, mkdirSync, rmSync } from "fs";
import { join } from "path";
import { git } from "../fix/git";
import { corvidHome } from "./runs";

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * One partial clone per repository under ~/.corvid/repos, and a throwaway git
 * worktree per run, so runs never disturb each other or the user's own clones.
 * Git authenticates through the environment set by the dashboard at startup.
 */
export function ensureMirror(
  owner: string,
  repo: string,
  serverUrl = "https://github.com",
): string {
  if (!NAME.test(owner) || !NAME.test(repo))
    throw new Error("Bad repository name");
  const dir = join(corvidHome(), "repos", owner, repo);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(join(corvidHome(), "repos", owner), { recursive: true });
    git([
      "clone",
      "--quiet",
      "--no-checkout",
      "--filter=blob:none",
      `${serverUrl.replace(/\/$/, "")}/${owner}/${repo}.git`,
      dir,
    ]);
  }
  return dir;
}

export function addWorktree(args: {
  mirror: string;
  path: string;
  prNumber: number;
  headSha: string;
  baseRef: string;
}): string {
  const { mirror, path, prNumber, headSha, baseRef } = args;
  git(
    [
      "fetch",
      "--quiet",
      "--no-tags",
      "origin",
      `+refs/pull/${prNumber}/head:refs/remotes/origin/corvid/pr-${prNumber}`,
      `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
    ],
    { cwd: mirror },
  );
  git(["worktree", "prune"], { cwd: mirror, allowFail: true });
  git(["worktree", "add", "--quiet", "--detach", path, headSha], {
    cwd: mirror,
  });
  return path;
}

/** Where a repository's clone lives; may not exist yet. */
export function mirrorPath(owner: string, repo: string): string {
  return join(corvidHome(), "repos", owner, repo);
}

export function removeWorktree(mirror: string, path: string): void {
  if (existsSync(mirror))
    git(["worktree", "remove", "--force", path], {
      cwd: mirror,
      allowFail: true,
    });
  rmSync(path, { recursive: true, force: true });
}
