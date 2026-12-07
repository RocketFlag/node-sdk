import { APIError, NetworkError } from "./errors.js";
import type { FlagStatus, UserContext } from "./index.js";

export const SDK_VERSION = "1.5.0";

const FNV_OFFSET_BASIS = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const MASK_64 = 0xffffffffffffffffn;
const COHORT_REGEX = /^[A-Za-z0-9._@+:-]+$/;
const MAX_BACKOFF_MS = 300_000;
const encoder = new TextEncoder();

export interface AudienceCondition {
  key: string;
  op: "in" | "not_in" | "starts_with";
  values: string[];
}

export interface AudienceRule {
  conditions: AudienceCondition[];
}

export interface AudienceSnapshot {
  id: string;
  name: string;
  rules: AudienceRule[];
}

export interface SnapshotEnvironment {
  enabled: boolean;
  trafficPercentage: number;
  cohorts: string[];
  audience: AudienceSnapshot | null;
}

export interface SnapshotFlag {
  id: string;
  name: string;
  kind: "flag" | "groupflag";
  environment?: string;
  enabled?: boolean;
  trafficPercentage?: number;
  cohorts?: string[];
  audience?: AudienceSnapshot | null;
  environments?: Record<string, SnapshotEnvironment>;
  updatedAt?: number;
}

export interface ProjectSnapshot {
  schemaVersion: number;
  projectId: string;
  projectType: "single_environment" | "multi_environment";
  environment?: string;
  flags: SnapshotFlag[];
}

export interface LocalEvalOptions {
  /** Project API token (rf_...) used to fetch snapshots and report hits. */
  token: string;
  /** Optional environment pin for multi-environment projects. */
  environment?: string;
  /** Snapshot poll interval in seconds. Defaults to 30, minimum 5. */
  refreshIntervalSeconds?: number;
  /** Whether to batch and report aggregated hit counts. Defaults to true. */
  reportHits?: boolean;
  /** Hit-count flush interval in seconds. Defaults to 60, minimum 10. */
  flushIntervalSeconds?: number;
  /** Fall back to remote GET if the initial snapshot is not loaded yet. Defaults to true. */
  fallbackToRemote?: boolean;
  /** Optional pre-fetched snapshot object or JSON string for instant startup. */
  bootstrapSnapshot?: ProjectSnapshot | string;
  /** Optional callback for background refresh or hit-flush errors. */
  onError?: (error: Error) => void;
}

interface HitBucket {
  flagId: string;
  environment: string;
  hits: number;
  decisionTrue: number;
}

export function fnv1a64(input: string): bigint {
  const bytes = encoder.encode(input);
  let hash = FNV_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]);
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return hash;
}

export function bucket(flagId: string, key: string): number {
  return Number(fnv1a64(`${flagId}:${key}`) % 100n);
}

function matchCondition(cond: AudienceCondition, context: UserContext): boolean {
  if (!Object.prototype.hasOwnProperty.call(context, cond.key)) {
    return false;
  }
  const raw = context[cond.key];
  if (raw === undefined || raw === null) {
    return false;
  }
  const val = String(raw);
  if (!cond.values || cond.values.length === 0) {
    return false;
  }
  switch (cond.op) {
    case "in":
      return cond.values.includes(val);
    case "not_in":
      return !cond.values.includes(val);
    case "starts_with":
      return cond.values.some((prefix) => val.startsWith(prefix));
    default:
      return false;
  }
}

export function matchAudience(audience: AudienceSnapshot, context: UserContext): boolean {
  if (!audience.rules || audience.rules.length === 0) {
    return false;
  }
  return audience.rules.some((rule) => {
    if (!rule.conditions || rule.conditions.length === 0) {
      return false;
    }
    return rule.conditions.every((cond) => matchCondition(cond, context));
  });
}

function decide(
  flagId: string,
  enabled: boolean,
  trafficPercentage: number,
  cohorts: string[] | undefined,
  audience: AudienceSnapshot | null | undefined,
  context: UserContext,
  cohort: string,
  targetingKey: string,
): boolean {
  if (!enabled) {
    return false;
  }
  const effectiveCohorts = cohorts ?? [];
  const hasCohorts = effectiveCohorts.length > 0;
  if (hasCohorts && cohort !== "" && effectiveCohorts.includes(cohort)) {
    return true;
  }
  if (audience) {
    if (!matchAudience(audience, context)) {
      return false;
    }
  } else if (hasCohorts) {
    return false;
  }

  if (trafficPercentage >= 100) {
    return true;
  }
  if (trafficPercentage <= 0) {
    return false;
  }
  const key = targetingKey !== "" ? targetingKey : cohort;
  if (key !== "") {
    return bucket(flagId, key) < trafficPercentage;
  }
  return Math.floor(Math.random() * 100) < trafficPercentage;
}

export function evaluateFlagFromMap(
  flagsById: Map<string, SnapshotFlag>,
  flagId: string,
  userContext: UserContext = {},
  defaultEnv?: string,
  snapshotEnv?: string,
): { status: FlagStatus; environment: string } {
  const flag = flagsById.get(flagId);
  if (!flag) {
    throw new APIError("API request failed with status 404", 404, "Not Found");
  }

  const cohort = userContext.cohort !== undefined ? String(userContext.cohort) : "";
  if (cohort !== "" && !COHORT_REGEX.test(cohort)) {
    throw new APIError("Invalid cohort query parameter", 400, "Bad Request");
  }
  const targetingKey = userContext.targetingKey !== undefined ? String(userContext.targetingKey) : "";

  if (flag.kind === "flag" || flag.enabled !== undefined) {
    const resolvedEnv = flag.environment ?? "";
    const enabled = decide(
      flag.id,
      Boolean(flag.enabled),
      flag.trafficPercentage ?? 0,
      flag.cohorts,
      flag.audience,
      userContext,
      cohort,
      targetingKey,
    );
    return {
      status: { id: flag.id, name: flag.name, enabled },
      environment: resolvedEnv,
    };
  }

  const env = userContext.env ?? defaultEnv ?? snapshotEnv ?? "";
  const envCfg = env !== "" && flag.environments ? flag.environments[env] : undefined;
  if (!envCfg) {
    return {
      status: { id: flag.id, name: flag.name, enabled: false },
      environment: env,
    };
  }
  const enabled = decide(
    flag.id,
    envCfg.enabled,
    envCfg.trafficPercentage,
    envCfg.cohorts,
    envCfg.audience,
    userContext,
    cohort,
    targetingKey,
  );
  return {
    status: { id: flag.id, name: flag.name, enabled },
    environment: env,
  };
}

function parseSnapshot(input: ProjectSnapshot | string): ProjectSnapshot {
  const parsed: unknown = typeof input === "string" ? JSON.parse(input) : input;
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as ProjectSnapshot).flags)) {
    throw new Error("Invalid RocketFlag snapshot payload");
  }
  return parsed as ProjectSnapshot;
}

export class LocalEvaluator {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly environment?: string;
  private readonly refreshIntervalMs: number;
  private readonly reportHits: boolean;
  private readonly flushIntervalMs: number;
  readonly fallbackToRemote: boolean;
  private readonly onError?: (error: Error) => void;

  private snapshot: ProjectSnapshot | null = null;
  private flagsById: Map<string, SnapshotFlag> = new Map();
  private etag: string | null = null;
  private hitBuckets: Map<string, HitBucket> = new Map();

  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private backoffTimer: ReturnType<typeof setTimeout> | null = null;
  private failureCount = 0;
  private closed = false;
  private inFlightController: AbortController | null = null;

  private readyResolved = false;
  private resolveReady!: () => void;
  private rejectReady!: (err: Error) => void;
  private readonly readyPromise: Promise<void>;

  constructor(apiUrl: string, options: LocalEvalOptions) {
    if (!options.token || typeof options.token !== "string") {
      throw new Error("localEval.token is required");
    }
    this.baseUrl = apiUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.environment = options.environment;
    const refreshSec = Math.max(5, options.refreshIntervalSeconds ?? 30);
    this.refreshIntervalMs = refreshSec * 1000;
    this.reportHits = options.reportHits !== false;
    const flushSec = Math.max(10, options.flushIntervalSeconds ?? 60);
    this.flushIntervalMs = flushSec * 1000;
    this.fallbackToRemote = options.fallbackToRemote !== false;
    this.onError = options.onError;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    if (options.bootstrapSnapshot !== undefined) {
      const snap = parseSnapshot(options.bootstrapSnapshot);
      this.applySnapshot(snap, null);
      this.markReady();
    }

    this.start();
  }

  private markReady(): void {
    if (!this.readyResolved) {
      this.readyResolved = true;
      this.resolveReady();
    }
  }

  private failReady(err: Error): void {
    if (!this.readyResolved) {
      this.readyResolved = true;
      this.rejectReady(err);
    }
  }

  private applySnapshot(snap: ProjectSnapshot, etag: string | null): void {
    const next = new Map<string, SnapshotFlag>();
    for (const f of snap.flags) {
      next.set(f.id, f);
    }
    this.snapshot = snap;
    this.flagsById = next;
    if (etag !== null) {
      this.etag = etag;
    }
  }

  private notifyError(err: unknown): void {
    if (!this.onError) return;
    const normalized = err instanceof Error ? err : new Error(String(err));
    try {
      this.onError(normalized);
    } catch {
      // Never allow user error callbacks to break background loops.
    }
  }

  private start(): void {
    void this.refreshOnce();
    this.refreshTimer = setInterval(() => {
      if (this.backoffTimer === null) {
        void this.refreshOnce();
      }
    }, this.refreshIntervalMs);
    this.refreshTimer.unref?.();

    if (this.reportHits) {
      this.flushTimer = setInterval(() => {
        void this.flushHits();
      }, this.flushIntervalMs);
      this.flushTimer.unref?.();
    }
  }

  hasSnapshot(): boolean {
    return this.snapshot !== null;
  }

  evaluate(flagId: string, userContext: UserContext = {}): FlagStatus {
    if (!this.snapshot) {
      throw new NetworkError("Local snapshot is not loaded");
    }
    const { status, environment } = evaluateFlagFromMap(
      this.flagsById,
      flagId,
      userContext,
      this.environment,
      this.snapshot.environment,
    );
    if (this.reportHits) {
      const key = `${flagId}\x00${environment}`;
      let bucketEntry = this.hitBuckets.get(key);
      if (!bucketEntry) {
        bucketEntry = { flagId, environment, hits: 0, decisionTrue: 0 };
        this.hitBuckets.set(key, bucketEntry);
      }
      bucketEntry.hits += 1;
      if (status.enabled) {
        bucketEntry.decisionTrue += 1;
      }
    }
    return status;
  }

  async refreshOnce(): Promise<void> {
    if (this.closed) return;
    const url = new URL(`${this.baseUrl}/api/v1/snapshot`);
    if (this.environment) {
      url.searchParams.set("env", this.environment);
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      "X-RocketFlag-Client": `node-sdk/${SDK_VERSION}`,
    };
    if (this.etag) {
      headers["If-None-Match"] = this.etag;
    }

    const controller = new AbortController();
    this.inFlightController = controller;
    try {
      const res = await fetch(url, { method: "GET", headers, signal: controller.signal });
      if (res.status === 304) {
        this.failureCount = 0;
        this.markReady();
        return;
      }
      if (!res.ok) {
        const err = new APIError(`Snapshot fetch failed with status ${res.status}`, res.status, res.statusText);
        this.handleRefreshFailure(err, res.status === 401 || res.status === 403);
        return;
      }
      const data = parseSnapshot((await res.json()) as ProjectSnapshot);
      const nextEtag = res.headers.get("etag");
      this.applySnapshot(data, nextEtag);
      this.failureCount = 0;
      this.markReady();
    } catch (err) {
      if (this.closed) return;
      const wrapped = err instanceof Error ? err : new NetworkError("Snapshot fetch failed");
      this.handleRefreshFailure(wrapped, false);
    } finally {
      if (this.inFlightController === controller) {
        this.inFlightController = null;
      }
    }
  }

  private handleRefreshFailure(err: Error, terminalAuth: boolean): void {
    this.notifyError(err);
    if (!this.hasSnapshot() && !this.fallbackToRemote && terminalAuth) {
      this.failReady(err);
      return;
    }
    if (this.closed) return;
    this.failureCount += 1;
    const baseDelay = Math.min(MAX_BACKOFF_MS, this.refreshIntervalMs * Math.pow(2, Math.min(this.failureCount, 5)));
    const jitter = Math.floor(Math.random() * Math.min(5000, baseDelay * 0.2));
    const delay = baseDelay + jitter;
    if (this.backoffTimer !== null) {
      clearTimeout(this.backoffTimer);
    }
    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null;
      void this.refreshOnce();
    }, delay);
    this.backoffTimer.unref?.();
  }

  async flushHits(): Promise<void> {
    if (!this.reportHits || this.hitBuckets.size === 0) {
      return;
    }
    const entries = Array.from(this.hitBuckets.values()).map((b) => ({
      flagId: b.flagId,
      ...(b.environment !== "" ? { environment: b.environment } : {}),
      hits: b.hits,
      decisionTrue: b.decisionTrue,
    }));
    this.hitBuckets.clear();

    const url = `${this.baseUrl}/api/v1/snapshot/hits`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
          "X-RocketFlag-Client": `node-sdk/${SDK_VERSION}`,
        },
        body: JSON.stringify({ entries }),
      });
      if (!res.ok) {
        this.notifyError(new APIError(`Hit report failed with status ${res.status}`, res.status, res.statusText));
      }
    } catch (err) {
      this.notifyError(err instanceof Error ? err : new NetworkError("Hit report failed"));
    }
  }

  async ready(): Promise<void> {
    await this.readyPromise;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.refreshTimer !== null) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.backoffTimer !== null) {
      clearTimeout(this.backoffTimer);
      this.backoffTimer = null;
    }
    this.inFlightController?.abort();
    await this.flushHits();
  }
}
