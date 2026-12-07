/**
 * @module-tag int
 */

// The engine's validate report against `runSet`'s: for the same project, the envelope `okfit validate --format json`
// prints (minus the keys that name the program) built from the engine's events (one to add the folder, one to validate
// the selected bundles, then `setRun`) must equal the one built from `runSet`. A difference is an engine defect, never a
// reason to loosen the comparison.
//
// The repository tests read this checkout's own `okf/` twice, once through each path, so a concurrent edit to it can fail
// them; they hold no stored report, because the bundle changes with the repository.
//
// Git runs isolated from the machine's configuration (`GitFixture.layerIsolated`), so the untracked and tracked-local findings of the
// stored reports do not depend on a global ignore file.
//
// The stored reports are `fixtures/json/engine-parity-{single,set}.json`. `OKFIT_WRITE_SNAPSHOT=1` rewrites them from
// the engine's current report; never do that to make a failing run pass.

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { PARITY_SET_FILES, PARITY_SET_LOCAL_FILE } from "../fixtures/engine/set.js";
import { CLEAN_TREE, SINGLE_TREE } from "../fixtures/engine/single.js";
import { BROKEN, COLLIDING, COLLIDING_TREE } from "../fixtures/folders.js";
import { realGitPlatform } from "../utils/folderValidate.js";
import { withDir } from "../utils/git.js";
import { engineReport, failureOf, referenceReport, seedRepo, withoutRoot } from "../utils/parity.js";
import { writeTree } from "../utils/set.js";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
const NOW = "2026-10-01T00:00:00Z";
/** A test over a real repository it seeds, runs git in and reads twice: more than the `int` tag's default allows on a slow disk. */
const FIXTURE_TIMEOUT = 60_000;
const WRITE = process.env.OKFIT_WRITE_SNAPSHOT === "1";
const STORED_SINGLE = join(import.meta.dirname, "..", "fixtures", "json", "engine-parity-single.json");
const STORED_SET = join(import.meta.dirname, "..", "fixtures", "json", "engine-parity-set.json");

/** The stored report at `path`, or `undefined` while the stored files are being written. */
const storedAt = (path: string): unknown => (WRITE ? undefined : JSON.parse(readFileSync(path, "utf8")));

/** Writes `report` to `path` when the stored files are being rewritten; otherwise nothing. */
const rewrite = (path: string, report: unknown): void => {
	if (WRITE) writeFileSync(path, `${JSON.stringify(report, null, "\t")}\n`);
};

/** The `summary` of `report`, as a record; throws when the report has none. */
const summaryOf = (report: unknown): Readonly<Record<string, unknown>> => {
	const found = typeof report === "object" && report !== null ? Reflect.get(report, "summary") : undefined;
	if (typeof found !== "object" || found === null) throw new Error("the report has no summary");
	return Object.fromEntries(Object.entries(found));
};

/** `exit_code` of a report. */
const exitCodeOf = (report: unknown): unknown =>
	typeof report === "object" && report !== null ? Reflect.get(report, "exit_code") : undefined;

/** Both reports for one project and one set of options, which must be equal; the engine's is returned. */
const bothFor = (projectRoot: string, options: Parameters<typeof engineReport>[1]) =>
	Effect.gen(function* () {
		const engine = yield* engineReport(projectRoot, options);
		const reference = yield* referenceReport(projectRoot, options);
		assert.deepStrictEqual(engine, reference);
		return engine;
	});

describe("the engine's validate report equals runSet's", () => {
	const repository = (name: string, options: Omit<Parameters<typeof engineReport>[1], "now">) =>
		it.effect(
			name,
			() =>
				Effect.gen(function* () {
					const report = yield* bothFor(REPO_ROOT, { now: NOW, ...options });
					assert.strictEqual(summaryOf(report).conformance_errors, 0);
					// Non-vacuity: the report is of a real bundle.
					assert.isAbove(Number(summaryOf(report).concepts), 0);
				}).pipe(Effect.provide(realGitPlatform)),
			120_000,
		);

	repository("this repository's bundle: the engine's report equals runSet's", {});
	repository("this repository's bundle: one bundle named", { bundle: "okf" });
	repository("this repository's bundle: with the git-backed lints skipped", { skipProvenance: true });
	repository("this repository's bundle: read against a target", { target: "0.3" });

	it.effect(
		"a single bundle: equal, and equal to the stored report",
		() =>
			withDir("okfit-parity-single-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, SINGLE_TREE);
					const report = withoutRoot(yield* bothFor(dir, { now: NOW }), dir);
					rewrite(STORED_SINGLE, report);
					if (!WRITE) assert.deepStrictEqual(report, storedAt(STORED_SINGLE));
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"a set with mounted bundles: equal, and equal to the stored report",
		() =>
			withDir("okfit-parity-set-", (dir) =>
				Effect.gen(function* () {
					// The local file is tracked, so the set's own `config-local-tracked` finding is in both reports.
					yield* seedRepo(dir, { ...PARITY_SET_FILES, ...PARITY_SET_LOCAL_FILE });
					const report = withoutRoot(yield* bothFor(dir, { now: NOW }), dir);
					assert.include(JSON.stringify(report), "config-local-tracked");
					rewrite(STORED_SET, report);
					if (!WRITE) assert.deepStrictEqual(report, storedAt(STORED_SET));
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"a set whose local file is not tracked: equal, and without the tracked-local finding",
		() =>
			withDir("okfit-parity-local-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, PARITY_SET_FILES, PARITY_SET_LOCAL_FILE);
					const report = yield* bothFor(dir, { now: NOW });
					assert.notInclude(JSON.stringify(report), "config-local-tracked");
					// Non-vacuity: the local file's bundle is in the set.
					assert.include(JSON.stringify(report), "extra");
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"a set: one bundle named, and read against a target",
		() =>
			withDir("okfit-parity-options-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, { ...PARITY_SET_FILES, ...PARITY_SET_LOCAL_FILE });
					yield* bothFor(dir, { now: NOW, bundle: "aa" });
					yield* bothFor(dir, { now: NOW, target: "0.3" });
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"a set with the git-backed lints skipped: equal, and the references are still linted",
		() =>
			withDir("okfit-parity-skip-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, { ...PARITY_SET_FILES, ...PARITY_SET_LOCAL_FILE });
					const options = { now: NOW, skipProvenance: true } as const;
					const mine = yield* engineReport(dir, options);
					const theirs = yield* referenceReport(dir, options);
					assert.deepStrictEqual(mine, theirs);
					// Non-vacuity: `runSet` loads the set under `skipProvenance` and lints the reference whose target is not there,
					// so the engine's first edit-tier event must too; the tracked-local check is off on both sides.
					assert.include(JSON.stringify(theirs), "reference-missing");
					assert.include(JSON.stringify(mine), "reference-missing");
					assert.notInclude(JSON.stringify(mine), "config-local-tracked");
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"the exit code is equal",
		() =>
			withDir("okfit-parity-exit-", (dir) =>
				Effect.gen(function* () {
					yield* seedRepo(dir, SINGLE_TREE);
					assert.strictEqual(exitCodeOf(yield* bothFor(dir, { now: NOW })), 2);
					const clean = join(dir, "clean");
					yield* seedRepo(clean, CLEAN_TREE);
					assert.strictEqual(exitCodeOf(yield* bothFor(clean, { now: NOW })), 0);
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"with no previous state a malformed config is today's failure",
		() =>
			withDir("okfit-parity-malformed-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, { "okfit.toml": "[lint\n" });
					const mine = failureOf(yield* Effect.flip(engineReport(dir, { now: NOW })));
					const theirs = failureOf(yield* Effect.flip(referenceReport(dir, { now: NOW })));
					assert.deepStrictEqual(mine, theirs);
					assert.strictEqual(theirs.tag, "ConfigMalformedError");
					assert.strictEqual(theirs.exitCode, 3);
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"with no previous state a malformed local file is today's failure",
		() =>
			withDir("okfit-parity-local-malformed-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, { ...CLEAN_TREE, "okfit.local.toml": BROKEN });
					const mine = failureOf(yield* Effect.flip(engineReport(dir, { now: NOW })));
					const theirs = failureOf(yield* Effect.flip(referenceReport(dir, { now: NOW })));
					assert.deepStrictEqual(mine, theirs);
					assert.strictEqual(theirs.tag, "ConfigMalformedError");
					assert.include(String(theirs.message), "okfit.local.toml");
					assert.strictEqual(theirs.exitCode, 3);
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"with no previous state a local file that makes a set that cannot exist is today's failure",
		() =>
			withDir("okfit-parity-local-collide-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, {
						...COLLIDING_TREE,
						"okfit.toml": '[bundle]\npath = "okf"\nname = "dup"\n',
						"okfit.local.toml": '[bundles.dup]\npath = "other"\n',
					});
					const mine = failureOf(yield* Effect.flip(engineReport(dir, { now: NOW })));
					const theirs = failureOf(yield* Effect.flip(referenceReport(dir, { now: NOW })));
					assert.deepStrictEqual(mine, theirs);
					assert.strictEqual(theirs.tag, "BundleSetConfigError");
					assert.strictEqual(theirs.exitCode, 64);
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);

	it.effect(
		"with no previous state a set that cannot exist is today's failure",
		() =>
			withDir("okfit-parity-collide-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, { "okfit.toml": COLLIDING, ...COLLIDING_TREE });
					const mine = failureOf(yield* Effect.flip(engineReport(dir, { now: NOW })));
					const theirs = failureOf(yield* Effect.flip(referenceReport(dir, { now: NOW })));
					assert.deepStrictEqual(mine, theirs);
					assert.strictEqual(theirs.tag, "BundleSetConfigError");
					assert.strictEqual(theirs.exitCode, 64);
				}),
			).pipe(Effect.provide(realGitPlatform)),
		FIXTURE_TIMEOUT,
	);
});
