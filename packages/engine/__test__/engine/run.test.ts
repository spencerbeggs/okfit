/**
 * @module-tag int
 */

// The recipe both front ends call: `resolveFolderSet` adds the folder, `runEntries` validates its present entries and reads
// the run. `engineReport` (utils/parity.ts) is that recipe followed by the envelope: it must equal the one `runSet` gives
// for the same project, and the two functions must fail as the programs they replace fail.

import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect, Option } from "effect";
import { selectBundles } from "../../src/config/set.js";
import { makeEngine } from "../../src/engine/Engine.js";
import { resolveFolderSet, runEntries } from "../../src/engine/run.js";
import { PARITY_SET_FILES, PARITY_SET_LOCAL_FILE } from "../fixtures/engine/set.js";
import { SINGLE_TREE } from "../fixtures/engine/single.js";
import { note } from "../fixtures/folderValidate.js";
import { folderAt } from "../utils/folders.js";
import { realGitPlatform, unopenable } from "../utils/folderValidate.js";
import { withDir } from "../utils/git.js";
import { engineReport, failureOf, referenceReport, seedRepo } from "../utils/parity.js";
import { writeTree } from "../utils/set.js";

const NOW = "2026-10-01T00:00:00Z";
/** A test over a real repository it seeds and runs git in: more than the `int` tag's default allows on a slow disk. */
const FIXTURE_TIMEOUT = 60_000;

/** A project whose bundle declares no `okf_version`, so it reads as older than any target. */
const UNDECLARED_TREE: Readonly<Record<string, string>> = {
	"okfit.toml": '[bundle]\npath = "okf"\nprofile = "none"\n',
	"okf/index.md": "# Index\n",
	"okf/idea.md": note(),
};

describe("resolveFolderSet then runEntries", () => {
	it.effect(
		"equals runSet on the full tier, with the set's own finding",
		() =>
			withDir("okfit-run-full-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, { ...PARITY_SET_FILES, ...PARITY_SET_LOCAL_FILE });
					const options = { now: NOW } as const;
					const mine = yield* engineReport(dir, options);
					assert.deepStrictEqual(mine, yield* referenceReport(dir, options));
					// Non-vacuity: the event that resolved the folder published the set's own finding, on the `full` tier.
					assert.include(JSON.stringify(mine), "config-local-tracked");
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"equals runSet on the edit tier against skipProvenance, without it",
		() =>
			withDir("okfit-run-edit-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, { ...PARITY_SET_FILES, ...PARITY_SET_LOCAL_FILE });
					const options = { now: NOW, skipProvenance: true } as const;
					const mine = yield* engineReport(dir, options);
					assert.deepStrictEqual(mine, yield* referenceReport(dir, options));
					assert.notInclude(JSON.stringify(mine), "config-local-tracked");
					assert.include(JSON.stringify(mine), "reference-missing");
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"resolveFolderSet publishes the set's own findings on its tier, before anything is validated",
		() =>
			withDir("okfit-run-tier-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, { ...PARITY_SET_FILES, ...PARITY_SET_LOCAL_FILE });
					const now = DateTime.makeUnsafe(NOW);
					const issueCodes = (tier: "edit" | "full") =>
						Effect.scoped(
							Effect.gen(function* () {
								const engine = yield* makeEngine({ untracked: true });
								const { outcome, set } = yield* resolveFolderSet(engine, folderAt(dir), { now, tier });
								// The event resolved the folder and validated nothing.
								assert.isTrue(outcome.folders.has(dir));
								assert.strictEqual(outcome.bundles.size, 0);
								assert.strictEqual(set.projectRoot, dir);
								const run = yield* engine.setRun(dir, []);
								return Option.match(run, { onNone: () => [], onSome: (found) => found.issues.map((one) => one.code) });
							}),
						);
					assert.include(yield* issueCodes("full"), "config-local-tracked");
					assert.notInclude(yield* issueCodes("edit"), "config-local-tracked");
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"passes the target on: the run reads against it as runSet does",
		() =>
			withDir("okfit-run-target-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, UNDECLARED_TREE);
					const options = { now: NOW, target: "0.3" } as const;
					const mine = yield* engineReport(dir, options);
					assert.deepStrictEqual(mine, yield* referenceReport(dir, options));
					// Non-vacuity: the bundle declares no version, so reading it against 0.3 adds a migration finding.
					assert.include(JSON.stringify(mine), '"source":"migrate"');
					assert.notInclude(JSON.stringify(yield* engineReport(dir, { now: NOW })), '"source":"migrate"');
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);
});

describe("the failures of the recipe", () => {
	it.effect(
		"resolveFolderSet fails with the folder's typed error",
		() =>
			withDir("okfit-run-malformed-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, { "okfit.toml": "[lint\n" });
					const mine = failureOf(
						yield* Effect.flip(
							Effect.scoped(
								Effect.gen(function* () {
									const engine = yield* makeEngine({ untracked: true });
									return yield* resolveFolderSet(engine, folderAt(dir), {
										now: DateTime.makeUnsafe(NOW),
										tier: "full",
									});
								}),
							),
						),
					);
					const theirs = failureOf(yield* Effect.flip(referenceReport(dir, { now: NOW })));
					assert.strictEqual(theirs.tag, "ConfigMalformedError");
					assert.strictEqual(mine.tag, "ConfigMalformedError");
					assert.strictEqual(mine.message, theirs.message);
					assert.deepStrictEqual(mine, theirs);
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"runEntries fails with the bundle's load error, as runSet does",
		() => {
			const blocked = new Set<string>();
			return withDir("okfit-run-load-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, SINGLE_TREE);
					blocked.add(join(dir, "okf/index.md"));
					const now = DateTime.makeUnsafe(NOW);
					const mine = yield* Effect.scoped(
						Effect.gen(function* () {
							const engine = yield* makeEngine({ untracked: false });
							const { set } = yield* resolveFolderSet(engine, folderAt(dir), { now, tier: "full" });
							const selected = yield* selectBundles(set, Option.none());
							return yield* Effect.flip(runEntries(engine, dir, selected, { now, tier: "full" }));
						}),
					);
					const theirs = yield* Effect.flip(referenceReport(dir, { now: NOW, skipProvenance: false }));
					assert.strictEqual(failureOf(mine).tag, "BundleReadError");
					assert.deepStrictEqual(failureOf(mine), failureOf(theirs));
				}),
			).pipe(Effect.provide(unopenable(blocked)));
		},
		FIXTURE_TIMEOUT,
	);
});
