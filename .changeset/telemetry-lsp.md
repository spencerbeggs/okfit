---
"@okfit/lsp": minor
---

## Features

### Export traces, metrics and logs over OTLP

`okfit-lsp` exports its traces, metrics and logs over OTLP when the standard OpenTelemetry environment variables ask for it. There is no okfit config key and no flag.

* Set an endpoint, `OTEL_EXPORTER_OTLP_ENDPOINT` or a per-signal one such as `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, and name the exporter for each signal you want, for example `OTEL_TRACES_EXPORTER=otlp`. An endpoint alone exports nothing.
* `OTEL_EXPORTER_OTLP_HEADERS` carries a collector's key. `OTEL_SDK_DISABLED=true` turns export off.
* The service name is `okfit-lsp` and the service version is the server's own version.
* Spans are delivered on `shutdown` then `exit`, on `exit` without `shutdown` (which still exits `1`) and when stdin closes. A crash once the server is serving is logged, and no flush is promised for it.
* `OKFIT_TRACE_LEVEL` sets the trace level: `error` exports no spans, and an unrecognised value warns once on stderr and does not stop the server.

### What does not change

* With no endpoint set, stdout, stderr and exit codes are as before and the exporter is never loaded.
* Stdout stays the framed language server wire. With a collector that is down, stdout and the exit code are unchanged, and the exporter may log a line of its own on stderr.
* A variable the exporter cannot read, such as an endpoint that is not a URL, turns telemetry off and the server serves normally. stderr gets one line that names the variable and never its value, for example `okfit: telemetry is off: OTEL_EXPORTER_OTLP_ENDPOINT is not valid`, or `okfit: telemetry is off: the exporter could not start` when no variable is at fault. All three signals are off then. The client is sent no message for it.

### What the export carries

A span that fails records the error's message in its status and an `exception` event with the message and a stack trace. Those name absolute paths (the config file, the bundle root) and the install location, and okfit does not strip them. With `OTEL_LOGS_EXPORTER=otlp`, okfit's own log lines are exported too, and some of them name paths. Read this before pointing okfit at a collector you do not own. The server's warnings name bundle roots and workspace folders. With logs exported the server keeps its own log format on stderr.

The server has no per-request span, so each document revalidation and each workspace resolve is a root span of its own. okfit's own spans are named `Module.operation`. Their attributes hold counts, ids and the bundle name, and on a session that succeeds no document text, document URI, workspace folder name or path appears on okfit's own spans. Spans the kit's libraries emit are named `effected.*`, are not okfit's, and carry file paths: wherever git runs, the git spans carry the repository's absolute path and can carry a ref and a relative file path.

Individual span names and attributes are not a contract and may change between releases.
