import { spawn, spawnSync } from "child_process";
import { randomBytes } from "crypto";
import { userInfo } from "os";
import { runVerifyCommand, type VerifyResult } from "./tools";

export type SandboxMode = "host" | "docker" | "auto";

export type Executor = {
  kind: "host" | "docker";
  /** What the PR author is told about where checks ran. */
  describe: string;
  run(command: string, cwd: string, timeoutMs?: number): Promise<VerifyResult>;
};

export type DockerLimits = {
  memory: string;
  cpus: string;
  pids: number;
  network: "bridge" | "none";
};

export const DEFAULT_LIMITS: DockerLimits = {
  memory: "2g",
  cpus: "2",
  pids: 512,
  // Installs need the network; set CORVID_SANDBOX_NETWORK=none for offline suites.
  network: "bridge",
};

const TEN_MINUTES = 10 * 60 * 1000;

export const hostExecutor: Executor = {
  kind: "host",
  describe: "on this machine",
  run: (command, cwd, timeoutMs = TEN_MINUTES) =>
    runVerifyCommand(command, cwd, timeoutMs),
};

/**
 * A throwaway container per command: only the checkout is mounted, no
 * credentials or environment are passed in, all capabilities are dropped, and
 * memory, CPU and process counts are capped. Files are written as the
 * calling user so the checkout never fills with root-owned files.
 */
export function dockerArgs(args: {
  image: string;
  cwd: string;
  command: string;
  name: string;
  limits?: DockerLimits;
  uid?: number;
  gid?: number;
}): string[] {
  const limits = args.limits ?? DEFAULT_LIMITS;
  const user =
    args.uid !== undefined && args.uid >= 0
      ? ["--user", `${args.uid}:${args.gid ?? args.uid}`]
      : [];
  return [
    "run",
    "--rm",
    "--name",
    args.name,
    "--network",
    limits.network,
    "--memory",
    limits.memory,
    "--cpus",
    limits.cpus,
    "--pids-limit",
    String(limits.pids),
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    ...user,
    "-e",
    "CI=true",
    "-e",
    "HOME=/tmp",
    "-v",
    `${args.cwd}:/work`,
    "-w",
    "/work",
    args.image,
    "sh",
    "-c",
    args.command,
  ];
}

export function dockerExecutor(
  image: string,
  limits: DockerLimits = DEFAULT_LIMITS,
): Executor {
  const { uid, gid } = userInfo();
  return {
    kind: "docker",
    describe: `in a Docker sandbox (${image}, ${limits.memory} memory, network ${limits.network})`,
    run(command, cwd, timeoutMs = TEN_MINUTES) {
      const name = `corvid-check-${randomBytes(6).toString("hex")}`;
      return new Promise((done) => {
        const child = spawn(
          "docker",
          dockerArgs({ image, cwd, command, name, limits, uid, gid }),
          {
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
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
          // Killing the docker CLI leaves the container running; stop it by name.
          spawnSync("docker", ["kill", name], { stdio: "ignore" });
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
    },
  };
}

let dockerChecked: boolean | undefined;
export function dockerAvailable(): boolean {
  dockerChecked ??=
    spawnSync("docker", ["info"], { stdio: "ignore", timeout: 10_000 })
      .status === 0;
  return dockerChecked;
}

function limitsFromEnv(env: NodeJS.ProcessEnv): DockerLimits {
  return {
    memory: env.CORVID_SANDBOX_MEMORY || DEFAULT_LIMITS.memory,
    cpus: env.CORVID_SANDBOX_CPUS || DEFAULT_LIMITS.cpus,
    pids: Number(env.CORVID_SANDBOX_PIDS) || DEFAULT_LIMITS.pids,
    network: env.CORVID_SANDBOX_NETWORK === "none" ? "none" : "bridge",
  };
}

/**
 * "auto" uses Docker when it is running and falls back to the host. "docker"
 * fails loudly instead of silently running PR code unsandboxed.
 */
export function createExecutor(
  mode: SandboxMode,
  image: string,
  env: NodeJS.ProcessEnv = process.env,
): Executor {
  if (mode === "host") return hostExecutor;
  if (dockerAvailable())
    return dockerExecutor(
      env.CORVID_SANDBOX_IMAGE || image,
      limitsFromEnv(env),
    );
  if (mode === "docker")
    throw new Error(
      "corvid: sandbox is set to docker, but Docker is not running. Start Docker, or set the sandbox to host or auto.",
    );
  return hostExecutor;
}
