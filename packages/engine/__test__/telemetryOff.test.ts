import { assert, describe, it } from "@effect/vitest";
import { Cause, Config, ConfigProvider, Effect } from "effect";
import { telemetryOffLine } from "../src/telemetryOff.js";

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

describe("telemetryOffLine", () => {
	it.effect("names the variable a Config read failed on, for a URL, an integer and a boolean", () =>
		Effect.gen(function* () {
			const cases = [
				["OTEL_EXPORTER_OTLP_ENDPOINT", "not a url SECRET", Config.URL],
				["OTEL_BSP_SCHEDULE_DELAY", "not-a-number-SECRET", Config.Int],
				["OTEL_SDK_DISABLED", "maybe-SECRET", Config.Boolean],
			] as const;
			for (const [variable, value, read] of cases) {
				const line = telemetryOffLine(yield* unreadable(variable, value, read));
				assert.strictEqual(line, `okfit: telemetry is off: ${variable} is not valid`);
				assert.notInclude(line, "SECRET");
			}
		}),
	);

	it("names no variable when the failure names none, and never takes a name out of a value", () => {
		const generic = "okfit: telemetry is off: an OTEL_* variable is not valid";
		assert.strictEqual(telemetryOffLine(Cause.die(new Error("boom"))), generic);
		assert.strictEqual(telemetryOffLine(Cause.die("OTEL_FROM_A_VALUE")), generic);
		assert.strictEqual(telemetryOffLine(Cause.die(new Error('the value was OTEL_FROM_A_VALUE at ["x"]'))), generic);
	});
});
