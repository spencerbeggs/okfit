import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import { Effect } from "effect";
import type { EngineShape } from "../../src/engine/Engine.js";
import { make as makePinned } from "../../src/engine/Engine.js";
import type { EventOutcome } from "../../src/engine/events.js";
import { ROOT, sessionConfig } from "../utils/bundle.js";
import { committing, directDiagnostics, enginePlatform, eventOf, inputsAt, pinned } from "../utils/engine.js";
import type { HistoryCalls } from "../utils/provenance.js";
import { COMMITTED_AT, committedTree, digestDriftedConcept, unmigratedConcept } from "../utils/provenance.js";

// Provenance as two registered checks: the body digest per document (memoized, runs on a keystroke) and the git
// history for the bundle (opaque, runs on a full event and keeps its last result through a keystroke).

const A = `${ROOT}/a.md`;
const B = `${ROOT}/b.md`;

/** The provenance runs of an event: `broken-links` runs beside them and is not this file's subject. */
const ran = (outcome: EventOutcome) =>
	outcome.checkRuns
		.filter(({ id }) => id.startsWith("generated-at-drift"))
		.map(({ id, file }) => `${id}:${file ?? ""}`);
const BODY = "generated-at-drift-body";
const GIT = "generated-at-drift-git";

const drifts = (engine: EngineShape, file: string) =>
	Effect.map(engine.bundleDiagnostics(ROOT), (byFile) =>
		(byFile.get(file) ?? []).filter(({ code }) => code === "generated-at-drift").map(({ message }) => message),
	);

/** The session config with the drift lint on: `sessionConfig` turns it off. */
const CONFIG = sessionConfig({ generated_at_drift: "warn" });

/** An engine with the root pinned and validated once on the full tier. */
const started = Effect.gen(function* () {
	const engine = yield* makePinned({ untracked: false });
	yield* committing(engine, [pinned(inputsAt(ROOT, { config: CONFIG }))]);
	const first = yield* engine.dispatch(eventOf([], { validate: [ROOT], tier: "full" }));
	return { engine, first };
});

describe("provenance as checks", () => {
	describe("in a repository", () => {
		const SEED = { [A]: unmigratedConcept("A"), [B]: digestDriftedConcept("B") };
		const calls: HistoryCalls = { count: 0 };
		const tree = committedTree(SEED, calls);
		const platform = enginePlatform(SEED, tree);

		it.effect("a keystroke does not run gitCheck; save does", () =>
			Effect.gen(function* () {
				calls.count = 0;
				const { engine, first } = yield* started;
				// The first full event runs both: the body check per document, the git check once for the bundle.
				assert.deepStrictEqual(ran(first), [`${BODY}:a.md`, `${BODY}:b.md`, `${GIT}:`]);
				assert.strictEqual(calls.count, 1); // control: the git history is read, for a.md alone (b.md records a digest)
				const keystroke = yield* engine.dispatch(
					eventOf([{ _tag: "DocumentOpened", path: A, text: unmigratedConcept("A", "2021-01-01T00:00:00Z") }], {
						validate: [ROOT],
						tier: "edit",
					}),
				);
				assert.deepStrictEqual(ran(keystroke), [`${BODY}:a.md`]);
				assert.strictEqual(calls.count, 1);
				const save = yield* engine.dispatch(eventOf([], { validate: [ROOT], tier: "full" }));
				assert.deepStrictEqual(ran(save), [`${GIT}:`]);
				assert.strictEqual(calls.count, 2);
			}).pipe(Effect.provide(platform)),
		);

		it.effect("gitCheck's last result stays through a keystroke", () =>
			Effect.gen(function* () {
				const { engine } = yield* started;
				const before = yield* drifts(engine, "a.md");
				assert.lengthOf(before, 1);
				assert.include(before[0] ?? "", "the last body change was 2026-06-01T08:00:00Z");
				// A keystroke elsewhere in a.md: tier 2 does not run, and what it said stays.
				const keystroke = yield* engine.dispatch(
					eventOf([{ _tag: "DocumentChanged", path: A, text: `${unmigratedConcept("A")}\nMore prose.\n` }], {
						validate: [ROOT],
						tier: "edit",
					}),
				);
				assert.deepStrictEqual(ran(keystroke), [`${BODY}:a.md`]);
				assert.deepStrictEqual(yield* drifts(engine, "a.md"), before);
				// Tier 1 reports on the keystroke, with no git involved.
				const digested = yield* drifts(engine, "b.md");
				assert.lengthOf(digested, 1);
				assert.include(digested[0] ?? "", "the body has changed since generated.at was last stamped");
			}).pipe(Effect.provide(platform)),
		);

		it.effect("the engine's report equals what Provenance.lint gives through run, per file", () =>
			Effect.gen(function* () {
				const { engine } = yield* started;
				const direct = yield* directDiagnostics(inputsAt(ROOT, { config: CONFIG }), "full");
				const mine = yield* engine.bundleDiagnostics(ROOT);
				assert.deepStrictEqual(
					[...mine].map(([file, list]) => [file, list.map(({ code, message }) => `${code}:${message}`)]),
					[...direct].map(([file, list]) => [file, list.map(({ code, message }) => `${code}:${message}`)]),
				);
				assert.isAbove(mine.size, 0);
			}).pipe(Effect.provide(platform)),
		);
	});

	describe("outside git", () => {
		const SEED = { [A]: unmigratedConcept("A"), [B]: digestDriftedConcept("B") };
		const platform = enginePlatform(SEED, { git: Git.layerNotARepository() });

		it.effect("the engine reports the tier-1 finding and no tier-2 one", () =>
			Effect.gen(function* () {
				const { engine, first } = yield* started;
				assert.deepStrictEqual(ran(first), [`${BODY}:a.md`, `${BODY}:b.md`, `${GIT}:`]);
				assert.deepStrictEqual(yield* drifts(engine, "a.md"), []);
				const found = yield* drifts(engine, "b.md");
				assert.lengthOf(found, 1);
				assert.include(found[0] ?? "", "the body has changed since generated.at was last stamped");
				assert.notInclude(found[0] ?? "", COMMITTED_AT);
				// The same report as the coarse path's Provenance.lint, which no longer throws tier 1 away.
				const direct = yield* directDiagnostics(inputsAt(ROOT, { config: CONFIG }), "full");
				assert.deepStrictEqual(
					(direct.get("b.md") ?? []).filter(({ code }) => code === "generated-at-drift").map(({ message }) => message),
					found,
				);
			}).pipe(Effect.provide(platform)),
		);
	});
});
