---
type: Interface
title: Telemetry export at the three entry points
description: How okfit, okfit-mcp and okfit-lsp export traces, metrics and logs over OTLP when the standard OTEL variables ask, what stays unchanged when they do not, the span naming and attribute rules, when spans are delivered, and the known limits.
x-okfit-kind: runtime
resource: ../../packages/engine/src/telemetry.ts
status: draft
generated:
  by: okfit/claude-code
  at: 2026-12-07T12:08:35Z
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
    body: 8166d3ac7fafdab8
---

# Telemetry export at the three entry points

## What it is

The three entry points, `okfit`, `okfit-mcp` and `okfit-lsp`, export traces, metrics and logs over OTLP when the standard `OTEL_*` environment variables ask for it. The exporter is Effect's own, and okfit has no config key and no flag for it.

okfit defines no metric of its own: the metrics and logs signals carry what Effect core and the kit's libraries emit. The e2e suites exercise the traces exporter only, so every statement below about delivery is about traces. The metrics and logs exporters are Effect core's and no okfit test runs them.

## Turning it on

Each signal needs two things.

- An endpoint that is not blank, either its own (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`) or the shared `OTEL_EXPORTER_OTLP_ENDPOINT`. A blank or whitespace-only value counts as unset.[^engine-telemetry-test]
- Its own `OTEL_<SIGNAL>_EXPORTER=otlp`. A traces-only endpoint does not turn on metrics.

An endpoint with no exporter named for traces exports no traces and reports nothing.[^cli-e2e][^mcp-e2e][^lsp-e2e] The same pairing holds for metrics and logs because Effect's exporter reads the variables that way, which no okfit test exercises.

`OTEL_EXPORTER_OTLP_HEADERS` carries a collector's key. `OTEL_SDK_DISABLED=true` turns export off, in any case and ignoring surrounding whitespace.[^engine-telemetry-test][^cli-e2e]

All three entry points read `OKFIT_TRACE_LEVEL` to set the trace level. For the MCP server and the language server, their e2e suites pin that `error` exports no spans and that an unrecognised value warns once on stderr and does not stop the server.[^mcp-e2e][^lsp-e2e] The CLI reads the same variable and no CLI test covers it.

Current state, not part of the contract: no span okfit emits is below Info, so `info` and `debug` export the same spans.

The service names are `okfit`, `okfit-mcp` and `okfit-lsp`, and the service version is the version of the package that ships the bin. Each e2e suite asserts both.[^cli-e2e][^mcp-e2e][^lsp-e2e] Each bin passes its name in code, so `OTEL_SERVICE_NAME` does not rename it, by Effect's resource rules.

## What does not change

With no endpoint set, the telemetry module is not loaded. Each of the three e2e suites loads the built bin under a preload that records every module it imports, and asserts `telemetry.js` is absent.[^cli-e2e][^mcp-e2e][^lsp-e2e] The MCP and language-server suites also assert that stdout, stderr and the exit code are as before.[^mcp-e2e][^lsp-e2e]

With a collector that is down, stdout and the exit code are unchanged.[^cli-e2e][^mcp-e2e][^lsp-e2e] The exporter may log a line of its own on stderr when a batch fails while the process is running, for example `Disabling exporter for 60 seconds`. A short CLI run delivers once, at exit, and the run measured for this contract printed nothing on stderr. The CLI's stderr with a collector down is not part of this contract.

Stdout stays the JSON-RPC wire in the MCP server and the framed wire in the language server. Their e2e suites assert every byte of stdout is a message or a frame while the exporter fails.[^mcp-e2e][^lsp-e2e] The CLI test compares stdout and the exit code with those of a run without export.[^cli-e2e]

## A malformed variable

A value the exporter cannot read, such as an endpoint that is not a URL or a delay that is not a number, does not stop the run or the server. The run proceeds without telemetry. The entry point prints one line on stderr that names the variable and never its value:[^cli-e2e][^mcp-e2e][^lsp-e2e]

```text
okfit: telemetry is off: OTEL_BSP_SCHEDULE_DELAY is not valid
```

The three entry points print the same form, with a trailing newline, through `telemetryOffLine` in `@okfit/engine`.[^engine-telemetry-off] The name comes from the structure of the configuration error, never from text, and only when it is one of the `OTEL_*` variables Effect's exporter reads. When no known variable can be named, the line is the generic form:[^engine-telemetry-off-test]

```text
okfit: telemetry is off: an OTEL_* variable is not valid
```

The fallback drops all three signals, not only the one whose variable was malformed. That holds by construction, not by a test: the fallback replaces the whole exporter layer in each bin's `telemetry.ts`.

## Spans

okfit's spans are named `Module.operation`, for example `Validate.run`. The plugin's scan checks the name of every span in every package's source.[^span-names] The MCP and language-server e2e suites check the same shape on the okfit spans they receive.[^mcp-e2e][^lsp-e2e]

The attribute keys on okfit's own spans match `^okfit(\.[a-z][a-z0-9_]*)+$`, for example `okfit.bundle.name` and `okfit.documents.count`. The MCP and language-server e2e suites assert this for every okfit span they receive, and allow no semantic-convention key on them.[^mcp-e2e][^lsp-e2e] The CLI has no such test.

`error.type` is set on the CLI's run span, `Okfit.run`, only. A run that fails records it, and a run that exits `1` on findings records none; the CLI suite pins `ConfigMalformedError` for a malformed config.[^cli-e2e] Its value is the tag of a tagged error, the name of an error class or `UnknownError`, never a message.

Values on okfit's own spans are counts, ids and the bundle name. The MCP e2e suite asserts no document text, tool argument or path appears on them, and the language-server suite asserts no document text, document URI, workspace folder name or path does.[^mcp-e2e][^lsp-e2e] Config text and environment values are kept off by construction, and the CLI has no test for any of it.

Individual span names and attributes are not a contract and may change between releases. The naming rule and the attribute rule are.

## When spans are delivered

- The CLI flushes at exit, for failing runs too. A run that exits `1` on findings and a run that exits `3` on a malformed config both deliver their spans.[^cli-e2e]
- The MCP server flushes when the client closes stdin and on `SIGTERM`.[^mcp-e2e] It exits `0` on `SIGTERM`.[^mcp-e2e] On a guard exit it flushes only what ended before the server connected. A crash once the server is serving is logged, not flushed.[^mcp-e2e]
- The language server flushes on `shutdown` then `exit`, on `exit` without `shutdown` (which exits `1`) and on stdin closing.[^lsp-e2e] No flush on a crash is promised for it. A crash the guard only logs does not stop the server.[^lsp-e2e]

## Known limits

- Spans the kit's libraries emit are named `effected.*`. They are not okfit's and some carry file paths. Wherever the git tier runs, in all three entry points, the git spans carry the absolute repository path (`effected.git.cwd`) and can carry a ref (`effected.git.ref`) and a relative file path (`effected.git.path`). The kit's `effected.config_file.ConfigFile.read` span can carry the config file's path as `file.path`. No okfit test shows either on a run.
- Effect core's MCP request spans carry the protocol, transport, method, tool name and request id. They carry no arguments and no results.[^mcp-e2e]
- The language server has no per-request span, so its spans are roots.[^lsp-e2e]
- A defect report's `in:` trail names okfit's spans, for example `in: Okfit.run > Validate.run`.
- The VS Code extension bundles the language server. A VS Code window whose environment sets `OTEL_*` exports.
- `OTEL_SDK_DISABLED` spelled `1`, `yes` or `on` loads the telemetry module and exports nothing. Only `true` keeps the module from loading.[^engine-telemetry-test]

## Where it lives

- `packages/cli/src/telemetry.ts`, `packages/mcp/src/telemetry.ts` and `packages/lsp/src/telemetry.ts`: the only files that import `effect/observability`. Each `bin` loads its file with a dynamic import, never a static one. The boundary tests in each package pin both rules.
- `telemetryRequested` in `@okfit/engine`, and `telemetryOffLine`.[^engine-telemetry][^engine-telemetry-off]
- `RunOptions.bundleName` in `@okfit/engine`, recorded on the `Validate.run` span.
- What the tests pin, exactly. Delivery, the not-loaded rule, the service name and version, and the malformed-variable line are pinned by all three e2e suites. The clean wire is pinned for the two servers, and the CLI test compares stdout and the exit code. The privacy rule and the attribute rule are pinned for the MCP server and the language server only. The span-name rule is pinned by the plugin's scan.

[^engine-telemetry]: `packages/engine/src/telemetry.ts`
[^engine-telemetry-off]: `packages/engine/src/telemetryOff.ts`
[^engine-telemetry-test]: `packages/engine/__test__/telemetry.test.ts`
[^engine-telemetry-off-test]: `packages/engine/__test__/telemetryOff.test.ts`
[^span-names]: `packages/plugin/__test__/spanNames.test.ts`
[^cli-e2e]: `packages/cli/__test__/e2e/telemetry.e2e.test.ts`
[^mcp-e2e]: `packages/mcp/__test__/e2e/telemetry.e2e.test.ts`
[^lsp-e2e]: `packages/lsp/__test__/e2e/telemetry.e2e.test.ts`
