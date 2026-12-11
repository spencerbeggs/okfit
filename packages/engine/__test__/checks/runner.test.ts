import { assert, describe, it } from "@effect/vitest";
import type { FactKey } from "@okfit/core";
import { Facts } from "@okfit/core";
import { RepositoryConfigRefusedError } from "@okfit/profiles";
import { Context, Effect, Option } from "effect";
import { makeRunner } from "../../src/checks/runner.js";
import { makeDocuments } from "../../src/engine/documents.js";
import type { EngineExtra, EngineShape } from "../../src/engine/Engine.js";
import { make as makePinned } from "../../src/engine/Engine.js";
import type { EventOutcome } from "../../src/engine/events.js";
import { make as makeFactGraph } from "../../src/facts/FactGraph.js";
import { ROOT, moduleConcept, sessionConfig } from "../utils/bundle.js";
import { finding, probe } from "../utils/checks.js";
import { BROKEN_SEED, committing, enginePlatform, eventOf, inputsAt, pinned, validatedOf } from "../utils/engine.js";
import { macrotask, snapshotLabel, snapshotNodes } from "../utils/factGraph.js";

// The check runner, driven through `dispatch` over memfs trees: which checks an event reran (`checkRuns`), what a code set
// to `off` does, what a failed run stores and what a planned check leaves. The checks are fixtures registered through the
// internal `make`'s `checks` option, except where a test is about `broken-links` itself.

const A = `${ROOT}/a.md`;
const B = `${ROOT}/b.md`;

const SEED = {
	[A]: moduleConcept("A", "See [B](b.md#intro)."),
	[B]: moduleConcept("B", "## Intro\n\nText."),
};

/** One event on the pinned root: `tier` and `changes`, validating only the root. */
const validateRoot = (engine: EngineShape, tier: "edit" | "full", changes: Parameters<typeof eventOf>[0] = []) =>
	engine.dispatch(eventOf(changes, { validate: [ROOT], tier }));

/** An engine over `checks` with the shared root pinned and validated once on the `full` tier. */
const started = (extra: EngineExtra, config = sessionConfig()) =>
	Effect.gen(function* () {
		const engine = yield* makePinned({ untracked: false }, extra);
		yield* committing(engine, [pinned(inputsAt(ROOT, { config }))]);
		yield* engine.dispatch(eventOf([], { validate: [ROOT], tier: "full" }));
		return engine;
	});

const ran = (outcome: EventOutcome) => outcome.checkRuns.map(({ id, file }) => `${id}:${file ?? ""}`);

describe("the check runner", () => {
	it.effect("a document edit reruns only that document's document-scope checks", () =>
		Effect.gen(function* () {
			const perDocument = probe({
				id: "per-document",
				code: "footnote-undefined",
				scope: "document",
				reads: { document: Facts.Document },
			});
			const perBundle = probe({
				id: "per-bundle",
				code: "footnote-source-unknown",
				scope: "bundle",
				reads: { targets: Facts.LinkTargets },
			});
			const engine = yield* started({ checks: [perDocument.check, perBundle.check] });
			// The first event runs everything once, and the control: the probes do record their runs.
			assert.deepStrictEqual(perDocument.runs, ["a.md", "b.md"]);
			assert.deepStrictEqual(perBundle.runs, [""]);
			const outcome = yield* validateRoot(engine, "edit", [
				{ _tag: "DocumentOpened", path: A, text: moduleConcept("A", "See [B](b.md#intro). More prose.") },
			]);
			// The bundle-scope check read the link targets, which the prose did not move.
			assert.deepStrictEqual(ran(outcome), ["per-document:a.md"]);
			assert.deepStrictEqual(outcome.checkRuns[0]?.root, ROOT);
		}).pipe(Effect.provide(enginePlatform(SEED))),
	);

	describe("broken-links", () => {
		it.effect(
			"a prose-only keystroke reruns it for that document only, and a heading keystroke for every document",
			() =>
				Effect.gen(function* () {
					const engine = yield* started({});
					const first = yield* validateRoot(engine, "edit");
					assert.deepStrictEqual(ran(first), []);
					const prose = yield* validateRoot(engine, "edit", [
						{ _tag: "DocumentOpened", path: A, text: moduleConcept("A", "See [B](b.md#intro). More prose.") },
					]);
					assert.deepStrictEqual(ran(prose), ["broken-links:a.md"]);
					assert.isFalse(validatedOf(prose.bundles.get(ROOT)).current.has("a.md"));
					// B's heading changes: the slugs A's link resolves against move, so A reruns too, and its anchor finding appears.
					const heading = yield* validateRoot(engine, "edit", [
						{ _tag: "DocumentOpened", path: B, text: moduleConcept("B", "## Other\n\nText.") },
					]);
					assert.deepStrictEqual(ran(heading), ["broken-links:a.md", "broken-links:b.md"]);
					const found = validatedOf(heading.bundles.get(ROOT)).current.get("a.md") ?? [];
					assert.deepStrictEqual(
						found.map(({ code }) => code),
						["broken-links"],
					);
					assert.include(found[0]?.message ?? "", 'has no heading "#intro"');
					// Back: the finding leaves with the next event.
					const back = yield* validateRoot(engine, "edit", [
						{ _tag: "DocumentOpened", path: B, text: moduleConcept("B", "## Intro\n\nText.") },
					]);
					assert.deepStrictEqual(ran(back), ["broken-links:a.md", "broken-links:b.md"]);
					assert.isFalse(validatedOf(back.bundles.get(ROOT)).current.has("a.md"));
				}).pipe(Effect.provide(enginePlatform(SEED))),
		);

		it.effect("changing another code's severity reruns nothing", () =>
			Effect.gen(function* () {
				const engine = yield* started({});
				const at = (lint: Parameters<typeof sessionConfig>[0]) =>
					validateRoot(engine, "edit", [pinned(inputsAt(ROOT, { config: sessionConfig(lint) }))]);
				// Control: a code the check reports does rerun it.
				assert.deepStrictEqual(ran(yield* at({ broken_links: "error" })), ["broken-links:a.md", "broken-links:b.md"]);
				// `stale` is not one of its codes: neither its severity nor its being turned off moves what the check read.
				assert.deepStrictEqual(ran(yield* at({ broken_links: "error", stale: "error" })), []);
				assert.deepStrictEqual(ran(yield* at({ broken_links: "error", stale: "warn" })), []);
				const files = yield* engine.bundleDiagnostics(ROOT);
				assert.deepStrictEqual(
					(files.get("a.md") ?? []).map(({ code, severity }) => `${code}:${severity}`),
					["broken-links:error"],
				);
			}).pipe(Effect.provide(enginePlatform({ ...BROKEN_SEED(), [B]: moduleConcept("B", "## Intro\n\nText.") }))),
		);

		it.effect("a code set to off stops its check and drops its diagnostics; set back, it runs", () =>
			Effect.gen(function* () {
				const engine = yield* started({});
				const at = (lint: Parameters<typeof sessionConfig>[0]) =>
					validateRoot(engine, "edit", [pinned(inputsAt(ROOT, { config: sessionConfig(lint) }))]);
				const codesOf = (outcome: EventOutcome) =>
					(validatedOf(outcome.bundles.get(ROOT)).current.get("a.md") ?? []).map(
						({ code, severity }) => `${code}:${severity}`,
					);
				const files = yield* engine.bundleDiagnostics(ROOT);
				assert.deepStrictEqual(
					(files.get("a.md") ?? []).map(({ code }) => code),
					["broken-links"],
				);
				// The default is `warn`: a severity that moves reruns the check, and the finding takes it.
				const strict = yield* at({ broken_links: "error" });
				assert.deepStrictEqual(ran(strict), ["broken-links:a.md", "broken-links:b.md"]);
				assert.deepStrictEqual(codesOf(strict), ["broken-links:error"]);
				const off = yield* at({ broken_links: "off" });
				assert.deepStrictEqual(ran(off), []);
				assert.deepStrictEqual(codesOf(off), []);
				// While it is off, a keystroke still runs nothing.
				const typed = yield* validateRoot(engine, "edit", [
					{ _tag: "DocumentOpened", path: A, text: moduleConcept("A", "See [C](c.md). Typed.") },
				]);
				assert.deepStrictEqual(ran(typed), []);
				const back = yield* at({});
				assert.deepStrictEqual(ran(back), ["broken-links:a.md", "broken-links:b.md"]);
				assert.deepStrictEqual(codesOf(back), ["broken-links:warning"]);
			}).pipe(Effect.provide(enginePlatform({ ...BROKEN_SEED(), [B]: moduleConcept("B", "## Intro\n\nText.") }))),
		);
	});

	it.effect("a failed run is one diagnostic naming the check, and the other checks still report", () =>
		Effect.gen(function* () {
			const failing = probe({
				id: "failing",
				code: "footnote-undefined",
				scope: "bundle",
				reads: {},
				effect: Effect.fail("boom"),
			});
			const dying = probe({
				id: "dying",
				code: "footnote-source-unknown",
				scope: "bundle",
				reads: {},
				effect: Effect.die(new Error("kaboom")),
			});
			const reporting = probe({
				id: "reporting",
				code: "actor-email",
				scope: "bundle",
				reads: {},
				give: () => [finding("a.md", "actor-email", "still here")],
			});
			const engine = yield* started({ checks: [failing.check, dying.check, reporting.check] });
			const files = yield* engine.bundleDiagnostics(ROOT);
			const messages = (files.get("") ?? []).map(({ code, severity, message }) => `${code}:${severity}:${message}`);
			assert.deepStrictEqual(messages, [
				'footnote-source-unknown:error:check "dying" failed: kaboom',
				'footnote-undefined:error:check "failing" failed: boom',
			]);
			assert.deepStrictEqual(
				(files.get("a.md") ?? []).map(({ message }) => message),
				["still here"],
			);
			// A stored failure is a result: the next event does not run the check again.
			const again = yield* validateRoot(engine, "edit", [
				{ _tag: "DocumentOpened", path: A, text: moduleConcept("A", "Typed.") },
			]);
			assert.deepStrictEqual(ran(again), []);
		}).pipe(Effect.provide(enginePlatform(SEED))),
	);

	it.effect("a refused repository config is no diagnostic: it fails the bundle, as it failed the step", () =>
		Effect.gen(function* () {
			const refused = new RepositoryConfigRefusedError({ directory: "/repo", keys: ["core.fsmonitor"] });
			const refusing = probe({
				id: "refusing",
				code: "footnote-undefined",
				scope: "bundle",
				reads: {},
				effect: Effect.fail(refused),
			});
			const engine = yield* makePinned({ untracked: false }, { checks: [refusing.check] });
			yield* committing(engine, [pinned(inputsAt(ROOT, { config: sessionConfig() }))]);
			const outcome = yield* engine.dispatch(eventOf([], { validate: [ROOT], tier: "full" }));
			const bundle = outcome.bundles.get(ROOT);
			assert.strictEqual(bundle?._tag, "Failed");
			if (bundle?._tag === "Failed") assert.strictEqual(bundle.error._tag, "RepositoryConfigRefusedError");
			// Control: the check ran, and the failure above is its own.
			assert.deepStrictEqual(refusing.runs, [""]);
		}).pipe(Effect.provide(enginePlatform(SEED))),
	);

	it.effect("a planned check never runs and stores nothing", () =>
		Effect.gen(function* () {
			const planned = probe({
				id: "planned",
				code: "footnote-undefined",
				scope: "document",
				reads: { document: Facts.Document },
				status: "planned",
			});
			const live = probe({
				id: "live",
				code: "footnote-source-unknown",
				scope: "document",
				reads: { document: Facts.Document },
			});
			const engine = yield* started({ checks: [planned.check, live.check] });
			const again = yield* validateRoot(engine, "full");
			assert.deepStrictEqual(planned.runs, []);
			// Control: the implemented check beside it ran and stored, and a memoized check is not rerun by an unchanged event.
			assert.deepStrictEqual(live.runs, ["a.md", "b.md"]);
			assert.deepStrictEqual(ran(again), []);
			const labels = snapshotNodes(yield* engine.snapshot()).map(snapshotLabel);
			assert.isTrue(labels.some((label) => label.startsWith("result[live\0")));
			assert.isFalse(labels.some((label) => label.startsWith("result[planned\0")));
		}).pipe(Effect.provide(enginePlatform(SEED))),
	);

	describe("an opaque check", () => {
		it.effect("is not run by a keystroke, and runs on every full event", () =>
			Effect.gen(function* () {
				const opaque = probe({ id: "opaque", code: "footnote-undefined", scope: "bundle", reads: {}, kind: "opaque" });
				const engine = yield* started({ checks: [opaque.check] });
				assert.deepStrictEqual(opaque.runs, [""]);
				const typed = yield* validateRoot(engine, "edit", [
					{ _tag: "DocumentOpened", path: A, text: moduleConcept("A", "Typed.") },
				]);
				assert.deepStrictEqual(ran(typed), []);
				// Nothing it could read moved, and a full event runs it all the same.
				const full = yield* validateRoot(engine, "full");
				assert.deepStrictEqual(ran(full), ["opaque:"]);
				assert.deepStrictEqual(opaque.runs, ["", ""]);
			}).pipe(Effect.provide(enginePlatform(SEED))),
		);
	});

	it.effect("the results of a document that leaves the bundle are released with it", () =>
		Effect.gen(function* () {
			const C = `${ROOT}/c.md`;
			const perDocument = probe({
				id: "per-document",
				code: "actor-email",
				scope: "document",
				reads: { document: Facts.Document },
				give: ({ file }) => [finding(file ?? "", "actor-email", "here")],
			});
			const engine = yield* started({ checks: [perDocument.check] });
			const opened = yield* validateRoot(engine, "edit", [
				{ _tag: "DocumentOpened", path: C, text: moduleConcept("C") },
			]);
			assert.isTrue(validatedOf(opened.bundles.get(ROOT)).current.has("c.md"));
			const closed = yield* validateRoot(engine, "edit", [{ _tag: "DocumentClosed", path: C }]);
			assert.isFalse(validatedOf(closed.bundles.get(ROOT)).current.has("c.md"));
			assert.isTrue(validatedOf(closed.bundles.get(ROOT)).current.has("a.md"));
			yield* Effect.promise(macrotask);
			const labels = snapshotNodes(yield* engine.snapshot()).map(snapshotLabel);
			assert.isFalse(labels.some((label) => label === `result[per-document\0${ROOT}\0c.md]`));
			assert.isTrue(labels.some((label) => label === `result[per-document\0${ROOT}\0a.md]`));
		}).pipe(Effect.provide(enginePlatform(SEED))),
	);

	describe("a registry the engine cannot run is refused when the runner is made", () => {
		const build = (checks: Parameters<typeof makeRunner>[0]["checks"]) => {
			const facts = makeFactGraph();
			return () =>
				makeRunner({
					facts,
					documents: makeDocuments(facts),
					checks,
					context: Context.empty() as never,
					inputsOf: () => facts.source("inputs", Option.none()),
				});
		};

		it("a read the engine cannot supply", () => {
			const foreign: FactKey<unknown> = { _tag: "FactKey", name: "Foreign", scope: "bundle" };
			const { check } = probe({ id: "foreign", code: "footnote-undefined", scope: "bundle", reads: { foreign } });
			assert.throws(build([check]), /reads "foreign" \(Foreign\), which the engine cannot supply/);
			// Control: the same check reading a fact the engine supplies is accepted.
			const supplied = probe({
				id: "supplied",
				code: "footnote-undefined",
				scope: "bundle",
				reads: { bundle: Facts.Bundle },
			});
			assert.doesNotThrow(build([supplied.check]));
		});

		it("a set-scope check that is implemented, and two checks with one id", () => {
			const wide = probe({ id: "wide", code: "footnote-undefined", scope: "set", reads: {} });
			assert.throws(build([wide.check]), /scope "set"/);
			// A planned one never runs, so it is accepted.
			const planned = probe({ id: "wide", code: "footnote-undefined", scope: "set", reads: {}, status: "planned" });
			assert.doesNotThrow(build([planned.check]));
			const twin = probe({ id: "twin", code: "footnote-undefined", scope: "bundle", reads: {} });
			assert.throws(build([twin.check, twin.check]), /Two checks are registered under the id "twin"/);
		});
	});
});
