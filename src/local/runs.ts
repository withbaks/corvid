import { AsyncLocalStorage } from "async_hooks";
import { randomUUID } from "crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import type { Usage } from "@mariozechner/pi-ai";

export type RunType = "review" | "fix-ci" | "fix-prod" | "resolve" | "ask";
export type RunStatus = "running" | "done" | "failed" | "discarded";

export type RunUsage = {
  input: number;
  output: number;
  totalTokens: number;
  cost: number;
};

export type Run = {
  id: string;
  type: RunType;
  owner: string;
  repo: string;
  number: number;
  title: string;
  headSha?: string;
  model: string;
  status: RunStatus;
  createdAt: string;
  finishedAt?: string;
  question?: string;
  /** For fix-prod: the production error group being fixed. */
  signal?: {
    id: string;
    source: string;
    kind: string;
    message: string;
    count: number;
  };
  logs: string[];
  usage: RunUsage;
  result?: unknown;
  error?: string;
  pushed?: { sha: string; at: string };
  published?: { kind: string; reviewId: number; at: string }[];
};

const MAX_LOG_LINES = 1500;

export function corvidHome(): string {
  return process.env.CORVID_HOME || join(homedir(), ".corvid");
}

const runsDir = () => join(corvidHome(), "runs");
export const runDir = (id: string) => join(runsDir(), id);

const runs = new Map<string, Run>();
const context = new AsyncLocalStorage<string>();
let loaded = false;

function load(): void {
  if (loaded) return;
  loaded = true;
  mkdirSync(runsDir(), { recursive: true });
  for (const entry of readdirSync(runsDir())) {
    try {
      const run = JSON.parse(
        readFileSync(join(runsDir(), entry, "run.json"), "utf8"),
      ) as Run;
      // A run that was in flight when the server stopped can't resume.
      if (run.status === "running") {
        run.status = "failed";
        run.error = "The dashboard stopped while this run was in progress.";
      }
      runs.set(run.id, run);
    } catch {
      // not a run directory
    }
  }
}

export function save(run: Run): void {
  mkdirSync(runDir(run.id), { recursive: true });
  writeFileSync(join(runDir(run.id), "run.json"), JSON.stringify(run, null, 2));
}

export function createRun(
  fields: Pick<Run, "type" | "owner" | "repo" | "number" | "title" | "model"> &
    Partial<Run>,
): Run {
  load();
  const run: Run = {
    id: `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
    status: "running",
    createdAt: new Date().toISOString(),
    logs: [],
    usage: { input: 0, output: 0, totalTokens: 0, cost: 0 },
    ...fields,
  };
  runs.set(run.id, run);
  save(run);
  return run;
}

export function getRun(id: string): Run | undefined {
  load();
  return runs.get(id);
}

export function listRuns(filter?: {
  owner?: string;
  repo?: string;
  number?: number;
}): Run[] {
  load();
  return [...runs.values()]
    .filter(
      (run) =>
        (!filter?.owner || run.owner === filter.owner) &&
        (!filter?.repo || run.repo === filter.repo) &&
        (!filter?.number || run.number === filter.number),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function addUsage(run: Run, usage: Usage | undefined): void {
  if (!usage) return;
  run.usage.input += usage.input + usage.cacheRead + usage.cacheWrite;
  run.usage.output += usage.output;
  run.usage.totalTokens += usage.totalTokens;
  run.usage.cost += usage.cost?.total ?? 0;
}

export function log(run: Run, line: string): void {
  const stamp = new Date().toISOString().slice(11, 19);
  run.logs.push(`${stamp} ${line}`);
  if (run.logs.length > MAX_LOG_LINES)
    run.logs.splice(0, run.logs.length - MAX_LOG_LINES);
}

/** Everything the run's code prints is captured into that run's log. */
export function withRun<T>(run: Run, task: () => Promise<T>): Promise<T> {
  return context.run(run.id, task);
}

let consolePatched = false;
export function captureConsole(): void {
  if (consolePatched) return;
  consolePatched = true;
  for (const level of ["log", "warn", "error"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const id = context.getStore();
      const run = id ? runs.get(id) : undefined;
      if (run) {
        const text = args
          .map((a) =>
            typeof a === "string"
              ? a
              : a instanceof Error
                ? a.message
                : JSON.stringify(a),
          )
          .join(" ");
        log(run, level === "log" ? text : `${level}: ${text}`);
      }
      original(...args);
    };
  }
}
