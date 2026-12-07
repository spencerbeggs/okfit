/**
 * @module-tag e2e
 */

// `okfit-lsp` exports its spans over OTLP when the standard `OTEL_*` variables ask for it, and is unchanged otherwise.
// Each test spawns the built bin against a loopback collector (`utils/collector.ts`) and reads the spans from the
// bodies the collector recorded.
//
// Every delivery assertion sets `OTEL_BSP_SCHEDULE_DELAY` to ten minutes, so the periodic export cannot have fired: a
// span that reached the collector was sent by a flush, here the release of the telemetry layer when the session ends
// (`shutdown` then `exit`, or stdin closing).
//
// The child's environment is what `spawnLsp` is given and nothing else: `ChildProcess.make` is never given
// `extendEnv`, and the sandbox's `env` names only PATH, HOME, XDG_* and NO_COLOR, so an `OTEL_*` or `OKFIT_TRACE_LEVEL`
// exported in the shell that runs the suite is not inherited. Only what a test passes reaches the bin.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { CollectedSpan } from "./utils/collector.js";
import { closedCollectorUrl, collectedSpans, startCollector } from "./utils/collector.js";
import { LSP_BIN, spawnLsp } from "./utils/lspBin.js";
import { makeSandbox } from "./utils/sandbox.js";
import {
	changeAndWaitForDiagnostics,
	exitedWithin,
	openAndWaitForDiagnostics,
	runOneSession,
	shutDown,
	start,
} from "./utils/session.js";

const LOAD_OBSERVER = pathToFileURL(resolve(import.meta.dirname, "utils", "loadObserver.mjs")).href;
const BUILT_MAIN = pathToFileURL(resolve(dirname(LSP_BIN), "..", "main.js")).href;
const BUILT_TELEMETRY = pathToFileURL(resolve(dirname(LSP_BIN), "..", "telemetry.js")).href;

/** The span a document session records each time it revalidates: one per `didOpen` and per `didChange` here. */
const SESSION_SPAN = "BundleSession.revalidate";

/**
 * The server's startup line, which it writes on every run, telemetry or not. A test that holds stderr to "nothing
 * else" filters it out first.
 */
const STARTUP_LINE = /^\[[\d:.]+\] INFO \(#\d+\): okfit-lsp \S+$/;

/** Every stderr line but the startup line. */
const otherStderrLines = (stderr: string): ReadonlyArray<string> =>
	stderr.split("\n").filter((line) => line !== "" && !STARTUP_LINE.test(line));

/** A loopback collector for the test's scope. */
const collector = Effect.acquireRelease(
	Effect.promise(() => startCollector()),
	(started) => Effect.promise(() => started.close()),
);

/** A temporary directory for the test's scope. */
const scopedTempDir = Effect.acquireRelease(
	Effect.promise(() => mkdtemp(join(tmpdir(), "okfit-lsp-loads-"))),
	(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
);

/** The environment that turns the OTLP traces exporter on, with a batch delay that never fires inside a test. */
const exportTo = (url: string): Record<string, string> => ({
	OTEL_EXPORTER_OTLP_ENDPOINT: url,
	OTEL_TRACES_EXPORTER: "otlp",
	OTEL_BSP_SCHEDULE_DELAY: "600000",
});

/** The names of the spans in `spans`, in arrival order. */
const namesOf = (spans: ReadonlyArray<CollectedSpan>): ReadonlyArray<string> => spans.map((span) => span.name);

/** The nanoseconds since the epoch now, on the clock the exporter stamps spans with. */
const nowNanos = (): bigint => BigInt(Date.now()) * 1_000_000n;

describe("okfit-lsp telemetry", () => {
	// Catches: a telemetry layer that is never provided under the server (no spans at all), a wrong service name, and a
	// release that does not drain the exporter on `exit` (the 10-minute batch delay means nothing else would send them).
	it.live("exports a session's spans", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(started.url) });
			assert.strictEqual(yield* runOneSession(server, sandbox), 0);
			const spans = collectedSpans(started.requests);
			assert.include(namesOf(spans), SESSION_SPAN);
			assert.include(namesOf(spans), "Validate.run");
			assert.isTrue(spans.every((span) => span.serviceName === "okfit-lsp"));
			yield* server.assertOnlyFrames;
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: spans lost when stdin closes with no `exit` frame, the other normal end `LspStdio.teardown` handles.
	it.live("exports a session's spans when the client closes stdin instead of sending exit", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(started.url) });
			yield* start(server, sandbox);
			yield* openAndWaitForDiagnostics(server, sandbox);
			yield* server.send({ jsonrpc: "2.0", id: 2, method: "shutdown", params: null });
			yield* server.readUntilResponse(2);
			yield* server.closeStdin;
			yield* exitedWithin(server);
			assert.include(namesOf(collectedSpans(started.requests)), SESSION_SPAN);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: the exporter's own log lines reaching stdout, the LSP wire, where a client reads them as a corrupt frame
	// (a layer built outside the server's launch is not under `LogToStderr` unless the helper provides it). The collector
	// is down and the batch delay is short, so the exporter fails while the server runs.
	it.live("the wire stays clean with an unreachable collector", () =>
		Effect.gen(function* () {
			const down = yield* Effect.promise(() => closedCollectorUrl());
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(down), OTEL_BSP_SCHEDULE_DELAY: "100" });
			yield* start(server, sandbox);
			yield* openAndWaitForDiagnostics(server, sandbox);
			// "Disabling exporter" is core's own wording for a failed export: the wait is for it, and the
			// invariant below does not depend on it. A reworded line times this wait out, and says so.
			const stderr = yield* server.stderrUntil((text) => text.includes("Disabling exporter"), {
				timeout: "10 seconds",
			});
			assert.include(stderr, "Disabling exporter");
			assert.strictEqual(yield* shutDown(server), 0);
			// The invariant: every byte of stdout is a frame, and the exporter's complaint went to stderr.
			yield* server.assertOnlyFrames;
			assert.isAbove(otherStderrLines(yield* server.stderrFinal).length, 0);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// A guard exit has nothing to flush from this bin: the policy is `exitBeforeConnect`, so a crash once serving is
	// only logged and runs no hook, and no span ends before the server connects (the first span of a session starts
	// after `initialize` is answered: `serve` runs after `markConnected`, and nothing before it opens a span). A crash
	// test cannot show a flush that has nothing to send. The wiring is held anyway: `boundaries.test.ts` fails when
	// `guard.useBeforeExit(telemetry.beforeExit)` leaves `main.ts` or moves after the server starts.
	it.skip("a guard exit flushes: skipped, no span ends before the language server connects, so a guard exit has nothing to send", () => {});

	// Catches: the exit hanging on telemetry, or an export from a server that never started. A guard exit before `load`
	// runs exits 1 at once: `beforeExit` is registered inside `load`, so a crash before it flushes nothing, and there is
	// no telemetry layer built yet either.
	it.live("a guard exit before load exits 1 at once and exports nothing", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({
				...sandbox.env,
				...exportTo(started.url),
				OKFIT_LSP_TEST_INJECT_CRASH: "load:uncaughtException",
			});
			assert.strictEqual(yield* exitedWithin(server), 1);
			const stderr = yield* server.stderrFinal;
			assert.include(stderr, "okfit-lsp: uncaughtException");
			assert.notInclude(stderr, "beforeExit");
			assert.strictEqual((yield* server.stdoutFinal).length, 0);
			assert.deepStrictEqual(started.requests, []);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: a crash the guard only logs being treated as an exit (a hook that flushed early and a server that
	// stopped), or the spans being lost across it. The package's own `injectCrash` at `connected` is the hook for that
	// path; under `exitBeforeConnect` it only logs.
	it.live("a crash the guard only logs neither flushes nor stops the server, and the spans still ship at exit", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({
				...sandbox.env,
				...exportTo(started.url),
				OKFIT_LSP_TEST_INJECT_CRASH: "connected:uncaughtException",
			});
			yield* start(server, sandbox);
			yield* openAndWaitForDiagnostics(server, sandbox);
			yield* server.stderrUntil((text) => text.includes("[injected]"), { timeout: "10 seconds" });
			// The crash was reported and the server still answered: nothing was flushed.
			assert.deepStrictEqual(started.requests, []);
			assert.strictEqual(yield* shutDown(server), 0);
			assert.include(namesOf(collectedSpans(started.requests)), SESSION_SPAN);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: telemetry that is imported without an endpoint (a gate removed from `main.ts`), or that needs one to boot.
	// A preload records every module the child loads, so "never loaded" is observed, not inferred from silence.
	it.live("imports nothing without an endpoint", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const logDir = yield* scopedTempDir;
			const sandbox = yield* makeSandbox();
			const loaded = (env: Record<string, string>, name: string) =>
				Effect.gen(function* () {
					const log = join(logDir, `${name}.log`);
					const server = yield* spawnLsp({ ...sandbox.env, ...env, OKFIT_TEST_LOAD_LOG: log }, [], [LOAD_OBSERVER]);
					// The server answers: a missing exporter is not a missing server.
					assert.strictEqual(yield* runOneSession(server, sandbox), 0);
					return (yield* Effect.promise(() => readFile(log, "utf8"))).split("\n");
				}).pipe(Effect.scoped);

			// The cases that must not load it: nothing set, an exporter named but no endpoint, a blank endpoint, an
			// endpoint with the SDK disabled.
			const absent: ReadonlyArray<Record<string, string>> = [
				{},
				{ OTEL_TRACES_EXPORTER: "otlp" },
				{ OTEL_EXPORTER_OTLP_ENDPOINT: "   ", OTEL_TRACES_EXPORTER: "otlp" },
				{ ...exportTo(started.url), OTEL_SDK_DISABLED: "true" },
			];
			for (const [index, env] of absent.entries()) {
				const urls = yield* loaded(env, `absent-${index}`);
				// The observer saw the server: it loaded, so a missing telemetry.js is a real absence.
				assert.include(urls, BUILT_MAIN, JSON.stringify(Object.keys(env)));
				assert.notInclude(urls, BUILT_TELEMETRY, JSON.stringify(Object.keys(env)));
			}
			assert.deepStrictEqual(started.requests, []);

			// The positive control: an endpoint loads it, whether or not a signal exporter is named.
			const present: ReadonlyArray<Record<string, string>> = [
				{ OTEL_EXPORTER_OTLP_ENDPOINT: started.url },
				exportTo(started.url),
			];
			for (const [index, env] of present.entries()) {
				const urls = yield* loaded(env, `present-${index}`);
				assert.include(urls, BUILT_MAIN, JSON.stringify(Object.keys(env)));
				assert.include(urls, BUILT_TELEMETRY, JSON.stringify(Object.keys(env)));
			}
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: an endpoint alone exporting (a hard-wired exporter, `OTEL_TRACES_EXPORTER` ignored): the server answers as
	// before and sends nothing.
	it.live("sends nothing when an endpoint is set but OTEL_TRACES_EXPORTER is not", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({ ...sandbox.env, OTEL_EXPORTER_OTLP_ENDPOINT: started.url });
			assert.strictEqual(yield* runOneSession(server, sandbox), 0);
			assert.deepStrictEqual(otherStderrLines(yield* server.stderrFinal), []);
			assert.deepStrictEqual(started.requests, []);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: a server that writes where it did not before when no `OTEL_*` variable is set.
	it.live("behaves as before with no OTEL_* variable set", () =>
		Effect.gen(function* () {
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp(sandbox.env);
			assert.strictEqual(yield* runOneSession(server, sandbox), 0);
			yield* server.assertOnlyFrames;
			assert.deepStrictEqual(otherStderrLines(yield* server.stderrFinal), []);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// An observability typo must not stop the server, and stdout is the LSP wire: the exporter fails to build (core reads
	// the variables with `Config` and dies), the server serves without telemetry, and stderr gets one line that names the
	// variable and never its value. The line goes to stderr only: the client is sent no `window/logMessage` or
	// `window/showMessage` for it, which `assertOnlyFrames` plus the exact message list below hold.
	for (const [variable, value] of [
		["OTEL_EXPORTER_OTLP_ENDPOINT", "not a url SECRET"],
		["OTEL_BSP_SCHEDULE_DELAY", "not-a-number-SECRET"],
		["OTEL_SDK_DISABLED", "maybe-SECRET"],
	] as const) {
		it.live(`a malformed ${variable} turns telemetry off and the server serves normally`, () =>
			Effect.gen(function* () {
				const started = yield* collector;
				const sandbox = yield* makeSandbox();
				const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(started.url), [variable]: value });
				// `initialize`, one `didOpen` with its diagnostics and `shutdown` are all answered.
				assert.strictEqual(yield* runOneSession(server, sandbox), 0);
				const frames = yield* server.assertOnlyFrames;
				assert.isFalse(frames.some((frame) => frame.method === "window/logMessage"));
				assert.isFalse(frames.some((frame) => frame.method === "window/showMessage"));
				const stderr = yield* server.stderrFinal;
				assert.deepStrictEqual(otherStderrLines(stderr), [`okfit: telemetry is off: ${variable} is not valid`]);
				assert.notInclude(stderr, "SECRET");
				assert.deepStrictEqual(started.requests, []);
			}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
		);
	}

	// What the server exports for one session (`initialize`, one `didOpen`, one `didChange`, `shutdown`), and how it nests.
	// The server records no request or notification span of its own (`@effected/lsp` opens none), so a session's roots are
	// okfit's own: the workspace resolve and each document's revalidate. A span that stays open for the server's life
	// never ends until the layer is released, and so exports late or never: its children would name a parent the
	// collector never saw, or a root would end after the client asked to shut down. So every parent is an exported
	// span, every root is one of the three known roots, and every root ended before `shutdown` was sent.
	it.live("exports the session's spans nested under their own roots, and no span outlives the session", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(started.url) });
			yield* start(server, sandbox);
			const document = yield* openAndWaitForDiagnostics(server, sandbox);
			yield* changeAndWaitForDiagnostics(server, document, "\n[Delta](delta.md)\n");
			const shutdownSent = nowNanos();
			assert.strictEqual(yield* shutDown(server), 0);

			const spans = collectedSpans(started.requests);
			const byId = new Map(spans.map((span) => [span.spanId, span]));
			for (const span of spans) {
				if (span.parentSpanId !== undefined) {
					assert.isTrue(byId.has(span.parentSpanId), `${span.name} names a parent that never ended`);
				}
			}
			const roots = spans.filter((span) => span.parentSpanId === undefined);
			const knownRoots = new Set(["ProjectConfig.resolve", "BundleSet.resolve", SESSION_SPAN]);
			for (const root of roots) {
				assert.isTrue(knownRoots.has(root.name), `${root.name} is a root span the server should not have`);
				assert.isTrue(root.endNanos <= shutdownSent, `root ${root.name} outlives the session`);
			}
			// One revalidate per `didOpen` and per `didChange`, and the engine's spans hang under it.
			assert.strictEqual(namesOf(roots).filter((name) => name === SESSION_SPAN).length, 2);
			const ancestors = (span: CollectedSpan): ReadonlyArray<string> => {
				const parent = span.parentSpanId === undefined ? undefined : byId.get(span.parentSpanId);
				return parent === undefined ? [] : [parent.name, ...ancestors(parent)];
			};
			const run = spans.find((span) => span.name === "Validate.run");
			assert.isDefined(run);
			assert.deepStrictEqual(run && ancestors(run), [SESSION_SPAN]);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: okfit's own spans recording a document's text, its URI, a workspace folder's name or an absolute path:
	// buffer text or a path would leave the machine on okfit's account. The buffer (at `didOpen` and again at
	// `didChange`) and the workspace folder's name each carry a sentinel, and the sandbox path carries one too. No
	// exported body holds any of them. Kit spans (`effected.*`) are not held to the shape rules below: the git spans
	// carry the repository path, an accepted limit, and the presence assertion keeps the exclusion visible.
	it.live("records no document text, URI, folder name or path on okfit's own spans", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox("okfit-lsp-PATHSENTINEL-");
			const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(started.url) });
			yield* start(server, sandbox, "FOLDERSENTINEL");
			const document = yield* openAndWaitForDiagnostics(server, sandbox, "\nBUFFERSENTINEL\n");
			yield* changeAndWaitForDiagnostics(server, document, "\n[CHANGESENTINEL](delta.md)\n");
			assert.strictEqual(yield* shutDown(server), 0);

			const bodies = JSON.stringify(started.requests);
			for (const sentinel of ["BUFFERSENTINEL", "CHANGESENTINEL", "FOLDERSENTINEL", "PATHSENTINEL"]) {
				assert.notInclude(bodies, sentinel);
			}
			const spans = collectedSpans(started.requests);
			assert.isTrue(spans.some((span) => span.name.startsWith("effected.")));
			// An okfit span is named `Module.operation`, and records only `okfit.*` keys (counts here).
			const okfitSpans = spans.filter((span) => !span.name.startsWith("effected."));
			assert.isAbove(okfitSpans.length, 0);
			const looksLikeAPath = /^(?:\/|[A-Za-z]:[\\/]|file:)/;
			for (const span of okfitSpans) {
				assert.match(span.name, /^[A-Z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/);
				for (const [key, value] of Object.entries(span.attributes)) {
					assert.match(key, /^okfit(?:\.[a-z][a-z0-9_]*)+$/, `${span.name} records ${key}`);
					assert.isFalse(looksLikeAPath.test(String(value)), `${span.name} records a path or URI in ${key}`);
					assert.notInclude(String(value), sandbox.cwd, `${span.name} records the sandbox path in ${key}`);
				}
			}
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: the trace level never reaching the server's spans (the variable read in the wrong layer, or beneath the
	// tracer): at `error` no span is sampled, so nothing is sent.
	it.live("OKFIT_TRACE_LEVEL=error exports no spans, where the same run without it exports them", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(started.url), OKFIT_TRACE_LEVEL: "ERROR" });
			assert.strictEqual(yield* runOneSession(server, sandbox), 0);
			assert.deepStrictEqual(otherStderrLines(yield* server.stderrFinal), []);
			assert.deepStrictEqual(collectedSpans(started.requests), []);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: a valid spelling being rejected, or `info` dropping the spans an Info run must keep.
	it.live("OKFIT_TRACE_LEVEL=info is accepted and the session's span still ships", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(started.url), OKFIT_TRACE_LEVEL: "info" });
			assert.strictEqual(yield* runOneSession(server, sandbox), 0);
			assert.deepStrictEqual(otherStderrLines(yield* server.stderrFinal), []);
			assert.include(namesOf(collectedSpans(started.requests)), SESSION_SPAN);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);

	// Catches: an invalid spelling crashing the server, or silencing it: it is ignored with one warning on stderr, and
	// the spans ship at core's `All`.
	it.live("an invalid OKFIT_TRACE_LEVEL warns once on stderr and does not stop the server or its export", () =>
		Effect.gen(function* () {
			const started = yield* collector;
			const sandbox = yield* makeSandbox();
			const server = yield* spawnLsp({ ...sandbox.env, ...exportTo(started.url), OKFIT_TRACE_LEVEL: "loud" });
			assert.strictEqual(yield* runOneSession(server, sandbox), 0);
			const stderr = yield* server.stderrFinal;
			assert.strictEqual(stderr.split("OKFIT_TRACE_LEVEL=loud is not a trace level").length - 1, 1);
			assert.include(namesOf(collectedSpans(started.requests)), SESSION_SPAN);
		}).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
	);
});
