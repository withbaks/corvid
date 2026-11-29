import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  acceptable,
  compareChecks,
  excludeScratch,
  runChecks,
  withoutArtifacts,
  type CheckRun,
} from "./checks";
import { discoverChecks } from "./discover";
import { gateStaged, parseNameStatus, runGates } from "./gates";
import { git } from "./git";
import {
  dockerArgs,
  dockerAvailable,
  dockerExecutor,
  hostExecutor,
} from "./sandbox";
import { runFixCi, runResolveConflicts, type FixOptions } from "./index";

const tmp = (prefix = "corvid-checks-") => mkdtempSync(join(tmpdir(), prefix));
const write = (dir: string, files: Record<string, string>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
};
const sh = (cwd: string, ...args: string[]) => git(args, { cwd });

describe("discovering checks", () => {
  test("JavaScript: package manager from the lockfile, usable scripts only", () => {
    const dir = tmp();
    write(dir, {
      "package.json": JSON.stringify({
        scripts: {
          test: "vitest run",
          typecheck: "tsc --noEmit",
          lint: "eslint . --fix",
        },
      }),
      "pnpm-lock.yaml": "",
    });
    const plan = discoverChecks(dir);
    expect(plan.steps).toEqual([
      { name: "install", command: "pnpm install --frozen-lockfile" },
      { name: "typecheck", command: "pnpm run typecheck" },
      { name: "test", command: "pnpm run test" },
    ]);
    expect(plan.source).toBe("package.json (pnpm)");
  });

  test("skips npm's placeholder test script and uses bun's image for bun projects", () => {
    const npm = tmp();
    write(npm, {
      "package.json": JSON.stringify({
        scripts: { test: 'echo "Error: no test specified" && exit 1' },
      }),
    });
    expect(discoverChecks(npm).steps).toEqual([
      { name: "install", command: "npm install" },
    ]);
    const bun = tmp();
    write(bun, {
      "package.json": JSON.stringify({ scripts: { test: "bun test" } }),
      "bun.lock": "",
    });
    expect(discoverChecks(bun).image).toBe("oven/bun:1");
  });

  test("Python uses a private virtualenv that git never sees", () => {
    const dir = tmp();
    write(dir, {
      "pyproject.toml": "[tool.pytest.ini_options]\n[tool.ruff]\n",
    });
    const plan = discoverChecks(dir);
    expect(plan.steps.map((s) => s.name)).toEqual(["install", "lint", "test"]);
    expect(plan.steps[0]!.command).toContain("python3 -m venv .corvid-venv");
    expect(plan.scratch).toEqual([".corvid-venv/"]);
  });

  test("Go, Rust, Makefile, nothing, and an explicit command", () => {
    const go = tmp();
    write(go, { "go.mod": "module x" });
    expect(discoverChecks(go).steps.map((s) => s.command)).toContain(
      "go test ./...",
    );
    const rust = tmp();
    write(rust, { "Cargo.toml": "[package]" });
    expect(discoverChecks(rust).steps.map((s) => s.command)).toContain(
      "cargo test",
    );
    const make = tmp();
    write(make, { Makefile: "build:\n\tx\ntest:\n\ty\n" });
    expect(discoverChecks(make).steps).toEqual([
      { name: "test", command: "make test" },
    ]);
    expect(discoverChecks(tmp()).steps).toEqual([]);
    expect(discoverChecks(go, "just check").steps).toEqual([
      { name: "verify", command: "just check" },
    ]);
  });
});

const run = (failedAt?: CheckRun["failedAt"]): CheckRun => ({
  passed: !failedAt,
  results: [],
  failedAt,
});

describe("comparing before and after", () => {
  test("verdicts", () => {
    expect(compareChecks(run("test"), run())).toBe("passed");
    expect(compareChecks(run(), run("test"))).toBe("regressed");
    expect(compareChecks(run("test"), run("typecheck"))).toBe("regressed");
    expect(compareChecks(run("test"), run("test"))).toBe("preexisting_failure");
    expect(compareChecks(run("typecheck"), run("test"))).toBe("still_failing");
    expect(compareChecks(undefined, undefined)).toBe("unchecked");
  });

  test("CI fixes must pass; merges and production fixes must not make things worse", () => {
    expect(acceptable("fix-ci", "preexisting_failure")).toBe(false);
    expect(acceptable("resolve", "preexisting_failure")).toBe(true);
    expect(acceptable("fix-prod", "still_failing")).toBe(true);
    expect(acceptable("resolve", "regressed")).toBe(false);
  });

  test("runs steps in order and stops at the first failure", async () => {
    const dir = tmp();
    const result = await runChecks(
      [
        { name: "install", command: "echo installing" },
        { name: "test", command: "echo boom >&2; exit 2" },
        { name: "verify", command: "touch never-ran" },
      ],
      hostExecutor,
      dir,
    );
    expect(result.failedAt).toBe("test");
    expect(result.results.map((r) => r.exitCode)).toEqual([0, 2]);
    expect(result.results[1]!.tail).toContain("boom");
    expect(existsSync(join(dir, "never-ran"))).toBe(false);
  });

  test("check runs never see corvid's secrets", async () => {
    process.env.FAKE_API_KEY = "should-not-leak";
    const result = await hostExecutor.run(
      'echo "key=$FAKE_API_KEY ci=$CI"',
      tmp(),
    );
    delete process.env.FAKE_API_KEY;
    expect(result.output.trim()).toBe("key= ci=true");
  });
});

describe("cleaning up after checks", () => {
  test("removes new files and restores rewritten ones, keeping the agent's edits", async () => {
    const dir = tmp();
    sh(dir, "init", "-q");
    write(dir, { "src.ts": "original\n", "lock.json": "v1\n" });
    sh(dir, "add", "-A");
    sh(
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@e",
      "commit",
      "-qm",
      "init",
    );
    write(dir, { "src.ts": "agent edit\n", "new-by-agent.ts": "keep me\n" });
    await withoutArtifacts(dir, async () => {
      write(dir, {
        "lock.json": "v2\n",
        "coverage/out.txt": "x",
        "src.ts": "check rewrote it\n",
      });
    });
    expect(readFileSync(join(dir, "src.ts"), "utf8")).toBe("agent edit\n");
    expect(readFileSync(join(dir, "lock.json"), "utf8")).toBe("v1\n");
    expect(existsSync(join(dir, "coverage"))).toBe(false);
    expect(existsSync(join(dir, "new-by-agent.ts"))).toBe(true);
  });

  test("scratch paths are excluded from git without editing .gitignore", () => {
    const dir = tmp();
    sh(dir, "init", "-q");
    excludeScratch(dir, [".corvid-venv/"]);
    excludeScratch(dir, [".corvid-venv/"]);
    write(dir, { ".corvid-venv/bin/python": "x" });
    expect(sh(dir, "status", "--porcelain")).toBe("");
    expect(
      readFileSync(join(dir, ".git/info/exclude"), "utf8").match(
        /corvid-venv/g,
      ),
    ).toHaveLength(1);
  });
});

describe("safety gates", () => {
  test("blocks protected paths, deleted tests, large diffs and secrets in added lines only", () => {
    const blockers = runGates({
      diff: [
        "+const key = 'AKIAABCDEFGHIJKLMNOP';",
        "-const old = 'ghp_" + "a".repeat(36) + "';",
      ].join("\n"),
      changes: [
        { status: "M", path: ".github/workflows/ci.yml" },
        { status: "D", path: "src/orders.test.ts" },
        { status: "D", path: "src/old.ts" },
        { status: "M", path: ".corvid/review.md" },
      ],
      maxDiffBytes: 10,
    });
    expect(blockers).toContain(
      "it touches the protected path .github/workflows/ci.yml",
    );
    expect(blockers).toContain(
      "it touches the protected path .corvid/review.md",
    );
    expect(blockers).toContain("it deletes the test file src/orders.test.ts");
    expect(blockers).toContain("it adds what looks like an AWS access key");
    expect(blockers.some((b) => b.includes("GitHub token"))).toBe(false);
    expect(blockers.some((b) => b.includes("byte limit"))).toBe(true);
    expect(blockers.some((b) => b.includes("old.ts"))).toBe(false);
  });

  test("treats renaming a test away as deleting it", () => {
    expect(parseNameStatus("R100\ttests/a_test.py\tlib/a.py\nM\tx.ts")).toEqual(
      [
        { status: "D", path: "tests/a_test.py" },
        { status: "A", path: "lib/a.py" },
        { status: "M", path: "x.ts" },
      ],
    );
  });

  test("gates staged changes, optionally scoped to some paths", () => {
    const dir = tmp();
    sh(dir, "init", "-q");
    write(dir, { "a.test.ts": "t", "b.ts": "b" });
    sh(dir, "add", "-A");
    sh(
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@e",
      "commit",
      "-qm",
      "init",
    );
    sh(dir, "rm", "-q", "a.test.ts");
    write(dir, { "b.ts": "b2" });
    sh(dir, "add", "-A");
    expect(gateStaged(dir, "HEAD")).toEqual([
      "it deletes the test file a.test.ts",
    ]);
    expect(gateStaged(dir, "HEAD", { paths: ["b.ts"] })).toEqual([]);
    expect(gateStaged(dir, "HEAD", { paths: [] })).toEqual([]);
  });
});

describe("Docker sandbox", () => {
  test("mounts only the checkout, drops privileges and passes no environment", () => {
    const args = dockerArgs({
      image: "node:22",
      cwd: "/w/repo",
      command: "npm test",
      name: "c1",
      uid: 501,
      gid: 20,
    });
    const joined = args.join(" ");
    expect(joined).toContain("--cap-drop ALL");
    expect(joined).toContain("--security-opt no-new-privileges");
    expect(joined).toContain("--memory 2g");
    expect(joined).toContain("--pids-limit 512");
    expect(joined).toContain("--user 501:20");
    expect(joined).toContain("-v /w/repo:/work");
    expect(args.slice(-4)).toEqual(["node:22", "sh", "-c", "npm test"]);
    expect(args.filter((a) => a === "-e")).toHaveLength(2);
    expect(joined).not.toMatch(/API_KEY|TOKEN/);
  });
});

// ── end to end, against real git repositories ──────────────────────────────

function repoWith(
  files: Record<string, string>,
  feature: Record<string, string>,
  main: Record<string, string> = {},
) {
  const root = tmp("corvid-gate-");
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  git(["init", "--bare", "-q", "-b", "main", origin]);
  git(["clone", "-q", origin, work]);
  sh(work, "config", "user.name", "t");
  sh(work, "config", "user.email", "t@e");
  write(work, files);
  sh(work, "add", "-A");
  sh(work, "commit", "-qm", "init");
  sh(work, "push", "-q", "origin", "main");
  sh(work, "checkout", "-qb", "feature");
  write(work, feature);
  sh(work, "add", "-A");
  sh(work, "commit", "-qm", "feature");
  sh(work, "push", "-q", "origin", "feature");
  const headSha = sh(work, "rev-parse", "HEAD");
  if (Object.keys(main).length) {
    sh(work, "checkout", "-q", "main");
    for (const [path, content] of Object.entries(main)) {
      if (content === "<delete>") sh(work, "rm", "-q", path);
      else write(work, { [path]: content });
    }
    sh(work, "add", "-A");
    sh(work, "commit", "-qm", "main");
    sh(work, "push", "-q", "origin", "main");
  }
  sh(work, "checkout", "-q", "--detach", headSha);
  return { origin, work, headSha };
}

const failing = [
  {
    id: 1,
    name: "test",
    conclusion: "failure",
    app: { slug: "x" },
    output: { summary: "boom" },
  },
];
function options(
  work: string,
  headSha: string,
  reports: string[],
  over: Partial<FixOptions> = {},
): FixOptions {
  return {
    octokit: {
      rest: {
        pulls: {
          get: async () => ({
            data: {
              state: "open",
              title: "t",
              head: {
                ref: "feature",
                sha: headSha,
                repo: { full_name: "o/r" },
              },
              base: { ref: "main", repo: { full_name: "o/r" } },
            },
          }),
        },
        checks: { listForRef: async () => ({ data: failing }) },
      },
      paginate: async () => failing,
    } as any,
    owner: "o",
    repo: "r",
    prNumber: 1,
    model: "m",
    githubToken: "t",
    usingWorkflowToken: false,
    cwd: work,
    report: async (b) => void reports.push(b),
    ...over,
  };
}
const agent = (edit: () => void, submission: unknown) =>
  (async (o: any) => {
    edit();
    await o.tools
      .find((t: any) => t.name === o.outputToolName)
      .execute("1", submission);
    return {
      output: o.getOutput(),
      durationMs: 0,
      toolCallCount: 1,
      usage: {} as any,
    };
  }) as any;
const FIX = {
  rootCause: "r",
  summary: "s",
  confident: true,
  commitTitle: "fix: x",
};

describe("fixes are judged against the baseline and the gates", () => {
  test("a fix that breaks passing checks is not pushed", async () => {
    const { origin, work, headSha } = repoWith(
      { "ok.txt": "ok\n" },
      { "f.txt": "1\n" },
    );
    const reports: string[] = [];
    const outcome = await runFixCi({
      ...options(work, headSha, reports, {
        verifyCommand: "grep -q ok ok.txt",
      }),
      agentRunner: agent(() => write(work, { "ok.txt": "bad\n" }), FIX),
    });
    expect(outcome.status).toBe("needs_human");
    expect(reports[0]).toContain("made the checks worse");
    expect(git(["rev-parse", "refs/heads/feature"], { cwd: origin })).toBe(
      headSha,
    );
    expect(sh(work, "rev-parse", "HEAD")).toBe(headSha);
  });

  test("a production fix may ship on a repo that was already red, if it isn't worse", async () => {
    const { origin, work, headSha } = repoWith(
      { "a.txt": "a\n" },
      { "f.txt": "1\n" },
    );
    const reports: string[] = [];
    const outcome = await runFixCi({
      ...options(work, headSha, reports, { verifyCommand: "exit 1" }),
      source: "production",
      failures: [
        { name: "ProdTruth: error", conclusion: "3×", excerpt: "boom" },
      ],
      agentRunner: agent(() => write(work, { "a.txt": "fixed\n" }), FIX),
    });
    expect(outcome.status).toBe("pushed");
    expect(reports[0]).toContain("already failing before the change");
    expect(git(["rev-parse", "refs/heads/feature"], { cwd: origin })).not.toBe(
      headSha,
    );
  });

  test("a fix that deletes a test or adds a secret is blocked", async () => {
    const { work, headSha } = repoWith(
      { "x.test.ts": "t\n" },
      { "f.txt": "1\n" },
    );
    const reports: string[] = [];
    const outcome = await runFixCi({
      ...options(work, headSha, reports),
      agentRunner: agent(() => {
        sh(work, "rm", "-q", "x.test.ts");
        write(work, {
          "cfg.ts": "export const k = 'sk-" + "x".repeat(30) + "';\n",
        });
      }, FIX),
    });
    expect(outcome.status).toBe("needs_human");
    expect(reports[0]).toContain("it deletes the test file x.test.ts");
    expect(reports[0]).toContain("API secret key");
    expect(sh(work, "status", "--porcelain")).toBe("");
  });

  test("check artifacts from the agent's own runs never land in the commit", async () => {
    const { origin, work, headSha } = repoWith(
      { "a.txt": "a\n" },
      { "f.txt": "1\n" },
    );
    const reports: string[] = [];
    await runFixCi({
      ...options(work, headSha, reports, {
        verifyCommand:
          "mkdir -p coverage && echo x > coverage/out && grep -q fixed a.txt",
      }),
      agentRunner: (async (o: any) => {
        write(work, { "a.txt": "fixed\n" });
        await o.tools
          .find((t: any) => t.name === "run_checks")
          .execute("1", {});
        await o.tools
          .find((t: any) => t.name === "submit_fix")
          .execute("2", FIX);
        return {
          output: o.getOutput(),
          durationMs: 0,
          toolCallCount: 2,
          usage: {} as any,
        };
      }) as any,
    });
    const files = git(
      ["show", "--name-only", "--format=", "refs/heads/feature"],
      { cwd: origin },
    );
    expect(files).toBe("a.txt");
  });

  test("a merge isn't blamed for what the base branch changed", async () => {
    // The base branch edits a workflow and deletes a test; the conflict is elsewhere.
    const { origin, work, headSha } = repoWith(
      {
        "app.ts": "v1\n",
        ".github/workflows/ci.yml": "on: push\n",
        "old.test.ts": "t\n",
      },
      { "app.ts": "feature\n" },
      {
        "app.ts": "main\n",
        ".github/workflows/ci.yml": "on: [push, pull_request]\n",
        "old.test.ts": "<delete>",
      },
    );
    const reports: string[] = [];
    const outcome = await runResolveConflicts({
      ...options(work, headSha, reports),
      agentRunner: agent(() => write(work, { "app.ts": "feature+main\n" }), {
        summary: "Combined both.",
        files: [{ path: "app.ts", resolution: "both" }],
        confident: true,
      }),
    });
    expect(outcome.status).toBe("pushed");
    expect(git(["show", "refs/heads/feature:app.ts"], { cwd: origin })).toBe(
      "feature+main",
    );
  });

  test("a resolution that sneaks a secret into another file is blocked", async () => {
    const { origin, work, headSha } = repoWith(
      { "app.ts": "v1\n", "cfg.ts": "x\n" },
      { "app.ts": "f\n" },
      { "app.ts": "m\n" },
    );
    const reports: string[] = [];
    const outcome = await runResolveConflicts({
      ...options(work, headSha, reports),
      agentRunner: agent(
        () =>
          write(work, {
            "app.ts": "fm\n",
            "cfg.ts": "-----BEGIN RSA PRIVATE KEY-----\n",
          }),
        {
          summary: "s",
          files: [],
          confident: true,
        },
      ),
    });
    expect(outcome.status).toBe("needs_human");
    expect(reports[0]).toContain("private key");
    expect(git(["rev-parse", "refs/heads/feature"], { cwd: origin })).toBe(
      headSha,
    );
  });
});

describe.skipIf(!dockerAvailable())(
  "Docker sandbox (needs Docker running)",
  () => {
    test("runs a command in a container and reports its exit code", async () => {
      const dir = tmp();
      write(dir, { "hello.txt": "hi\n" });
      const executor = dockerExecutor("alpine:3");
      const ok = await executor.run(
        "cat hello.txt && whoami 2>/dev/null; touch made-here",
        dir,
        120_000,
      );
      expect(ok.exitCode).toBe(0);
      expect(ok.output).toContain("hi");
      expect(existsSync(join(dir, "made-here"))).toBe(true);
      expect((await executor.run("exit 3", dir, 60_000)).exitCode).toBe(3);
    }, 180_000);
  },
);
