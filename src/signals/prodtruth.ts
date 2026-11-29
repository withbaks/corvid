import { framesFromStack, groupId, normalizeMessage } from "./group";
import type { HealthSummary, ProdTruthConfig, SignalGroup } from "./types";

type PublicLog = {
  id: string;
  timestamp: string;
  level: string;
  message: string;
  service: string;
  metadata: Record<string, unknown>;
};

const PAGE = 100;
const MAX_PAGES = 10;
const TIMEOUT_MS = 15_000;

function base(config: ProdTruthConfig): string {
  const url = new URL(config.url);
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1"].includes(url.hostname)
  )
    throw new Error("ProdTruth URL must use https.");
  return `${url.origin}${url.pathname.replace(/\/$/, "")}/organizations/${encodeURIComponent(config.organizationId)}/projects/${encodeURIComponent(config.projectId)}`;
}

async function get<T>(
  config: ProdTruthConfig,
  path: string,
  fetcher: typeof fetch,
): Promise<T> {
  const response = await fetcher(`${base(config)}${path}`, {
    headers: {
      authorization: `Bearer ${config.token}`,
      accept: "application/json",
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status === 401)
    throw new Error(
      "ProdTruth rejected the key. Create a read key in the project's settings, or replace the one that was revoked.",
    );
  if (!response.ok)
    throw new Error(`ProdTruth returned HTTP ${response.status}.`);
  return (await response.json()) as T;
}

const str = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Error and fatal logs from the last `days`, grouped by service, route and normalized message. */
export async function fetchProdTruthErrors(
  config: ProdTruthConfig,
  options: { days?: number; fetcher?: typeof fetch } = {},
): Promise<SignalGroup[]> {
  const fetcher = options.fetcher ?? fetch;
  const from = new Date(
    Date.now() - (options.days ?? 7) * 86_400_000,
  ).toISOString();
  const groups = new Map<string, SignalGroup>();

  for (const level of ["fatal", "error"]) {
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ level, from, limit: String(PAGE) });
      if (cursor) params.set("cursor", cursor);
      const result = await get<{
        items: PublicLog[];
        nextCursor: string | null;
      }>(config, `/logs?${params}`, fetcher);
      for (const log of result.items) {
        const meta = log.metadata ?? {};
        const route = str(meta.route);
        const normalized = normalizeMessage(log.message);
        const id = groupId("prodtruth", log.service, route, normalized);
        const stack =
          str(meta.stack) ??
          str(meta.stackTrace) ??
          str((meta.error as any)?.stack);
        const existing = groups.get(id);
        if (existing) {
          existing.count++;
          if (log.timestamp < existing.firstSeen)
            existing.firstSeen = log.timestamp;
          if (log.timestamp > existing.lastSeen)
            existing.lastSeen = log.timestamp;
          continue;
        }
        groups.set(id, {
          id,
          source: "prodtruth",
          kind: log.level,
          message: log.message.slice(0, 500),
          count: 1,
          firstSeen: log.timestamp,
          lastSeen: log.timestamp,
          service: log.service,
          route,
          statusCode:
            typeof meta.statusCode === "number" ? meta.statusCode : undefined,
          frames: stack ? framesFromStack(stack) : [],
          sample: JSON.stringify(meta).slice(0, 1500),
        });
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/** The project's 24-hour pulse, reduced to what a reviewer needs. */
export async function fetchProdTruthHealth(
  config: ProdTruthConfig,
  options: { fetcher?: typeof fetch } = {},
): Promise<HealthSummary> {
  const stats = await get<any>(config, "/stats", options.fetcher ?? fetch);
  const pulse = stats?.pulse ?? stats;
  return {
    source: "prodtruth",
    errorsLast24h: pulse?.errorBurst?.last24h,
    errorsLast5m: pulse?.errorBurst?.last5m,
    p95Ms: pulse?.latency?.p95,
    suggestions: Array.isArray(pulse?.suggestions)
      ? pulse.suggestions
          .map((s: any) => String(s.title ?? s.detail ?? ""))
          .filter(Boolean)
          .slice(0, 5)
      : [],
  };
}
