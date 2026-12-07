/**
 * @module-tag unit
 */

// `telemetry.ts` wraps the exporter layer in the kit's `TelemetryRedaction.layer`, so a failed span exports the error's
// tag where it would export the message. No e2e of this package forces a failing span, so dropping the wrap would keep
// every other test green. This builds the exported layer against a loopback collector, fails a span whose message holds
// a path, and holds what the collector received.

import { assert, describe, it } from "@effect/vitest";
import { Data, Effect } from "effect";
import { rawSpans, startCollector } from "./e2e/utils/collector.js";

/** The path the failing probe span's message holds. */
const SECRET_PATH = "/secret/dir/okfit.toml";

/** A failure whose message holds a path, as a real error's message can. */
class ProbeFailure extends Data.TaggedError("ProbeFailure")<{ readonly message: string }> {}

/** The span as the exporter sent it, narrowed to what the check reads. */
interface ExportedSpan {
	readonly name: string;
	readonly status?: { readonly message?: string };
}

/** Sets `env` on `process.env` for the scope and puts the earlier values back when it closes. */
const scopedEnv = (env: Record<string, string>) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
			Object.assign(process.env, env);
			return saved;
		}),
		(saved) =>
			Effect.sync(() => {
				for (const [key, value] of Object.entries(saved)) {
					if (value === undefined) delete process.env[key];
					else process.env[key] = value;
				}
			}),
	);

// One test, because `McpTelemetry` builds its exporter once per process.
describe("the MCP server's exported telemetry", () => {
	// Catches: the telemetry layer losing its `TelemetryRedaction.layer` wrap, which exports the error's message (and so
	// the path) in the failed span's status.
	it.live("exports a failed span with the error's tag and no message or path", () =>
		Effect.gen(function* () {
			const collector = yield* Effect.acquireRelease(
				Effect.promise(() => startCollector()),
				(started) => Effect.promise(() => started.close()),
			);
			yield* scopedEnv({
				OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
				OTEL_TRACES_EXPORTER: "otlp",
				OTEL_BSP_SCHEDULE_DELAY: "600000",
			});
			// Imported after the variables are set: the exporter reads them when its layer builds.
			const { telemetry } = yield* Effect.promise(() => import("../src/telemetry.js"));

			yield* Effect.fail(new ProbeFailure({ message: `cannot read ${SECRET_PATH}` })).pipe(
				Effect.withSpan("Probe.failing"),
				Effect.ignore,
				Effect.provide(telemetry.layer),
				Effect.scoped,
			);

			// The layer was released when the scope closed, which flushed what it held.
			const failing = (rawSpans(collector.requests) as ReadonlyArray<ExportedSpan>).find(
				(candidate) => candidate.name === "Probe.failing",
			);
			assert.isDefined(failing);
			assert.strictEqual(failing?.status?.message, "ProbeFailure");
			assert.notInclude(JSON.stringify(collector.requests), SECRET_PATH);
		}).pipe(Effect.scoped),
	);
});
