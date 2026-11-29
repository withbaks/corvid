import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import type { SignalSources } from "../signals";
import { corvidHome } from "./runs";

/**
 * Production signal sources per repository, kept in ~/.corvid/connections.json
 * with owner-only permissions. Secrets never go back to the browser.
 */
const file = () => join(corvidHome(), "connections.json");

function readAll(): Record<string, SignalSources> {
  if (!existsSync(file())) return {};
  try {
    return JSON.parse(readFileSync(file(), "utf8"));
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, SignalSources>): void {
  mkdirSync(corvidHome(), { recursive: true });
  writeFileSync(file(), JSON.stringify(all, null, 2), { mode: 0o600 });
  chmodSync(file(), 0o600);
}

export function getSources(repo: string): SignalSources {
  return readAll()[repo] ?? {};
}

const mask = (secret: string) =>
  secret.length > 8 ? `••••${secret.slice(-4)}` : "••••";

export function maskedSources(repo: string) {
  const { prodtruth, posthog } = getSources(repo);
  return {
    prodtruth: prodtruth
      ? { ...prodtruth, token: mask(prodtruth.token) }
      : null,
    posthog: posthog ? { ...posthog, apiKey: mask(posthog.apiKey) } : null,
  };
}

type Input = {
  prodtruth?: {
    url?: string;
    token?: string;
    organizationId?: string;
    projectId?: string;
  } | null;
  posthog?: { host?: string; projectId?: string; apiKey?: string } | null;
};

const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");

function checkUrl(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(
      `${label} must be a full URL, like https://api.example.com.`,
    );
  }
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1"].includes(url.hostname)
  )
    throw new Error(
      `${label} must use https (http is only allowed for localhost).`,
    );
  return raw.replace(/\/$/, "");
}

/** Saves a source. A blank secret keeps the stored one; null removes the source. */
export function saveSources(repo: string, input: Input): void {
  const all = readAll();
  const current = all[repo] ?? {};
  const next: SignalSources = { ...current };

  if (input.prodtruth === null) delete next.prodtruth;
  else if (input.prodtruth) {
    const token =
      clean(input.prodtruth.token) || current.prodtruth?.token || "";
    const fields = {
      url: checkUrl(clean(input.prodtruth.url), "ProdTruth URL"),
      organizationId: clean(input.prodtruth.organizationId),
      projectId: clean(input.prodtruth.projectId),
      token,
    };
    if (!fields.organizationId || !fields.projectId || !token)
      throw new Error("ProdTruth needs a team id, a project id and a token.");
    next.prodtruth = fields;
  }

  if (input.posthog === null) delete next.posthog;
  else if (input.posthog) {
    const apiKey = clean(input.posthog.apiKey) || current.posthog?.apiKey || "";
    const fields = {
      host: checkUrl(
        clean(input.posthog.host) || "https://us.posthog.com",
        "PostHog host",
      ),
      projectId: clean(input.posthog.projectId),
      apiKey,
    };
    if (!fields.projectId || !apiKey)
      throw new Error("PostHog needs a project id and a personal API key.");
    next.posthog = fields;
  }

  if (next.prodtruth || next.posthog) all[repo] = next;
  else delete all[repo];
  writeAll(all);
}
