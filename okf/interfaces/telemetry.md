---
type: Interface
title: Telemetry export at the three entry points
description: How okfit, okfit-mcp and okfit-lsp export traces, metrics and logs over OTLP when the standard OTEL variables ask, what stays unchanged when they do not, the span naming and attribute rules, when spans are delivered, and the known limits.
x-okfit-kind: runtime
resource: ../../packages/engine/src/telemetry.ts
status: draft
generated:
  by: okfit/claude-code
  at: 2026-12-08T19:31:11Z
tags:
  - observability
sources:
  - id: engine-telemetry
    resource: ../../packages/engine/src/telemetry.ts
    title: telemetryRequested
  - id: engine-telemetry-off
    resource: ../../packages/engine/src/telemetryOff.ts
    title: telemetryOffLine
  - id: engine-telemetry-test
    resource: ../../packages/engine/__test__/telemetry.test.ts
    title: The telemetryRequested tests
  - id: engine-telemetry-off-test
    resource: ../../packages/engine/__test__/telemetryOff.test.ts
    title: The telemetryOffLine tests
  - id: lsp-logger
    resource: ../../packages/lsp/__test__/telemetryLogger.test.ts
    title: The language server logger-set and redaction test
  - id: mcp-redaction
    resource: ../../packages/mcp/__test__/telemetryRedaction.test.ts
    title: The MCP server redaction test
  - id: span-names
    resource: ../../packages/plugin/__test__/spanNames.test.ts
    title: The span-name scan
  - id: cli-e2e
    resource: ../../packages/cli/__test__/e2e/telemetry.e2e.test.ts
    title: The CLI telemetry e2e suite
  - id: mcp-e2e
    resource: ../../packages/mcp/__test__/e2e/telemetry.e2e.test.ts
    title: The MCP telemetry e2e suite
  - id: lsp-e2e
    resource: ../../packages/lsp/__test__/e2e/telemetry.e2e.test.ts
    title: The language server telemetry e2e suite
  - id: engine-dispatch
    resource: ../../packages/engine/src/engine/Engine.ts
    title: dispatch and dispatchTraced
  - id: engine-spans-test
    resource: ../../packages/engine/__test__/engine/bundleLayer.test.ts
    title: The engine's dispatch and bundleStep span tests
  - id: engine-decode-test
    resource: ../../packages/engine/__test__/engine/configFiles.test.ts
    title: The decodeConfig span test
x-okfit-integrity:
  generated:
    body: 1bbc5416dcf11cbb
  verified:
    by: human:spencer
    at: 2026-12-08T19:45:48Z
    content: 66bd7c5e95e8be92
verified:
  - by: human:spencer
    at: 2026-12-07T19:19:28Z
  - by: human:spencer
    at: 2026-12-08T19:45:48Z
---

# Telemetry export at the three entry points

## What it is

The three entry points, `okfit`, `okfit-mcp` and `okfit-lsp`, export traces, metrics and logs over OTLP when the standard `OTEL_*` environment variables ask for it. The exporter is Effect's own, and okfit has no config key and no flag for it.

okfit defines no metric of its own: the metrics signal carries what Effect core and the kit's libraries emit, and no okfit test runs the metrics exporter. The e2e suites exercise the traces exporter, and the language-server suite also exports logs, so a statement below about delivery is about traces unless it says otherwise.

Read [What an export carries](#what-an-export-carries) before pointing okfit at a collector you do not own: a failed span exports the error's tag and nothing else of it, but the log lines okfit writes still carry messages and paths.

## Turning it on

Each signal needs two things.

- An endpoint that is not blank, either its own (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`) or the shared `OTEL_EXPORTER_OTLP_ENDPOINT`. A blank or whitespace-only value counts as unset.[^engine-telemetry-test]
- Its own `OTEL_<SIGNAL>_EXPORTER=otlp`. A traces-only endpoint does not turn on metrics.

An endpoint with no exporter named for traces exports no traces and reports nothing.[^cli-e2e][^mcp-e2e][^lsp-e2e] The same pairing holds for metrics and logs because Effect's exporter reads the variables that way, which no okfit test exercises.

`OTEL_EXPORTER_OTLP_HEADERS` carries a collector's key. `OTEL_SDK_DISABLED=true` turns export off, in any case and ignoring surrounding whitespace.[^engine-telemetry-test][^cli-e2e]

All three entry points read `OKFIT_TRACE_LEVEL` to set the trace level; unset, the level is core's default, `All`, and every span is sampled. For the MCP server and the language server, their e2e suites pin that `error` exports no spans and that an unrecognised value warns once on stderr and does not stop the server.[^mcp-e2e][^lsp-e2e] All three suites pin that `info` leaves out the kit's one `Debug` span, a config file read (see the Spans section), while the run's own spans still ship.[^cli-e2e][^mcp-e2e][^lsp-e2e]

Current state, not part of the contract: no span okfit itself emits is below Info, so `info` and `debug` export the same okfit spans. The one span below Info is the kit's `effected.files.AtomicFile.readFileStringOption`, at `Debug`. The CLI sets the level for its program through `CliRuntime.main`'s `trace.envVar`, and the MCP server and the language server through the kit's `TraceLevel.layerFromEnv`; none of the three sets a level of its own, so the span is recorded by default in each and is left out only once `OKFIT_TRACE_LEVEL` is `info` or higher.

The service names are `okfit`, `okfit-mcp` and `okfit-lsp`, and the service version is the version of the package that ships the bin. Each e2e suite asserts both.[^cli-e2e][^mcp-e2e][^lsp-e2e] Each bin passes its name in code, so `OTEL_SERVICE_NAME` does not rename it, by Effect's resource rules.

## What does not change

With no endpoint set, the telemetry module is not loaded. Each of the three e2e suites loads the built bin under a preload that records every module it imports, and asserts `telemetry.js` is absent.[^cli-e2e][^mcp-e2e][^lsp-e2e] The MCP and language-server suites also assert that stdout, stderr and the exit code are as before.[^mcp-e2e][^lsp-e2e]

With a collector that is down, stdout and the exit code are unchanged.[^cli-e2e][^mcp-e2e][^lsp-e2e] The exporter may log a line of its own on stderr when a batch fails while the process is running, for example `Disabling exporter for 60 seconds`. A short CLI run delivers once, at exit, and the run measured for this contract printed nothing on stderr. The CLI's stderr with a collector down is not part of this contract.

Stdout stays the JSON-RPC wire in the MCP server and the framed wire in the language server. Their e2e suites assert every byte of stdout is a message or a frame while the exporter fails.[^mcp-e2e][^lsp-e2e] The CLI test compares stdout and the exit code with those of a run without export.[^cli-e2e]

## What an export carries

okfit redacts the error detail a failed span or a logged cause carries, and nothing else the exporter records. What follows is what leaves the machine.

**A span that fails.** Effect's exporter records the error's message in the span's status and adds an `exception` event with the message and a stack trace, for okfit's own spans and the kit's. Each entry point wraps its finished telemetry layer in the kit's `TelemetryRedaction.layer` with the default redactor, so the exporter reads the error's tag in their place. The status message is the tag (`ConfigMalformedError`), the `exception` event's type and message are the tag, its stack trace is the one line `ConfigMalformedError: ConfigMalformedError`, and the cause chain is dropped. A span that succeeds, one only interrupted, the span names, parents, attributes and sampling are untouched. `error.type` beside the status is the same tag or class name. The CLI suite pins this for a run that fails on a malformed config: the status message and the `exception` event of the CLI's run span and of `Okfit.run` hold the tag and no path, nothing the collector received holds the config file's path, and the CLI's own stderr still names the file.[^cli-e2e] The MCP server and the language server wrap the same way in their own `telemetry.ts`. A unit test of each builds that exported layer against a loopback collector, fails a span whose message holds a path, and asserts the collector received the tag and not the path; neither server's e2e suite forces a failing span.[^mcp-redaction][^lsp-logger]

The redaction rewrites causes, not the text of a log line: an error message that okfit or a library puts into a log message still exports with `OTEL_LOGS_EXPORTER=otlp`. A custom redactor sees the name, the message, the full stack and the original value, and if it throws only the name is exported; okfit uses none.

**Logs.** With `OTEL_LOGS_EXPORTER=otlp`, okfit's own log lines are exported, and some of them name paths. The OTLP logger gets the redacted cause of a logged failure. In the CLI that is the kit's `CliRuntime.main`: it hands the exporter's loggers the plain failure report of the redacted cause, with no span trail, in place of the report its own stderr prints. No okfit test exports the CLI's logs, so neither that report's text nor the claim that the CLI's stderr is unchanged by export is pinned here; the CLI suite pins only that its stderr still names the config file the redaction keeps out of spans.[^cli-e2e] A log line's own message is not rewritten, so a line that puts an error's message in its text still exports it. The language server's warnings name bundle roots and workspace folders. The MCP server's error line the probe produced named a config path. A probe saw each of these arrive at a loopback collector as a log record. The language-server suite pins that the startup line arrives as a log record while stdout stays frames; on stderr that line prints the same with the server's logger beneath the exporter or without it, so the suite does not tell the two apart.[^lsp-e2e]

Effect's default logger set includes a tracer logger, which turns a log line written inside a live span into a span event carrying the message. The CLI and the MCP server run on that default set. The language server hands its own logger to `ProcessTelemetry.make` as `loggers`, which installs it beneath its exporter, so its set is that logger and the OTLP one, with no tracer logger, and a test holds that set. The redaction wraps only the loggers its layer adds, so the server's logger is in the set as it was handed over and its stderr line keeps the full cause; the test holds that too.[^lsp-logger] In the probes no log line was written inside a live span, so none became a span event. The kit's `TelemetryRedaction.layer` covers that event: when a cause is logged inside a span, the tracer logger prints it into the event's `effect.cause` attribute, and the layer's tracer exports that attribute redacted, taking the printed cause's first word as the error's name. A logger of your own that writes a cause under another attribute is not covered. This is the kit's behaviour, and no okfit test pins it.

**Attributes.** The values of okfit's own attributes are counts, ids and the bundle name. `okfit.bundle.name` is the bundle's declared name, or the bundle directory's basename when the project's own bundle declares none, so a directory name can identify a project. On runs that succeed, the MCP suite asserts no document text and no project path appears on okfit's own spans or core's request spans, status and events included, and the language-server suite asserts no document text, document URI, workspace folder name or path appears on okfit's own spans, status and events included.[^mcp-e2e][^lsp-e2e] The tool-argument check is on core's request-span keys, which the MCP suite holds to an allowlist. The CLI has no such test, and apart from the bundle name, config text and environment values are kept off attributes by construction only.

## A malformed variable

A value the exporter cannot read, such as an endpoint that is not a URL or a delay that is not a number, does not stop the run or the server. The run proceeds without telemetry. The entry point prints one line on stderr that names the variable and never its value.[^cli-e2e][^mcp-e2e][^lsp-e2e] The language server sends its client no message for it.[^lsp-e2e] The line:

```text
okfit: telemetry is off: OTEL_BSP_SCHEDULE_DELAY is not valid
```

The three entry points print the same form, with a trailing newline, through `telemetryOffLine` in `@okfit/engine`.[^engine-telemetry-off] The name comes from the structure of the configuration error, never from text, and only when it is one of the `OTEL_*` variables Effect's exporter reads. When the cause is not a configuration error on one of those variables, the line blames no variable:[^engine-telemetry-off-test]

```text
okfit: telemetry is off: the exporter could not start
```

The fallback drops all three signals, not only the one whose variable was malformed. That holds by construction, not by a test: the fallback replaces the whole exporter layer in each bin's `telemetry.ts`.

## Spans

okfit's spans are named `Module.operation`, for example `Validate.run`. The plugin's scan reads the string-literal names passed to `.fn(` and `withSpan(` under `packages/*/src`.[^span-names] The MCP and language-server e2e suites check the same shape on the okfit spans they receive.[^mcp-e2e][^lsp-e2e]

The attribute keys on okfit's own spans match `^okfit(\.[a-z][a-z0-9_]*)+$`, for example `okfit.bundle.name` and `okfit.documents.count`. The MCP and language-server e2e suites assert this for every okfit span they receive, and allow no semantic-convention key on them.[^mcp-e2e][^lsp-e2e] The CLI has no such test.

The CLI's trace has one root, `effected.cli_kit.CliRuntime.main`, which the kit's `CliRuntime.main` opens around the whole run, and `Okfit.run` is its child. The kit's span name is not an okfit name and the span-name rule does not apply to it.[^cli-e2e]

`error.type` is set on that root span only, by the kit. A run that fails records it, and a run that exits `1` on findings records none and sets no error status, as does a bare `--help`; the CLI suite pins `ConfigMalformedError` for a malformed config, and that `Okfit.run` sets none of its own.[^cli-e2e] Its value is the error's tag, else its constructor's name for a class instance, and `_OTHER` for a plain object and for anything with no usable name, never a message. That order is the kit's own code; the CLI suite pins the tag case alone.

**The engine's spans.** The engine's step queue and config decoding emit these. Each key matches the attribute rule above, and each value is a count, a tier or a role: the engine records no path, text or name.[^engine-spans-test][^engine-decode-test]

| Span | Opens | Attributes |
| --- | --- | --- |
| `Engine.dispatch` | Once per event on the engine's step queue, which is any event that is not a buffer edit: a folder or config change, a pin, a validation. It sits under the span current when the event is dispatched (a command's `Okfit.run`, a tool call), not the span current when the engine was built, and is a root where none is.[^engine-dispatch][^engine-spans-test] | `okfit.tier` (`edit` or `full`) and `okfit.changes.count`, set when it opens; `okfit.bundles.count` (bundles validated), `okfit.recomputed.count` (facts recomputed) and `okfit.rejected.count` (config files rejected), set when the event completes, so a defect leaves them off.[^engine-dispatch][^engine-spans-test] |
| `Engine.bundleStep` | Once per validated bundle, under `Engine.dispatch`. `Validate.run` nests under it.[^engine-spans-test][^cli-e2e][^mcp-e2e][^lsp-e2e] | `okfit.tier`.[^engine-spans-test] |
| `Engine.decodeConfig` | When a config file is decoded, not when its text is already on record. It runs while a folder or config change is resolved, so under `Engine.dispatch`.[^engine-decode-test] | `okfit.config.role` (`project`, `local` or `bundle`).[^engine-decode-test] |

A buffer edit (a document-only event that validates nothing) opens no span, and adds no attribute to the span its caller has open, so a keystroke adds no root.[^engine-spans-test] Each config file the engine reads opens one kit span, `effected.files.AtomicFile.readFileStringOption`, at `Debug` and with no attributes, under the `Engine.dispatch` that resolved the folder. All three entry points record it at the default trace level, and `OKFIT_TRACE_LEVEL=info` or higher leaves it out. The language-server suite pins its parentage, and each of the three suites pins that `info` drops it; the CLI suite runs `okfit validate` over a project that has a config file.[^cli-e2e][^mcp-e2e][^lsp-e2e]

`okfit validate` and the MCP server's `validate_bundle` run on the engine. In the CLI the chain is `Okfit.run` > `Engine.dispatch` > `Engine.bundleStep` > `Validate.run`, with no `Validate.runSet` span on that path.[^cli-e2e] In `validate_bundle`, `Validate.run`'s ancestors are exactly `Engine.bundleStep`, `Engine.dispatch` and `tools/call validate_bundle`.[^mcp-e2e] The tool is written to build one engine per call; no test asserts that. The other CLI commands, the other MCP tools and the two MCP resources do not run on the engine yet (an engine built per call holds nothing between calls), so they emit none of these. At boot the MCP server's roots are `Bundle.load`, `BundleSet.resolve`, `ProjectConfig.resolve` and core's two `list_changed` notices, and none is an engine span.[^mcp-e2e]

In the language server every root is an `Engine.dispatch`, and no span names the whole session. One `didOpen` and one `didChange` export exactly four, in the order they start: the folder resolution on `didOpen` (it reads the config files); the folder resolution at the start of the `didOpen` full revalidate; that full revalidate's step; and the `didChange` edit revalidate's step. `Validate.run` sits under `Engine.bundleStep` under `Engine.dispatch`, and `BundleSet.resolve` appears only under an `Engine.dispatch`.[^lsp-e2e] An engine's steps run under the dispatch that asked for them, never under the span the engine was built in.[^engine-spans-test]

Individual span names and attributes are not a contract and may change between releases. The naming rule and the attribute rule are.

## When spans are delivered

- The CLI flushes at exit, for failing runs too. A run that exits `1` on findings and a run that exits `3` on a malformed config both deliver their spans.[^cli-e2e]
- The MCP server flushes when the client closes stdin and on `SIGTERM`.[^mcp-e2e] It exits `0` on `SIGTERM`.[^mcp-e2e] On a guard exit it flushes only what ended before the server connected. A crash once the server is serving is logged, not flushed.[^mcp-e2e]
- The language server flushes on `shutdown` then `exit`, on `exit` without `shutdown` (which exits `1`) and on stdin closing.[^lsp-e2e] No flush on a crash is promised for it. A crash the guard only logs does not stop the server.[^lsp-e2e]

Delivery can delay exit. The exporter's finalizer drains for up to its shutdown timeout for each enabled signal, 3 seconds by default; for traces `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT`, `OTEL_EXPORTER_OTLP_TIMEOUT` or `OTEL_BSP_EXPORT_TIMEOUT` sets it (in that order), and logs and metrics have their own (`OTEL_EXPORTER_OTLP_LOGS_TIMEOUT`, `OTEL_BLRP_EXPORT_TIMEOUT`, `OTEL_EXPORTER_OTLP_METRICS_TIMEOUT`, `OTEL_METRIC_EXPORT_TIMEOUT`). The timeout variables are in milliseconds, and `OTEL_EXPORTER_OTLP_TIMEOUT` also applies to logs and metrics. A flush on a guard exit is bounded by the kit at 2 seconds. This is read from the installed `effect` and `@effected/kit` source and no test pins it; no total is stated, because the source read does not show whether the per-signal finalizers run in series.

## Known limits

- A failed span exports the error's tag and no message, but exported logs carry okfit's own lines, paths included: see [What an export carries](#what-an-export-carries).
- Spans the kit's libraries emit are named `effected.*`. They are not okfit's. The kit's rule is that a span attribute records no filesystem location, so the git spans carry no repository path and can carry a ref (`effected.git.ref`) and a repository-relative file path (`effected.git.path`).
- Effect core's MCP request spans carry the protocol, transport, method, tool name and request id. They carry no arguments and no results.[^mcp-e2e]
- The language server has no per-request span, so its roots are `Engine.dispatch` alone: the folder resolutions and the revalidations, with every other span nested under one of them.[^lsp-e2e]
- A defect report's `in:` trail names okfit's spans, for example `in: Okfit.run > Validate.run`. The kit's run span is not in it.
- The VS Code extension bundles the language server. A VS Code window whose environment sets `OTEL_*` exports.
- `OTEL_SDK_DISABLED` spelled `1`, `yes` or `on` loads the telemetry module: `telemetryRequested` is true for them.[^engine-telemetry-test] Effect's exporter reads those spellings as disabled and exports nothing, which is the exporter's reading of the variable and no okfit test pins it. Only `true`, in any case and ignoring surrounding whitespace, keeps the module from loading.

## Where it lives

- `packages/cli/src/telemetry.ts`, `packages/mcp/src/telemetry.ts` and `packages/lsp/src/telemetry.ts`: the only files that import `effect/observability`. Each `bin` loads its file with a dynamic import, never a static one. The boundary tests in each package pin both rules.
- The MCP and language-server `telemetry.ts` files are deliberately alike: each is its package's only importer of `effect/observability`. The language server's also hands its own logger to `ProcessTelemetry.make` as `loggers`. The CLI's `main.ts` passes `CliRuntime.main` an effect that yields its `telemetry.ts` layer or nothing, so the dynamic import runs only where the layer is built.
- `telemetryRequested` in `@okfit/engine`, and `telemetryOffLine`.[^engine-telemetry][^engine-telemetry-off]
- `RunOptions.bundleName` in `@okfit/engine`, recorded on the `Validate.run` span.
- The engine's spans: `dispatch` in `packages/engine/src/engine/Engine.ts`, `bundleStep.ts` and the decode in `configFiles.ts`.
- What the tests pin, exactly. Delivery, the not-loaded rule, the service name and version, and the malformed-variable line are pinned by all three e2e suites. The clean wire is pinned for the two servers, and the CLI test compares stdout and the exit code. The attribute rule and the privacy of okfit's spans on success paths are pinned for the MCP server and the language server only. What a failed span carries is pinned in the CLI e2e suite, and for the other two bins by one unit test each that builds the exported layer. The language server's logger set is pinned by its own test. The span-name rule is pinned by the plugin's scan.

[^engine-telemetry]: `packages/engine/src/telemetry.ts`
[^engine-telemetry-off]: `packages/engine/src/telemetryOff.ts`
[^engine-telemetry-test]: `packages/engine/__test__/telemetry.test.ts`
[^engine-telemetry-off-test]: `packages/engine/__test__/telemetryOff.test.ts`
[^lsp-logger]: `packages/lsp/__test__/telemetryLogger.test.ts`
[^mcp-redaction]: `packages/mcp/__test__/telemetryRedaction.test.ts`
[^span-names]: `packages/plugin/__test__/spanNames.test.ts`
[^cli-e2e]: `packages/cli/__test__/e2e/telemetry.e2e.test.ts`
[^mcp-e2e]: `packages/mcp/__test__/e2e/telemetry.e2e.test.ts`
[^lsp-e2e]: `packages/lsp/__test__/e2e/telemetry.e2e.test.ts`
[^engine-dispatch]: `packages/engine/src/engine/Engine.ts`
[^engine-spans-test]: `packages/engine/__test__/engine/bundleLayer.test.ts`
[^engine-decode-test]: `packages/engine/__test__/engine/configFiles.test.ts`
