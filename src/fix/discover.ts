import { existsSync, readFileSync } from "fs";
import { join } from "path";

/** Checks run in this order; an earlier failure stops the later ones. */
export const STEP_ORDER = [
  "install",
  "typecheck",
  "lint",
  "test",
  "verify",
] as const;
export type StepName = (typeof STEP_ORDER)[number];

export type CheckStep = { name: StepName; command: string };

export type CheckPlan = {
  steps: CheckStep[];
  /** Where the commands came from, shown to the PR author. */
  source: string;
  /** Docker image that can run these commands. */
  image: string;
  /** Paths the checks create that must never be committed (git-excluded). */
  scratch: string[];
};

type PackageJson = {
  scripts?: Record<string, string>;
  packageManager?: string;
};

const read = (root: string, file: string) => {
  try {
    return readFileSync(join(root, file), "utf8");
  } catch {
    return "";
  }
};
const has = (root: string, file: string) => existsSync(join(root, file));

function packageManager(
  root: string,
  pkg: PackageJson,
): "bun" | "pnpm" | "yarn" | "npm" {
  if (has(root, "bun.lock") || has(root, "bun.lockb")) return "bun";
  if (has(root, "pnpm-lock.yaml")) return "pnpm";
  if (has(root, "yarn.lock")) return "yarn";
  if (has(root, "package-lock.json")) return "npm";
  const declared = pkg.packageManager?.split("@")[0];
  return declared === "bun" || declared === "pnpm" || declared === "yarn"
    ? declared
    : "npm";
}

const INSTALL = {
  bun: "bun install --frozen-lockfile",
  pnpm: "pnpm install --frozen-lockfile",
  yarn: "yarn install --frozen-lockfile",
  npm: "npm ci",
} as const;

/** A script that rewrites files or never exits would corrupt or hang a check run. */
function usableScript(script: string | undefined): boolean {
  if (!script) return false;
  if (/no test specified/.test(script)) return false;
  if (/(?:^|\s)--fix\b|--write\b|\bwatch\b/.test(script)) return false;
  return true;
}

function discoverJavaScript(root: string): CheckPlan | null {
  if (!has(root, "package.json")) return null;
  let pkg: PackageJson;
  try {
    pkg = JSON.parse(read(root, "package.json"));
  } catch {
    return null;
  }
  const pm = packageManager(root, pkg);
  const scripts = pkg.scripts ?? {};
  const run = (name: string) => `${pm} run ${name}`;
  const pick = (...names: string[]) =>
    names.find((name) => usableScript(scripts[name]));
  const typecheck = pick("typecheck", "type-check", "check-types", "tsc");
  const lint = pick("lint");
  const test = pick("test", "test:unit");
  const steps: CheckStep[] = [
    {
      name: "install",
      command:
        pm === "npm" && !has(root, "package-lock.json")
          ? "npm install"
          : INSTALL[pm],
    },
  ];
  if (typecheck) steps.push({ name: "typecheck", command: run(typecheck) });
  if (lint) steps.push({ name: "lint", command: run(lint) });
  if (test) steps.push({ name: "test", command: run(test) });
  return {
    steps,
    source: `package.json (${pm})`,
    image: pm === "bun" ? "oven/bun:1" : "node:22",
    scratch: [],
  };
}

const VENV = ".corvid-venv";

function discoverPython(root: string): CheckPlan | null {
  const pyproject = read(root, "pyproject.toml");
  const requirements = has(root, "requirements.txt");
  if (!pyproject && !requirements && !has(root, "setup.py")) return null;
  const devRequirements = [
    "requirements-dev.txt",
    "requirements_dev.txt",
    "dev-requirements.txt",
  ].find((f) => has(root, f));
  // A private virtualenv keeps installs out of the machine's own Python.
  const activate = `. ${VENV}/bin/activate &&`;
  const installs = [
    requirements ? "pip install -q -r requirements.txt" : "",
    devRequirements ? `pip install -q -r ${devRequirements}` : "",
    pyproject || has(root, "setup.py") ? "pip install -q -e ." : "",
  ].filter(Boolean);
  const mentions = (tool: string) =>
    pyproject.includes(tool) ||
    read(root, devRequirements ?? "").includes(tool);
  const steps: CheckStep[] = [
    {
      name: "install",
      command: `python3 -m venv ${VENV} && ${activate} ${installs.join(" && ")}`,
    },
  ];
  if (mentions("mypy"))
    steps.push({ name: "typecheck", command: `${activate} mypy .` });
  if (mentions("ruff"))
    steps.push({ name: "lint", command: `${activate} ruff check .` });
  const hasTests =
    mentions("pytest") ||
    has(root, "pytest.ini") ||
    has(root, "conftest.py") ||
    has(root, "tests");
  if (hasTests)
    steps.push({
      name: "test",
      command: `${activate} pip install -q pytest && python -m pytest -q`,
    });
  return {
    steps,
    source: pyproject ? "pyproject.toml" : "requirements.txt",
    image: "python:3.12",
    scratch: [`${VENV}/`],
  };
}

function discoverGo(root: string): CheckPlan | null {
  if (!has(root, "go.mod")) return null;
  return {
    steps: [
      { name: "install", command: "go mod download" },
      { name: "typecheck", command: "go vet ./..." },
      { name: "test", command: "go test ./..." },
    ],
    source: "go.mod",
    image: "golang:1.23",
    scratch: [],
  };
}

function discoverRust(root: string): CheckPlan | null {
  if (!has(root, "Cargo.toml")) return null;
  return {
    steps: [
      { name: "typecheck", command: "cargo check --all-targets" },
      { name: "test", command: "cargo test" },
    ],
    source: "Cargo.toml",
    image: "rust:1",
    scratch: [],
  };
}

function discoverMake(root: string): CheckPlan | null {
  const makefile = read(root, "Makefile");
  if (!makefile) return null;
  const target = (name: string) => new RegExp(`^${name}:`, "m").test(makefile);
  const steps: CheckStep[] = [];
  if (target("lint")) steps.push({ name: "lint", command: "make lint" });
  if (target("check")) steps.push({ name: "typecheck", command: "make check" });
  if (target("test")) steps.push({ name: "test", command: "make test" });
  return steps.length
    ? {
        steps,
        source: "Makefile",
        image: "buildpack-deps:bookworm",
        scratch: [],
      }
    : null;
}

/**
 * Works out how to check a repository from its own files, so fixes are
 * verified even when nobody configured a command. An explicit command wins.
 */
export function discoverChecks(
  root: string,
  verifyCommand?: string,
): CheckPlan {
  const found =
    discoverJavaScript(root) ??
    discoverPython(root) ??
    discoverGo(root) ??
    discoverRust(root) ??
    discoverMake(root);
  if (verifyCommand?.trim())
    return {
      steps: [{ name: "verify", command: verifyCommand.trim() }],
      source: "verify_command",
      image: found?.image ?? "node:22",
      scratch: found?.scratch ?? [],
    };
  return found ?? { steps: [], source: "none", image: "node:22", scratch: [] };
}
