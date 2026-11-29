import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { git } from "../fix/git";
import { runFixCi, runResolveConflicts } from "../fix";

let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "corvid-home-"));
  process.env.CORVID_HOME = home;
});

function sh(cwd: string, ...args: string[]) {
  return git(args, { cwd });
}

function setupRepo(conflict: boolean) {
  const root = mkdtempSync(join(tmpdir(), "corvid-local-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  git(["init", "--bare", "-b", "main", origin]);
  git(["clone", "-q", origin, work]);
  sh(work, "config", "user.name", "t");
  sh(work, "config", "user.email", "t@example.com");
  writeFileSync(join(work, "a.ts"), "export const a = 1;\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-qm", "init");
  sh(work, "push", "-q", "origin", "main");
  sh(work, "checkout", "-qb", "feature");
  writeFileSync(join(work, "a.ts"), "export const a = 2;\n");
  sh(work, "commit", "-qam", "feature");
  sh(work, "push", "-q", "origin", "feature");
  const headSha = sh(work, "rev-parse", "HEAD");
  sh(work, "checkout", "-q", "main");
  writeFileSync(
    join(work, conflict ? "a.ts" : "b.ts"),
    "export const a = 3;\n",
  );
  sh(work, "add", "-A");
  sh(work, "commit", "-qm", "main");
  sh(work, "push", "-q", "origin", "main");
  sh(work, "checkout", "-q", "--detach", headSha);
  return { origin, work, headSha };
}

function octokit(headSha: string, checks: unknown[] = []) {
  return {
    rest: {
      pulls: {
        get: async () => ({
          data: {
            state: "open",
            title: "t",
            head: { ref: "feature", sha: headSha, repo: { full_name: "o/r" } },
            base: { ref: "main", repo: { full_name: "o/r" } },
          },
        }),
      },
      checks: { listForRef: async () => ({ data: checks }) },
      actions: {
        downloadJobLogsForWorkflowRun: async () => ({ data: "error: x" }),
      },
    },
    paginate: async () => checks,
  } as any;
}

const agent = (edit: () => void, submission: unknown) =>
  (async (options: any) => {
    edit();
    await options.tools
      .find((t: any) => t.name === options.outputToolName)
      .execute("1", submission);
    return {
      output: options.getOutput(),
      durationMs: 0,
      toolCallCount: 1,
      usage: {} as any,
    };
  }) as any;

const base = (work: string, headSha: string, checks: unknown[] = []) => ({
  octokit: octokit(headSha, checks),
  owner: "o",
  repo: "r",
  prNumber: 3,
  model: "gpt-5.4-mini",
  githubToken: "t",
  usingWorkflowToken: false,
  cwd: work,
  report: async () => {},
  dryRun: true,
});

describe("preview mode", () => {
  test("a resolved merge is committed locally but not pushed", async () => {
    const { origin, work, headSha } = setupRepo(true);
    const outcome = await runResolveConflicts({
      ...base(work, headSha),
      agentRunner: agent(
        () => writeFileSync(join(work, "a.ts"), "export const a = 23;\n"),
        {
          summary: "Kept both.",
          files: [{ path: "a.ts", resolution: "merged values" }],
          confident: true,
        },
      ),
    });
    expect(outcome.status).toBe("ready");
    if (outcome.status !== "ready") return;
    expect(outcome.patch).toContain("+export const a = 23;");
    expect(outcome.baseSha).toBe(headSha);
    expect(git(["rev-parse", "refs/heads/feature"], { cwd: origin })).toBe(
      headSha,
    );
  });

  test("a CI fix is previewed without pushing", async () => {
    const { origin, work, headSha } = setupRepo(false);
    const failing = [
      {
        id: 1,
        name: "test",
        conclusion: "failure",
        app: { slug: "github-actions" },
        output: {},
      },
    ];
    const outcome = await runFixCi({
      ...base(work, headSha, failing),
      agentRunner: agent(
        () => writeFileSync(join(work, "a.ts"), "export const a = 4;\n"),
        {
          rootCause: "Wrong value.",
          summary: "Set it to 4.",
          confident: true,
          commitTitle: "fix: value",
        },
      ),
    });
    expect(outcome.status).toBe("ready");
    expect(git(["rev-parse", "refs/heads/feature"], { cwd: origin })).toBe(
      headSha,
    );
  });
});

describe("run store and push", () => {
  test("captures console output into the run's log", async () => {
    const runs = await import("./runs");
    runs.captureConsole();
    const run = runs.createRun({
      type: "ask",
      owner: "o",
      repo: "r",
      number: 1,
      title: "t",
      model: "m",
    });
    await runs.withRun(run, async () => console.log("inside the run"));
    console.log("outside the run");
    expect(run.logs.some((l) => l.endsWith("inside the run"))).toBe(true);
    expect(run.logs.some((l) => l.endsWith("outside the run"))).toBe(false);
  });

  test("pushes a ready change only while the branch is unchanged", async () => {
    const runs = await import("./runs");
    const engine = await import("./engine");
    const { origin, work, headSha } = setupRepo(true);
    const run = runs.createRun({
      type: "resolve",
      owner: "o",
      repo: "r",
      number: 3,
      title: "t",
      model: "m",
    });
    const runWork = join(runs.runDir(run.id), "work");
    git(["clone", "-q", origin, runWork]);
    sh(runWork, "config", "user.name", "t");
    sh(runWork, "config", "user.email", "t@example.com");
    const outcome = await runResolveConflicts({
      ...base(runWork, headSha),
      agentRunner: agent(
        () => writeFileSync(join(runWork, "a.ts"), "export const a = 5;\n"),
        {
          summary: "s",
          files: [],
          confident: true,
        },
      ),
    });
    if (outcome.status !== "ready") throw new Error(outcome.status);
    run.status = "done";
    run.result = { ...outcome, outcome: "ready", summary: "s", canPush: true };
    const config = { clients: {} as any, token: "t", model: "m" };

    // Someone else pushes first: the preview must not overwrite their work.
    sh(work, "checkout", "-q", "feature");
    writeFileSync(join(work, "c.ts"), "x\n");
    sh(work, "add", "-A");
    sh(work, "commit", "-qm", "someone else");
    sh(work, "push", "-q", "origin", "feature");
    await expect(engine.pushRun(config, run.id)).rejects.toThrow("has moved");

    // Back to the previewed head: now the push goes through.
    git(["push", "-q", "--force", origin, `${headSha}:refs/heads/feature`], {
      cwd: work,
    });
    const pushed = await engine.pushRun(config, run.id);
    expect(pushed.pushed?.sha).toBe(outcome.sha);
    expect(git(["rev-parse", "refs/heads/feature"], { cwd: origin })).toBe(
      outcome.sha,
    );
    expect(existsSync(runWork)).toBe(false);
    await expect(engine.pushRun(config, run.id)).rejects.toThrow(
      "Already pushed",
    );
  });

  test("starting a run without an OpenAI key fails clearly", async () => {
    const engine = await import("./engine");
    const previous = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      expect(() =>
        engine.startRun(
          { clients: {} as any, token: "t", model: "m" },
          { type: "review", owner: "o", repo: "r", number: 1 },
        ),
      ).toThrow("OPENAI_API_KEY");
    } finally {
      if (previous !== undefined) process.env.OPENAI_API_KEY = previous;
    }
  });
});

describe("production connections", () => {
  test("stores secrets privately, masks them, and keeps them on a blank save", async () => {
    const { saveSources, maskedSources, getSources } =
      await import("./connections");
    const { statSync } = await import("fs");
    saveSources("o/r", {
      prodtruth: {
        url: "https://pt.example/",
        organizationId: "org",
        projectId: "p",
        token: "jwt-secret-1234",
      },
      posthog: { host: "", projectId: "42", apiKey: "phx_secret_abcd" },
    });
    expect(statSync(join(home, "connections.json")).mode & 0o777).toBe(0o600);
    expect(maskedSources("o/r").prodtruth?.token).toBe("••••1234");
    expect(JSON.stringify(maskedSources("o/r"))).not.toContain("secret");
    expect(getSources("o/r").posthog?.host).toBe("https://us.posthog.com");
    saveSources("o/r", {
      prodtruth: {
        url: "https://pt.example",
        organizationId: "org",
        projectId: "p2",
        token: "",
      },
    });
    expect(getSources("o/r").prodtruth).toMatchObject({
      projectId: "p2",
      token: "jwt-secret-1234",
    });
    saveSources("o/r", { posthog: null });
    expect(getSources("o/r").posthog).toBeUndefined();
    expect(() =>
      saveSources("o/r", {
        prodtruth: {
          url: "http://pt.example",
          organizationId: "o",
          projectId: "p",
          token: "t",
        },
      }),
    ).toThrow("https");
  });
});

describe("fixing a production error", () => {
  test("uses the given error instead of CI checks and marks the commit", async () => {
    const { work, headSha } = setupRepo(false);
    let prompt = "";
    const outcome = await runFixCi({
      ...base(work, headSha, []),
      source: "production",
      failures: [
        {
          name: "ProdTruth: error",
          conclusion: "120×",
          excerpt: "message: Order <n> failed\nroute: /api/orders/:id",
        },
      ],
      agentRunner: (async (options: any) => {
        prompt = options.userPrompt + options.systemPrompt;
        writeFileSync(join(work, "a.ts"), "export const a = 9;\n");
        await options.tools
          .find((t: any) => t.name === "submit_fix")
          .execute("1", {
            rootCause: "Null order.",
            summary: "Guard it.",
            confident: true,
            commitTitle: "fix: guard missing order",
          });
        return {
          output: options.getOutput(),
          durationMs: 0,
          toolCallCount: 1,
          usage: {} as any,
        };
      }) as any,
    });
    expect(outcome.status).toBe("ready");
    expect(prompt).toContain("<production_error>");
    expect(prompt).toContain("happening in production");
    expect(git(["log", "-1", "--format=%B"], { cwd: work })).toContain(
      "Corvid-Fix: prod",
    );
  });
});
