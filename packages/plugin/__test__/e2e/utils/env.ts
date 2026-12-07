/** The variables that turn telemetry on or tune it: the standard `OTEL_*` set and okfit's own trace level. */
const TELEMETRY_VARIABLE = /^(?:OTEL_|OKFIT_TRACE_LEVEL$)/;

/**
 * A copy of `env` without the telemetry variables. A test that hands the child the parent's environment wholesale
 * (a packed-install run, which needs `PATH`, `HOME` and the package manager's own variables) would otherwise export
 * to a developer's real collector, or print a telemetry-off line, when the shell that runs the suite has them set.
 */
export const withoutTelemetryEnv = (
	env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> =>
	Object.fromEntries(Object.entries(env).filter(([name]) => !TELEMETRY_VARIABLE.test(name)));
