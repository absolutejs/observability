# @absolutejs/observability

Managed browser observability for AbsoluteJS applications. It composes
`@absolutejs/beacon`, `@absolutejs/replay`, and `@absolutejs/diagnostics`, correlates every captured issue
with its privacy-masked session tail, and sends both through a same-origin
Elysia relay. The relay also composes `@absolutejs/errors/elysia`: thrown
server exceptions, sanitized handled 5xx responses, and unexplained returned
5xx responses enter the same project-fenced issue history with a safe trace id.
Its dormant Support Mode lets a user explicitly record, review, and send a
privacy-audited support bundle without exposing the project write credential.

## Relay compatibility

Use 0.8.4 or later for Chromium replay uploads. The relay accepts JSON and gzip-compressed JSON. Compressed replay bodies and their expanded JSON each have a 5,000,000-byte limit. The configured endpoint may include a project path or just an origin. Use the final upstream URL because the relay rejects redirects.

## Browser and server correlation

The browser receives only its non-secret project id. The relay reads the
project-scoped destination and write credential from the server environment.
Server error messages, stacks, tags, and context are redacted against
secret-shaped environment values before leaving the workload, then redacted
again by the control plane before persistence.

## Quick start

```ts
import {
  connectManagedSupportReport,
  createManagedObservability,
} from "@absolutejs/observability";

const observability = createManagedObservability({
  project: "6756f6d7-8e09-4ef9-b445-ed07092748ac",
});

// Optional native UI; the recorder remains dormant until the user clicks Start.
connectManagedSupportReport(observability);
```

Place the framework-neutral element anywhere in the application:

```html
<absolute-support-report></absolute-support-report>
```

```ts
import { createManagedObservabilityRelayFromEnv } from "@absolutejs/observability/elysia";

new Elysia().use(createManagedObservabilityRelayFromEnv());
```

Mount the relay before application routes. Its manifest declares the
`server-boundary` placement, so the hosted AbsoluteJS.ai platform does this automatically and
the error hook observes every generated handler.

## Settings from the platform

On the hosted platform, what an app records is chosen on its Issues page, not
in its code. The browser package reads those settings from the relay's
`GET /api/observability/config` (the relay asks the platform with the runtime's
token, which never reaches the browser), and they win over the options passed
to `createManagedObservability`:

- session replay on or off, and how many sessions it records
- input masking, text masking, and canvas recording
- page speed and signals
- how many visitors report at all
- whether the `<absolute-support-report>` button shows

Errors are captured from the first moment as before. Replay starts once the
settings are read, so its privacy choices apply from the first frame; if the
platform doesn't answer within 3 seconds the app's own options apply.

```ts
createManagedObservability({
  project,
  remoteSettings: { timeoutMs: 1500 }, // or false: only these options
});
```

The platform also drops whatever is turned off as it arrives, so an older
version of this package stops sending it too; only the privacy and sampling
choices need this version.

## Support Mode

Applications can use the UI or the headless controller:

```ts
observability.support?.start("Apple Pay did not complete");
observability.support?.mark("wallet sheet opened");
observability.support?.mark("payment failed");
const bundle = await observability.support?.stop();
await observability.support?.send();
```

A report says which page it was sent from (without the address's query or
fragment) and which browser; `supportContext` adds to that, and wins when it
names the same field.

The support-session id joins the redacted HAR and console timeline to Replay,
Beacon issues, release/environment metadata, and request-level trace ids. Replay
is flushed before the bundle is forwarded. The same-origin relay re-creates and
re-audits the bundle before authenticating it to the project boundary.

## Agent handoff contradictions

`captureHandoffContradiction()` promotes a contradictory
`@absolutejs/handoff` summary into the same Issues pipeline at warning severity.
It ignores non-contradictory summaries and excludes evidence messages,
references, external ids, and raw payloads.

## Server configuration

Required server environment:

- `ABSOLUTE_OBSERVABILITY_ENDPOINT`
- `ABSOLUTE_OBSERVABILITY_TOKEN`
- `ABSOLUTE_PROJECT_ID`

Inputs are masked by default. Add `class="rr-block"` to elements that must
never be recorded.

The relay gives the platform 30 seconds to answer (`timeoutMs`).

## Health checks

`@absolutejs/observability/health` gives a status page the relay's checks, for
[`@absolutejs/health`](https://github.com/absolutejs/health):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createObservabilityHealthChecks } from "@absolutejs/observability/health";

const checker = createHealthChecker({
  checks: createObservabilityHealthChecks(),
});
```

| Check                           | Audience | Warns                                                                                                                                    | Fails                                                   |
| ------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `observability_errors`          | team     | 1% of errors didn't reach the platform, or one hasn't been answered for a minute (errors on the server and in browsers are judged apart) | 3 in a row or half of them; at once for a refused token |
| `observability_replays`         | team     | as above, for replays                                                                                                                    | as above                                                |
| `observability_vitals`          | team     | as above, for web vitals                                                                                                                 | as above                                                |
| `observability_support`         | public   | as above, for problem reports                                                                                                            | as above                                                |
| `observability_settings`        | team     | as above, for reading what to record                                                                                                     | as above; never for a platform that has no settings     |
| `observability_browser_reports` | team     | half of at least 20 reports of one kind were turned away: for another project, of another shape or too large                             | never: anyone can send nonsense                         |

Everything records as the relay runs, quiet is never broken, and messages never
hold anything from a report. Options: `windowMs` (5 min), `failAfter` (3),
`warnShare` (0.01), `warnRefusedShare` (0.5), `stuckAfterMs` (1 min), `graceMs`
(2 min after start, while a failing check passes with `observed.wouldBe`),
`exclude`, `describe` and `group`. The log is per process: each instance reports
what it saw itself.
