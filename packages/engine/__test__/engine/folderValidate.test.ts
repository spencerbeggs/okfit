import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import { Bundle } from "@okfit/core";
import { Effect, Option } from "effect";
import { makeForFolders } from "../../src/engine/Engine.js";
import { runSet } from "../../src/validate/runSet.js";
import { V02_PROJECT } from "../fixtures/bundles.js";
import { PROJECT, PROJECT_TREE } from "../fixtures/folders.js";
import { LOCAL_REFERENCE_TREE, REFUSED_TREE, SET_TREE, note } from "../fixtures/folderValidate.js";
import { NOW, eventOf } from "../utils/engine.js";
import { added, changed, folderAt } from "../utils/folders.js";
import {
	addAndValidateAll,
	committing,
	lintCodesOf,
	platformOver,
	realGitPlatform,
	recordingPlatform,
	revisionOfSource,
	setOf,
	unopenable,
	validating,
	withoutBundles,
} from "../utils/folderValidate.js";
import { commit, git, initRepo, withDir } from "../utils/git.js";
import { writeTree } from "../utils/set.js";

const build = () => makeForFolders({ untracked: false });

/** The run of every entry of the folder's set, as the engine last published it. */
const setRunOf = (engine: Effect.Success<ReturnType<typeof build>>, dir: string) =>
	Effect.gen(function* () {
		return Option.getOrThrow(yield* engine.setRun(dir, (yield* setOf(engine, dir)).bundles));
	});

/** A `Git` double that counts how often it is asked whether the local config file is tracked, and says it is when `tracked`. */
const askingGit = (tracked: boolean) => {
	const asked: Array<ReadonlyArray<string>> = [];
	const layer = Git.layerTest({
		remoteUrl: () => Effect.succeed(Option.none()),
		lsFiles: (_cwd, options) =>
			Effect.sync(() => {
				asked.push(options?.pathspec ?? []);
				return (tracked ? [{ path: "okfit.local.toml" }] : []) as never;
			}),
	});
	return { layer, asked };
};

/** The tree of three bundles of the shared checkout: `kit`, `patterns` and `extra`. */
const THREE_TREE = {
	...PROJECT_TREE,
	"bundles/shared/extra/okfit.toml": '[bundle]\npath = "."\nprofile = "none"\n',
	"bundles/shared/extra/index.md": "# Extra\n",
};

describe("the engine validates a folder's bundles", () => {
	it.effect("setRun equals runSet for the same set and clock", () =>
		withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, SET_TREE);
				const engine = yield* build();
				const { outcome } = yield* addAndValidateAll(engine, dir);
				const set = yield* setOf(engine, dir);
				const mine = Option.getOrThrow(yield* engine.setRun(dir, set.bundles));
				const direct = yield* runSet({ set, bundles: set.bundles, now: NOW, skipUntracked: true });
				assert.deepStrictEqual(withoutBundles(mine), withoutBundles(direct));
				// Non-vacuity: three bundles ran, the own one reports its broken link, and the reference found its target.
				assert.deepStrictEqual(
					[...outcome.bundles.values()].map((one) => one._tag),
					["Validated", "Validated", "Validated"],
				);
				assert.deepStrictEqual(lintCodesOf(mine, "okf"), ["broken-links"]);
				assert.deepStrictEqual(lintCodesOf(mine, "aa"), []);
				assert.isTrue(mine.runs.every((entry) => Option.isSome(entry.result)));
			}),
		).pipe(Effect.provide(platformOver())),
	);

	it.effect("a reference resolves across bundles on the full tier and is reused on the edit tier", () =>
		withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, LOCAL_REFERENCE_TREE);
				const engine = yield* build();
				const aa = join(dir, "aa");
				yield* committing(engine, [added(folderAt(dir))]);
				yield* validating(engine, [aa], "full");
				// The reference landed in a concept of the loaded `pv`, which only the local config declares.
				assert.deepStrictEqual(lintCodesOf(yield* setRunOf(engine, dir), "aa"), ["reference-local-only"]);

				// A concept `pv` did not have when the context was built, and a buffer of `aa` that refers to it.
				yield* writeTree(dir, { "pv/decisions/y.md": note() });
				const text = note("resource: pvt:decisions/y.md\n");
				const edit = yield* engine.dispatch(
					eventOf([{ _tag: "DocumentChanged", path: join(aa, "idea.md"), text }], { tier: "edit" }),
				);
				assert.deepStrictEqual([...edit.bundles.keys()], [aa]);
				// The old context does not know `y`, so it is a file there and not a concept: nothing to advise.
				assert.deepStrictEqual(lintCodesOf(yield* setRunOf(engine, dir), "aa"), []);
				// The context is still there for the edit: a name it never declared is still reported.
				yield* engine.dispatch(
					eventOf([{ _tag: "DocumentChanged", path: join(aa, "idea.md"), text: note("resource: nope:x.md\n") }], {
						tier: "edit",
					}),
				);
				assert.deepStrictEqual(lintCodesOf(yield* setRunOf(engine, dir), "aa"), ["reference-undeclared"]);
				yield* engine.dispatch(
					eventOf([{ _tag: "DocumentChanged", path: join(aa, "idea.md"), text }], { tier: "edit" }),
				);

				yield* validating(engine, [aa], "full");
				assert.deepStrictEqual(lintCodesOf(yield* setRunOf(engine, dir), "aa"), ["reference-local-only"]);
			}),
		).pipe(Effect.provide(platformOver())),
	);

	it.effect("no bundle loads twice in one event", () => {
		const calls: Array<string> = [];
		const reads = (root: string) => calls.filter((call) => call === `open ${join(root, "index.md")}`).length;
		return withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, SET_TREE);
				const engine = yield* build();
				yield* committing(engine, [added(folderAt(dir))]);
				const roots = (yield* engine.bundles()).map((bundle) => bundle.root);
				assert.strictEqual(roots.length, 3);

				// The full tier loads the set once for the references and hands each loaded bundle to its step.
				calls.length = 0;
				const full = yield* validating(engine, roots, "full");
				assert.strictEqual(full.bundles.size, 3);
				for (const root of roots) assert.strictEqual(reads(root), 1, `full ${root}`);

				// Only `aa` is validated, yet the whole set is loaded once for what it references.
				const aa = join(dir, "cc/aa");
				calls.length = 0;
				assert.strictEqual((yield* validating(engine, [aa], "full")).bundles.size, 1);
				for (const root of roots) assert.strictEqual(reads(root), 1, `one bundle ${root}`);

				// The edit tier loads only the bundles it validates, each in its own step.
				calls.length = 0;
				assert.strictEqual((yield* validating(engine, roots, "edit")).bundles.size, 3);
				for (const root of roots) assert.strictEqual(reads(root), 1, `edit ${root}`);

				// Control: the counter sees a second load of the same bundle.
				calls.length = 0;
				yield* Bundle.load({ root: roots[0] ?? "" });
				yield* Bundle.load({ root: roots[0] ?? "" });
				assert.strictEqual(reads(roots[0] ?? ""), 2);
			}),
		).pipe(Effect.provide(recordingPlatform(calls)));
	});

	it.effect("a refused checkout is a finding, not a failure", () =>
		withDir("okfit-fv-refused-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, REFUSED_TREE);
				const checkout = join(dir, "mounts", "knowledge");
				const infra = join(checkout, "infra");
				yield* Effect.sync(() => {
					initRepo(checkout);
					commit(checkout, "seed", "2020-01-02T00:00:00Z");
					git(checkout, ["config", "core.fsmonitor", "/bin/false"]);
				});
				const engine = yield* build();
				const { outcome } = yield* addAndValidateAll(engine, dir);

				const refused = outcome.bundles.get(infra);
				assert.strictEqual(refused?._tag, "Refused");
				const finding = refused?._tag === "Refused" ? refused.finding : undefined;
				assert.strictEqual(finding?.code, "bundle-config-invalid");
				assert.strictEqual(finding?.severity, "error");
				assert.include(finding?.message ?? "", "core.fsmonitor");
				// The other bundle validated, and the refused one has no result.
				assert.strictEqual(outcome.bundles.get(join(dir, "okf"))?._tag, "Validated");
				assert.isTrue(Option.isNone(yield* engine.result(infra)));

				const run = yield* setRunOf(engine, dir);
				const own = run.runs.find((entry) => entry.entry.name === "okf");
				const theirs = run.runs.find((entry) => entry.entry.name === "infra");
				assert.isTrue(Option.isSome(own?.result ?? Option.none()));
				assert.isTrue(Option.isNone(theirs?.result ?? Option.some(undefined as never)));
				assert.deepStrictEqual(theirs?.entry.issues, finding === undefined ? [] : [finding]);

				// Control: with the key gone the same bundle validates and its refusal goes.
				yield* Effect.sync(() => git(checkout, ["config", "--unset", "core.fsmonitor"]));
				const again = yield* validating(engine, [infra], "full");
				assert.strictEqual(again.bundles.get(infra)?._tag, "Validated");
				const recovered = (yield* setRunOf(engine, dir)).runs.find((entry) => entry.entry.name === "infra");
				assert.isTrue(Option.isSome(recovered?.result ?? Option.none()));
				assert.deepStrictEqual(recovered?.entry.issues, []);
			}),
		).pipe(Effect.provide(realGitPlatform)),
	);

	it.effect("after a config change every loaded bundle runs again and the others stay unloaded", () => {
		const blocked = new Set<string>();
		const patterns = (dir: string) => join(dir, "bundles/shared/patterns");
		return withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, THREE_TREE);
				const engine = yield* build();
				const kit = join(dir, "bundles/shared/kit");
				const extra = join(dir, "bundles/shared/extra");
				yield* committing(engine, [added(folderAt(dir))]);

				// `kit` runs, `patterns` fails its first step, `extra` is never asked for.
				blocked.add(join(patterns(dir), "index.md"));
				const first = yield* validating(engine, [kit, patterns(dir)], "full");
				assert.strictEqual(first.bundles.get(kit)?._tag, "Validated");
				assert.strictEqual(first.bundles.get(patterns(dir))?._tag, "Failed");
				blocked.clear();

				yield* writeTree(dir, { "okfit.toml": PROJECT.replace('"error"', '"warn"') });
				const outcome = yield* engine.dispatch(eventOf([changed(join(dir, "okfit.toml"))], { tier: "full" }));
				assert.strictEqual(outcome.folders.size, 1, "the config change reached the folder");
				assert.deepStrictEqual([...outcome.bundles.keys()].sort(), [kit, patterns(dir)].sort());
				assert.strictEqual(outcome.bundles.get(patterns(dir))?._tag, "Validated");
				const loaded = new Map((yield* engine.bundles()).map((bundle) => [bundle.root, bundle.loaded]));
				assert.deepStrictEqual([loaded.get(kit), loaded.get(patterns(dir)), loaded.get(extra)], [true, true, false]);
			}),
		).pipe(Effect.provide(unopenable(blocked)));
	});

	it.effect("a bundle that leaves the set is cleared", () =>
		withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, SET_TREE);
				const engine = yield* build();
				yield* addAndValidateAll(engine, dir);
				const okf = join(dir, "okf");
				const concept = join(okf, "idea.md");
				// Control: the bundle has a result and a finding on its concept.
				assert.isTrue(Option.isSome(yield* engine.result(okf)));
				assert.strictEqual((yield* engine.diagnosticsFor(concept)).length, 1);

				// The project now declares another own bundle: `okf` is no longer in the set.
				yield* writeTree(dir, {
					"okfit.toml": SET_TREE["okfit.toml"]?.replace('path = "okf"', 'path = "other"') ?? "",
					"other/index.md": "# Other\n",
				});
				const outcome = yield* engine.dispatch(eventOf([changed(join(dir, "okfit.toml"))], { tier: "full" }));
				assert.isTrue(Option.isNone(yield* engine.result(okf)));
				assert.deepStrictEqual(yield* engine.diagnosticsFor(concept), []);
				assert.isFalse((yield* engine.bundles()).some((bundle) => bundle.root === okf));
				// The bundles still in the set that had run, ran again; the new one was never loaded.
				assert.deepStrictEqual([...outcome.bundles.keys()].sort(), [join(dir, "cc/aa"), join(dir, "cc/bb")].sort());
			}),
		).pipe(Effect.provide(platformOver())),
	);

	it.effect("a refused bundle that leaves the set loses its refusal and its mark", () =>
		withDir("okfit-fv-refused-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, REFUSED_TREE);
				const checkout = join(dir, "mounts", "knowledge");
				const infra = join(checkout, "infra");
				yield* Effect.sync(() => {
					initRepo(checkout);
					commit(checkout, "seed", "2020-01-02T00:00:00Z");
					git(checkout, ["config", "core.fsmonitor", "/bin/false"]);
				});
				const engine = yield* build();
				const { outcome } = yield* addAndValidateAll(engine, dir);
				assert.strictEqual(outcome.bundles.get(infra)?._tag, "Refused");
				const project = join(dir, "okfit.toml");
				const refusal = `refusal:${infra}`;
				const before = yield* revisionOfSource(engine, refusal);
				assert.isDefined(before);

				// The checkout leaves the config, then comes back.
				yield* writeTree(dir, { "okfit.toml": '[bundle]\npath = "okf"\nprofile = "none"\n' });
				yield* engine.dispatch(eventOf([changed(project)], { tier: "full" }));
				assert.isAbove((yield* revisionOfSource(engine, refusal)) ?? 0, before ?? 0, "the refusal was cleared");
				yield* writeTree(dir, { "okfit.toml": REFUSED_TREE["okfit.toml"] ?? "" });
				const back = yield* engine.dispatch(eventOf([changed(project)], { tier: "full" }));

				// It is in the set again but was never asked for: no mark, no refusal, nothing validated for it.
				assert.isFalse(back.bundles.has(infra));
				const theirs = (yield* setRunOf(engine, dir)).runs.find((entry) => entry.entry.name === "infra");
				assert.isTrue(Option.isNone(theirs?.result ?? Option.some(undefined as never)));
				assert.deepStrictEqual(theirs?.entry.issues, []);
			}),
		).pipe(Effect.provide(realGitPlatform)),
	);

	it.effect("diagnosticsFor merges a config file's rejection", () =>
		withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					...PROJECT_TREE,
					"bundles/shared/kit/idea.md": note("", "See [gone](missing.md)."),
				});
				const engine = yield* build();
				const kit = join(dir, "bundles/shared/kit");
				yield* committing(engine, [added(folderAt(dir))]);
				yield* validating(engine, [kit], "full");

				const concept = yield* engine.diagnosticsFor(join(kit, "idea.md"));
				assert.deepStrictEqual(
					concept.map((diagnostic) => [diagnostic.code, diagnostic.file]),
					[["broken-links", "idea.md"]],
				);
				// Control: nothing is rejected yet, so the bundle's own config file has nothing to say.
				assert.deepStrictEqual(yield* engine.diagnosticsFor(join(kit, "okfit.toml")), []);

				yield* writeTree(dir, { "bundles/shared/kit/okfit.toml": "this = is = not toml\n" });
				const outcome = yield* committing(engine, [changed(join(kit, "okfit.toml"))]);
				assert.deepStrictEqual(outcome.rejected, [join(kit, "okfit.toml")]);
				const rejected = yield* engine.diagnosticsFor(join(kit, "okfit.toml"));
				assert.deepStrictEqual(
					rejected.map((diagnostic) => [diagnostic.code, diagnostic.file]),
					[["bundle-config-invalid", join(kit, "okfit.toml")]],
				);
				// The concept keeps its own diagnostics, and a file nobody owns has none.
				assert.deepStrictEqual(yield* engine.diagnosticsFor(join(kit, "idea.md")), concept);
				assert.deepStrictEqual(yield* engine.diagnosticsFor(join(dir, "elsewhere.md")), []);
			}),
		).pipe(Effect.provide(platformOver())),
	);

	it.effect("the set step skips the tracked-local check on the edit tier and when untracked is off", () =>
		withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const scenario = (untracked: boolean, tier: "edit" | "full") => {
					const probe = askingGit(true);
					return Effect.gen(function* () {
						const engine = yield* makeForFolders({ untracked });
						yield* committing(engine, [added(folderAt(dir))]);
						const roots = (yield* engine.bundles()).map((bundle) => bundle.root);
						yield* validating(engine, roots, tier);
						const run = yield* setRunOf(engine, dir);
						return {
							asked: probe.asked.length,
							findings: run.issues.filter((issue) => issue.code === "config-local-tracked").length,
						};
					}).pipe(Effect.provide(platformOver(probe.layer)));
				};
				// Control: on the full tier with the git lint on, git is asked once and the finding is the set's.
				assert.deepStrictEqual(yield* scenario(true, "full"), { asked: 1, findings: 1 });
				assert.deepStrictEqual(yield* scenario(true, "edit"), { asked: 0, findings: 0 });
				assert.deepStrictEqual(yield* scenario(false, "full"), { asked: 0, findings: 0 });
			}),
		),
	);

	it.effect("the set step runs once per folder in every event that validates a bundle of it or resolved it", () => {
		const probe = askingGit(true);
		return withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* makeForFolders({ untracked: true });
				const kit = join(dir, "bundles/shared/kit");
				const asked = () => probe.asked.length;

				// An event that resolves the folder and validates nothing runs the set step.
				yield* engine.dispatch(eventOf([added(folderAt(dir))], { tier: "full", validate: "none" }));
				assert.strictEqual(asked(), 1);
				const roots = (yield* engine.bundles()).map((bundle) => bundle.root);
				assert.strictEqual(roots.length, 2);

				// Two bundles of one folder validated: still one set step.
				yield* validating(engine, roots, "full");
				assert.strictEqual(asked(), 2);

				// Nothing changed and nothing validated: none. A config file read again as it was resolves nothing: none.
				yield* engine.dispatch(eventOf([], { tier: "full", validate: "none" }));
				yield* engine.dispatch(eventOf([changed(join(dir, "okfit.toml"))], { tier: "full", validate: "none" }));
				assert.strictEqual(asked(), 2);

				// The edit tier runs the set step without the tracked check.
				yield* validating(engine, roots, "edit");
				assert.strictEqual(asked(), 2);

				// A document of one bundle changed on the full tier validates that bundle: one more.
				const text = note();
				yield* engine.dispatch(
					eventOf([{ _tag: "DocumentOpened", path: join(kit, "idea.md"), text }], { tier: "full" }),
				);
				assert.strictEqual(asked(), 3);
				assert.isTrue(probe.asked.every((pathspec) => pathspec.join() === "okfit.local.toml"));
			}),
		).pipe(Effect.provide(platformOver(probe.layer)));
	});

	it.effect("a folder that is removed takes its set findings and its bundles with it", () => {
		const probe = askingGit(true);
		return withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* makeForFolders({ untracked: true });
				const { roots } = yield* addAndValidateAll(engine, dir);
				const findings = `setFindings:${dir}`;
				assert.deepStrictEqual(
					(yield* setRunOf(engine, dir)).issues.map((issue) => issue.code),
					["config-local-tracked"],
				);
				const before = yield* revisionOfSource(engine, findings);
				assert.isDefined(before);

				yield* committing(engine, [{ _tag: "FolderRemoved", folder: dir }]);
				assert.isTrue(Option.isNone(yield* engine.setRun(dir, [])));
				assert.isAbove((yield* revisionOfSource(engine, findings)) ?? 0, before ?? 0, "the findings were cleared");
				assert.deepStrictEqual(yield* engine.bundles(), []);
				for (const root of roots) assert.isTrue(Option.isNone(yield* engine.result(root)));
			}),
		).pipe(Effect.provide(platformOver(probe.layer)));
	});

	it.effect("target adds migration findings to setRun", () =>
		withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, V02_PROJECT);
				const engine = yield* build();
				const { roots } = yield* addAndValidateAll(engine, dir);
				const without = yield* setRunOf(engine, dir);
				const bundle = (run: typeof without) => Option.getOrThrow(run.runs[0]?.result ?? Option.none());
				assert.deepStrictEqual(bundle(without).migration, []);

				yield* validating(engine, roots, "full", { target: "0.3" });
				const mine = yield* setRunOf(engine, dir);
				assert.isAbove(bundle(mine).migration.length, 0);
				const set = yield* setOf(engine, dir);
				const direct = yield* runSet({ set, bundles: set.bundles, now: NOW, skipUntracked: true, target: "0.3" });
				assert.deepStrictEqual(withoutBundles(mine), withoutBundles(direct));
			}),
		).pipe(Effect.provide(platformOver())),
	);

	it.effect("a bundle that stops loading keeps its result and recovers", () => {
		const blocked = new Set<string>();
		return withDir("okfit-fv-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				const kit = join(dir, "bundles/shared/kit");
				yield* committing(engine, [added(folderAt(dir))]);
				yield* validating(engine, [kit], "full");
				const kept = Option.getOrThrow(yield* engine.result(kit));

				blocked.add(join(kit, "index.md"));
				const failed = yield* validating(engine, [kit], "full");
				assert.strictEqual(failed.bundles.get(kit)?._tag, "Failed");
				// The last result stands, in the engine and in the set's run.
				assert.strictEqual(Option.getOrThrow(yield* engine.result(kit)), kept);
				assert.isTrue(
					Option.isSome(
						(yield* setRunOf(engine, dir)).runs.find((entry) => entry.entry.name === "kit")?.result ?? Option.none(),
					),
				);

				blocked.clear();
				const recovered = yield* validating(engine, [kit], "full");
				assert.strictEqual(recovered.bundles.get(kit)?._tag, "Validated");
				assert.notStrictEqual(Option.getOrThrow(yield* engine.result(kit)), kept);
			}),
		).pipe(Effect.provide(unopenable(blocked)));
	});
});
