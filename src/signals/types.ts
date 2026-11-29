/** A group of identical production errors, from any source. */
export type SignalGroup = {
  id: string;
  source: "prodtruth" | "posthog";
  /** Error type or log level, e.g. "TypeError" or "error". */
  kind: string;
  message: string;
  count: number;
  /** Distinct users affected, when the source knows. */
  users?: number;
  firstSeen: string;
  lastSeen: string;
  service?: string;
  route?: string;
  statusCode?: number;
  frames: { file: string; line?: number; fn?: string }[];
  /** A raw example (metadata or stack) for the model and the UI. */
  sample?: string;
};

export type ProdTruthConfig = {
  url: string;
  token: string;
  organizationId: string;
  projectId: string;
};

export type PostHogConfig = {
  host: string;
  projectId: string;
  apiKey: string;
};

export type SignalSources = {
  prodtruth?: ProdTruthConfig;
  posthog?: PostHogConfig;
};

export type HealthSummary = {
  source: "prodtruth";
  errorsLast24h?: number;
  errorsLast5m?: number;
  p95Ms?: number;
  suggestions: string[];
};

export type RelatedSignal = SignalGroup & { reasons: string[] };

export type SignalReport = {
  related: RelatedSignal[];
  other: SignalGroup[];
  health?: HealthSummary;
  errors: { source: string; message: string }[];
  windowDays: number;
  fetchedAt: string;
};
