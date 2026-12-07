/**
 * @module-tag e2e
 */

// `okfit` exports its spans over OTLP when the standard `OTEL_*` variables ask for it, and is byte-identical to a run
// without them otherwise. Each test spawns the built bin against a loopback collector (`utils/collector.ts`) and reads
// the spans from the bodies the collector recorded.
//
// Every delivery assertion sets `OTEL_BSP_SCHEDULE_DELAY` to ten minutes and reads the collector the moment the
// process has exited: the periodic export cannot have fired, so only the flush at the end of the run can have shipped
// the spans.

import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Collector } from "./utils/collector.js";
import { collectedSpans, startCollector } from "./utils/collector.js";
import type { Sandbox } from "./utils/fixtures.js";
import { copyFixtureInto, makeSandbox } from "./utils/fixtures.js";
import { runOkfit } from "./utils/okfit.js";
import { TestPlatform } from "./utils/platform.js";

const PROFILES_FIXTURES = resolve(import.meta.dirname, "..", "..", "..", "profiles", "__test__", "fixtures");
const CLEAN_FIXTURE = join(PROFILES_FIXTURES, "software-project");
const PROFILE_BAD_FIXTURE = join(PROFILES_FIXTURES, "bad", "no-project");

/** The exporter's periodic flush, ten minutes: far beyond any test, so the exit-time flush is the one under test. */
const TEN_MINUTES_MS = "600000";

/** A fixed clock, so two runs of the same bundle print the same bytes. */
const FIXED_NOW = "2026-09-05T00:00:00Z";

/** The variables that turn export on for a collector at `url`. */
const exportEnv = (url: string): Record<string, string> => ({
	OTEL_EXPORTER_OTLP_ENDPOINT: url,
	OTEL_TRACES_EXPORTER: "otlp",
	OTEL_BSP_SCHEDULE_DELAY: TEN_MINUTES_MS,
});

/** Runs `body` with a collector, closing it afterwards. */
const withCollector = <A, E, R>(body: (collector: Collector) => Effect.Effect<A, E, R>) =>
	Effect.acquireUseRelease(
		Effect.promise(() => startCollector()),
		body,
		(collector) => Effect.promise(() => collector.close()),
	).pipe(Effect.provide(TestPlatform));

/** A sandbox holding the clean software-project fixture as its project. */
const cleanSandbox = Effect.promise(async (): Promise<Sandbox> => {
	const sandbox = await makeSandbox();
	await copyFixtureInto(CLEAN_FIXTURE, sandbox.cwd);
	return sandbox;
});

describe("okfit telemetry export", () => {
	it.effect("exports the run's spans to the collector", () =>
		withCollector((collector) =>
			Effect.gen(function* () {
				const sandbox = yield* cleanSandbox;
				const result = yield* runOkfit(["validate"], {
					cwd: sandbox.cwd,
					env: { ...sandbox.env, ...exportEnv(collector.url) },
				});
				assert.strictEqual(result.exitCode, 0);
				// Delivered by the time the process has exited, with the periodic export ten minutes away.
				const traces = collector.requests.filter((request) => request.path === "/v1/traces");
				assert.isAbove(traces.length, 0, `no POST to /v1/traces; saw [${collector.requests.map((r) => r.path)}]`);
				const spans = collectedSpans(collector.requests);
				const names = spans.map((span) => span.name);
				assert.include(names, "Okfit.run");
				assert.include(names, "Validate.run");
				assert.deepStrictEqual([...new Set(spans.map((span) => span.serviceName))], ["okfit"]);
			}),
		),
	);

	it.effect("keeps stdout and the exit code when exporting", () =>
		withCollector((collector) =>
			Effect.gen(function* () {
				const sandbox = yield* cleanSandbox;
				const base = { ...sandbox.env, OKFIT_NOW: FIXED_NOW };
				const plain = yield* runOkfit(["validate", "--format", "json"], { cwd: sandbox.cwd, env: base });
				const exporting = yield* runOkfit(["validate", "--format", "json"], {
					cwd: sandbox.cwd,
					env: { ...base, ...exportEnv(collector.url) },
				});
				assert.isAbove(plain.stdout.length, 0);
				assert.strictEqual(exporting.stdout, plain.stdout);
				assert.strictEqual(exporting.stderr, plain.stderr);
				assert.strictEqual(exporting.exitCode, plain.exitCode);
				// The control: the second run really exported.
				assert.include(
					collectedSpans(collector.requests).map((span) => span.name),
					"Validate.run",
				);
			}),
		),
	);

	it.effect("exports nothing without OTEL_TRACES_EXPORTER", () =>
		withCollector((collector) =>
			Effect.gen(function* () {
				const sandbox = yield* cleanSandbox;
				const plain = yield* runOkfit(["validate"], { cwd: sandbox.cwd, env: sandbox.env });
				const result = yield* runOkfit(["validate"], {
					cwd: sandbox.cwd,
					env: { ...sandbox.env, OTEL_EXPORTER_OTLP_ENDPOINT: collector.url },
				});
				assert.deepStrictEqual(collector.requests, []);
				assert.strictEqual(result.stdout, plain.stdout);
				assert.strictEqual(result.stderr, plain.stderr);
				assert.strictEqual(result.exitCode, plain.exitCode);
			}),
		),
	);

	it.effect("exports nothing when OTEL_SDK_DISABLED is true", () =>
		withCollector((collector) =>
			Effect.gen(function* () {
				const sandbox = yield* cleanSandbox;
				const plain = yield* runOkfit(["validate"], { cwd: sandbox.cwd, env: sandbox.env });
				const result = yield* runOkfit(["validate"], {
					cwd: sandbox.cwd,
					env: { ...sandbox.env, ...exportEnv(collector.url), OTEL_SDK_DISABLED: "true" },
				});
				assert.deepStrictEqual(collector.requests, []);
				assert.strictEqual(result.stdout, plain.stdout);
				assert.strictEqual(result.stderr, plain.stderr);
				assert.strictEqual(result.exitCode, plain.exitCode);
			}),
		),
	);

	it.effect("an unreachable collector changes neither stdout nor the exit code", () =>
		Effect.gen(function* () {
			const sandbox = yield* cleanSandbox;
			const plain = yield* runOkfit(["validate", "--format", "json"], {
				cwd: sandbox.cwd,
				env: { ...sandbox.env, OKFIT_NOW: FIXED_NOW },
			});
			// Port 1 on loopback: nothing listens, so every post is refused. The exporter may write a line to stderr.
			const result = yield* runOkfit(["validate", "--format", "json"], {
				cwd: sandbox.cwd,
				env: { ...sandbox.env, OKFIT_NOW: FIXED_NOW, ...exportEnv("http://127.0.0.1:1") },
			});
			assert.strictEqual(result.stdout, plain.stdout);
			assert.strictEqual(result.exitCode, plain.exitCode);
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("a run that fails still exports", () =>
		withCollector((collector) =>
			Effect.gen(function* () {
				// Exit 1: a bundle with one error finding.
				const findings = yield* Effect.promise(async (): Promise<Sandbox> => {
					const sandbox = await makeSandbox();
					await copyFixtureInto(PROFILE_BAD_FIXTURE, join(sandbox.cwd, "okf"));
					return sandbox;
				});
				const failed = yield* runOkfit(["validate"], {
					cwd: findings.cwd,
					env: { ...findings.env, ...exportEnv(collector.url) },
				});
				assert.strictEqual(failed.exitCode, 1);
				const findingsSpans = collectedSpans(collector.requests);
				assert.include(
					findingsSpans.map((span) => span.name),
					"Validate.run",
				);
				// Findings are a result, not a failure: `Okfit.run` ends without an error status or an `error.type`.
				const findingsRun = findingsSpans.find((span) => span.name === "Okfit.run");
				assert.deepStrictEqual(findingsRun && [findingsRun.statusCode, "error.type" in findingsRun.attributes], [
					0,
					false,
				]);

				// Exit 3: a config that does not parse.
				const malformed = yield* Effect.promise(async (): Promise<Sandbox> => {
					const sandbox = await makeSandbox();
					await writeFile(join(sandbox.cwd, "bad.toml"), `[bundle\npath = "okf"\n`, "utf8");
					return sandbox;
				});
				const before = collectedSpans(collector.requests).length;
				const broken = yield* runOkfit(["validate", "--config", join(malformed.cwd, "bad.toml")], {
					cwd: malformed.cwd,
					env: { ...malformed.env, ...exportEnv(collector.url) },
				});
				assert.strictEqual(broken.exitCode, 3);
				const delivered = collectedSpans(collector.requests).slice(before);
				assert.isAbove(delivered.length, 0, "the failing run delivered no span");
				// The whole run is one `Okfit.run` span: a typed failure ends it as an error and names the error.
				const brokenRun = delivered.find((span) => span.name === "Okfit.run");
				assert.deepStrictEqual(brokenRun && [brokenRun.statusCode, brokenRun.attributes["error.type"]], [
					2,
					"ConfigMalformedError",
				]);
			}),
		),
	);

	// No span on the validate path is a Debug span after Task 1 (every span is at its default level), so there is none
	// for `OKFIT_TRACE_LEVEL=info` to drop and the test would pass whatever the variable does. Un-skip it with the first
	// Debug-level span: assert the delivered names lack it under `info` and hold it without the variable.
	it.skip("OKFIT_TRACE_LEVEL=info drops debug spans", () => undefined);
});
