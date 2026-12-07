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
* A failed run's top span, `Okfit.run`, records `error.type`: the name of the error, never its message.

### What does not change

* With no endpoint set, stdout, stderr and exit codes are as before and the exporter is never loaded. The one visible difference is a defect report's `in:` line, which now starts with `Okfit.run`.
* With a collector that is down, stdout and the exit code are unchanged.
* A variable the exporter cannot read, such as an endpoint that is not a URL, turns telemetry off for the run instead of failing it. stderr gets one line that names the variable and never its value, for example `okfit: telemetry is off: OTEL_EXPORTER_OTLP_ENDPOINT is not valid`. All three signals are off for that run.

### What the spans carry

okfit's own spans are named `Module.operation` and record counts, ids and the bundle name. They never record document text, config text, an environment value or an absolute path. Spans the kit's libraries emit are named `effected.*`, are not okfit's, and carry file paths: wherever git runs, the git spans carry the repository's absolute path and can carry a ref and a relative file path.

Individual span names and attributes are not a contract and may change between releases. The CLI's own spans were renamed to this form, for example `okfit/cli/printDiagnostics` is now `Cli.printDiagnostics`.
