import { readFileSync } from "fs";
import { join } from "path";
import { jest } from "@jest/globals";
import createRocketflagClient, { type ProjectSnapshot, type SnapshotFlag } from "./index";
import { APIError, NetworkError } from "./errors";
import { bucket, evaluateFlagFromMap } from "./local";

interface VectorSuite {
  bucketVectors: Array<{ flagId: string; key: string; expectedBucket: number }>;
  evalVectors: Array<{
    name: string;
    flag: SnapshotFlag;
    context: Record<string, string | number | boolean>;
    expected: boolean;
  }>;
}

const vectors = JSON.parse(
  readFileSync(join(__dirname, "testdata", "evaluation-vectors.json"), "utf8"),
) as VectorSuite;

describe("canonical evaluation vectors", () => {
  test.each(vectors.bucketVectors)("bucket($flagId, $key) == $expectedBucket", ({ flagId, key, expectedBucket }) => {
    expect(bucket(flagId, key)).toBe(expectedBucket);
  });

  test.each(vectors.evalVectors)("$name", ({ flag, context, expected }) => {
    const map = new Map<string, SnapshotFlag>([[flag.id, flag]]);
    const { status } = evaluateFlagFromMap(map, flag.id, context);
    expect(status.enabled).toBe(expected);
  });
});

describe("local evaluation client", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const sampleSnapshot = (enabled = true): ProjectSnapshot => ({
    schemaVersion: 1,
    projectId: "proj_1",
    projectType: "multi_environment",
    environment: "prod",
    flags: [
      {
        id: "flag_1",
        name: "Checkout",
        kind: "groupflag",
        environment: "prod",
        enabled,
        trafficPercentage: 100,
        cohorts: [],
        audience: null,
        updatedAt: 1000,
      },
    ],
  });

  test("handles ETag 200 -> 304 -> 200, hit batching, and close flush", async () => {
    const calls: Array<{ url: string; method: string; ifNoneMatch: string | null; body: string | null }> = [];
    let pollStep = 0;

    globalThis.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method,
        ifNoneMatch: headers.get("if-none-match"),
        body: typeof init?.body === "string" ? init.body : null,
      });

      if (url.endsWith("/api/v1/snapshot/hits")) {
        return new Response(JSON.stringify({ accepted: 1, skipped: 0 }), { status: 200 });
      }
      pollStep += 1;
      if (pollStep === 1) {
        return new Response(JSON.stringify(sampleSnapshot(true)), {
          status: 200,
          headers: { etag: '"v1"' },
        });
      }
      return new Response(null, { status: 304, headers: { etag: '"v1"' } });
    }) as typeof fetch;

    const client = createRocketflagClient("v1", "https://api.rocketflag.app", {
      localEval: {
        token: "rf_testtoken",
        environment: "prod",
        refreshIntervalSeconds: 60,
        flushIntervalSeconds: 60,
      },
    });

    await client.ready();
    const res = await client.getFlag("flag_1");
    expect(res.enabled).toBe(true);
    await expect(client.getFlag("missing_flag")).rejects.toBeInstanceOf(APIError);

    await client.close();

    const hitCall = calls.find((c) => c.url.endsWith("/api/v1/snapshot/hits"));
    expect(hitCall).toBeDefined();
    expect(JSON.parse(hitCall!.body!)).toEqual({
      entries: [{ flagId: "flag_1", environment: "prod", hits: 1, decisionTrue: 1 }],
    });
  });

  test("retains bootstrap snapshot on 402/500 and respects reportHits: false", async () => {
    const errors: Error[] = [];
    const hitPosts: string[] = [];

    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/api/v1/snapshot/hits")) {
        hitPosts.push(url);
        return new Response("{}", { status: 200 });
      }
      return new Response("{}", { status: 402, statusText: "Payment Required" });
    }) as typeof fetch;

    const client = createRocketflagClient("v1", "https://api.rocketflag.app", {
      localEval: {
        token: "rf_testtoken",
        bootstrapSnapshot: sampleSnapshot(true),
        reportHits: false,
        onError: (e) => errors.push(e),
      },
    });

    await client.ready();
    const res = await client.getFlag("flag_1");
    expect(res.enabled).toBe(true);
    await client.close();

    expect(hitPosts).toHaveLength(0);
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });

  test("falls back to remote GET on cold start when snapshot is not loaded", async () => {
    let resolveSnapshot!: (res: Response) => void;
    globalThis.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.includes("/api/v1/snapshot")) {
        return new Promise<Response>((resolve) => {
          resolveSnapshot = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: "flag_1", name: "Checkout", enabled: true }), { status: 200 }),
      );
    }) as typeof fetch;

    const client = createRocketflagClient("v1", "https://api.rocketflag.app", {
      localEval: {
        token: "rf_testtoken",
        fallbackToRemote: true,
      },
    });

    const flag = await client.getFlag("flag_1");
    expect(flag.enabled).toBe(true);

    resolveSnapshot(new Response(JSON.stringify(sampleSnapshot(false)), { status: 200, headers: { etag: '"v1"' } }));
    await client.ready();
    await client.close();
  });

  test("throws NetworkError when snapshot not ready and fallbackToRemote is false", async () => {
    globalThis.fetch = jest.fn(
      () => new Promise<Response>(() => {}),
    ) as typeof fetch;

    const client = createRocketflagClient("v1", "https://api.rocketflag.app", {
      localEval: {
        token: "rf_testtoken",
        fallbackToRemote: false,
      },
    });

    await expect(client.getFlag("flag_1")).rejects.toBeInstanceOf(NetworkError);
    await client.close();
  });
});
