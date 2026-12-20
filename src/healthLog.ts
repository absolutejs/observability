// What the relay saw while it ran, for the checks in
// `@absolutejs/observability/health`: passing reports on to the platform, and
// the reports it turned away.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Nothing from a report is kept.

export type ObservabilityHealthSeries =
  "errors" | "replays" | "reports" | "settings" | "support" | "vitals";

/** A failure's meaning. Refused credentials last until someone acts. */
export type ObservabilityFailureKind =
  "credentials" | "busy" | "timeout" | "down" | "rejected" | "error";

export type ObservabilityHealthEvent = {
  at: number;
  /** The part, so each is judged by itself. Never anything from a report. */
  key: string;
  kind: ObservabilityFailureKind | "success";
  ok: boolean;
};

export type ObservabilityHealthCounts = { failed: number; ok: number };

type ObservabilityHealthLog = {
  /** Every outcome by minute: events are spaced and capped, shares are not. */
  counts: Map<string, Map<number, ObservabilityHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<ObservabilityHealthSeries, ObservabilityHealthEvent[]>;
  waiting: Map<
    symbol,
    { series: ObservabilityHealthSeries; startedAt: number }
  >;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/observability/health-log");

const isLog = (value: unknown): value is ObservabilityHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "counts") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: ObservabilityHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
    waiting: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const count = (
  name: string,
  added: Partial<ObservabilityHealthCounts>,
  when: number,
) => {
  const minutes = log.counts.get(name) ?? new Map();
  log.counts.set(name, minutes);
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (
  series: ObservabilityHealthSeries,
  event: ObservabilityHealthEvent,
) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordObservabilitySuccess = (
  series: ObservabilityHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordObservabilityProblem = (
  series: ObservabilityHealthSeries,
  key: string,
  kind: ObservabilityFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
/* A fetch often wraps the reason it failed. */
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);

  return chain;
};

const kindOf = (error: unknown): ObservabilityFailureKind => {
  const text = ["name", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  if (status === 401 || status === 403 || /unauthori[sz]ed/iu.test(text))
    return "credentials";
  if (
    status === 429 ||
    /EMFILE|ENFILE/u.test(text) ||
    /rate.?limit|too many (?:requests|clients|connections)/iu.test(text)
  )
    return "busy";
  if (status === 408 || /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text))
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|fetch failed|unable to connect|connection (?:closed|ended|terminated)|CONNECTION_/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";

  return "error";
};

/** The first cause that says more than "it failed". */
export const observabilityFailureKind = (
  error: unknown,
): ObservabilityFailureKind =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordObservabilityFailure = (
  series: ObservabilityHealthSeries,
  key: string,
  error: unknown,
) => recordObservabilityProblem(series, key, observabilityFailureKind(error));

/** Note that something started; call the result when it is over. */
export const startObservabilityWait = (series: ObservabilityHealthSeries) => {
  const wait = Symbol(series);
  log.waiting.set(wait, { series, startedAt: Date.now() });

  return () => void log.waiting.delete(wait);
};

export const observabilityCounts = (
  series: ObservabilityHealthSeries,
  key: string,
  since: number,
) => {
  const total: ObservabilityHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }

  return total;
};

export const observabilityWaitingSince = (series: ObservabilityHealthSeries) =>
  [...log.waiting.values()]
    .filter((wait) => wait.series === series)
    .map((wait) => wait.startedAt);

export const observabilityHealthEvents = (
  series: ObservabilityHealthSeries,
) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearObservabilityHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
  log.waiting.clear();
};
