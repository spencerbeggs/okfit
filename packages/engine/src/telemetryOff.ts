/**
 * The one line a front end writes to stderr when its telemetry exporter could not be built.
 *
 * @packageDocumentation
 */

import { Cause } from "effect";

/** A `Config` failure names its variable as `at ["OTEL_X"]`; only a name of that shape is taken, never a value. */
const VARIABLE_PATH = /at \["(OTEL_[A-Z0-9_]+)"\]/;

/**
 * The line a front end writes to stderr when its telemetry exporter failed to build, so the run goes on without
 * telemetry instead of failing: `okfit: telemetry is off: OTEL_X is not valid`.
 *
 * @remarks
 * Core builds the exporter with `Effect.orDie`, so a variable it cannot read (an endpoint that is not a URL, a delay
 * that is not a number) arrives as a defect. The variable is named when the failure's `Config` path says which; the
 * line otherwise says `an OTEL_* variable`. It never carries the variable's value, and a name is taken only from the
 * `at ["NAME"]` path shape, so a value that spells a name cannot reach the line. It writes nothing itself and is free of
 * `effect/observability`: each entry point wraps its own exporter layer and writes the line to its own stderr.
 *
 * @param cause - The cause the exporter layer failed with.
 *
 * @public
 */
export const telemetryOffLine = (cause: Cause.Cause<unknown>): string =>
	`okfit: telemetry is off: ${VARIABLE_PATH.exec(Cause.pretty(cause))?.[1] ?? "an OTEL_* variable"} is not valid`;
