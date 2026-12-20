import { beforeEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import type { DiagnosticArchive } from "@absolutejs/diagnostics";
import { createSupportBundle } from "@absolutejs/diagnostics/support";
import { createManagedObservabilityRelay } from "../src/elysia";
import {
  clearObservabilityHealthLog,
  createObservabilityHealthChecks,
  type ObservabilityHealthCheckName,
  type ObservabilityHealthOptions,
} from "../src/health";
import {
  observabilityFailureKind,
  recordObservabilityProblem,
  recordObservabilitySuccess,
  startObservabilityWait,
} from "../src/healthLog";

const PROJECT = "6756f6d7-8e09-4ef9-b445-ed07092748ac";
const OTHER = "874e7e96-fd31-4182-af85-534661c9ba6d";
const MINUTE = 60_000;

const run = async (
  name: ObservabilityHealthCheckName,
  options: ObservabilityHealthOptions = {},
) => {
  const check = createObservabilityHealthChecks({
    graceMs: 0,
    ...options,
  }).find((candidate) => candidate.name === name);
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};
const status = async (
  name: ObservabilityHealthCheckName,
  options?: ObservabilityHealthOptions,
) => (await run(name, options)).status;
const later = (ms: number) => ({ now: () => Date.now() + ms });

type Answer = (url: string, init?: RequestInit) => Promise<Response>;
const answer =
  (code: number): Answer =>
  async () =>
    Response.json({}, { status: code });
const app = (
  fetch: Answer,
  options: { redact?: (text: string) => string; timeoutMs?: number } = {},
) =>
  createManagedObservabilityRelay({
    endpoint: "https://platform.test/observability",
    fetch: (input, init) => fetch(String(input), init),
    project: PROJECT,
    token: "secret-token",
    ...options,
  });

const errors = (project = PROJECT) => ({
  events: [{ message: "private text", name: "Error" }],
  project,
  v: 1,
});
const vitals = (project = PROJECT) => ({
  at: 1,
  id: "v1",
  name: "LCP",
  navigationType: "navigate",
  path: "/private",
  project,
  rating: "good",
  samplingRate: 1,
  schemaVersion: 1,
  value: 1,
});
const replays = (project = PROJECT) => ({
  chunks: [{ events: [], from: 0, seq: 0, to: 1 }],
  manifest: {
    chunkCount: 1,
    durationMs: 1,
    project,
    replayId: OTHER,
    startedAt: 1,
  },
});
type Relay = { handle: (request: Request) => Promise<Response> | Response };
const post = async (relay: Relay, path: string, body: unknown) =>
  relay.handle(
    new Request(`http://site.test/api/observability/${path}`, {
      body: typeof body === "string" ? body : JSON.stringify(body),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
  );
const settings = async (relay: Relay) =>
  relay.handle(new Request("http://site.test/api/observability/config"));
const times = async (count: number, act: () => Promise<unknown>) => {
  for (let index = 0; index < count; index += 1) await act();
};

beforeEach(clearObservabilityHealthLog);

describe("observability health checks", () => {
  test("pass when nothing has happened, and when reports get through", async () => {
    const pass = async () => {
      for (const check of createObservabilityHealthChecks({ graceMs: 0 }))
        expect((await check.check()).status).toBe("pass");
    };
    await pass();
    const relay = app(answer(200));
    expect((await post(relay, "errors", errors())).status).toBe(200);
    expect((await post(relay, "replays", replays())).status).toBe(200);
    expect((await post(relay, "vitals", vitals())).status).toBe(200);
    expect((await settings(relay)).status).toBe(200);
    await pass();
    for (const name of [
      "observability_errors",
      "observability_replays",
      "observability_vitals",
      "observability_settings",
    ] as const)
      expect((await run(name)).observed).toMatchObject({ successes: 1 });
    expect((await run("observability_browser_reports")).observed).toMatchObject(
      { accepted: 3, refused: 0 },
    );
  });

  test("describe themselves: only problem reports are public", () => {
    const described = new Map(
      createObservabilityHealthChecks({
        describe: { observability_replays: { title: "Recordings" } },
        exclude: ["observability_vitals"],
        group: "Support",
      }).map((check) => [check.name, check.describe]),
    );
    expect(described.has("observability_vitals")).toBe(false);
    expect(described.get("observability_support")).toMatchObject({
      audience: "public",
      group: "Support",
      source: "@absolutejs/observability",
      title: "Problem reports",
    });
    for (const [name, description] of described)
      if (name !== "observability_support") {
        expect(description?.audience).toBe("team");
        expect(description).not.toHaveProperty("group");
      }
    expect(described.get("observability_replays")?.title).toBe("Recordings");
  });

  test("pass during the grace period, and forget old failures", async () => {
    for (let index = 0; index < 3; index += 1)
      recordObservabilityProblem("errors", "server", "down");
    const result = await run("observability_errors", { graceMs: MINUTE });
    expect(result.status).toBe("pass");
    expect(result.observed?.wouldBe).toBe("fail");
    expect(await status("observability_errors")).toBe("fail");
    expect(await status("observability_errors", later(10 * MINUTE))).toBe(
      "pass",
    );
  });

  test("the platform being down fails what it takes, and only that", async () => {
    const relay = app(async (url) =>
      Response.json({}, { status: url.includes("replays") ? 503 : 200 }),
    );
    await times(2, () => post(relay, "replays", replays()));
    expect(await status("observability_replays")).toBe("warn");
    expect((await post(relay, "replays", replays())).status).toBe(502);
    await post(relay, "vitals", vitals());
    const result = await run("observability_replays");
    expect(result).toMatchObject({
      message:
        "Sending replays to the platform failed 3 times in a row: it can't be reached",
      status: "fail",
    });
    expect(JSON.stringify(result)).not.toMatch(
      /private|secret|platform\.test/u,
    );
    expect(await status("observability_vitals")).toBe("pass");
  });

  test("a refused token fails at once, until something gets through", async () => {
    let code = 401;
    const relay = app(async () => Response.json({}, { status: code }));
    await post(relay, "vitals", vitals());
    expect(await run("observability_vitals")).toMatchObject({
      message:
        "Sending page speed measurements to the platform failed: the project token is refused",
      status: "fail",
    });
    code = 200;
    await post(relay, "vitals", vitals());
    expect(await status("observability_vitals")).not.toBe("fail");
  });

  test("errors on the server count apart from errors in browsers", async () => {
    const relay = app(async (_url, init) => {
      const body = String(init?.body);

      return Response.json({}, { status: body.includes("boom") ? 500 : 200 });
    });
    const site = new Elysia().use(relay).get("/boom", () => {
      throw new Error("boom");
    });
    await times(3, async () => {
      await site.handle(new Request("http://site.test/boom"));
      await post(site, "errors", errors());
    });
    expect(await status("observability_errors")).toBe("fail");
  });

  test("a redactor that throws loses the error, so it fails", async () => {
    const site = new Elysia()
      .use(
        app(answer(200), {
          redact: () => {
            throw new Error("secret");
          },
        }),
      )
      .get("/boom", () => {
        throw new Error("boom");
      });
    await times(3, async () =>
      site.handle(new Request("http://site.test/boom")),
    );
    const result = await run("observability_errors");
    expect(result.status).toBe("fail");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  test("a platform that doesn't answer is given up on", async () => {
    const relay = app(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
      { timeoutMs: 5 },
    );
    expect((await post(relay, "vitals", vitals())).status).toBe(502);
    await times(2, () => post(relay, "vitals", vitals()));
    expect((await run("observability_vitals")).message).toBe(
      "Sending page speed measurements to the platform failed 3 times in a row: it doesn't answer in time",
    );
  });

  test("warn about an answer that is still awaited", async () => {
    const answered = startObservabilityWait("errors");
    expect(await status("observability_errors")).toBe("pass");
    expect(await status("observability_errors", later(2 * MINUTE))).toBe(
      "warn",
    );
    answered();
    expect(await status("observability_errors", later(2 * MINUTE))).toBe(
      "pass",
    );
  });

  test("settings: an older platform has none, an unreadable answer fails", async () => {
    const older = app(answer(404));
    expect((await settings(older)).status).toBe(502);
    await times(3, () => settings(older));
    expect(await status("observability_settings")).toBe("pass");
    const broken = app(async () => new Response("<html>"));
    await times(3, () => settings(broken));
    expect(await status("observability_settings")).toBe("fail");
  });

  test("problem reports that can't be sent fail, and bad ones never do", async () => {
    const archive: DiagnosticArchive = {
      console: [],
      manifest: {
        cacheDisabled: false,
        completeness: "in-page-partial",
        consoleEntries: 0,
        endedAt: 2,
        id: OTHER,
        maxBytes: 1_000,
        networkEntries: 0,
        preserveLog: true,
        project: PROJECT,
        redacted: true,
        startedAt: 1,
        truncation: { bodies: 0, console: 0, network: 0 },
      },
      network: [],
      version: 1,
    };
    const bundle = createSupportBundle({ archive });
    const relay = app(answer(404));
    const first = await post(relay, "diagnostics", { bundle });
    expect(first.status).toBe(502);
    await times(2, () => post(relay, "diagnostics", { bundle }));
    expect(await status("observability_support")).toBe("fail");

    clearObservabilityHealthLog();
    await times(3, () => post(relay, "diagnostics", { bundle: {} }));
    expect(await status("observability_support")).toBe("pass");
    expect((await run("observability_browser_reports")).observed).toMatchObject(
      { refused: 3 },
    );
  });

  test("pages built for another project warn, and never fail", async () => {
    const relay = app(answer(200));
    await times(19, () => post(relay, "errors", errors(OTHER)));
    expect(await status("observability_browser_reports")).toBe("pass");
    await post(relay, "errors", errors(OTHER));
    // Busy vitals don't hide it.
    await times(40, () => post(relay, "vitals", vitals()));
    expect(await run("observability_browser_reports")).toMatchObject({
      message:
        "20 of 20 error reports from browsers were turned away in the last 5 min",
      status: "warn",
    });
    expect(await status("observability_errors")).toBe("pass");
  });

  test("reports of another shape are counted, the host's own routes aren't", async () => {
    const site = new Elysia()
      .use(app(answer(200)))
      .post("/errors", ({ status: reply }) => reply(400, "no"));
    expect((await post(site, "vitals", {})).status).toBe(422);
    expect((await post(site, "errors", "not json")).status).toBe(400);
    await post(site, "replays", replays(OTHER));
    await post(site, "vitals", vitals(OTHER));
    await site.handle(
      new Request("http://site.test/errors", { method: "POST" }),
    );
    await post(site, "elsewhere", {});
    expect((await run("observability_browser_reports")).observed).toMatchObject(
      { accepted: 0, refused: 4 },
    );
  });

  test("half of many failing is broken, and a few only warn", async () => {
    for (let index = 0; index < 10; index += 1) {
      recordObservabilityProblem("replays", "browser", "rejected");
      recordObservabilitySuccess("replays", "browser");
    }
    expect(await status("observability_replays")).toBe("fail");
    clearObservabilityHealthLog();
    recordObservabilityProblem("replays", "browser", "rejected");
    for (let index = 0; index < 50; index += 1)
      recordObservabilitySuccess("replays", "browser");
    expect(await status("observability_replays")).toBe("warn");
  });

  test("tell failures apart", () => {
    const of = (code: number) => observabilityFailureKind({ status: code });
    expect([401, 403, 408, 413, 429, 502].map(of)).toEqual([
      "credentials",
      "credentials",
      "timeout",
      "rejected",
      "busy",
      "down",
    ]);
    expect(
      observabilityFailureKind(
        new Error("x", { cause: { code: "ECONNREFUSED" } }),
      ),
    ).toBe("down");
  });
});
