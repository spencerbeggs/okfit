/**
 * The CLI's OpenTelemetry exporter: the one file of this package that imports `effect/observability`.
 *
 * @remarks
 * `main.ts` loads this module with a dynamic `import("./telemetry.js")` only when `telemetryRequested` says the
 * environment asks for export, so a run with no OTLP endpoint never loads the exporter. Nothing imports it
 * statically; `__test__/boundaries.test.ts` holds both rules.
 *
 * @packageDocumentation
 */

import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Otlp, OtlpSerialization } from "effect/observability";
import { CLI_VERSION } from "./version.js";

/**
 * The exporter, configured from the standard `OTEL_*` variables: it posts spans to the OTLP endpoint only when
 * `OTEL_TRACES_EXPORTER` includes `otlp` beside an endpoint, and installs a flusher and nothing else otherwise.
 *
 * @remarks
 * The service name is `okfit` and the version is this package's own. The layer brings its own `HttpClient` and
 * serialization, so `CliRuntime.main` needs no HTTP service on the platform for it. It keeps the CLI's logger: core's
 * OTLP logger merges with the loggers already installed.
 *
 * @public
 */
export const layer: Layer.Layer<never> = Otlp.layerFromConfig({
	resource: { serviceName: "okfit", serviceVersion: CLI_VERSION },
}).pipe(Layer.provide(Layer.mergeAll(OtlpSerialization.layerJson, FetchHttpClient.layer)));
