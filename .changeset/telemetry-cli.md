---
"@okfit/cli": minor
---

## Features

### Export traces, metrics and logs over OTLP

`okfit` exports its traces, metrics and logs over OTLP when the standard OpenTelemetry environment variables ask for it. There is no okfit config key and no flag.

* Set an endpoint, `OTEL_EXPORTER_OTLP_ENDPOINT` or a per-signal one such as `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, and name the exporter for each signal you want, for example `OTEL_TRACES_EXPORTER=otlp`. An endpoint alone exports nothing.
* `OTEL_EXPORTER_OTLP_HEADERS` carries a collector's key. `OTEL_SDK_DISABLED=true` turns export off.
* The service name is `okfit` and the service version is the CLI's own version.
* Spans are delivered when the run ends, including a run that exits `1` on findings or `3` on a failure.
* `OKFIT_TRACE_LEVEL` sets the trace level.
* A failed run's top span, `Okfit.run`, records `error.type`, the name of the error. The error's message is in the span's status, see below.

### What does not change

* With no endpoint set, the exporter is never loaded. A defect report's `in:` line now starts with `Okfit.run`.
* With a collector that is down, stdout and the exit code are unchanged.
* A variable the exporter cannot read, such as an endpoint that is not a URL, turns telemetry off for the run instead of failing it. stderr gets one line that names the variable and never its value, for example `okfit: telemetry is off: OTEL_EXPORTER_OTLP_ENDPOINT is not valid`, or `okfit: telemetry is off: the exporter could not start` when no variable is at fault. All three signals are off for that run.

### What the export carries

A span that fails records the error's message in its status and an `exception` event with the message and a stack trace. Those name absolute paths (the config file, the bundle root) and the install location, and okfit does not strip them. With `OTEL_LOGS_EXPORTER=otlp`, okfit's own log lines are exported too, and some of them name paths. Read this before pointing okfit at a collector you do not own. The failure report the CLI prints on stderr is exported as a log record.

okfit's own spans are named `Module.operation`. Their attributes hold counts, ids and the bundle name. Spans the kit's libraries emit are named `effected.*`, are not okfit's, and carry file paths: wherever git runs, the git spans carry the repository's absolute path and can carry a ref and a relative file path.

Individual span names and attributes are not a contract and may change between releases. The CLI's own spans were renamed to this form, for example `okfit/cli/printDiagnostics` is now `Cli.printDiagnostics`.
