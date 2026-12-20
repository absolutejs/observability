import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { handoffErrorContext } from "@absolutejs/errors";
import {
  errorsPlugin,
  type ErrorsCapture,
  type ErrorsCaptureContext,
} from "@absolutejs/errors/elysia";
import type { HandoffSummary } from "@absolutejs/handoff";
import { createSupportBundle } from "@absolutejs/diagnostics/support";
import type { SupportBundle } from "@absolutejs/diagnostics";
import { Elysia, ElysiaError, HTTPError, t } from "elysia";
import {
  recordObservabilityFailure,
  recordObservabilityProblem,
  recordObservabilitySuccess,
  startObservabilityWait,
  type ObservabilityHealthSeries,
} from "./healthLog";

const HTTP_BAD_GATEWAY = 502;
const HTTP_BAD_REQUEST = 400;
const MAX_ERROR_EVENTS = 100;
const MAX_REPLAY_CHUNKS = 200;
const MAX_REPLAY_EVENTS = 10_000;
const MAX_REPLAY_BYTES = 5_000_000;
const decompress = promisify(gunzip);
// Bound both the wire body and the expanded JSON before Elysia validates it.
async function replayBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REPLAY_BYTES) {
        await reader.cancel();
        throw Error();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const decoded = await decompress(Buffer.concat(chunks, size), {
    maxOutputLength: MAX_REPLAY_BYTES,
  });
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded));
}
const MAX_DIAGNOSTIC_BYTES = 5_000_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const HTTP_NOT_FOUND = 404;
const HTTP_SERVER_ERROR = 500;

/* What browsers send, by the last part of its path. */
const REPORTS = {
  diagnostics: "support",
  errors: "errors",
  replays: "replays",
  vitals: "vitals",
} as const;
type Report = (typeof REPORTS)[keyof typeof REPORTS];

const turnedAway = (report: Report) =>
  recordObservabilityProblem("reports", report, "rejected");

/* Reports Elysia refuses before a handler sees them: unreadable, or of another
 * shape. The hook is global, so the host's own routes are left out. */
const noteTurnedAway = (request: Request, error: unknown) => {
  const status = Number(
    error instanceof Object ? Reflect.get(error, "status") : Number.NaN,
  );
  if (!(status < HTTP_SERVER_ERROR) || request.method !== "POST") return;
  const name = /\/api\/observability\/(\w+)\/?$/u.exec(
    new URL(request.url).pathname,
  )?.[1];
  for (const [path, report] of Object.entries(REPORTS))
    if (path === name) turnedAway(report);
};

type RelayEnvironment = Record<string, string | undefined>;
export type ObservabilityRelayFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export type ManagedObservabilityRelayOptions = {
  endpoint: string;
  environment?: string;
  fetch?: ObservabilityRelayFetch;
  onCaptureError?: (error: unknown) => void;
  project: string;
  redact?: (value: string) => string;
  release?: string;
  serverErrors?: boolean;
  /** How long the platform may take to answer. Default 30 seconds. */
  timeoutMs?: number;
  token: string;
};

const BeaconEventSchema = t.Object({
  at: t.Optional(t.Number()),
  extra: t.Optional(t.Record(t.String(), t.Unknown())),
  level: t.Optional(
    t.Union([
      t.Literal("fatal"),
      t.Literal("error"),
      t.Literal("warning"),
      t.Literal("info"),
    ]),
  ),
  message: t.String({ maxLength: 16_384, minLength: 1 }),
  name: t.String({ maxLength: 255, minLength: 1 }),
  replayId: t.Optional(t.String({ format: "uuid" })),
  spanId: t.Optional(t.String({ maxLength: 64, minLength: 1 })),
  stack: t.Optional(t.String({ maxLength: 131_072 })),
  tags: t.Optional(t.Record(t.String(), t.String())),
  traceId: t.Optional(t.String({ maxLength: 64, minLength: 1 })),
});
const BeaconEnvelopeSchema = t.Object({
  environment: t.Optional(t.String({ maxLength: 64 })),
  events: t.Array(BeaconEventSchema, { maxItems: MAX_ERROR_EVENTS }),
  project: t.String({ format: "uuid" }),
  release: t.Optional(t.String({ maxLength: 255 })),
  v: t.Literal(1),
});
const ReplayEventSchema = t.Object({
  data: t.Unknown(),
  timestamp: t.Number(),
  type: t.Integer(),
});
const ReplayWireChunkSchema = t.Object({
  events: t.Array(ReplayEventSchema, { maxItems: MAX_REPLAY_EVENTS }),
  from: t.Integer({ minimum: 0 }),
  seq: t.Integer({ minimum: 0 }),
  to: t.Integer({ minimum: 0 }),
});
const ReplayManifestSchema = t.Object({
  chunkCount: t.Integer({ minimum: 0 }),
  durationMs: t.Integer({ minimum: 0 }),
  environment: t.Optional(t.String({ maxLength: 64 })),
  project: t.String({ format: "uuid" }),
  release: t.Optional(t.String({ maxLength: 255 })),
  replayId: t.String({ format: "uuid" }),
  startedAt: t.Integer({ minimum: 0 }),
});
const ReplayUploadSchema = t.Object({
  chunks: t.Array(ReplayWireChunkSchema, {
    maxItems: MAX_REPLAY_CHUNKS,
    minItems: 1,
  }),
  manifest: ReplayManifestSchema,
});
const WebVitalSchema = t.Object({
  at: t.Number({ minimum: 0 }),
  environment: t.Optional(t.String({ maxLength: 64 })),
  id: t.String({ maxLength: 255, minLength: 1 }),
  name: t.Union([
    t.Literal("LCP"),
    t.Literal("INP"),
    t.Literal("CLS"),
    t.Literal("FCP"),
    t.Literal("TTFB"),
    t.Literal("TBT"),
  ]),
  navigationType: t.String({ maxLength: 64, minLength: 1 }),
  path: t.String({ maxLength: 2_048, minLength: 1 }),
  project: t.String({ format: "uuid" }),
  rating: t.Union([
    t.Literal("good"),
    t.Literal("needs-improvement"),
    t.Literal("poor"),
  ]),
  release: t.Optional(t.String({ maxLength: 255 })),
  replayId: t.Optional(t.String({ format: "uuid" })),
  samplingRate: t.Number({ exclusiveMinimum: 0, maximum: 1 }),
  schemaVersion: t.Integer({ minimum: 1 }),
  sdkVersion: t.Optional(t.String({ maxLength: 64, minLength: 1 })),
  traceId: t.Optional(
    t.String({ maxLength: 64, minLength: 16, pattern: "^[a-fA-F0-9]+$" }),
  ),
  value: t.Number({ minimum: 0 }),
});

const normalizedEndpoint = (value: string) => {
  const endpoint = new URL(value);
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:")
    throw new Error("Observability endpoint must use HTTP or HTTPS");
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, "");
  endpoint.hash = "";
  endpoint.search = "";

  return endpoint;
};

const errorFrom = (value: unknown): Error =>
  value instanceof Error ? value : new Error(String(value));

/**
 * Promotes a reconciled handoff contradiction into the normal Issues pipeline.
 * Non-contradictory summaries are ignored, and the capture context excludes
 * evidence messages, references, external ids, and raw payloads.
 */
export const captureHandoffContradiction = async (
  capture: ErrorsCapture,
  summary: HandoffSummary,
  context: ErrorsCaptureContext = {},
) => {
  if (!summary.contradiction) return false;
  await capture(
    new Error("External handoff evidence contradicts authoritative outcome"),
    handoffErrorContext(summary, {
      ...context,
      level: context.level ?? "warning",
    }),
  );

  return true;
};

const redactContext = (
  value: unknown,
  redact: (value: string) => string,
  seen = new WeakSet<object>(),
): unknown => {
  if (typeof value === "string") return redact(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value))
    return value.map((item) => redactContext(item, redact, seen));

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      redactContext(item, redact, seen),
    ]),
  );
};

const environmentRedactor = (env: RelayEnvironment) => {
  const secrets = Object.entries(env)
    .filter(
      ([key, value]) =>
        value !== undefined &&
        value.length >= 8 &&
        /(DATABASE_URL|KEY|PASSWORD|SECRET|TOKEN)$/i.test(key),
    )
    .map(([, value]) => value!)
    .sort((left, right) => right.length - left.length);

  return (value: string) =>
    secrets.reduce(
      (redacted, secret) => redacted.replaceAll(secret, "[REDACTED]"),
      value,
    );
};

export const createManagedObservabilityRelay = (
  options: ManagedObservabilityRelayOptions,
) => {
  const endpoint = normalizedEndpoint(options.endpoint);
  const destination = (suffix: string) => {
    const target = new URL(endpoint);
    target.pathname = endpoint.pathname.replace(/\/+$/, "") + "/" + suffix;
    return target;
  };
  const doFetch: ObservabilityRelayFetch = options.fetch ?? globalThis.fetch;
  const redact = options.redact ?? ((value: string) => value);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ask = async (suffix: string, init: RequestInit, optional = false) => {
    const response = await doFetch(destination(suffix), {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok && !(optional && response.status === HTTP_NOT_FOUND))
      throw Object.assign(
        new Error(`Observability upstream responded ${response.status}`),
        { status: response.status },
      );

    return response;
  };
  /* Runs one exchange with the platform and notes how it went. */
  const noted = async <Result>(
    series: ObservabilityHealthSeries,
    key: string,
    exchange: () => Promise<Result>,
  ) => {
    const answered = startObservabilityWait(series);
    try {
      const result = await exchange();
      recordObservabilitySuccess(series, key);

      return result;
    } catch (error) {
      recordObservabilityFailure(series, key, error);
      throw error;
    } finally {
      answered();
    }
  };
  const upstream = (suffix: string, body: unknown) =>
    ask(suffix, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
  const relay = (report: Report, suffix: string, body: unknown) => {
    recordObservabilitySuccess("reports", report);

    return noted(report, "browser", () => upstream(suffix, body));
  };
  const sendServerError = async (
    value: unknown,
    context?: ErrorsCaptureContext,
  ) => {
    const error = errorFrom(value);
    await upstream("errors/ingest", {
      ...(options.environment ? { environment: options.environment } : {}),
      events: [
        {
          ...(context?.extra
            ? {
                extra: redactContext(context.extra, redact) as Record<
                  string,
                  unknown
                >,
              }
            : {}),
          level: context?.level ?? "error",
          message: redact(error.message),
          name: error.name,
          ...(context?.replayId ? { replayId: redact(context.replayId) } : {}),
          ...(context?.spanId ? { spanId: redact(context.spanId) } : {}),
          ...(error.stack ? { stack: redact(error.stack) } : {}),
          ...(context?.tags
            ? {
                tags: Object.fromEntries(
                  (Object.entries(context.tags) as Array<[string, string]>).map(
                    ([key, value]) => [key, redact(value)],
                  ),
                ),
              }
            : {}),
          ...(context?.traceId ? { traceId: redact(context.traceId) } : {}),
        },
      ],
      project: options.project,
      ...(options.release ? { release: options.release } : {}),
      v: 1,
    });
  };
  const captureServerError = (value: unknown, context?: ErrorsCaptureContext) =>
    noted("errors", "server", () => sendServerError(value, context));
  const serverBoundary =
    options.serverErrors === false
      ? new Elysia({ name: "@absolutejs/observability/server-errors-disabled" })
      : errorsPlugin({
          server: {
            capture: captureServerError,
            ...(options.onCaptureError
              ? { onCaptureError: options.onCaptureError }
              : {}),
          },
        });

  return (
    new Elysia({
      name: "@absolutejs/observability",
      prefix: "/api/observability",
    })
      .use(serverBoundary)
      .onError("global", ({ error, request, status }) => {
        noteTurnedAway(request, error);
        if (!(error instanceof ElysiaError) && !(error instanceof HTTPError))
          return status("Internal Server Error");

        return undefined;
      })
      .post(
        "/errors",
        { body: BeaconEnvelopeSchema },
        async ({ body, status }) => {
          if (body.project !== options.project) {
            turnedAway("errors");
            return status(
              HTTP_BAD_REQUEST,
              "Observability project does not match this runtime",
            );
          }
          try {
            await relay("errors", "errors/ingest", body);

            return { accepted: body.events.length, project: options.project };
          } catch {
            return status(HTTP_BAD_GATEWAY, "Error ingest is unavailable");
          }
        },
      )
      .post(
        "/replays",
        {
          body: ReplayUploadSchema,
          parse: async ({ request, status }) => {
            const encoding = request.headers
              .get("content-encoding")
              ?.trim()
              .toLowerCase();
            if (!encoding || encoding === "identity") return;
            if (encoding !== "gzip")
              return status(415, "Unsupported replay encoding");
            try {
              return await replayBody(request);
            } catch {
              return status(400, "Invalid or oversized replay body");
            }
          },
        },
        async ({ body, status }) => {
          if (body.manifest.project !== options.project) {
            turnedAway("replays");
            return status(
              HTTP_BAD_REQUEST,
              "Replay project does not match this runtime",
            );
          }
          try {
            await relay("replays", "replays/ingest", body);

            return {
              accepted: body.chunks.length,
              replayId: body.manifest.replayId,
            };
          } catch {
            return status(HTTP_BAD_GATEWAY, "Replay ingest is unavailable");
          }
        },
      )
      .post(
        "/diagnostics",
        { body: t.Object({ bundle: t.Unknown() }) },
        async ({ body, status }) => {
          if (
            new TextEncoder().encode(JSON.stringify(body)).byteLength >
            MAX_DIAGNOSTIC_BYTES
          ) {
            turnedAway("support");
            return status(413, "Support report exceeds the configured limit");
          }
          const candidate = body.bundle as Partial<SupportBundle>;
          if (
            candidate.archive === undefined ||
            candidate.manifest?.project !== options.project ||
            !Array.isArray(candidate.markers)
          ) {
            turnedAway("support");
            return status(HTTP_BAD_REQUEST, "Support report is invalid");
          }
          let bundle: SupportBundle;
          try {
            bundle = createSupportBundle({
              archive: candidate.archive,
              ...(candidate.context === undefined
                ? {}
                : { context: candidate.context }),
              ...(candidate.manifest.expiresAt === undefined
                ? {}
                : { expiresAt: candidate.manifest.expiresAt }),
              ...(candidate.correlations?.issueFingerprints === undefined
                ? {}
                : {
                    issueFingerprints: candidate.correlations.issueFingerprints,
                  }),
              markers: candidate.markers,
              ...(candidate.correlations?.traceIds === undefined
                ? {}
                : { traceIds: candidate.correlations.traceIds }),
            });
          } catch {
            turnedAway("support");
            return status(422, "Support report failed its privacy audit");
          }
          try {
            await relay("support", "diagnostics/ingest", { bundle });
            return { accepted: 1, id: bundle.manifest.id };
          } catch {
            return status(
              HTTP_BAD_GATEWAY,
              "Support report ingest is unavailable",
            );
          }
        },
      )
      /* What the browser package should record, from the platform's
       * settings for this project: the token stays here, on the server. */
      .get("/config", async ({ status }) => {
        try {
          const settings = await noted("settings", "read", async () => {
            /* An older platform has no settings: the app's own apply. */
            const response = await ask(
              "config",
              { headers: { authorization: `Bearer ${options.token}` } },
              true,
            );

            return response.ok
              ? ((await response.json()) as Record<string, unknown>)
              : null;
          });

          return (
            settings ??
            status(HTTP_BAD_GATEWAY, "Observability settings are unavailable")
          );
        } catch {
          return status(
            HTTP_BAD_GATEWAY,
            "Observability settings are unavailable",
          );
        }
      })
      .post("/vitals", { body: WebVitalSchema }, async ({ body, status }) => {
        if (body.project !== options.project) {
          turnedAway("vitals");
          return status(
            HTTP_BAD_REQUEST,
            "Web Vital project does not match this runtime",
          );
        }
        try {
          await relay("vitals", "vitals/ingest", body);

          return { accepted: 1, project: options.project };
        } catch {
          return status(HTTP_BAD_GATEWAY, "Web Vital ingest is unavailable");
        }
      })
  );
};

export const createManagedObservabilityRelayFromEnv = (
  env: RelayEnvironment = process.env,
) => {
  const endpoint = env.ABSOLUTE_OBSERVABILITY_ENDPOINT?.trim();
  const project = env.ABSOLUTE_PROJECT_ID?.trim();
  const token = env.ABSOLUTE_OBSERVABILITY_TOKEN?.trim();
  if (!endpoint || !project || !token)
    throw new Error(
      "ABSOLUTE_OBSERVABILITY_ENDPOINT, ABSOLUTE_PROJECT_ID, and ABSOLUTE_OBSERVABILITY_TOKEN are required",
    );

  const release = env.RELEASE_ID?.trim() || env.GIT_SHA?.trim();

  return createManagedObservabilityRelay({
    endpoint,
    environment: env.NODE_ENV?.trim() || "development",
    project,
    redact: environmentRedactor(env),
    ...(release ? { release } : {}),
    token,
  });
};

export type ManagedObservabilityRelay = ReturnType<
  typeof createManagedObservabilityRelay
>;
