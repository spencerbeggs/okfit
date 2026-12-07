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

import { Cause, Console, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Otlp, OtlpSerialization } from "effect/observability";
import { CLI_VERSION } from "./version.js";

/** The exporter as core builds it: it reads the `OTEL_*` variables through `Config` and dies on a value it cannot read. */
const exporter = Otlp.layerFromConfig({
	resource: { serviceName: "okfit", serviceVersion: CLI_VERSION },
}).pipe(Layer.provide(Layer.mergeAll(OtlpSerialization.layerJson, FetchHttpClient.layer)));

/** A `Config` failure names its variable as `at ["OTEL_X"]`; only a name of that shape is taken, never a value. */
const VARIABLE_PATH = /at \["(OTEL_[A-Z0-9_]+)"\]/;

/** The variable a failed build names, or a generic phrase when the failure names none. */
const invalidVariable = (cause: Cause.Cause<unknown>): string =>
	VARIABLE_PATH.exec(Cause.pretty(cause))?.[1] ?? "an OTEL_* variable";

/**
 * The exporter, configured from the standard `OTEL_*` variables: it posts spans to the OTLP endpoint only when
 * `OTEL_TRACES_EXPORTER` includes `otlp` beside an endpoint, and installs a flusher and nothing else otherwise.
 *
 * @remarks
 * The service name is `okfit` and the version is this package's own. The layer brings its own `HttpClient` and
 * serialization, so `CliRuntime.main` needs no HTTP service on the platform for it. It keeps the CLI's logger: core's
 * OTLP logger merges with the loggers already installed.
 *
 * A telemetry setting that cannot be read (an endpoint that is not a URL, a delay that is not a number) turns
 * telemetry off for the run instead of failing it: core builds the exporter with `Effect.orDie`, and `CliRuntime.main`
 * builds this layer before the program, so a defect would stop the command. The run proceeds and stderr gets one
 * line that names the variable and never its value. `CliRuntime.main` reads nothing from this layer, so the fallback
 * is an empty layer.
 *
 * @public
 */
export const layer: Layer.Layer<never> = exporter.pipe(
	Layer.catchCause((cause) =>
		Cause.hasInterruptsOnly(cause)
			? Layer.empty
			: Layer.effectDiscard(Console.error(`okfit: telemetry is off: ${invalidVariable(cause)} is not valid`)),
	),
);
