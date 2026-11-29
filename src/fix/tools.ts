import { spawn } from "child_process";
import { existsSync, realpathSync } from "fs";
import { dirname, isAbsolute, relative, resolve, sep } from "path";
import type { AgentTool } from "@mariozechner/pi-agent-core";
import { Type, type Static } from "@mariozechner/pi-ai";
import {
  createEditTool,
  createReadOnlyTools,
  createWriteTool,
} from "@mariozechner/pi-coding-agent";
import { confineTools } from "../runtime/tools/confine";
import { runChecks, withoutArtifacts } from "./checks";
import type { CheckStep } from "./discover";
import type { Executor } from "./sandbox";

function isWithin(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
  );
}

/** Resolves through the nearest existing ancestor, so new files are checked too. */
function realTarget(path: string): string {
  let current = path;
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(current.slice(parent.length + 1));
    current = parent;
  }
  return resolve(realpathSync(current), ...tail);
}

export function checkWritablePath(raw: string, cwd: string): string {
  const root = realpathSync(cwd);
  const target = realTarget(resolve(cwd, raw.replace(/^@/, "")));
  if (!isWithin(root, target))
    throw new Error(`${raw} is outside the repository checkout.`);
  const rel = relative(root, target).split(sep).join("/");
  if (
    rel === ".git" ||
    rel.startsWith(".git/") ||
    rel.split("/").includes(".git")
  )
    throw new Error(`${raw} is inside .git, which corvid never edits.`);
  if (rel.startsWith(".github/workflows/"))
    throw new Error(
      `${raw} is a workflow file. corvid does not change CI configuration; describe the needed change in the summary instead.`,
    );
  return rel;
}

function confineWrites(tool: AgentTool<any>, cwd: string): AgentTool<any> {
  return {
    ...tool,
    execute: async (...args: Parameters<typeof tool.execute>) => {
      const params = args[1] as { path?: string };
      checkWritablePath(params.path ?? "", cwd);
      return tool.execute(...args);
    },
  };
}

const SECRET_NAME =
  /(?:token|api[_-]?key|secret|password|credentials?)$|^ACTIONS_|^GITHUB_TOKEN$|^INPUT_|^GIT_CONFIG_/i;

/** The verify command runs PR code, so it never sees corvid's keys or tokens. */
export function sanitizedEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !SECRET_NAME.test(name)),
  );
}

export type VerifyResult = {
  exitCode: number;
  output: string;
  timedOut: boolean;
};

export function runVerifyCommand(
  command: string,
  cwd: string,
  timeoutMs = 10 * 60 * 1000,
): Promise<VerifyResult> {
  return new Promise((done) => {
    const child = spawn("bash", ["-c", command], {
      cwd,
      env: { ...sanitizedEnv(), CI: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const append = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.length > 400_000) output = output.slice(-200_000);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ exitCode: code ?? 1, output, timedOut });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ exitCode: 1, output: String(error), timedOut });
    });
  });
}

const MAX_VERIFY_RUNS = 4;

/** Lets the agent run the repository's checks on its work, at most a few times. */
export function createVerifyTool(
  steps: CheckStep[],
  cwd: string,
  executor: Executor,
): AgentTool<any> {
  let runs = 0;
  const list = steps.map((s) => `${s.name}: \`${s.command}\``).join("; ");
  return {
    name: "run_checks",
    label: "Run checks",
    description: `Runs the repository's checks on the current working tree (${list}) ${executor.describe}, stopping at the first failure, and returns each step's exit code and the end of its output. At most ${MAX_VERIFY_RUNS} runs.`,
    parameters: Type.Object({}),
    executionMode: "sequential",
    execute: async () => {
      if (++runs > MAX_VERIFY_RUNS)
        return {
          content: [
            { type: "text", text: "Check budget used up. Submit now." },
          ],
          details: {},
        };
      const run = await withoutArtifacts(cwd, () =>
        runChecks(steps, executor, cwd),
      );
      const text = run.results
        .map(
          (r) =>
            `## ${r.name} (\`${r.command}\`): exit ${r.exitCode}${r.timedOut ? " (timed out)" : ""}${r.exitCode ? `\n${r.tail.slice(-6000)}` : ""}`,
        )
        .join("\n\n");
      return {
        content: [
          {
            type: "text",
            text: `${run.passed ? "All checks passed." : `Failed at ${run.failedAt}.`}\n\n${text}`,
          },
        ],
        details: { passed: run.passed },
      };
    },
  };
}

export const SubmitFixParameters = Type.Object({
  rootCause: Type.String({
    description: "One or two sentences: what made the check fail.",
  }),
  summary: Type.String({
    description:
      "What you changed and why, for the PR author. Say plainly if you changed nothing.",
  }),
  confident: Type.Boolean({
    description:
      "True only when the change addresses the root cause shown in the logs. False when you could not identify or fix it.",
  }),
  commitTitle: Type.String({
    description: "Conventional, imperative commit title under 72 characters.",
  }),
});
export type SubmitFix = Static<typeof SubmitFixParameters>;

export const SubmitResolutionParameters = Type.Object({
  summary: Type.String({
    description: "How the conflicts were resolved, for the PR author.",
  }),
  files: Type.Array(
    Type.Object({
      path: Type.String(),
      resolution: Type.String({
        description: "What was kept from each side and why.",
      }),
    }),
  ),
  deletePaths: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "Conflicted paths that should be deleted because one side removed them and that is the right outcome.",
    }),
  ),
  confident: Type.Boolean({
    description:
      "False when a conflict needs a human decision (incompatible intent on both sides).",
  }),
});
export type SubmitResolution = Static<typeof SubmitResolutionParameters>;

export function createSubmitTool<T>(
  name: string,
  parameters: any,
  onSubmit: (args: T) => void,
): AgentTool<any> {
  return {
    name,
    label: name,
    description: `Submit the final result. Call exactly once when your edits are done.`,
    parameters,
    executionMode: "sequential",
    execute: async (_id, params) => {
      onSubmit(params as T);
      return {
        content: [{ type: "text", text: "Submitted." }],
        details: {},
        terminate: true,
      };
    },
  };
}

export function createFixTools(args: {
  cwd: string;
  steps?: CheckStep[];
  executor?: Executor;
}): AgentTool<any>[] {
  const { cwd, steps = [], executor } = args;
  return [
    ...confineTools(createReadOnlyTools(cwd), cwd, [cwd]),
    confineWrites(createEditTool(cwd), cwd),
    confineWrites(createWriteTool(cwd), cwd),
    ...(steps.length && executor
      ? [createVerifyTool(steps, cwd, executor)]
      : []),
  ];
}
