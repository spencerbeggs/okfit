/**
 * Whether a run asks for telemetry export.
 *
 * @packageDocumentation
 */

/** The variables that name an OTLP endpoint: the shared one, and one per signal. */
const ENDPOINT_VARIABLES = [
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
	"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
	"OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
] as const;

/**
 * Whether `env` asks for OpenTelemetry export: `OTEL_SDK_DISABLED` is not `true` (in any case, ignoring surrounding
 * whitespace) and at least one OTLP endpoint variable holds something other than whitespace.
 *
 * @remarks
 * A pure predicate over the environment a front end passes in, so a program that needs no telemetry never loads the
 * exporter. It reads no `process` itself and says nothing about which signal exports: the exporter's own
 * `OTEL_<SIGNAL>_EXPORTER` variables decide that.
 *
 * @param env - The environment to read, usually `process.env`.
 *
 * @public
 */
export const telemetryRequested = (env: Readonly<Record<string, string | undefined>>): boolean =>
	env.OTEL_SDK_DISABLED?.trim().toLowerCase() !== "true" &&
	ENDPOINT_VARIABLES.some((name) => (env[name]?.trim() ?? "") !== "");
