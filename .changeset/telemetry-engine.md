---
"@okfit/engine": minor
---

## Features

### Telemetry helpers for front ends

* `telemetryRequested(env)` says whether an environment asks for OpenTelemetry export: `OTEL_SDK_DISABLED` is not `true` and at least one OTLP endpoint variable is not blank. A front end uses it to load an exporter only when one is wanted.
* `telemetryOffLine(cause)` builds the one stderr line a front end prints when its exporter cannot be built, for example `okfit: telemetry is off: OTEL_BSP_SCHEDULE_DELAY is not valid`. It names the variable, only when it is one of the `OTEL_*` variables Effect's exporter reads, and never its value. When no variable is at fault it says `okfit: telemetry is off: the exporter could not start`.
* `RunOptions.bundleName` names the bundle a validation run covers. The run's `Validate.run` span records it as `okfit.bundle.name`; without it the span carries the config's bundle name, or none.

### Spans

The engine now emits spans for a bundle validation (`Validate.run`, `Validate.runSet`) and for resolving the project config and the bundle set (`ProjectConfig.resolve`, `BundleSet.resolve`). Their attributes hold counts, ids and the bundle name.

## Refactoring

* Every span the engine names is now `Module.operation`. Spans that were `okfit/<area>/<name>` are renamed to match, for example `okfit/verify/runVerify` is now `Verify.runVerify` and `okfit/sync/syncGenerated` is now `Sync.syncGenerated`. Individual span names and attributes are not a contract and may change between releases.
