---
type: Interface
title: Telemetry export at the three entry points
description: How okfit, okfit-mcp and okfit-lsp export traces, metrics and logs over OTLP when the standard OTEL variables ask, what stays unchanged when they do not, the span naming and attribute rules, when spans are delivered, and the known limits.
x-okfit-kind: runtime
resource: ../../packages/engine/src/telemetry.ts
status: draft
generated:
  by: okfit/claude-code
  at: 2026-12-07T11:21:13Z
tags:
  - observability
sources:
  - id: engine-telemetry
    resource: ../../packages/engine/src/telemetry.ts
    title: telemetryRequested
  - id: engine-telemetry-off
    resource: ../../packages/engine/src/telemetryOff.ts
    title: telemetryOffLine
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
x-okfit-integrity:
  generated:
    body: 25914ec5e94124bd
---

# Telemetry export at the three entry points

## What it is

The three entry points, `okfit`, `okfit-mcp` and `okfit-lsp`, export traces, metrics and logs over OTLP when the standard `OTEL_*` environment variables ask for it. The exporter is Effect's own. okfit has no config key and no flag for it.

## Turning it on

Export needs two things.

- An endpoint that is not blank: `OTEL_EXPORTER_OTLP_ENDPOINT`, or one per signal (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `_METRICS_`, `_LOGS_`). A blank or whitespace-only value counts as unset.[^engine-telemetry]
- For each signal to ship, `OTEL_<SIGNAL>_EXPORTER=otlp`. An endpoint alone exports nothing and reports nothing.[^cli-e2e]

`OTEL_EXPORTER_OTLP_HEADERS` carries a collector's key. `OTEL_SDK_DISABLED=true` turns export off, in any case and ignoring surrounding whitespace.

`OKFIT_TRACE_LEVEL` sets the trace level. `error` exports no spans in the MCP server and the language server. An unrecognised value warns once on stderr and does not stop either one. As things stand no span okfit emits is below Info, so `info` and `debug` export the same spans; that describes the code today, not a promise.[^mcp-e2e]

The service names are `okfit`, `okfit-mcp` and `okfit-lsp`. Each bin passes its name in code, so `OTEL_SERVICE_NAME` does not rename it. The service version is the version of the package that ships the bin, and each e2e suite asserts it equals that package's `package.json` version.

## What does not change

With no endpoint set, stdout, stderr and exit codes are as before, and the telemetry module is not loaded. Each e2e suite loads the built bin under a preload that records every module it imports, and asserts `telemetry.js` is absent.[^lsp-e2e]

With a collector that is down, stdout and the exit code are unchanged. The exporter may log a line of its own on stderr when a batch fails while the process is running, for example `Disabling exporter for 60 seconds`. A short CLI run delivers once, at exit, and the run measured for this contract printed nothing on stderr.

Stdout stays the JSON-RPC wire in the MCP server and the framed wire in the language server. In the MCP server and the language server, the e2e suites assert every byte of stdout is a message or a frame while the exporter fails. In the CLI they assert stdout and the exit code equal those of a run without export.

## A malformed variable

A value the exporter cannot read, such as an endpoint that is not a URL or a delay that is not a number, does not stop the run or the server. The run proceeds without telemetry. The entry point prints one line on stderr that names the variable and never its value:

```text
okfit: telemetry is off: OTEL_BSP_SCHEDULE_DELAY is not valid
```

The three entry points print the same form, with a trailing newline, through `telemetryOffLine` in `@okfit/engine`. The name comes from the structure of the configuration error, never from text, and only when it is one of the `OTEL_*` variables Effect's exporter reads. When no known variable can be named, the line is the generic form:

```text
okfit: telemetry is off: an OTEL_* variable is not valid
```

The fallback drops all three signals, not only the one whose variable was malformed.[^engine-telemetry-off]

## Spans

okfit's spans are named `Module.operation`, for example `Validate.run`. The attribute keys are `okfit.` followed by dotted lowercase segments (`okfit.bundle.name`, `okfit.documents.count`), or a semantic-convention key. `error.type` on a failed CLI run is the tag of a tagged error, the name of an error class or `UnknownError`, never a message.

Values are counts, ids and the bundle name. They are never document text, config text, an environment value, a document URI or an absolute path.

Individual span names and attributes are not a contract and may change between releases. The naming rule and the attribute rule are.[^span-names]

## When spans are delivered

- The CLI flushes at exit, for failing runs too. A run that exits `1` on findings and a run that exits `3` on a malformed config both deliver their spans.[^cli-e2e]
- The MCP server flushes when the client closes stdin and on `SIGTERM`, which exits `0`. On a guard exit it flushes only what ended before the server connected. A crash once the server is serving is logged, not flushed.[^mcp-e2e]
- The language server flushes on `shutdown` then `exit`, on `exit` without `shutdown` (which exits `1`) and on stdin closing. No crash flush is claimed for it: no span ends before the server connects, so a guard exit has nothing to send. A crash once it is serving is logged, not flushed.[^lsp-e2e]

## Known limits

- Spans the kit's libraries emit are named `effected.*`. They are not okfit's and some carry file paths. Wherever the git tier runs, in all three entry points, the git spans carry the absolute repository path (`effected.git.cwd`) and can carry a ref (`effected.git.ref`) and a relative file path (`effected.git.path`). The kit's config-file read span carries the config file's path as `file.path`.
- Effect core's MCP request spans carry the protocol, transport, method, tool name and request id. They carry no arguments and no results.
- The language server has no per-request span, so its spans are roots.
- A defect report's `in:` trail names okfit's spans, for example `in: Okfit.run > Validate.run`.
- The VS Code extension bundles the language server. A VS Code window whose environment sets `OTEL_*` exports.
- `OTEL_SDK_DISABLED` spelled `1`, `yes` or `on` loads the telemetry module and exports nothing. Only `true` keeps the module from loading.

## Where it lives

- `packages/cli/src/telemetry.ts`, `packages/mcp/src/telemetry.ts` and `packages/lsp/src/telemetry.ts`: the only files that import `effect/observability`. Each `bin` loads its file with a dynamic import, never a static one.
- `telemetryRequested` and `telemetryOffLine` in `@okfit/engine`.
- `RunOptions.bundleName` in `@okfit/engine`, recorded on the `Validate.run` span.
- The three e2e suites and the span-name scan in the sources pin delivery, the clean wire, the malformed-variable line, the privacy rule and the naming rule. The boundary tests in each package pin the import rules.

[^engine-telemetry]: `packages/engine/src/telemetry.ts`
[^engine-telemetry-off]: `packages/engine/src/telemetryOff.ts`
[^span-names]: `packages/plugin/__test__/spanNames.test.ts`
[^cli-e2e]: `packages/cli/__test__/e2e/telemetry.e2e.test.ts`
[^mcp-e2e]: `packages/mcp/__test__/e2e/telemetry.e2e.test.ts`
[^lsp-e2e]: `packages/lsp/__test__/e2e/telemetry.e2e.test.ts`
