import { assert, describe, it } from "@effect/vitest";
import { telemetryRequested } from "../src/telemetry.js";

const ENDPOINTS = [
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
	"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
	"OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
] as const;

const URL = "http://localhost:4318";

describe("telemetryRequested", () => {
	it("is false for an empty environment", () => {
		assert.isFalse(telemetryRequested({}));
	});

	for (const name of ENDPOINTS) {
		it(`is true for ${name} alone`, () => {
			assert.isTrue(telemetryRequested({ [name]: URL }));
		});

		it(`is false for an empty ${name}`, () => {
			assert.isFalse(telemetryRequested({ [name]: "" }));
		});

		it(`is false for an undefined ${name}`, () => {
			assert.isFalse(telemetryRequested({ [name]: undefined }));
		});

		it(`is false for a whitespace-only ${name}`, () => {
			for (const blank of [" ", "   ", "\t", " \n "]) {
				assert.isFalse(telemetryRequested({ [name]: blank }), JSON.stringify(blank));
			}
		});
	}

	it("ignores variables that name no endpoint", () => {
		assert.isFalse(telemetryRequested({ OTEL_TRACES_EXPORTER: "otlp", OTEL_SERVICE_NAME: "x" }));
	});

	it("is false when OTEL_SDK_DISABLED is true, in any case", () => {
		assert.isFalse(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "true" }));
		assert.isFalse(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "TRUE" }));
		assert.isFalse(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "True" }));
	});

	it("is false when a blank endpoint is the only one set, and true when another endpoint is real", () => {
		assert.isFalse(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: "  ", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "" }));
		assert.isTrue(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: "  ", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: URL }));
	});

	it("is false when OTEL_SDK_DISABLED is true with surrounding whitespace", () => {
		assert.isFalse(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: " true " }));
	});

	it("is true when OTEL_SDK_DISABLED is false or anything else", () => {
		assert.isTrue(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "false" }));
		assert.isTrue(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "" }));
	});

	// Only `true` keeps the exporter module from loading. The other spellings of a true boolean that Effect's `Config`
	// accepts (`1`, `yes`, `on`) load it: the exporter then reads the variable as disabled and exports nothing, which is
	// the exporter's reading and not this predicate's.
	it("is true when OTEL_SDK_DISABLED is spelled 1, yes or on", () => {
		for (const spelling of ["1", "yes", "on"]) {
			assert.isTrue(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: spelling }), spelling);
		}
	});
});
