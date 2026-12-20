/**
 * `@absolutejs/observability/health` — the relay's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * Only problem reports are public: people press that button themselves.
 *
 *   const checker = createHealthChecker({
 *     checks: createObservabilityHealthChecks(),
 *   });
 *
 * Nothing to wire, and quiet is never broken. The errors, replays and vitals
 * themselves don't matter here, only whether they reach the platform.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  observabilityCounts,
  observabilityHealthEvents,
  observabilityWaitingSince,
  type ObservabilityFailureKind,
  type ObservabilityHealthEvent,
  type ObservabilityHealthSeries,
} from "./healthLog";

export {
  clearObservabilityHealthLog,
  type ObservabilityHealthEvent,
} from "./healthLog";

export type ObservabilityHealthCheckName =
  | "observability_errors"
  | "observability_replays"
  | "observability_vitals"
  | "observability_support"
  | "observability_settings"
  | "observability_browser_reports";

export type ObservabilityHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  A refused token fails at once. */
  failAfter?: number;
  /** Share of attempts failing that warns. Default 0.01. */
  warnShare?: number;
  /** Share of browser reports turned away that warns. Default 0.5. */
  warnRefusedShare?: number;
  /** Something unanswered for this long warns. Default 1 min. */
  stuckAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly ObservabilityHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<ObservabilityHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/observability";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
const DEFAULT_WARN_REFUSED = 0.5;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* Fewer reports say little about a share. */
const MANY_TO_JUDGE = 20;

/* This stays until someone acts, so one is enough. */
const LASTING: ObservabilityHealthEvent["kind"] = "credentials";
const REASONS: Partial<Record<ObservabilityFailureKind, string>> = {
  busy: ": it is turning requests away",
  credentials: ": the project token is refused",
  down: ": it can't be reached",
  rejected: ": it refuses what is sent",
  timeout: ": it doesn't answer in time",
};

/* Each is judged by itself, so a busy one can't hide another. */
const REPORT_KINDS = [
  { key: "errors", what: "error reports" },
  { key: "replays", what: "replays" },
  { key: "vitals", what: "page speed measurements" },
  { key: "support", what: "problem reports" },
] as const;

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly ObservabilityHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

const reason = (events: readonly ObservabilityHealthEvent[]) => {
  const [first] = events;

  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createObservabilityHealthChecks = (
  options: ObservabilityHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
  const warnRefused = options.warnRefusedShare ?? DEFAULT_WARN_REFUSED;
  const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: ObservabilityHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(check()),
      describe: {
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: ObservabilityHealthSeries,
    words: { failed: string; working: string },
  ) => {
    const since = now() - windowMs;
    const events = observabilityHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const steps = [...new Set(events.map((event) => event.key))].map((key) => {
      const own = events.filter((event) => event.key === key);
      const counts = observabilityCounts(series, key, since);

      return {
        counts,
        failures: own.filter((event) => !event.ok),
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = steps.toSorted((a, b) => b.row.length - a.row.length);
    const stuck = observabilityWaitingSince(series).filter(
      (startedAt) => now() - startedAt >= stuckAfterMs,
    ).length;
    const observed = {
      failures: steps.reduce((sum, step) => sum + step.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      stuck,
      successes: steps.reduce((sum, step) => sum + step.counts.ok, 0),
      windowMs,
    };
    const lasting = worst.find(({ row }) => row.at(-1)?.kind === LASTING);
    if (lasting)
      return verdict(
        "fail",
        `${words.failed}${reason(lasting.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${plural(longest.row.length, "time")} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (step: (typeof steps)[number]) =>
      `${words.failed} ${plural(step.counts.failed, "time")} in the last ${windowMs / MINUTE} min${reason(step.failures)}`;
    const broken = steps.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    const some = steps.find(
      ({ failures, share }) => failures.length > 0 && share >= warnShare,
    );
    if (some) return verdict("warn", message(some), observed);
    if (stuck > 0)
      return verdict(
        "warn",
        `${words.failed}: ${stuck} unanswered for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
        observed,
      );

    return verdict("pass", words.working, observed);
  };

  add(
    "observability_errors",
    {
      impact: "degraded",
      summary:
        "Errors in the app don't reach the platform, so problems go unseen and no alert is sent.",
      title: "Error tracking",
    },
    () =>
      judge("errors", {
        failed: "Sending errors to the platform failed",
        working: "Errors reach the platform",
      }),
  );

  add(
    "observability_replays",
    {
      impact: "degraded",
      summary: "Recordings of visits don't reach the platform.",
      title: "Session replay",
    },
    () =>
      judge("replays", {
        failed: "Sending replays to the platform failed",
        working: "Replays reach the platform",
      }),
  );

  add(
    "observability_vitals",
    {
      impact: "degraded",
      summary: "Page speed measurements don't reach the platform.",
      title: "Page speed measurements",
    },
    () =>
      judge("vitals", {
        failed: "Sending page speed measurements to the platform failed",
        working: "Page speed measurements reach the platform",
      }),
  );

  add(
    "observability_support",
    {
      audience: "public",
      impact: "degraded",
      summary: "People who report a problem from the app get an error instead.",
      title: "Problem reports",
    },
    () =>
      judge("support", {
        failed: "Sending problem reports failed",
        working: "Problem reports can be sent",
      }),
  );

  add(
    "observability_settings",
    {
      impact: "degraded",
      summary:
        "The settings for what to record can't be read, so the app's own apply: a choice made on the platform, such as hiding text in recordings, isn't followed.",
      title: "Recording settings",
    },
    () =>
      judge("settings", {
        failed: "Reading the recording settings failed",
        working: "The recording settings can be read",
      }),
  );

  add(
    "observability_browser_reports",
    {
      impact: "degraded",
      summary:
        "Most of what browsers send isn't accepted. The app's pages may be built for another project, or with another version of this package.",
      title: "Reports from browsers",
    },
    () => {
      // Anyone can send nonsense, so this says what to look at and never fails.
      const since = now() - windowMs;
      const kinds = REPORT_KINDS.map(({ key, what }) => {
        const { failed, ok } = observabilityCounts("reports", key, since);

        return { refused: failed, total: failed + ok, what };
      }).toSorted(
        (a, b) =>
          b.refused / Math.max(1, b.total) - a.refused / Math.max(1, a.total),
      );
      const observed = {
        accepted: kinds.reduce(
          (sum, kind) => sum + kind.total - kind.refused,
          0,
        ),
        refused: kinds.reduce((sum, kind) => sum + kind.refused, 0),
        windowMs,
      };
      const worst = kinds.find(
        ({ refused, total }) =>
          total >= MANY_TO_JUDGE && refused / total >= warnRefused,
      );

      return worst
        ? verdict(
            "warn",
            `${worst.refused} of ${worst.total} ${worst.what} from browsers were turned away in the last ${windowMs / MINUTE} min`,
            observed,
          )
        : verdict("pass", "Reports from browsers are accepted", observed);
    },
  );

  return checks;
};
