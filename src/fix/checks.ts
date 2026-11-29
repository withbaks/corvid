import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";
import {
  STEP_ORDER,
  type CheckPlan,
  type CheckStep,
  type StepName,
} from "./discover";
import { git } from "./git";
import type { Executor } from "./sandbox";

export type StepResult = {
  name: StepName;
  command: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  /** End of the output, for the report and the agent. */
  tail: string;
};

export type CheckRun = {
  passed: boolean;
  results: StepResult[];
  /** The first step that failed, if any. */
  failedAt?: StepName;
};

export type Verdict =
  | "passed"
  | "regressed"
  | "preexisting_failure"
  | "still_failing"
  | "unchecked";

const tailOf = (output: string, lines = 40) =>
  output.trim().split("\n").slice(-lines).join("\n");

/** Runs steps in order and stops at the first failure: later steps depend on earlier ones. */
export async function runChecks(
  steps: CheckStep[],
  executor: Executor,
  cwd: string,
  timeoutMs?: number,
): Promise<CheckRun> {
  const results: StepResult[] = [];
  for (const step of steps) {
    const started = Date.now();
    const result = await executor.run(step.command, cwd, timeoutMs);
    results.push({
      name: step.name,
      command: step.command,
      exitCode: result.timedOut ? 124 : result.exitCode,
      timedOut: result.timedOut,
      durationMs: Date.now() - started,
      tail: tailOf(result.output),
    });
    if (result.exitCode !== 0 || result.timedOut)
      return { passed: false, results, failedAt: step.name };
  }
  return { passed: true, results };
}

const stageIndex = (run: CheckRun) =>
  run.failedAt === undefined
    ? STEP_ORDER.length
    : STEP_ORDER.indexOf(run.failedAt);

/**
 * Compares the checks before the change with the checks after it. A repository
 * that was already failing is not blamed on corvid, and a change that breaks a
 * passing suite, or makes it fail earlier, is a regression.
 */
export function compareChecks(
  before: CheckRun | undefined,
  after: CheckRun | undefined,
): Verdict {
  if (!before || !after) return "unchecked";
  if (after.passed) return "passed";
  if (before.passed) return "regressed";
  const was = stageIndex(before);
  const now = stageIndex(after);
  if (now < was) return "regressed";
  return now > was ? "still_failing" : "preexisting_failure";
}

export type FixMode = "fix-ci" | "fix-prod" | "resolve";

/**
 * Fixing CI means making the checks pass. A merge or a production fix only has
 * to avoid making a repository that was already failing any worse.
 */
export function acceptable(mode: FixMode, verdict: Verdict): boolean {
  if (verdict === "passed" || verdict === "unchecked") return true;
  if (verdict === "regressed") return false;
  return mode !== "fix-ci";
}

const mark = (result: StepResult | undefined) =>
  !result ? "–" : result.exitCode === 0 ? "✅" : result.timedOut ? "⏱️" : "❌";

const VERDICT_TEXT: Record<Verdict, string> = {
  passed: "Checks pass after the change.",
  regressed:
    "The change made the checks worse than before it, so nothing was pushed.",
  preexisting_failure:
    "The checks were already failing before the change, at the same step.",
  still_failing:
    "The checks were already failing before the change; they now get further but still fail.",
  unchecked:
    "No checks were found for this repository, so the change was not verified.",
};

/** Markdown summary: where checks came from, before/after per step, and the failing output. */
export function renderChecks(args: {
  plan: CheckPlan;
  executor: Executor;
  before?: CheckRun;
  after?: CheckRun;
  verdict: Verdict;
  pushed: boolean;
}): string {
  const { plan, executor, before, after, verdict } = args;
  if (!plan.steps.length)
    return `\n\n${VERDICT_TEXT.unchecked} Set \`verify_command\` to add one.`;
  const rows = plan.steps
    .map((step) => {
      const b = before?.results.find((r) => r.name === step.name);
      const a = after?.results.find((r) => r.name === step.name);
      return `| ${step.name} | \`${step.command}\` | ${mark(b)} | ${mark(a)} |`;
    })
    .join("\n");
  const failed = after?.results.find((r) => r.exitCode !== 0);
  const extra =
    verdict !== "passed" && !args.pushed && verdict !== "regressed"
      ? " Nothing was pushed."
      : "";
  return `\n\n**Checks** (from ${plan.source}, run ${executor.describe})

| Step | Command | Before | After |
|---|---|---|---|
${rows}

${VERDICT_TEXT[verdict]}${extra}${
    failed
      ? `\n\n<details><summary>${failed.name} output</summary>\n\n\`\`\`\n${failed.tail}\n\`\`\`\n</details>`
      : ""
  }`;
}

/** Keeps check scratch (virtualenvs and the like) out of git without touching tracked files. */
export function excludeScratch(cwd: string, paths: string[]): void {
  if (!paths.length) return;
  const gitDir = git(["rev-parse", "--absolute-git-dir"], { cwd });
  const file = join(gitDir, "info", "exclude");
  mkdirSync(dirname(file), { recursive: true });
  let current = "";
  try {
    current = readFileSync(file, "utf8");
  } catch {
    // no exclude file yet
  }
  const missing = paths.filter((p) => !current.split("\n").includes(p));
  if (missing.length)
    appendFileSync(
      file,
      `${current.endsWith("\n") || !current ? "" : "\n"}${missing.join("\n")}\n`,
    );
}

const lines = (text: string) => text.split("\n").filter(Boolean);

/** Deletes directories left empty by removing `path`, up to (not including) the checkout. */
function removeEmptyParents(cwd: string, path: string): void {
  let dir = dirname(path);
  while (dir && dir !== "." && dir !== "/") {
    try {
      rmdirSync(join(cwd, dir));
    } catch {
      return; // not empty, or already gone
    }
    dir = dirname(dir);
  }
}

/**
 * Runs `task` (a check run) and then undoes whatever it did to the working
 * tree: new untracked files are deleted and tracked files it rewrote (lockfiles,
 * snapshots, coverage) are put back. The agent's own edits survive, and check
 * artifacts never end up in a commit.
 */
export async function withoutArtifacts<T>(
  cwd: string,
  task: () => Promise<T>,
): Promise<T> {
  const untrackedBefore = new Set(
    lines(git(["ls-files", "--others", "--exclude-standard"], { cwd })),
  );
  const modifiedBefore = new Map<string, Buffer | null>();
  for (const path of lines(git(["diff", "--name-only"], { cwd }))) {
    try {
      modifiedBefore.set(path, readFileSync(join(cwd, path)));
    } catch {
      modifiedBefore.set(path, null); // deleted in the working tree
    }
  }
  for (const path of untrackedBefore) {
    try {
      modifiedBefore.set(path, readFileSync(join(cwd, path)));
    } catch {
      // unreadable; leave it alone
    }
  }
  try {
    return await task();
  } finally {
    for (const path of lines(
      git(["ls-files", "--others", "--exclude-standard"], { cwd }),
    ))
      if (!untrackedBefore.has(path)) {
        rmSync(join(cwd, path), { force: true, recursive: true });
        removeEmptyParents(cwd, path);
      }
    for (const path of lines(git(["diff", "--name-only"], { cwd }))) {
      if (!modifiedBefore.has(path))
        git(["checkout", "--", path], { cwd, allowFail: true });
    }
    for (const [path, content] of modifiedBefore) {
      if (content === null) continue;
      let now: Buffer | null = null;
      try {
        now = readFileSync(join(cwd, path));
      } catch {
        now = null;
      }
      if (!now || !now.equals(content)) {
        mkdirSync(dirname(join(cwd, path)), { recursive: true });
        writeFileSync(join(cwd, path), content);
      }
    }
  }
}
