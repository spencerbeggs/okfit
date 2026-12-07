import { assert, describe, it } from "@effect/vitest";
import { SpanCapture } from "@effected/plugin/testing";
import { DateTime, Effect, Option } from "effect";
import { BundleSession } from "../../src/session/BundleSession.js";
import { ROOT, SEED, moduleConcept, sessionConfig, sessionPlatform } from "../utils/bundle.js";

const now = DateTime.makeUnsafe("2026-09-22T00:00:00Z");
const make = () =>
	BundleSession.make({ root: ROOT, projectRoot: "/repo", config: sessionConfig(), profile: Option.none() });

describe("a session is one engine with one pinned bundle", () => {
	it.effect("a revalidate is one BundleSession.revalidate span over one Engine.dispatch span", () =>
		Effect.gen(function* () {
			const session = yield* make();
			const { spans } = yield* SpanCapture.run(session.revalidate({ now, tier: "edit" }));
			const named = (name: string) => spans.filter((span) => span.name === name);
			assert.strictEqual(named("BundleSession.revalidate").length, 1);
			assert.strictEqual(named("Engine.dispatch").length, 1);
			assert.strictEqual(named("Engine.bundleStep").length, 1);
			assert.deepStrictEqual(named("Engine.dispatch")[0]?.parent, Option.some("BundleSession.revalidate"));
			assert.deepStrictEqual(named("Engine.bundleStep")[0]?.parent, Option.some("Engine.dispatch"));
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("each revalidate is one dispatch and one bundle step on the same engine", () =>
		Effect.gen(function* () {
			const session = yield* make();
			const { spans } = yield* SpanCapture.run(
				Effect.gen(function* () {
					yield* session.revalidate({ now, tier: "edit" });
					yield* session.revalidate({ now, tier: "edit" });
				}),
			);
			const count = (name: string) => spans.filter((span) => span.name === name).length;
			assert.strictEqual(count("BundleSession.revalidate"), 2);
			assert.strictEqual(count("Engine.dispatch"), 2);
			assert.strictEqual(count("Engine.bundleStep"), 2);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	// Building a session dispatches the bundle's pin, a step-queue event: one root `Engine.dispatch` span per session
	// built, in a language server with no span open. It validates nothing, so no bundle step runs.
	it.effect("building a session opens one root Engine.dispatch span for the pin and no bundle step", () =>
		Effect.gen(function* () {
			const { spans } = yield* SpanCapture.run(make());
			assert.deepStrictEqual(
				spans.map((span) => span.name),
				["Engine.dispatch"],
			);
			assert.deepStrictEqual(spans[0]?.parent, Option.none());
			assert.strictEqual(spans[0]?.attributes.get("okfit.changes.count"), 1);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("a buffer edit opens no span and validates nothing", () =>
		Effect.gen(function* () {
			const session = yield* make();
			const { spans } = yield* SpanCapture.run(
				Effect.gen(function* () {
					yield* session.open(`${ROOT}/a.md`, moduleConcept("A", "See [C](c.md)."));
					yield* session.change(`${ROOT}/a.md`, moduleConcept("A", "See [B](b.md)."));
					yield* session.close(`${ROOT}/a.md`);
				}),
			);
			const count = (name: string) => spans.filter((span) => span.name === name).length;
			// The positive control is the test above: a revalidation opens one of each.
			assert.strictEqual(count("Engine.dispatch"), 0);
			assert.strictEqual(count("Engine.bundleStep"), 0);
			assert.strictEqual(count("BundleSession.revalidate"), 0);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);
});
