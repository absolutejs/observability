const from = "@absolutejs/observability";
const targets = [
  ...[
    "createManagedObservability",
    "withRemoteSettings",
    "connectManagedSupportReport",
  ].map((name) => ({ from, name })),
  ...[
    "createManagedObservabilityRelay",
    "createManagedObservabilityRelayFromEnv",
    "captureHandoffContradiction",
  ].map((name) => ({ from: from + "/elysia", name })),
  { from: from + "/health", name: "createObservabilityHealthChecks" },
];
function inspectObservability(r, { absent, unknown }) {
  const { call: c, errors, pending, warnings, get, prod } = r;
  const second = (k) => c.argumentLiteral(1, k);
  const text = (v) => typeof v === "string" && !!v.trim();
  const ratio = (v) => Number.isFinite(v) && v >= 0 && v <= 1;
  const flag = (v) => typeof v === "boolean";
  function check(k, v, test, optional = true) {
    if (v === unknown) pending.add(k);
    else if (!(optional && v === absent) && !test(v)) errors.add("Check " + k);
  }
  function project(k) {
    check(
      k,
      get(k),
      (v) => text(v) && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(v),
      false,
    );
  }
  function timer(k) {
    r.limit(k);
    r.range(k, 2147483647);
  }
  function endpoint(k, relative = false) {
    r.endpoint(k, relative);
    const v = get(k);
    if (!text(v)) return;
    if (/[\\\r\n]/.test(v)) errors.add("Check " + k + " path");
    if (!relative && /[?#]/.test(v))
      errors.add("Remove query and fragment from " + k);
    if (relative && prod && !v.startsWith("/"))
      warnings.add("Verify the destination is an approved relay for " + k);
  }
  if (c.name === "createObservabilityHealthChecks") {
    for (const k of ["windowMs", "stuckAfterMs", "failAfter"]) r.limit(k);
    r.limit("graceMs", 0);
    r.callback("now", true);
    r.optionalText("group");
    for (const k of ["warnShare", "warnRefusedShare"]) check(k, get(k), ratio);
    return;
  }
  if (c.name === "captureHandoffContradiction") {
    check("capture", c.argumentCallback(0), (v) => v === true, false);
    check("contradiction", second("contradiction"), flag, false);
    return;
  }
  if (c.name === "connectManagedSupportReport") {
    r.required("$self");
    const enabled = c.argumentFactoryLiteral(0, "support");
    if (enabled === false) warnings.add("Support is disabled on this client");
    check("tagName", second("tagName"), text);
    return;
  }
  const env = c.name === "createManagedObservabilityRelayFromEnv";
  if (env || c.name === "createManagedObservabilityRelay") {
    if (env && get("$self") === absent) {
      pending.add("server environment");
      return;
    }
    const key = env ? "ABSOLUTE_OBSERVABILITY_TOKEN" : "token",
      dest = env ? "ABSOLUTE_OBSERVABILITY_ENDPOINT" : "endpoint";
    project(env ? "ABSOLUTE_PROJECT_ID" : "project");
    r.text(key);
    r.text(dest);
    endpoint(dest);
    if (prod && text(get(key)))
      warnings.add("Load relay credentials from a secret source");
    if (!env) {
      for (const k of ["fetch", "redact", "onCaptureError"])
        r.callback(k, true);
      check("serverErrors", get("serverErrors"), flag);
      timer("timeoutMs");
      r.optionalText("environment");
      r.optionalText("release");
    }
    return;
  }
  project("project");
  r.optionalText("release");
  r.optionalText("environment");
  if (get("token") !== absent) {
    if (get("token") === unknown && !c.envKey?.("token"))
      pending.add("browser credentials");
    else errors.add("Keep token on the server");
  }
  const keys = [
    "signals",
    "vitals",
    "maskAllInputs",
    "maskAllText",
    "recordCanvas",
    "replay",
  ];
  for (const k of keys) check(k, get(k), flag);
  check("sampleRate", get("sampleRate"), ratio);
  for (const k of [
    "supportContext",
    "supportIssueFingerprints",
    "supportTraceIds",
  ])
    r.callback(k, true);
  timer("flushIntervalMs");
  r.limit("maxBatch");
  for (const k of ["support", "remoteSettings"]) {
    const v = get(k);
    if (v === absent || flag(v) || !r.object(k)) continue;
    endpoint(k + ".endpoint", true);
    if (k === "support") {
      timer("support.expiresInMs");
      timer("support.maxDurationMs");
      check(
        "support.propagateDiagnosticId",
        get("support.propagateDiagnosticId"),
        flag,
      );
      if (prod && get("support.propagateDiagnosticId") === true)
        warnings.add("Review diagnostic ID propagation");
    } else timer("remoteSettings.timeoutMs");
  }
  const merge = c.name === "withRemoteSettings";
  if (merge) {
    if (c.argumentLiteral(1) === absent) errors.add("Supply remote settings");
    for (const k of [...keys, "support"]) check(k, second(k), flag);
    for (const k of ["sampleRate", "replaySampleRate"])
      check(k, second(k), ratio);
  }
  const effective = (k) => (merge && second(k) !== absent ? second(k) : get(k));
  if (prod && effective("replay") !== false) {
    if (effective("maskAllInputs") === false)
      errors.add("Enable maskAllInputs for production replay");
    if (effective("maskAllText") === false)
      warnings.add("Review unmasked page text");
    if (effective("recordCanvas") === true)
      warnings.add("Review consent for canvas capture");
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
