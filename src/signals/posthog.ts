import { groupId, normalizeMessage } from "./group";
import type { PostHogConfig, SignalGroup } from "./types";

const TIMEOUT_MS = 20_000;

/** One row per exception group; PostHog groups by fingerprint when it has one. */
export function exceptionQuery(days: number, limit = 60): string {
  const window = Math.max(1, Math.min(90, Math.floor(days)));
  return `SELECT
  any(properties.$exception_type),
  any(properties.$exception_message),
  any(properties.$exception_list),
  count(),
  uniq(distinct_id),
  min(timestamp),
  max(timestamp),
  any(properties.$current_url)
FROM events
WHERE event = '$exception' AND timestamp > now() - INTERVAL ${window} DAY
GROUP BY coalesce(toString(properties.$exception_fingerprint), concat(toString(properties.$exception_type), ':', toString(properties.$exception_message)))
ORDER BY count() DESC
LIMIT ${Math.max(1, Math.min(200, Math.floor(limit)))}`;
}

type Frame = {
  filename?: string;
  abs_path?: string;
  function?: string;
  lineno?: number;
  in_app?: boolean;
};
type ExceptionEntry = {
  type?: string;
  value?: string;
  stacktrace?: { frames?: Frame[] };
};

function parseList(raw: unknown): ExceptionEntry[] {
  if (Array.isArray(raw)) return raw as ExceptionEntry[];
  if (typeof raw === "string" && raw.startsWith("[")) {
    try {
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return [];
}

function pathOf(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    return new URL(url).pathname;
  } catch {
    return undefined;
  }
}

export function rowsToGroups(rows: unknown[][]): SignalGroup[] {
  return rows.map((row) => {
    const [type, message, list, count, users, first, last, url] = row;
    const entries = parseList(list);
    const top = entries[0];
    const kind = String(type ?? top?.type ?? "Error");
    const text = String(message ?? top?.value ?? "");
    // Sentry-style frames are innermost-last; show the app's own frames first.
    const frames = (top?.stacktrace?.frames ?? [])
      .filter((f) => f.in_app !== false)
      .reverse()
      .flatMap((f) => {
        const file = f.filename ?? f.abs_path;
        return file ? [{ file, line: f.lineno, fn: f.function }] : [];
      })
      .slice(0, 12);
    return {
      id: groupId("posthog", kind, normalizeMessage(text)),
      source: "posthog" as const,
      kind,
      message: text.slice(0, 500),
      count: Number(count) || 0,
      users: Number(users) || undefined,
      firstSeen: new Date(String(first)).toISOString(),
      lastSeen: new Date(String(last)).toISOString(),
      route: pathOf(url),
      frames,
      sample: frames.length
        ? frames
            .map((f) => `${f.fn ?? "?"} (${f.file}:${f.line ?? "?"})`)
            .join("\n")
        : undefined,
    };
  });
}

/** Exceptions captured by PostHog error tracking, via the HogQL query API. */
export async function fetchPostHogExceptions(
  config: PostHogConfig,
  options: { days?: number; fetcher?: typeof fetch } = {},
): Promise<SignalGroup[]> {
  const host = new URL(config.host);
  if (
    host.protocol !== "https:" &&
    !["localhost", "127.0.0.1"].includes(host.hostname)
  )
    throw new Error("PostHog host must use https.");
  const response = await (options.fetcher ?? fetch)(
    `${host.origin}/api/projects/${encodeURIComponent(config.projectId)}/query/`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        query: { kind: "HogQLQuery", query: exceptionQuery(options.days ?? 7) },
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (response.status === 401 || response.status === 403)
    throw new Error(
      "PostHog rejected the key. It needs a personal API key with query:read access.",
    );
  if (!response.ok)
    throw new Error(`PostHog returned HTTP ${response.status}.`);
  const data = (await response.json()) as { results?: unknown[][] };
  return rowsToGroups(data.results ?? []);
}
