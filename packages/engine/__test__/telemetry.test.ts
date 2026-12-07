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
	}

	it("ignores variables that name no endpoint", () => {
		assert.isFalse(telemetryRequested({ OTEL_TRACES_EXPORTER: "otlp", OTEL_SERVICE_NAME: "x" }));
	});

	it("is false when OTEL_SDK_DISABLED is true, in any case", () => {
		assert.isFalse(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "true" }));
		assert.isFalse(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "TRUE" }));
		assert.isFalse(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "True" }));
	});

	it("is true when OTEL_SDK_DISABLED is false or anything else", () => {
		assert.isTrue(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "false" }));
		assert.isTrue(telemetryRequested({ OTEL_EXPORTER_OTLP_ENDPOINT: URL, OTEL_SDK_DISABLED: "" }));
	});
});
