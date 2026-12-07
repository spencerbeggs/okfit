import { assert, describe, it } from "@effect/vitest";
import { Cause, Config, ConfigProvider, Effect, Schema, SchemaIssue } from "effect";
import { telemetryOffLine } from "../src/telemetryOff.js";

const GENERIC = "okfit: telemetry is off: an OTEL_* variable is not valid";

/** The cause core's exporter dies with when `read` cannot read a variable: `Config` read through `orDie`. */
const unreadable = (variable: string, value: string, read: (name: string) => Config.Config<unknown>) =>
	Effect.gen(function* () {
		const exit = yield* Effect.exit(
			read(variable).pipe(
				Effect.orDie,
				Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ [variable]: value }))),
			),
		);
		if (exit._tag !== "Failure") {
			return yield* Effect.die("expected the read to fail");
		}
		return exit.cause;
	});

/**
 * A `ConfigError` defect for `variable` whose own message echoes `value`: the failure core's schema checks can build
 * when a check reports the offending input, written by hand because the readers core uses today do not echo it.
 */
const echoing = (variable: string, value: string): Cause.Cause<never> =>
	Cause.die(
		new Config.ConfigError(
			new Schema.SchemaError(new SchemaIssue.Pointer([variable], new SchemaIssue.InvalidValue({ message: value }))),
		),
	);

describe("telemetryOffLine", () => {
	it.effect("names the variable a Config read failed on, for a URL, an integer, a boolean and a literal", () =>
		Effect.gen(function* () {
			const cases = [
				["OTEL_EXPORTER_OTLP_ENDPOINT", "not a url SECRET", Config.URL],
				["OTEL_BSP_SCHEDULE_DELAY", "not-a-number-SECRET", Config.Int],
				["OTEL_SDK_DISABLED", "maybe-SECRET", Config.Boolean],
				["OTEL_TRACES_SAMPLER", "weird-SECRET", (name: string) => Config.Literals(["always_on", "always_off"], name)],
				["OTEL_METRIC_EXPORT_INTERVAL", "soon-SECRET", Config.Finite],
			] as const;
			for (const [variable, value, read] of cases) {
				const line = telemetryOffLine(yield* unreadable(variable, value, read));
				assert.strictEqual(line, `okfit: telemetry is off: ${variable} is not valid`);
				assert.notInclude(line, "SECRET");
			}
		}),
	);

	it("names no variable when the failure names none", () => {
		assert.strictEqual(telemetryOffLine(Cause.die(new Error("boom"))), GENERIC);
		assert.strictEqual(telemetryOffLine(Cause.die("OTEL_BSP_SCHEDULE_DELAY")), GENERIC);
	});

	// Fails without the closed-source guard: the old line took the first `at ["OTEL_..."]` out of the rendered text of
	// any cause, so an error message that spelled one named a variable that was never read.
	it('a cause whose message spells at ["OTEL_FROM_A_VALUE"] yields the generic line', () => {
		assert.strictEqual(telemetryOffLine(Cause.die(new Error('at ["OTEL_FROM_A_VALUE"]'))), GENERIC);
		assert.strictEqual(telemetryOffLine(Cause.fail('Expected a number at ["OTEL_BSP_SCHEDULE_DELAY"]')), GENERIC);
	});

	// A real `ConfigError` for a variable core's exporter never reads is not named either: the name is taken only from
	// the closed list of the variables `Otlp.layerFromConfig` reads.
	it.effect("a Config failure on a variable the exporter does not read yields the generic line", () =>
		Effect.gen(function* () {
			assert.strictEqual(telemetryOffLine(yield* unreadable("OTEL_NOT_READ_BY_CORE", "x", Config.Int)), GENERIC);
			assert.strictEqual(telemetryOffLine(yield* unreadable("PATH", "x", Config.Int)), GENERIC);
		}),
	);

	// What can be guaranteed: the name comes from the failure's structure, so the value in the message never decides it.
	// A failed read of one real variable whose value spells another real variable names the one that failed.
	it("a value that spells another listed variable never changes which variable the line names", () => {
		const hostile = 'at ["OTEL_EXPORTER_OTLP_ENDPOINT"]';
		const line = telemetryOffLine(echoing("OTEL_BSP_SCHEDULE_DELAY", hostile));
		assert.strictEqual(line, "okfit: telemetry is off: OTEL_BSP_SCHEDULE_DELAY is not valid");
		assert.notInclude(line, "OTEL_EXPORTER_OTLP_ENDPOINT");
		// And a value that spells an unlisted name, under a variable that is not listed either, names nothing.
		assert.strictEqual(telemetryOffLine(echoing("NOT_OTEL", 'at ["OTEL_BSP_SCHEDULE_DELAY"]')), GENERIC);
	});
});
