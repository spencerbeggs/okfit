import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import type { ActorPattern } from "@okfit/core";
import { Bundle, OkfitConfig } from "@okfit/core";
import { GitHistory } from "@okfit/profiles";
import { DateTime, Effect, Layer, Option } from "effect";
import type { BundleEntry } from "../../src/config/set.js";
import { applyMigrationFixes } from "../../src/migrate/fix.js";
import { runMove } from "../../src/move/run.js";
import { stampPublication } from "../../src/sync/publication.js";
import { applySyncPlan, planSync, runSync } from "../../src/sync/run.js";
import { runRevoke, runRevokeIds, runVerify, runVerifyBatch, runVerifyIds } from "../../src/verify/run.js";
import { V02_PROJECT } from "../fixtures/bundles.js";
import { ROOT, mountProject, sessionPlatform } from "../utils/bundle.js";
import { entryOf } from "../utils/entry.js";
import { identityConfigGet } from "../utils/gitIdentity.js";
import { TestPlatform } from "../utils/platform.js";
import { snapshotTree } from "../utils/snapshot.js";

/**
 * Task 8 of the multi-bundle slice: okfit's own writers refuse a `read` bundle before any file changes, and behave
 * exactly as before for a `read-write` one (or none at all). Every refusal asserts the whole bundle directory, by
 * relative path, size and content hash, is the same after as before.
 */

const AT = DateTime.makeUnsafe("2026-09-16T12:00:00Z");
const config = OkfitConfig.merge(OkfitConfig.DEFAULTS, {
	types: { Module: { require_verified: true }, Publication: {} },
	actors: { humans: ["human:ada" as ActorPattern] },
	extensions: {},
});
const MOD_A = "---\ntype: Module\ntitle: A\n---\n\n# A\n\nSee [B](b.md).\n";
const MOD_B = "---\ntype: Module\ntitle: B\n---\n\n# B\n";
const PUB =
	"---\ntype: Publication\nresource: page.md\nx-okfit-surface: surfaces/s\nx-okfit-renders:\n  - path: a.md\n---\n\nNotes.\n";
const FILES: Record<string, string> = { "a.md": MOD_A, "b.md": MOD_B, "p.md": PUB };

const platform = Layer.mergeAll(
	Git.layerTest({ configGet: identityConfigGet }),
	Layer.succeed(GitHistory, {} as unknown as GitHistory["Service"]),
	TestPlatform,
);

/** A real on-disk bundle holding {@link FILES}; the root is handed to `body`, which runs over {@link platform}. */
const withBundle = <A, E, R>(body: (root: string) => Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const root = yield* Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), "okfit-access-"))));
		yield* Effect.promise(async () => {
			for (const [name, text] of Object.entries(FILES)) {
				await mkdir(join(root, name, ".."), { recursive: true });
				await writeFile(join(root, name), text);
			}
		});
		return yield* body(root).pipe(Effect.ensuring(Effect.promise(() => rm(root, { recursive: true, force: true }))));
	}).pipe(Effect.provide(platform));

const readOnly = (root: string): BundleEntry => entryOf(root, "read", { checkout: Option.some("company") });
const readWrite = (root: string): BundleEntry => entryOf(root, "read-write");

/** Runs `effect`, asserts it fails `BundleReadOnlyError`, and that the bundle at `root` did not change at all. */
const refusedLeaving = <A, E, R>(root: string, effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		const before = yield* snapshotTree(root);
		assert.isAbove(Object.keys(before).length, 0);
		const error = (yield* Effect.flip(effect)) as { readonly _tag: string; readonly bundle?: string };
		assert.strictEqual(error._tag, "BundleReadOnlyError");
		assert.strictEqual(error.bundle, "kb");
		assert.deepStrictEqual(yield* snapshotTree(root), before);
	});

const syncOptions = (root: string, over: Record<string, unknown> = {}) => ({
	bundleRoot: root,
	config,
	modes: new Set(["index" as const]),
	dryRun: false,
	...over,
});

describe("runSync and applySyncPlan", () => {
	it.effect("refuse a read bundle and write nothing", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				yield* refusedLeaving(root, runSync(syncOptions(root, { entry: readOnly(root) })));
				const plan = yield* planSync(syncOptions(root, { entry: readOnly(root) }));
				assert.isAbove(plan.pending.length, 0);
				yield* refusedLeaving(root, applySyncPlan(plan));
			}),
		),
	);

	it.effect("report a dry run over a read bundle without refusing it", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				const before = yield* snapshotTree(root);
				const result = yield* runSync(syncOptions(root, { entry: readOnly(root), dryRun: true }));
				assert.isTrue(result.dryRun);
				assert.deepStrictEqual(result.index.written, ["index.md"]);
				assert.deepStrictEqual(yield* snapshotTree(root), before);
			}),
		),
	);

	it.effect("write into a read-write bundle, and into one given no entry", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				const withEntry = yield* runSync(syncOptions(root, { entry: readWrite(root) }));
				assert.deepStrictEqual(withEntry.index.written, ["index.md"]);
				assert.include(yield* Effect.promise(() => readFile(join(root, "index.md"), "utf8")), "a.md");
				yield* Effect.promise(() => rm(join(root, "index.md")));
				const without = yield* runSync(syncOptions(root));
				assert.deepStrictEqual(without.index.written, ["index.md"]);
				assert.include(yield* Effect.promise(() => readFile(join(root, "index.md"), "utf8")), "a.md");
			}),
		),
	);
});

describe("applySyncPlan: the guard is the plan's own entry", () => {
	it.effect("applies a plan built with no entry, with no access check", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				const plan = yield* planSync(syncOptions(root));
				assert.isUndefined(plan.entry);
				assert.deepStrictEqual(plan.result.index.written, ["index.md"]);
				const result = yield* applySyncPlan(plan);
				assert.isFalse(result.dryRun);
				assert.include(yield* Effect.promise(() => readFile(join(root, "index.md"), "utf8")), "a.md");
			}),
		),
	);

	it.effect("refuses a plan built with a read entry when it is applied later, and writes nothing", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				const plan = yield* planSync(syncOptions(root, { entry: readOnly(root) }));
				assert.strictEqual(plan.entry?.access, "read");
				yield* refusedLeaving(root, applySyncPlan(plan));
			}),
		),
	);
});

describe("applySyncPlan: --staged", () => {
	const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
	const git = (cwd: string, args: ReadonlyArray<string>): string =>
		execFileSync("git", [...args], { cwd, env: gitEnv, encoding: "utf8" });

	/** The real `Git` with every `add` recorded in `calls`. */
	const recordingGit = (calls: Array<ReadonlyArray<unknown>>) =>
		Layer.effect(
			Git,
			Effect.gen(function* () {
				const real = yield* Git;
				return {
					...real,
					add: (...args: Parameters<typeof real.add>) => {
						calls.push(args);
						return real.add(...args);
					},
				};
			}),
		).pipe(Layer.provide(Git.layer));
	const live = (calls: Array<ReadonlyArray<unknown>>) =>
		Layer.mergeAll(recordingGit(calls), GitHistory.layer).pipe(Layer.provideMerge(TestPlatform));

	it.effect("a read entry is refused before the restage: nothing is written and git is not asked to add", () =>
		Effect.gen(function* () {
			const root = yield* Effect.promise(async () => realpath(await mkdtemp(join(tmpdir(), "okfit-access-staged-"))));
			try {
				const bundle = join(root, "okf");
				yield* Effect.promise(async () => {
					git(root, ["init", "-q", "-b", "main"]);
					git(root, ["config", "user.name", "Ada"]);
					git(root, ["config", "user.email", "ada@example.com"]);
					await mkdir(bundle);
					await writeFile(
						join(bundle, "new.md"),
						"---\ntype: Module\ntitle: New\ngenerated:\n  by: human:ada\n---\n\n# New\n",
					);
					git(root, ["add", "okf/new.md"]);
				});
				const calls: Array<ReadonlyArray<unknown>> = [];
				const staged = { at: AT };
				const plan = yield* planSync(
					syncOptions(bundle, { entry: readOnly(bundle), staged, modes: new Set(["generated", "index"]) }),
				).pipe(Effect.provide(live(calls)));
				// Positive control: the plan really does write and restage, so the refusal is what stops them.
				assert.isAbove(plan.pending.length, 0);
				assert.isDefined(plan.restage);
				const before = yield* snapshotTree(bundle);
				const error = yield* Effect.flip(applySyncPlan(plan).pipe(Effect.provide(live(calls))));
				assert.strictEqual(error._tag, "BundleReadOnlyError");
				// The restage first: git was never asked to add; then the tree.
				assert.deepStrictEqual(calls, []);
				assert.deepStrictEqual(yield* snapshotTree(bundle), before);
				// And with the same plan minus the entry the restage does happen.
				const { entry: _entry, ...unguarded } = plan;
				yield* applySyncPlan(unguarded).pipe(Effect.provide(live(calls)));
				assert.strictEqual(calls.length, 1);
			} finally {
				yield* Effect.promise(() => rm(root, { recursive: true, force: true }));
			}
		}).pipe(Effect.provide(TestPlatform)),
	);
});

describe("stampPublication", () => {
	const stamp = (root: string, over: Record<string, unknown> = {}) =>
		stampPublication({ bundleRoot: root, id: "p", dryRun: false, ...over });

	it.effect("refuses a read bundle and writes nothing", () =>
		withBundle((root) => refusedLeaving(root, stamp(root, { entry: readOnly(root) }))),
	);

	it.effect("reports a dry run over a read bundle, and stamps a read-write one", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				const before = yield* snapshotTree(root);
				const dry = yield* stamp(root, { entry: readOnly(root), dryRun: true });
				assert.isTrue(dry.written);
				assert.deepStrictEqual(yield* snapshotTree(root), before);
				const real = yield* stamp(root, { entry: readWrite(root) });
				assert.isTrue(real.written);
				assert.notStrictEqual(JSON.stringify(yield* snapshotTree(root)), JSON.stringify(before));
			}),
		),
	);
});

describe("verify writers", () => {
	const base = (root: string, over: Record<string, unknown> = {}) => ({
		bundleRoot: root,
		projectRoot: root,
		config,
		at: AT,
		dryRun: false,
		...over,
	});

	it.effect("runVerify refuses a read bundle and writes nothing", () =>
		withBundle((root) => refusedLeaving(root, runVerify({ ...base(root, { entry: readOnly(root) }), id: "a" }))),
	);

	it.effect("runVerifyBatch refuses a read bundle and writes nothing", () =>
		withBundle((root) => refusedLeaving(root, runVerifyBatch({ ...base(root, { entry: readOnly(root) }), types: [] }))),
	);

	it.effect("runVerifyIds refuses a read bundle and writes nothing", () =>
		withBundle((root) =>
			refusedLeaving(root, runVerifyIds({ ...base(root, { entry: readOnly(root) }), ids: ["a", "b"] })),
		),
	);

	it.effect("runRevoke and runRevokeIds refuse a read bundle and write nothing", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				// Verify first, as a read-write bundle, so the refusal is the only reason a revoke could not run.
				yield* runVerify({ ...base(root), id: "a" });
				yield* refusedLeaving(root, runRevoke({ ...base(root, { entry: readOnly(root) }), id: "a" }));
				yield* refusedLeaving(root, runRevokeIds({ ...base(root, { entry: readOnly(root) }), ids: ["a"] }));
			}),
		),
	);

	it.effect("a dry run over a read bundle is reported, not refused", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				const before = yield* snapshotTree(root);
				const one = yield* runVerify({ ...base(root, { entry: readOnly(root), dryRun: true }), id: "a" });
				assert.isTrue(one.dryRun);
				const ids = yield* runVerifyIds({ ...base(root, { entry: readOnly(root), dryRun: true }), ids: ["a"] });
				assert.strictEqual(ids.verified.length, 1);
				const batch = yield* runVerifyBatch({ ...base(root, { entry: readOnly(root), dryRun: true }), types: [] });
				assert.strictEqual(batch.verified.length, 2);
				assert.deepStrictEqual(yield* snapshotTree(root), before);
			}),
		),
	);

	it.effect("a read-write bundle is written as before, with or without an entry, and revoked again", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				const read = (name: string) => Effect.promise(() => readFile(join(root, name), "utf8"));
				yield* runVerify({ ...base(root, { entry: readWrite(root) }), id: "a" });
				assert.include(yield* read("a.md"), "human:ada");
				const batch = yield* runVerifyBatch({ ...base(root, { entry: readWrite(root) }), types: [] });
				assert.deepStrictEqual(
					batch.verified.map((v) => v.id),
					["b"],
				);
				assert.include(yield* read("b.md"), "human:ada");
				yield* runVerifyIds({ ...base(root), ids: ["a"] });
				yield* runRevoke({ ...base(root, { entry: readWrite(root) }), id: "a" });
				assert.notInclude(yield* read("a.md"), "human:ada");
				yield* runRevokeIds({ ...base(root, { entry: readWrite(root) }), ids: ["b"] });
				assert.notInclude(yield* read("b.md"), "human:ada");
			}),
		),
	);
});

describe("runMove", () => {
	const move = (root: string, over: Record<string, unknown> = {}) =>
		runMove({ from: "a", to: "alpha", cwd: root, bundleRoot: root, config, now: AT, dryRun: false, ...over });

	it.effect("refuses a read bundle and writes nothing", () =>
		withBundle((root) => refusedLeaving(root, move(root, { entry: readOnly(root) }))),
	);

	it.effect("refuses before creating the destination directory", () =>
		withBundle((root) => refusedLeaving(root, move(root, { entry: readOnly(root), to: "newdir/alpha" }))),
	);

	it.effect("plans a dry run over a read bundle, and moves in a read-write one", () =>
		withBundle((root) =>
			Effect.gen(function* () {
				const before = yield* snapshotTree(root);
				const dry = yield* move(root, { entry: readOnly(root), dryRun: true });
				assert.strictEqual(dry.plan.to, "alpha.md");
				assert.deepStrictEqual(yield* snapshotTree(root), before);
				yield* move(root, { entry: readWrite(root) });
				const after = yield* snapshotTree(root);
				assert.isDefined(after["alpha.md"]);
				assert.isUndefined(after["a.md"]);
			}),
		),
	);
});

describe("applyMigrationFixes", () => {
	const on = sessionPlatform(mountProject(V02_PROJECT));
	const fix = (over: Record<string, unknown> = {}) =>
		Effect.gen(function* () {
			const bundle = yield* Bundle.load({ root: ROOT });
			return yield* applyMigrationFixes({
				bundle,
				config: OkfitConfig.DEFAULTS,
				target: "0.3",
				now: DateTime.makeUnsafe("2026-11-24T00:00:00Z"),
				dryRun: false,
				...over,
			});
		});

	it.effect("refuses a read bundle and writes nothing", () =>
		refusedLeaving(ROOT, fix({ entry: readOnly(ROOT) })).pipe(Effect.provide(on)),
	);

	it.effect("reports a dry run over a read bundle, and writes a read-write one", () =>
		Effect.gen(function* () {
			const before = yield* snapshotTree(ROOT);
			const dry = yield* fix({ entry: readOnly(ROOT), dryRun: true });
			assert.isAbove(dry.edits.length, 0);
			assert.deepStrictEqual(yield* snapshotTree(ROOT), before);
			const real = yield* fix({ entry: readWrite(ROOT) });
			assert.isAbove(real.edits.length, 0);
			assert.notStrictEqual(JSON.stringify(yield* snapshotTree(ROOT)), JSON.stringify(before));
		}).pipe(Effect.provide(on)),
	);
});
