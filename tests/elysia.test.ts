import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import {
  captureHandoffContradiction,
  createManagedObservabilityRelay,
} from "../src/elysia";
import { createSupportBundle } from "@absolutejs/diagnostics/support";
import type { DiagnosticArchive } from "@absolutejs/diagnostics";

const PROJECT_ID = "6756f6d7-8e09-4ef9-b445-ed07092748ac";
const REPLAY_ID = "874e7e96-fd31-4182-af85-534661c9ba6d";

test("promotes only handoff contradictions with privacy-safe context", async () => {
  const captures: Array<{ context: unknown; error: unknown }> = [];
  const summary = {
    authoritativeOutcome: "succeeded" as const,
    contradiction: true,
    correlationId: "handoff-1",
    latest: {
      at: 1,
      correlationId: "handoff-1",
      externalId: "private-external-id",
      message: "customer-visible error",
      operation: "invoice_payment",
      outcome: "failed" as const,
      reference: "private-reference",
      service: "gateway",
      source: "external_surface_report" as const,
    },
    operation: "invoice_payment",
    reportedOutcome: "failed" as const,
    service: "gateway",
    status: "succeeded" as const,
  };

  expect(
    await captureHandoffContradiction((error, context) => {
      captures.push({ context, error });
    }, summary),
  ).toBe(true);
  expect(captures).toHaveLength(1);
  expect(captures[0]?.context).toMatchObject({
    level: "warning",
    target: "handoff-1",
  });
  expect(JSON.stringify(captures)).not.toContain("private-external-id");
  expect(JSON.stringify(captures)).not.toContain("private-reference");
  expect(
    await captureHandoffContradiction(
      () => {
        throw new Error("must not capture");
      },
      { ...summary, contradiction: false },
    ),
  ).toBe(false);
});

describe("managed observability relay", () => {
  test("captures server failures through the authenticated project ingest", async () => {
    const requests: Request[] = [];
    const secret = "database-password-value";
    const app = createManagedObservabilityRelay({
      endpoint: `https://control.example/api/projects/${PROJECT_ID}/observability`,
      environment: "test",
      fetch: async (request, init) => {
        requests.push(new Request(request, init));

        return new Response(null, { status: 200 });
      },
      project: PROJECT_ID,
      redact: (value) => value.replaceAll(secret, "[REDACTED]"),
      token: "project-token",
    }).get("/server-boom", () => {
      throw new Error(`database failed with ${secret}`);
    });
    const response = await app.handle(
      new Request("http://site.test/api/observability/server-boom"),
    );

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(secret);
    expect(response.headers.get("x-trace-id")).toMatch(/^[0-9a-f]{32}$/);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      `https://control.example/api/projects/${PROJECT_ID}/observability/errors/ingest`,
    );
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer project-token",
    );
    const body = await requests[0]!.json();
    expect(JSON.stringify(body)).not.toContain(secret);
    expect(body).toMatchObject({
      environment: "test",
      project: PROJECT_ID,
      v: 1,
    });
  });

  test("captures host routes registered after the relay plugin", async () => {
    const capturedPaths: string[] = [];
    const relay = () =>
      createManagedObservabilityRelay({
        endpoint: `https://control.example/api/projects/${PROJECT_ID}/observability`,
        fetch: async (request, init) => {
          const forwarded = new Request(request, init);
          if (forwarded.url.endsWith("/errors/ingest")) {
            const body = await forwarded.json();
            capturedPaths.push(body.events[0]?.tags?.path);
          }

          return new Response(null, { status: 200 });
        },
        project: PROJECT_ID,
        token: "project-token",
      });
    const after = new Elysia().use(relay()).get("/after", () => {
      throw new Error("after failed");
    });

    expect(
      (await after.handle(new Request("http://site.test/after"))).status,
    ).toBe(500);
    expect(capturedPaths).toEqual(["/after"]);
  });

  test("authenticates browser error forwarding to the project boundary", async () => {
    const requests: Request[] = [];
    const app = createManagedObservabilityRelay({
      endpoint: `https://control.example/api/projects/${PROJECT_ID}/observability`,
      fetch: async (request, init) => {
        requests.push(new Request(request, init));

        return new Response(null, { status: 200 });
      },
      project: PROJECT_ID,
      token: "project-token",
    });
    const response = await app.handle(
      new Request("http://site.test/api/observability/errors", {
        body: JSON.stringify({
          events: [{ message: "failed", name: "Error" }],
          project: PROJECT_ID,
          v: 1,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(requests[0]?.url).toBe(
      `https://control.example/api/projects/${PROJECT_ID}/observability/errors/ingest`,
    );
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer project-token",
    );
  });

  test("keeps credentials on the replay upstream request", async () => {
    const requests: Request[] = [];
    const app = createManagedObservabilityRelay({
      endpoint: `https://control.example/api/projects/${PROJECT_ID}/observability`,
      fetch: async (request, init) => {
        requests.push(new Request(request, init));

        return new Response(null, { status: 200 });
      },
      project: PROJECT_ID,
      token: "project-token",
    });
    const response = await app.handle(
      new Request("http://site.test/api/observability/replays", {
        body: JSON.stringify({
          chunks: [{ events: [], from: 0, seq: 0, to: 0 }],
          manifest: {
            chunkCount: 1,
            durationMs: 0,
            project: PROJECT_ID,
            replayId: REPLAY_ID,
            startedAt: 1,
          },
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      `https://control.example/api/projects/${PROJECT_ID}/observability/replays/ingest`,
    );
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer project-token",
    );
  });

  test("tenant-fences, re-audits, and authenticates support reports", async () => {
    const requests: Request[] = [];
    const app = createManagedObservabilityRelay({
      endpoint: `https://control.example/api/projects/${PROJECT_ID}/observability`,
      fetch: async (request, init) => {
        requests.push(new Request(request, init));
        return new Response(null, { status: 200 });
      },
      project: PROJECT_ID,
      token: "project-token",
    });
    const archive: DiagnosticArchive = {
      console: [],
      manifest: {
        cacheDisabled: false,
        completeness: "in-page-partial",
        consoleEntries: 0,
        endedAt: 2,
        id: "123e4567-e89b-12d3-a456-426614174000",
        maxBytes: 1_000,
        networkEntries: 0,
        preserveLog: true,
        project: PROJECT_ID,
        redacted: true,
        startedAt: 1,
        truncation: { bodies: 0, console: 0, network: 0 },
      },
      network: [],
      version: 1,
    };
    const response = await app.handle(
      new Request("http://site.test/api/observability/diagnostics", {
        body: JSON.stringify({ bundle: createSupportBundle({ archive }) }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(requests[0]?.url).toBe(
      `https://control.example/api/projects/${PROJECT_ID}/observability/diagnostics/ingest`,
    );
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer project-token",
    );
  });

  test("tenant-fences and authenticates Core Web Vital forwarding", async () => {
    const requests: Request[] = [];
    const app = createManagedObservabilityRelay({
      endpoint: `https://control.example/api/projects/${PROJECT_ID}/observability`,
      fetch: async (request, init) => {
        requests.push(new Request(request, init));

        return new Response(null, { status: 200 });
      },
      project: PROJECT_ID,
      token: "project-token",
    });
    const vital = {
      at: 1_700_000_000_000,
      id: "vital-1",
      name: "LCP",
      navigationType: "navigate",
      path: "/checkout",
      project: PROJECT_ID,
      rating: "poor",
      release: "release-7",
      replayId: REPLAY_ID,
      samplingRate: 1,
      schemaVersion: 1,
      sdkVersion: "0.4.1",
      traceId: "11111111111111111111111111111111",
      value: 4_500,
    };
    const response = await app.handle(
      new Request("http://site.test/api/observability/vitals", {
        body: JSON.stringify(vital),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      `https://control.example/api/projects/${PROJECT_ID}/observability/vitals/ingest`,
    );
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer project-token",
    );
    expect(await requests[0]!.json()).toEqual(vital);
  });

  test("rejects cross-project browser payloads before forwarding", async () => {
    let forwarded = false;
    const app = createManagedObservabilityRelay({
      endpoint: `https://control.example/api/projects/${PROJECT_ID}/observability`,
      fetch: async () => {
        forwarded = true;

        return new Response(null, { status: 200 });
      },
      project: PROJECT_ID,
      token: "project-token",
    });
    const response = await app.handle(
      new Request("http://site.test/api/observability/errors", {
        body: JSON.stringify({
          events: [{ message: "failed", name: "Error" }],
          project: "97c54c57-48ab-4500-beb0-b16329490a59",
          v: 1,
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(400);
    expect(forwarded).toBe(false);
  });
});

test("gzip replays use the configured origin, enforce project fencing, and reject invalid bodies", async () => {
  const requests: Request[] = [];
  const app = createManagedObservabilityRelay({
    endpoint: "https://control.example/",
    project: PROJECT_ID,
    token: "local-only",
    fetch: async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json({});
    },
  });
  const send = (json: string, encoding = "gzip") =>
    app.handle(
      new Request("http://site.test/api/observability/replays", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-encoding": encoding,
        },
        body: Bun.gzipSync(Buffer.from(json)),
      }),
    );
  const body = JSON.stringify({
    chunks: [{ events: [], from: 0, seq: 0, to: 0 }],
    manifest: {
      chunkCount: 1,
      durationMs: 0,
      project: PROJECT_ID,
      replayId: REPLAY_ID,
      startedAt: 1,
    },
  });
  expect((await send(body)).status).toBe(200);
  expect(requests[0]?.url).toBe("https://control.example/replays/ingest");
  expect(requests[0]?.redirect).toBe("error");
  expect((await send(body.replace(PROJECT_ID, REPLAY_ID))).status).toBe(400);
  expect((await send("bad")).status).toBeGreaterThanOrEqual(400);
  expect((await send("{}")).status).toBeGreaterThanOrEqual(400);
  expect(
    (await send(body + " ".repeat(5_000_000))).status,
  ).toBeGreaterThanOrEqual(400);
  expect((await send(body, "br")).status).toBeGreaterThanOrEqual(400);
  expect(requests).toHaveLength(1);
});
