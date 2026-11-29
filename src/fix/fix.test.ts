import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { excerptLog } from "./ci-logs";
import { forbiddenPaths, git } from "./git";
import { checkWritablePath, sanitizedEnv } from "./tools";
import { runFixCi, runResolveConflicts, type FixOptions } from "./index";

function sh(cwd: string, ...args: string[]): string {
  return git(args, { cwd });
}

/** A bare "origin" plus a clone with main and a feature branch. */
function setupRepo(conflict: boolean) {
  const root = mkdtempSync(join(tmpdir(), "corvid-fix-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  git(["init", "--bare", "-b", "main", origin]);
  git(["clone", "-q", origin, work]);
  sh(work, "config", "user.name", "test");
  sh(work, "config", "user.email", "test@example.com");
  writeFileSync(join(work, "greet.ts"), 'export const greet = "hello";\n');
  sh(work, "add", "-A");
  sh(work, "commit", "-qm", "init");
  sh(work, "push", "-q", "origin", "main");

  sh(work, "checkout", "-qb", "feature");
  writeFileSync(
    join(work, "greet.ts"),
    'export const greet = "hello there";\n',
  );
  sh(work, "commit", "-qam", "feature change");
  sh(work, "push", "-q", "origin", "feature");
  const headSha = sh(work, "rev-parse", "HEAD");

  sh(work, "checkout", "-q", "main");
  if (conflict)
    writeFileSync(join(work, "greet.ts"), 'export const greet = "hi";\n');
  else writeFileSync(join(work, "other.ts"), "export const x = 1;\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-qm", "main change");
  sh(work, "push", "-q", "origin", "main");
  sh(work, "checkout", "-q", "--detach", headSha);
  return { origin, work, headSha };
}

function fakeOctokit(headSha: string, checkRuns: unknown[] = []) {
  return {
    rest: {
      pulls: {
        get: async () => ({
          data: {
            state: "open",
            title: "Friendlier greeting",
            head: { ref: "feature", sha: headSha, repo: { full_name: "o/r" } },
            base: { ref: "main", repo: { full_name: "o/r" } },
          },
        }),
      },
      checks: { listForRef: async () => ({ data: checkRuns }) },
      actions: {
        downloadJobLogsForWorkflowRun: async () => ({
          data: "2026-01-01T00:00:00.0000000Z error: greet is wrong\n",
        }),
      },
    },
    paginate: async (_fn: unknown, _args: unknown) => checkRuns,
  } as any;
}

function baseOptions(
  work: string,
  headSha: string,
  reports: string[],
  checks: unknown[] = [],
): FixOptions {
  return {
    octokit: fakeOctokit(headSha, checks),
    owner: "o",
    repo: "r",
    prNumber: 7,
    model: "gpt-5.4-mini",
    githubToken: "test-token",
    usingWorkflowToken: true,
    cwd: work,
    report: async (body) => void reports.push(body),
  };
}

/** Stands in for the model: edits files, then calls the submit tool. */
function scriptedAgent(edit: () => void, submission: unknown) {
  return (async (options: any) => {
    edit();
    const submit = options.tools.find(
      (t: any) => t.name === options.outputToolName,
    );
    await submit.execute("call-1", submission);
    return {
      output: options.getOutput(),
      durationMs: 0,
      toolCallCount: 1,
      usage: {} as any,
    };
  }) as any;
}

describe("excerptLog", () => {
  test("strips timestamps and keeps error context and the tail", () => {
    const lines = Array.from(
      { length: 300 },
      (_, i) => `2026-01-01T00:00:00Z line ${i}`,
    );
    lines[20] = "2026-01-01T00:00:00Z TypeError: boom";
    const out = excerptLog(lines.join("\n"));
    expect(out).toContain("TypeError: boom");
    expect(out).toContain("line 299");
    expect(out).not.toContain("2026-01-01T");
    expect(out).not.toContain("line 150");
  });
});

describe("write confinement", () => {
  test("allows new files in the checkout and refuses .git, workflows and escapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "corvid-confine-"));
    mkdirSync(join(dir, ".git"));
    expect(checkWritablePath("src/new/file.ts", dir)).toBe("src/new/file.ts");
    expect(() => checkWritablePath(".git/config", dir)).toThrow(".git");
    expect(() => checkWritablePath(".github/workflows/ci.yml", dir)).toThrow(
      "workflow",
    );
    expect(() => checkWritablePath("../outside.ts", dir)).toThrow("outside");
    expect(forbiddenPaths(["a.ts", ".github/workflows/x.yml"])).toEqual([
      ".github/workflows/x.yml",
    ]);
  });

  test("the verify command's environment has no secrets", () => {
    const env = sanitizedEnv({
      PATH: "/bin",
      OPENAI_API_KEY: "k",
      GITHUB_TOKEN: "t",
      OVERRIDE_GITHUB_TOKEN: "t",
      ACTIONS_RUNTIME_TOKEN: "t",
      INPUT_OPENAI_API_KEY: "k",
    });
    expect(env).toEqual({ PATH: "/bin" });
  });
});

describe("runResolveConflicts", () => {
  test("resolves a conflict, commits the merge and pushes it", async () => {
    const { origin, work, headSha } = setupRepo(true);
    const reports: string[] = [];
    const outcome = await runResolveConflicts({
      ...baseOptions(work, headSha, reports),
      agentRunner: scriptedAgent(
        () =>
          writeFileSync(
            join(work, "greet.ts"),
            'export const greet = "hi there";\n',
          ),
        {
          summary: "Kept both wording changes.",
          files: [{ path: "greet.ts", resolution: "combined" }],
          confident: true,
        },
      ),
    });
    expect(outcome.status).toBe("pushed");
    const pushed = git(["rev-parse", "refs/heads/feature"], { cwd: origin });
    expect(pushed).not.toBe(headSha);
    expect(
      git(["rev-list", "--parents", "-n", "1", pushed], { cwd: origin }).split(
        " ",
      ),
    ).toHaveLength(3);
    expect(git(["show", `${pushed}:greet.ts`], { cwd: origin })).toContain(
      "hi there",
    );
    expect(
      git(["log", "-1", "--format=%B", pushed], { cwd: origin }),
    ).toContain("Corvid-Fix: resolve");
    expect(reports[0]).toContain("Pushed merge commit");
  });

  test("refuses to push when conflict markers remain", async () => {
    const { origin, work, headSha } = setupRepo(true);
    const reports: string[] = [];
    const outcome = await runResolveConflicts({
      ...baseOptions(work, headSha, reports),
      agentRunner: scriptedAgent(() => {}, {
        summary: "Tried.",
        files: [],
        confident: true,
      }),
    });
    expect(outcome.status).toBe("needs_human");
    expect(git(["rev-parse", "refs/heads/feature"], { cwd: origin })).toBe(
      headSha,
    );
    expect(reports[0]).toContain("conflict markers remain");
  });

  test("merges a clean base without calling the model", async () => {
    const { work, headSha } = setupRepo(false);
    const reports: string[] = [];
    const outcome = await runResolveConflicts({
      ...baseOptions(work, headSha, reports),
      agentRunner: (() => {
        throw new Error("model should not run");
      }) as any,
    });
    expect(outcome.status).toBe("pushed");
    expect(reports[0]).toContain("without conflicts");
  });
});

describe("runFixCi", () => {
  const failingRun = {
    id: 1,
    name: "test",
    conclusion: "failure",
    html_url: "https://example.test/run",
    app: { slug: "github-actions" },
    output: {},
  };

  test("pushes the fix with a trailer and reports the diagnosis", async () => {
    const { origin, work, headSha } = setupRepo(false);
    const reports: string[] = [];
    const outcome = await runFixCi({
      ...baseOptions(work, headSha, reports, [failingRun]),
      verifyCommand: "grep -q 'hello there!' greet.ts",
      agentRunner: scriptedAgent(
        () =>
          writeFileSync(
            join(work, "greet.ts"),
            'export const greet = "hello there!";\n',
          ),
        {
          rootCause: "The greeting lacked punctuation.",
          summary: "Added the exclamation mark the test expects.",
          confident: true,
          commitTitle: "fix: punctuate greeting",
        },
      ),
    });
    expect(outcome.status).toBe("pushed");
    const pushed = git(["rev-parse", "refs/heads/feature"], { cwd: origin });
    expect(
      git(["log", "-1", "--format=%B", pushed], { cwd: origin }),
    ).toContain("Corvid-Fix: ci");
    expect(reports[0]).toContain("The greeting lacked punctuation.");
    expect(reports[0]).toContain("Checks pass after the change.");
    expect(reports[0]).toContain("| ❌ | ✅ |");
    expect(reports[0]).toContain("do not start new workflow runs");
  });

  test("does not push when the verify command still fails", async () => {
    const { origin, work, headSha } = setupRepo(false);
    const reports: string[] = [];
    const outcome = await runFixCi({
      ...baseOptions(work, headSha, reports, [failingRun]),
      verifyCommand: "exit 3",
      agentRunner: scriptedAgent(
        () => writeFileSync(join(work, "greet.ts"), "broken\n"),
        {
          rootCause: "x",
          summary: "y",
          confident: true,
          commitTitle: "fix: z",
        },
      ),
    });
    expect(outcome.status).toBe("needs_human");
    expect(git(["rev-parse", "refs/heads/feature"], { cwd: origin })).toBe(
      headSha,
    );
  });

  test("reports nothing to fix when no checks failed", async () => {
    const { work, headSha } = setupRepo(false);
    const reports: string[] = [];
    const outcome = await runFixCi(baseOptions(work, headSha, reports, []));
    expect(outcome.status).toBe("no_change");
    expect(reports[0]).toContain("Nothing to fix");
  });

  test("automatic mode stops after one corvid fix", async () => {
    const { work, headSha } = setupRepo(false);
    sh(work, "checkout", "-q", "feature");
    writeFileSync(join(work, "greet.ts"), "x\n");
    sh(work, "commit", "-qam", "fix: earlier\n\nCorvid-Fix: ci");
    sh(work, "push", "-q", "origin", "feature");
    const newHead = sh(work, "rev-parse", "HEAD");
    const reports: string[] = [];
    const outcome = await runFixCi({
      ...baseOptions(work, newHead, reports, [failingRun]),
      auto: true,
    });
    expect(outcome.status).toBe("skipped");
    expect(readFileSync(join(work, "greet.ts"), "utf8")).toBe("x\n");
    expect(headSha).not.toBe(newHead);
  });
});
