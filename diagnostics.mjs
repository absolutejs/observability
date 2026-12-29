// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createManagedObservabilityRelay",
    from: "@absolutejs/observability/elysia",
    fields: {
      endpoint: "string",
      environment: "string",
      fetch: "function",
      onCaptureError: "function",
      project: "string",
      redact: "function",
      release: "string",
      serverErrors: "boolean",
      timeoutMs: "number",
      token: "string",
    },
  },
  {
    name: "createManagedObservability",
    from: "@absolutejs/observability",
    fields: {
      environment: "string",
      project: "string",
      release: "string",
      sampleRate: "number",
      signals: "boolean",
      vitals: "boolean",
      replay: "boolean",
      supportContext: "function",
      supportIssueFingerprints: "function",
      supportTraceIds: "function",
      maskAllInputs: "boolean",
      maskAllText: "boolean",
      recordCanvas: "boolean",
      flushIntervalMs: "number",
      maxBatch: "number",
    },
  },
];
function inspectObservability(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (["project"].includes(key) && !(value.trim().length > 0))
      errors.add("Use nonblank text for " + key);
    if (
      ["timeoutMs", "maxBatch"].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
    if (["sampleRate"].includes(key) && !(value >= 0 && value <= 1))
      errors.add("Use a ratio from 0 to 1 for " + key);
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "observability diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectObservability);
  },
};
