import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import type { Diagnostic } from "@okfit/core";
import { Actor, Facts, Generated, Integrity, OkfitConfig } from "@okfit/core";
import { DateTime, Effect, Option, Schema } from "effect";
import { Derivation } from "../src/Derivation.js";
import { Provenance } from "../src/Provenance.js";
import { F4_ENTRIES, F4_LOG_ORDER, F4_TEXTS } from "./fixtures/history.js";
import { REL, ROOT, blobsOf, entriesOf, world } from "./utils/derivation.js";
import { NOW, bundleOfConcepts, conceptAt, noGit, outsideGit, parsedOf } from "./utils/provenance.js";

// Provenance's two tiers as checks: the body digest per document (memoized) and the git history for the bundle (opaque).
// `Provenance.lint` is the two run in sequence.

const actor = Schema.decodeUnknownSync(Actor);
const HEAD_TEXT = F4_TEXTS.c6;
const topic = F4_ENTRIES[F4_LOG_ORDER.indexOf("topic")]!;
const history = entriesOf(F4_ENTRIES);
const blobs = blobsOf(F4_ENTRIES);

const SOURCE = "---\ntype: Module\ntitle: Digested\n---\n\n# Digested\n\nBody text.\n";
const OTHER_SOURCE = "---\ntype: Module\ntitle: Digested\n---\n\n# Digested\n\nA different body.\n";
const OTHER_PATH = "okf/modules/digested.md";

const digestOf = (source: string) => Effect.provide(Derivation.bodyDigest(source), NodeCrypto.layerDigest);

/** A concept that records the digest of `SOURCE` and holds `OTHER_SOURCE`: tier 1 reports it. */
const digestDrifted = Effect.gen(function* () {
	const recorded = yield* digestOf(SOURCE);
	return conceptAt(OTHER_PATH, {
		generated: Generated.make({ by: actor("human:okfit-test") }),
		integrity: Integrity.make({ generated: { body: recorded } }),
		source: OTHER_SOURCE,
	});
});

/** A concept with no recorded digest whose `generated.at` does not match the history: tier 2 reports it. */
const unmigrated = conceptAt(REL, {
	generated: Generated.make({ by: actor("human:okfit-test"), at: DateTime.makeUnsafe("2020-01-01T00:00:00Z") }),
});

const runBody = (concept: ReturnType<typeof conceptAt>) =>
	Provenance.bodyCheck.run({ root: ROOT, file: concept.path, values: { document: parsedOf(concept) }, now: NOW });

const runGit = (bundle: ReturnType<typeof bundleOfConcepts>) =>
	Provenance.gitCheck.run({ root: ROOT, file: undefined, values: { bundle }, now: NOW });

const messages = (list: ReadonlyArray<Diagnostic>) =>
	list.map(({ file, code, message }) => `${file}\0${code}\0${message}`);

describe("the provenance checks", () => {
	it("are declared as a memoized document check and an opaque bundle check", () => {
		const { bodyCheck, gitCheck } = Provenance;
		assert.deepStrictEqual(
			[bodyCheck.kind, bodyCheck.scope, bodyCheck.codes, bodyCheck.status, bodyCheck.refresh],
			["memoized", "document", ["generated-at-drift"], "implemented", undefined],
		);
		assert.deepStrictEqual(bodyCheck.reads, { document: Facts.Document });
		assert.deepStrictEqual(
			[gitCheck.kind, gitCheck.scope, gitCheck.codes, gitCheck.status, gitCheck.refresh],
			["opaque", "bundle", ["generated-at-drift"], "implemented", undefined],
		);
		assert.deepStrictEqual(gitCheck.reads, { bundle: Facts.Bundle });
		assert.notStrictEqual(bodyCheck.id, gitCheck.id);
	});

	describe("bodyCheck", () => {
		it.effect("reports a drifted digest with no git, file or other service touched", () =>
			Effect.gen(function* () {
				const found = yield* runBody(yield* digestDrifted);
				assert.lengthOf(found, 1);
				assert.strictEqual(found[0]?.code, "generated-at-drift");
				assert.strictEqual(found[0]?.file, OTHER_PATH);
				assert.include(found[0]?.message ?? "", "the body has changed since generated.at was last stamped");
			}).pipe(Effect.provide(NodeCrypto.layerDigest)),
		);

		it.effect("says nothing for a concept with no digest recorded, a matching digest, or no generated block", () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* runBody(unmigrated), []);
				const recorded = yield* digestOf(SOURCE);
				const matching = conceptAt(OTHER_PATH, {
					generated: Generated.make({ by: actor("human:okfit-test") }),
					integrity: Integrity.make({ generated: { body: recorded } }),
					source: SOURCE,
				});
				assert.deepStrictEqual(yield* runBody(matching), []);
				assert.deepStrictEqual(yield* runBody(conceptAt(OTHER_PATH, { source: SOURCE })), []);
				// A file that is not a concept (an index, a log, an unparsable file) has no document to check.
				assert.deepStrictEqual(
					yield* Provenance.bodyCheck.run({
						root: ROOT,
						file: "index.md",
						values: { document: { file: "index.md", diagnostics: [] } },
						now: NOW,
					}),
					[],
				);
			}).pipe(Effect.provide(NodeCrypto.layerDigest)),
		);
	});

	describe("gitCheck", () => {
		it.effect("reports a concept with no digest whose generated.at drifted, and skips one that records a digest", () =>
			Effect.gen(function* () {
				const digested = yield* digestDrifted;
				const found = yield* runGit(bundleOfConcepts(unmigrated, digested));
				assert.lengthOf(found, 1);
				assert.strictEqual(found[0]?.file, REL);
				assert.include(found[0]?.message ?? "", `(${topic.sha.slice(0, 7)})`);
			}).pipe(Effect.provide(world({ worktree: HEAD_TEXT, head: Option.some(HEAD_TEXT), blobs, history }))),
		);

		it.effect("ends with [] at the first NotARepositoryError, and says nothing for tier 1", () =>
			Effect.gen(function* () {
				const digested = yield* digestDrifted;
				assert.deepStrictEqual(yield* runGit(bundleOfConcepts(digested, unmigrated)), []);
			}).pipe(Effect.provide(outsideGit)),
		);

		it.effect("touches no git for a bundle whose concepts all record a digest", () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* runGit(bundleOfConcepts(yield* digestDrifted)), []);
			}).pipe(Effect.provide(noGit)),
		);
	});

	describe("Provenance.lint", () => {
		it.effect("bodyCheck and gitCheck together equal Provenance.lint in a git repository", () =>
			Effect.gen(function* () {
				const digested = yield* digestDrifted;
				const bundle = bundleOfConcepts(unmigrated, digested);
				const lint = yield* Provenance.lint(bundle, OkfitConfig.DEFAULTS);
				const body = [yield* runBody(unmigrated), yield* runBody(digested)].flat();
				const git = yield* runGit(bundle);
				// One finding per file, from one tier each: the checks' findings are lint's, tier 1 then tier 2.
				assert.lengthOf(lint, 2);
				assert.deepStrictEqual(messages(lint), messages([...body, ...git]));
				assert.deepStrictEqual(
					lint.map(({ file, severity }) => `${file}:${severity}`),
					[`${OTHER_PATH}:warning`, `${REL}:warning`],
				);
			}).pipe(Effect.provide(world({ worktree: HEAD_TEXT, head: Option.some(HEAD_TEXT), blobs, history }))),
		);

		it.effect("outside git, tier-1 findings are reported", () =>
			Effect.gen(function* () {
				// One concept with a drifted digest, one un-migrated: before the split, the first tier-2 concept ended
				// lint with [] and threw the tier-1 finding away.
				const digested = yield* digestDrifted;
				const lint = yield* Provenance.lint(bundleOfConcepts(unmigrated, digested), OkfitConfig.DEFAULTS);
				assert.lengthOf(lint, 1);
				assert.strictEqual(lint[0]?.file, OTHER_PATH);
				assert.strictEqual(lint[0]?.code, "generated-at-drift");
				// And with the tier-2 concept alone nothing is reported, as before.
				assert.deepStrictEqual(yield* Provenance.lint(bundleOfConcepts(unmigrated), OkfitConfig.DEFAULTS), []);
			}).pipe(Effect.provide(outsideGit)),
		);

		it.effect("at another severity, lint carries it; the checks carry the default the runner re-severities", () =>
			Effect.gen(function* () {
				const digested = yield* digestDrifted;
				const config = {
					...OkfitConfig.DEFAULTS,
					lint: { ...OkfitConfig.DEFAULTS.lint, generated_at_drift: "error" } as const,
				};
				const lint = yield* Provenance.lint(bundleOfConcepts(digested), config);
				assert.strictEqual(lint[0]?.severity, "error");
				assert.strictEqual((yield* runBody(digested))[0]?.severity, "warning");
			}).pipe(Effect.provide(noGit)),
		);
	});
});
