import { git } from "./git";

export type ChangedFile = { status: string; path: string };

export const DEFAULT_MAX_DIFF_BYTES = 200_000;

/** Paths a fix may never touch: CI, git internals, and corvid's own configuration. */
const PROTECTED = [".git/", ".github/workflows/", ".corvid/"];

const SECRETS: { pattern: RegExp; label: string }[] = [
  { pattern: /AKIA[0-9A-Z]{16}/, label: "an AWS access key" },
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: "a private key" },
  { pattern: /\bghp_[A-Za-z0-9]{30,}/, label: "a GitHub token" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{30,}/, label: "a GitHub token" },
  { pattern: /\bgh[osu]_[A-Za-z0-9]{30,}/, label: "a GitHub token" },
  {
    pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}/,
    label: "an API secret key",
  },
  { pattern: /\bxox[abpr]-[A-Za-z0-9-]{20,}/, label: "a Slack token" },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/, label: "a Google API key" },
  { pattern: /\bphx_[A-Za-z0-9]{30,}/, label: "a PostHog personal API key" },
];

const TEST_FILE =
  /(^|\/)(tests?|spec|specs|__tests__)\/|\.(test|spec)\.[a-z0-9]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$/i;

/**
 * A deterministic floor under every AI-written change, whatever the model
 * says. It stops prompt injection (in issues, logs or code) from steering a fix
 * into CI configuration, deleting tests, or committing credentials.
 */
export function runGates(input: {
  diff: string;
  changes: ChangedFile[];
  maxDiffBytes?: number;
}): string[] {
  const blockers: string[] = [];
  const max = input.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const bytes = Buffer.byteLength(input.diff);
  if (bytes > max)
    blockers.push(
      `the change is ${bytes.toLocaleString()} bytes, over the ${max.toLocaleString()}-byte limit`,
    );
  for (const file of input.changes) {
    const path = file.path.replace(/\\/g, "/");
    if (
      PROTECTED.some(
        (prefix) => path.startsWith(prefix) || path === prefix.slice(0, -1),
      )
    )
      blockers.push(`it touches the protected path ${path}`);
    if (file.status.startsWith("D") && TEST_FILE.test(path))
      blockers.push(`it deletes the test file ${path}`);
  }
  const added = input.diff
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"));
  for (const { pattern, label } of SECRETS)
    if (added.some((line) => pattern.test(line)))
      blockers.push(`it adds what looks like ${label}`);
  return [...new Set(blockers)];
}

export function parseNameStatus(output: string): ChangedFile[] {
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [status = "M", ...paths] = line.split("\t");
      // Renames list old and new paths; the old one counts as deleted too.
      return status.startsWith("R")
        ? [
            { status: "D", path: paths[0] ?? "" },
            { status: "A", path: paths[1] ?? "" },
          ]
        : [{ status, path: paths[paths.length - 1] ?? "" }];
    })
    .flat()
    .filter((file) => file.path);
}

/** Gates the staged change against `ref`, optionally limited to some paths. */
export function gateStaged(
  cwd: string,
  ref: string,
  options: { paths?: string[]; maxDiffBytes?: number } = {},
): string[] {
  const scope = options.paths ? ["--", ...options.paths] : [];
  if (options.paths && !options.paths.length) return [];
  const changes = parseNameStatus(
    git(["diff", "--cached", "--name-status", "-M", ref, ...scope], { cwd }),
  );
  const diff = git(["diff", "--cached", "--no-color", ref, ...scope], { cwd });
  return runGates({ diff, changes, maxDiffBytes: options.maxDiffBytes });
}
