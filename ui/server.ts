#!/usr/bin/env bun
/**
 * corvid dashboard: a local web UI over the GitHub API.
 *
 *   bun run ui            # http://127.0.0.1:4321
 *
 * Auth comes from GITHUB_TOKEN or the GitHub CLI (`gh auth token`). The token
 * stays in this process; the browser only talks to this server, which listens
 * on loopback and refuses cross-site requests.
 */
import { join, normalize } from "path";
import { Octokit } from "@octokit/rest";
import { graphql } from "@octokit/graphql";
import { gitAuthEnv } from "../src/fix/git";
import { dockerAvailable } from "../src/fix/sandbox";
import {
  discardRun,
  publishReview,
  pushRun,
  readRunPatch,
  startRun,
  type EngineConfig,
} from "../src/local/engine";
import { captureConsole, getRun, listRuns, type Run } from "../src/local/runs";
import {
  getSources,
  maskedSources,
  saveSources,
} from "../src/local/connections";
import { collectSignals, hasSources, type SignalReport } from "../src/signals";

const PORT = Number(process.env.CORVID_UI_PORT || 4321);
const PUBLIC_DIR = join(import.meta.dir, "public");
const MARKERS = {
  code: "<!-- corvid-review -->",
  security: "<!-- corvid-security-review -->",
  policy: "<!-- corvid-policy-review -->",
} as const;
const COMMANDS = new Set([
  "review",
  "security",
  "benchmark",
  "fix-ci",
  "resolve",
]);
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

type Clients = { rest: Octokit; gql: typeof graphql; token: string };
const MODEL = process.env.CORVID_MODEL?.trim() || "gpt-5.5";
const VERIFY_COMMAND = process.env.CORVID_VERIFY_COMMAND?.trim() || undefined;
const SANDBOX =
  (["host", "docker", "auto"] as const).find(
    (m) => m === process.env.CORVID_SANDBOX?.trim().toLowerCase(),
  ) ?? "auto";
const RUN_TYPES = new Set(["review", "fix-ci", "fix-prod", "resolve", "ask"]);
const signalCache = new Map<string, { at: number; report: SignalReport }>();
const REVIEW_KINDS = new Set(["code", "security"]);
captureConsole();
let clients: Promise<Clients | undefined> | undefined;

/** The GitHub CLI can wait on a keychain prompt, so this never blocks startup. */
async function resolveToken(): Promise<string | undefined> {
  const fromEnv = process.env.GITHUB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const gh = Bun.spawn(["gh", "auth", "token"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => gh.kill(), 15_000);
    const [out, code] = await Promise.all([
      new Response(gh.stdout).text(),
      gh.exited,
    ]);
    clearTimeout(timer);
    return code === 0 ? out.trim() || undefined : undefined;
  } catch {
    return undefined; // gh is not installed
  }
}

function getClients(): Promise<Clients | undefined> {
  clients ??= resolveToken().then((token) => {
    if (!token) return undefined;
    // Local runs clone and fetch with git; it authenticates from this environment.
    Object.assign(process.env, gitAuthEnv(token));
    return {
      token,
      rest: new Octokit({ auth: token }),
      gql: graphql.defaults({
        headers: { authorization: `token ${token}` },
      }),
    };
  });
  // A failed lookup is retried on the next request (e.g. after `gh auth login`).
  clients.then((c) => {
    if (!c) clients = undefined;
  });
  return clients;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

function reviewKind(
  body: string | null | undefined,
): keyof typeof MARKERS | undefined {
  if (!body) return undefined;
  return (Object.keys(MARKERS) as (keyof typeof MARKERS)[]).find((kind) =>
    body.includes(MARKERS[kind]),
  );
}

function severityOf(body: string): string {
  return body.match(/!\[(P0|P1|P2|nit)\]/)?.[1] ?? "note";
}

async function requireAuth(): Promise<Clients> {
  const c = await getClients();
  if (!c)
    throw new HttpError(
      401,
      "No GitHub token. Run `gh auth login`, or start the UI with GITHUB_TOKEN set.",
    );
  return c;
}

async function me() {
  const { rest } = await requireAuth();
  const { data } = await rest.rest.users.getAuthenticated();
  return { login: data.login, avatarUrl: data.avatar_url, name: data.name };
}

async function repos() {
  const { rest } = await requireAuth();
  const { data } = await rest.rest.repos.listForAuthenticatedUser({
    sort: "pushed",
    per_page: 100,
    affiliation: "owner,collaborator,organization_member",
  });
  return data.map((repo) => ({
    owner: repo.owner.login,
    name: repo.name,
    fullName: repo.full_name,
    private: repo.private,
    pushedAt: repo.pushed_at,
    canPush: Boolean(repo.permissions?.push),
  }));
}

const PULLS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 40, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes {
        number title isDraft updatedAt mergeable headRefName baseRefName url
        author { login avatarUrl }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        reviews(last: 30) { nodes { body } }
      }
    }
  }
}`;

async function pulls(owner: string, name: string) {
  const { gql } = await requireAuth();
  const result: any = await gql(PULLS_QUERY, { owner, name });
  return result.repository.pullRequests.nodes.map((pr: any) => {
    const kinds = new Set(
      pr.reviews.nodes
        .map((review: any) => reviewKind(review.body))
        .filter(Boolean),
    );
    return {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      draft: pr.isDraft,
      updatedAt: pr.updatedAt,
      author: pr.author?.login ?? "ghost",
      authorAvatar: pr.author?.avatarUrl,
      head: pr.headRefName,
      base: pr.baseRefName,
      mergeable: pr.mergeable, // MERGEABLE | CONFLICTING | UNKNOWN
      ci: pr.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
      corvid: [...kinds],
    };
  });
}

async function pullDetail(owner: string, repo: string, number: number) {
  const { rest } = await requireAuth();
  const base = { owner, repo, pull_number: number };
  const [pr, reviews, reviewComments, issueComments] = await Promise.all([
    rest.rest.pulls.get(base),
    rest.paginate(rest.rest.pulls.listReviews, { ...base, per_page: 100 }),
    rest.paginate(rest.rest.pulls.listReviewComments, {
      ...base,
      per_page: 100,
    }),
    rest.paginate(rest.rest.issues.listComments, {
      owner,
      repo,
      issue_number: number,
      per_page: 100,
    }),
  ]);
  const checks = await rest.paginate(rest.rest.checks.listForRef, {
    owner,
    repo,
    ref: pr.data.head.sha,
    per_page: 100,
  });

  const corvidReviews = reviews
    .map((review) => ({ review, kind: reviewKind(review.body) }))
    .filter((entry) => entry.kind);
  // Each lane's newest review is the current one; older ones are history.
  const latestByKind = new Map<string, (typeof corvidReviews)[number]>();
  for (const entry of corvidReviews) latestByKind.set(entry.kind!, entry);
  const latestIds = new Set([...latestByKind.values()].map((e) => e.review.id));
  const kindById = new Map(corvidReviews.map((e) => [e.review.id, e.kind!]));

  return {
    number,
    title: pr.data.title,
    url: pr.data.html_url,
    state: pr.data.state,
    draft: pr.data.draft,
    author: pr.data.user?.login,
    head: pr.data.head.ref,
    headSha: pr.data.head.sha,
    base: pr.data.base.ref,
    fork: pr.data.head.repo?.full_name !== pr.data.base.repo.full_name,
    mergeable: pr.data.mergeable,
    mergeableState: pr.data.mergeable_state,
    additions: pr.data.additions,
    deletions: pr.data.deletions,
    changedFiles: pr.data.changed_files,
    reviews: [...latestByKind.values()].map(({ review, kind }) => ({
      id: review.id,
      kind,
      body: review.body,
      submittedAt: review.submitted_at,
      url: review.html_url,
      commit: review.commit_id,
      stale: review.commit_id !== pr.data.head.sha,
    })),
    findings: reviewComments
      .filter(
        (comment) =>
          comment.pull_request_review_id &&
          latestIds.has(comment.pull_request_review_id),
      )
      .map((comment) => ({
        id: comment.id,
        kind: kindById.get(comment.pull_request_review_id!),
        path: comment.path,
        line: comment.line ?? comment.original_line,
        severity: severityOf(comment.body),
        body: comment.body,
        url: comment.html_url,
        outdated: comment.line == null,
      })),
    activity: issueComments
      .filter((comment) => comment.body?.includes("**corvid**"))
      .slice(-15)
      .map((comment) => ({
        id: comment.id,
        body: comment.body,
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
        url: comment.html_url,
      })),
    checks: checks.map((check) => ({
      name: check.name,
      status: check.status,
      conclusion: check.conclusion,
      url: check.html_url,
    })),
  };
}

async function postCommand(
  owner: string,
  repo: string,
  number: number,
  command: string,
) {
  if (!COMMANDS.has(command))
    throw new HttpError(400, `Unknown command ${command}`);
  const { rest } = await requireAuth();
  const { data } = await rest.rest.issues.createComment({
    owner,
    repo,
    issue_number: number,
    body: `@corvid /${command}`,
  });
  return { url: data.html_url };
}

async function engineConfig(): Promise<EngineConfig> {
  const c = await requireAuth();
  return {
    clients: { rest: c.rest, graphql: c.gql },
    token: c.token,
    model: MODEL,
    verifyCommand: VERIFY_COMMAND,
    sandbox: SANDBOX,
    discoverChecks: process.env.CORVID_DISCOVER_CHECKS !== "false",
  };
}

async function pullFiles(owner: string, repo: string, number: number) {
  const { rest } = await requireAuth();
  const files = await rest.paginate(rest.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number: number,
    per_page: 100,
  });
  return files.map((file) => ({
    path: file.filename,
    previousPath: file.previous_filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch ?? null,
  }));
}

async function pullSignals(
  owner: string,
  repo: string,
  number: number,
  fresh: boolean,
) {
  const key = `${owner}/${repo}`;
  const sources = getSources(key);
  if (!hasSources(sources)) return { connected: false };
  const cacheKey = `${key}#${number}`;
  const cached = signalCache.get(cacheKey);
  if (!fresh && cached && Date.now() - cached.at < 120_000)
    return { connected: true, ...cached.report };
  const files = await pullFiles(owner, repo, number);
  const diff = files
    .map((f) => `diff --git a/${f.path} b/${f.path}\n${f.patch ?? ""}`)
    .join("\n");
  const report = await collectSignals({
    sources,
    changedFiles: files.map((f) => f.path),
    diff,
  });
  signalCache.set(cacheKey, { at: Date.now(), report });
  return { connected: true, ...report };
}

/** List view: everything but the logs and bulky results. */
function runSummary(run: Run) {
  const { logs: _logs, result, ...rest } = run;
  const r = result as any;
  return {
    ...rest,
    outcome: r?.outcome,
    findings: r?.lanes?.reduce((n: number, l: any) => n + l.findings.length, 0),
  };
}

function guard(request: Request): void {
  const host = request.headers.get("host") ?? "";
  // A rebinding attack arrives with an attacker's hostname.
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`)
    throw new HttpError(403, "Unexpected host");
  if (request.method !== "GET") {
    const origin = request.headers.get("origin");
    if (origin !== `http://${host}`)
      throw new HttpError(403, "Cross-site request refused");
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      throw new HttpError(415, "JSON only");
  }
}

async function route(request: Request): Promise<Response> {
  guard(request);
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);

  if (parts[0] !== "api") {
    const path = normalize(url.pathname === "/" ? "/index.html" : url.pathname);
    if (path.includes("..")) throw new HttpError(404, "Not found");
    const file = Bun.file(join(PUBLIC_DIR, path));
    if (!(await file.exists()))
      return new Response("Not found", { status: 404 });
    return new Response(file);
  }

  if (parts[1] === "me") return json(await me());
  if (parts[1] === "status")
    return json({
      openai: Boolean(process.env.OPENAI_API_KEY?.trim()),
      model: MODEL,
      verifyCommand: VERIFY_COMMAND ?? null,
      sandbox: SANDBOX,
      docker: dockerAvailable(),
    });
  if (parts[1] === "runs") {
    if (parts.length === 2) {
      const q = url.searchParams;
      return json(
        listRuns({
          owner: q.get("owner") || undefined,
          repo: q.get("repo") || undefined,
          number: Number(q.get("number")) || undefined,
        }).map(runSummary),
      );
    }
    const id = parts[2]!;
    if (!/^[a-z0-9-]{6,40}$/.test(id)) throw new HttpError(400, "Bad run id");
    if (parts.length === 3) {
      const run = getRun(id);
      if (!run) throw new HttpError(404, "Run not found");
      return json(run);
    }
    if (parts[3] === "patch")
      return new Response(readRunPatch(id), {
        headers: {
          "content-type": "text/x-diff; charset=utf-8",
          "content-disposition": `attachment; filename="corvid-${id}.patch"`,
        },
      });
    if (request.method === "POST") {
      const config = await engineConfig();
      if (parts[3] === "push") return json(await pushRun(config, id));
      if (parts[3] === "discard") return json(discardRun(id));
      if (parts[3] === "publish") {
        const body = (await request.json()) as { kind?: string };
        if (!REVIEW_KINDS.has(String(body.kind)))
          throw new HttpError(400, "Unknown review kind");
        return json(await publishReview(config, id, body.kind as any));
      }
    }
    throw new HttpError(404, "Not found");
  }
  if (parts[1] === "repos" && parts.length === 2) return json(await repos());
  if (parts[1] === "repos") {
    const [owner, repo] = [parts[2], parts[3]];
    if (!owner || !repo || !NAME.test(owner) || !NAME.test(repo))
      throw new HttpError(400, "Bad repository");
    if (parts[4] === "pulls" && parts.length === 5)
      return json(await pulls(owner, repo));
    if (parts[4] === "connections" && parts.length === 5) {
      const key = `${owner}/${repo}`;
      if (request.method === "POST") {
        try {
          saveSources(key, (await request.json()) as any);
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
        for (const cacheKey of signalCache.keys())
          if (cacheKey.startsWith(`${key}#`)) signalCache.delete(cacheKey);
      }
      return json(maskedSources(key));
    }
    const number = Number(parts[5]);
    if (parts[4] === "pulls" && Number.isInteger(number) && number > 0) {
      if (parts.length === 6 && request.method === "GET")
        return json(await pullDetail(owner, repo, number));
      if (parts[6] === "files" && request.method === "GET")
        return json(await pullFiles(owner, repo, number));
      if (parts[6] === "signals" && request.method === "GET")
        return json(
          await pullSignals(owner, repo, number, url.searchParams.has("fresh")),
        );
      if (parts[6] === "runs" && request.method === "POST") {
        const body = (await request.json()) as {
          type?: string;
          question?: string;
          kinds?: string[];
          signal?: {
            id?: string;
            source?: string;
            kind?: string;
            message?: string;
            count?: number;
          };
        };
        if (!RUN_TYPES.has(String(body.type)))
          throw new HttpError(400, "Unknown run type");
        const kinds = (body.kinds ?? []).filter((k) => REVIEW_KINDS.has(k));
        const question = body.question?.slice(0, 4000);
        try {
          const run = startRun(await engineConfig(), {
            type: body.type as any,
            owner,
            repo,
            number,
            question,
            kinds: kinds as any,
            signal:
              body.type === "fix-prod" && typeof body.signal?.id === "string"
                ? {
                    id: body.signal.id.slice(0, 40),
                    source: String(body.signal.source ?? "").slice(0, 20),
                    kind: String(body.signal.kind ?? "").slice(0, 120),
                    message: String(body.signal.message ?? "").slice(0, 300),
                    count: Number(body.signal.count) || 0,
                  }
                : undefined,
          });
          return json(runSummary(run), 202);
        } catch (error) {
          throw new HttpError(400, (error as Error).message);
        }
      }
      if (parts[6] === "command" && request.method === "POST") {
        const body = (await request.json()) as { command?: string };
        return json(
          await postCommand(owner, repo, number, String(body.command)),
        );
      }
    }
  }
  throw new HttpError(404, "Not found");
}

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(request) {
    try {
      return await route(request);
    } catch (error: any) {
      const status =
        error instanceof HttpError ? error.status : (error?.status ?? 500);
      return json({ error: error?.message ?? String(error) }, status);
    }
  },
});

console.log(`corvid dashboard → http://localhost:${PORT}`);
