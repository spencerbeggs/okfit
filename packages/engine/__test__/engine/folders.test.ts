import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { SpanCapture } from "@effected/plugin/testing";
import { OkfitConfig } from "@okfit/core";
import { Effect, Exit, Option } from "effect";
import { provideConfig } from "../../src/config/layer.js";
import { mergeWithProfile, resolveProjectConfig } from "../../src/config/resolve.js";
import type { BundleSet } from "../../src/config/set.js";
import { resolveBundleSet } from "../../src/config/set.js";
import { make as makeEngine, makeForFolders } from "../../src/engine/Engine.js";
import type { EngineChange, EngineEvent } from "../../src/engine/events.js";
import { rejectionDiagnostics } from "../../src/engine/render.js";
import { BROKEN, COLLIDING, COLLIDING_TREE, OWN, PROJECT, PROJECT_TREE } from "../fixtures/folders.js";
import { enginePlatform, eventOf, inputsAt, pinned } from "../utils/engine.js";
import {
	added,
	changed,
	failedOf,
	folderAt,
	foldersPlatform,
	recordingFolders,
	removed,
	resolvedOf,
} from "../utils/folders.js";
import { withDir } from "../utils/git.js";
import { touching, writeTree } from "../utils/set.js";

const build = () => makeForFolders({ untracked: false });

type Engine = Effect.Success<ReturnType<typeof build>>;

/** One event of folder or config changes: committed, and nothing validated unless `overrides` says so. */
const send = (engine: Engine, changes: ReadonlyArray<EngineChange>, overrides: Partial<EngineEvent> = {}) =>
	engine.dispatch(eventOf(changes, { tier: "edit", validate: "none", ...overrides }));

const names = (set: BundleSet) => set.bundles.map((entry) => entry.name).sort();

/** The sources of one config file, failing the test when the engine does not list it. */
const sourceAt = (engine: Engine, file: string) =>
	Effect.map(engine.sources(), (all) => all.find((source) => source.kind === "config" && source.path === file));

const gone = (dir: string, rel: string) => Effect.promise(() => rm(join(dir, rel)));

/** The project file broken in a place the TOML parser can point at. */
const TYPO = '[checkouts.shared\nrepo = "x"\n';

describe("the engine's folders", () => {
	it.effect("a folder resolves to the set resolveBundleSet gives", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				const outcome = yield* send(engine, [added(folderAt(dir))]);
				const state = resolvedOf(yield* engine.folder(dir));

				const input = folderAt(dir).resolve;
				const direct = yield* Effect.gen(function* () {
					const resolved = yield* resolveProjectConfig(input).pipe(
						provideConfig({ explicitConfigPath: Option.none(), discoveryCwd: dir }),
					);
					return { resolved, set: yield* resolveBundleSet(resolved) };
				}).pipe(Effect.provide(foldersPlatform));

				assert.deepStrictEqual(state.set, direct.set);
				assert.deepStrictEqual(state.resolved, direct.resolved);
				// Non-vacuity: the tree gives a set with two bundles, and the local override reached the config.
				assert.deepStrictEqual(names(state.set), ["kit", "patterns"]);
				assert.strictEqual(state.resolved.config.lint?.missing_index, "error");
				assert.isTrue(Option.isSome(state.resolved.localConfig));
				assert.strictEqual(outcome.folders.get(dir), Option.getOrThrow(yield* engine.folder(dir)));
				assert.include(outcome.accepted, join(dir, "okfit.toml"));
				assert.isTrue(Option.isNone(yield* engine.folder(join(dir, "elsewhere"))));
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("resolving loads no bundle", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				const { exit, spans } = yield* SpanCapture.run(send(engine, [added(folderAt(dir))]));
				assert.isTrue(Exit.isSuccess(exit));
				// Positive control: the dispatch span is there to be read.
				assert.isTrue(spans.some((span) => span.name === "Engine.dispatch"));
				assert.isFalse(spans.some((span) => span.name === "Engine.bundleStep"));
				const listed = yield* engine.bundles();
				assert.deepStrictEqual(listed.map((bundle) => bundle.root).sort(), [
					join(dir, "bundles/shared/kit"),
					join(dir, "bundles/shared/patterns"),
				]);
				assert.isTrue(listed.every((bundle) => !bundle.loaded && bundle.folders.length === 1));
				assert.isTrue(Option.isNone(yield* engine.result(join(dir, "bundles/shared/kit"))));
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a typo in the project config keeps the last good set", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const before = resolvedOf(yield* engine.folder(dir));
				const file = join(dir, "okfit.toml");

				yield* writeTree(dir, { "okfit.toml": TYPO });
				const outcome = yield* send(engine, [changed(file)]);
				const after = resolvedOf(yield* engine.folder(dir));
				assert.deepStrictEqual(after.set, before.set);
				assert.deepStrictEqual(after.resolved.config, before.resolved.config);
				assert.deepStrictEqual(outcome.rejected, [file]);
				assert.deepStrictEqual(outcome.accepted, []);

				const source = yield* sourceAt(engine, file);
				assert.strictEqual(source?.revision, 1);
				const rejection = Option.getOrThrow(source?.rejection ?? Option.none());
				assert.include(rejection.message, "malformed config");
				assert.isTrue(Option.isSome(rejection.range));
				// A last good value is in force, so the rejection is served as the one diagnostic on the file.
				const served = yield* engine.rejectionDiagnostics(file);
				assert.deepStrictEqual(served, rejectionDiagnostics(Option.some(rejection)));
				assert.strictEqual(served[0]?.code, "config-invalid");
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("with no last good value a broken project config fails the folder with today's error", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { ...PROJECT_TREE, "okfit.toml": TYPO });
				const engine = yield* build();
				const outcome = yield* send(engine, [added(folderAt(dir))]);
				const failed = failedOf(yield* engine.folder(dir));
				assert.strictEqual(failed.error._tag, "ConfigMalformedError");
				assert.strictEqual(outcome.folders.get(dir)?._tag, "Failed");

				const direct = yield* Effect.flip(
					resolveProjectConfig(folderAt(dir).resolve).pipe(
						provideConfig({ explicitConfigPath: Option.none(), discoveryCwd: dir }),
					),
				).pipe(Effect.provide(foldersPlatform));
				assert.strictEqual(failed.error.message, direct.message);

				// The file is rejected at revision 0, and with no last good value no diagnostic is served for it.
				const file = join(dir, "okfit.toml");
				const source = yield* sourceAt(engine, file);
				assert.strictEqual(source?.revision, 0);
				assert.isTrue(Option.isSome(source?.rejection ?? Option.none()));
				assert.deepStrictEqual(yield* engine.rejectionDiagnostics(file), []);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a good project edit takes effect while the local override is rejected", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const project = join(dir, "okfit.toml");
				const local = join(dir, "okfit.local.toml");

				yield* writeTree(dir, { "okfit.local.toml": BROKEN });
				const first = yield* send(engine, [changed(local)]);
				assert.deepStrictEqual(first.rejected, [local]);

				yield* writeTree(dir, { "okfit.toml": PROJECT.replace('"error"', '"off"') });
				yield* send(engine, [changed(project)]);
				const state = resolvedOf(yield* engine.folder(dir));
				assert.strictEqual(state.resolved.config.lint?.broken_links, "off");
				// The local file's last good keys are still in force.
				assert.strictEqual(state.resolved.config.lint?.missing_index, "error");
				assert.strictEqual(Option.getOrThrow(state.resolved.localConfig).lint?.missing_index, "error");

				const rejected = (yield* engine.sources()).filter((source) => Option.isSome(source.rejection));
				assert.deepStrictEqual(
					rejected.map((source) => source.path),
					[local],
				);
				assert.strictEqual((yield* sourceAt(engine, project))?.revision, 2);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a good local edit takes effect while the project config is rejected", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const project = join(dir, "okfit.toml");
				const local = join(dir, "okfit.local.toml");

				yield* writeTree(dir, { "okfit.toml": TYPO });
				assert.deepStrictEqual((yield* send(engine, [changed(project)])).rejected, [project]);

				// The merged decode of the local file reads the broken project file, so it blames the project file: the
				// local file is not rejected, and its last good value stays in force.
				yield* writeTree(dir, { "okfit.local.toml": '[lint]\nmissing_index = "off"\n' });
				const outcome = yield* send(engine, [changed(local)]);
				assert.deepStrictEqual(outcome.rejected, []);
				const state = resolvedOf(yield* engine.folder(dir));
				assert.strictEqual(Option.getOrThrow(state.resolved.localConfig).lint?.missing_index, "error");
				const localSource = yield* sourceAt(engine, local);
				assert.isDefined(localSource);
				assert.strictEqual(localSource?.revision, 1);
				assert.isTrue(Option.isNone(localSource?.rejection ?? Option.none()));
				assert.isTrue(Option.isSome((yield* sourceAt(engine, project))?.rejection ?? Option.none()));

				// Once the project file is good again the local edit is read.
				yield* writeTree(dir, { "okfit.toml": PROJECT });
				yield* send(engine, [changed(project)]);
				const fixed = resolvedOf(yield* engine.folder(dir));
				assert.strictEqual(fixed.resolved.config.lint?.missing_index, "off");
				assert.strictEqual((yield* sourceAt(engine, local))?.revision, 2);
				assert.isTrue((yield* engine.sources()).every((source) => Option.isNone(source.rejection)));
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a config that describes two bundles with one name is rejected whole", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { ...PROJECT_TREE, ...COLLIDING_TREE });
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const before = resolvedOf(yield* engine.folder(dir));
				const file = join(dir, "okfit.toml");

				yield* writeTree(dir, { "okfit.toml": `${PROJECT}\n${COLLIDING}` });
				const outcome = yield* send(engine, [changed(file)]);
				assert.deepStrictEqual(outcome.rejected, [file]);
				const after = resolvedOf(yield* engine.folder(dir));
				assert.deepStrictEqual(after.set, before.set);
				const source = yield* sourceAt(engine, file);
				const rejection = Option.getOrThrow(source?.rejection ?? Option.none());
				assert.include(rejection.message, "dup");
				assert.isTrue(Option.isNone(rejection.range));
				assert.isTrue(Option.isNone(rejection.location));
				assert.strictEqual(source?.revision, 1);
				const served = yield* engine.rejectionDiagnostics(file);
				assert.strictEqual(served.length, 1);
				assert.strictEqual(served[0]?.message, rejection.message);

				// The same text again is not decoded or rejected a second time.
				const again = yield* send(engine, [changed(file)]);
				assert.strictEqual(again.folders.size, 0);
				assert.deepStrictEqual(again.rejected, []);

				// With no last good value the folder fails with the resolver's own error.
				const fresh = yield* build();
				yield* send(fresh, [added(folderAt(dir))]);
				const failed = failedOf(yield* fresh.folder(dir));
				assert.strictEqual(failed.error._tag, "BundleSetConfigError");
				assert.deepStrictEqual(yield* fresh.rejectionDiagnostics(file), []);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a rejected file is tried again when the config around it changes", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				const project = join(dir, "okfit.toml");
				const local = join(dir, "okfit.local.toml");
				yield* writeTree(dir, { ...COLLIDING_TREE, "okfit.toml": '[bundle]\npath = "okf"\nname = "dup"\n' });
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				assert.deepStrictEqual(names(resolvedOf(yield* engine.folder(dir)).set), ["dup"]);

				// A local override that names a second `dup` makes a set that cannot exist, so it is rejected whole.
				yield* writeTree(dir, { "okfit.local.toml": '[bundles.dup]\npath = "other"\n' });
				assert.deepStrictEqual((yield* send(engine, [changed(local)])).rejected, [local]);
				assert.deepStrictEqual(names(resolvedOf(yield* engine.folder(dir)).set), ["dup"]);
				assert.isTrue(Option.isNone(resolvedOf(yield* engine.folder(dir)).resolved.localConfig));

				// Its text has not changed, but the project no longer names a `dup`: the same text is read again, and taken.
				yield* writeTree(dir, { "okfit.toml": '[bundle]\npath = "okf"\nname = "solo"\n' });
				const outcome = yield* send(engine, [changed(project)]);
				assert.deepStrictEqual(names(resolvedOf(yield* engine.folder(dir)).set), ["dup", "solo"]);
				// The bundle the local file adds is read for the first time too.
				assert.sameMembers([...outcome.accepted], [project, local, join(dir, "other/okfit.toml")]);
				const source = yield* sourceAt(engine, local);
				assert.strictEqual(source?.revision, 1);
				assert.isTrue(Option.isNone(source?.rejection ?? Option.none()));
				assert.deepStrictEqual(yield* engine.rejectionDiagnostics(local), []);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a mounted bundle's rejected config keeps validating by its last good value", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				const kit = join(dir, "bundles/shared/kit/okfit.toml");
				yield* writeTree(dir, {
					...PROJECT_TREE,
					"bundles/shared/kit/okfit.toml": '[bundle]\npath = "."\nprofile = "none"\n',
				});
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const entryOf = (state: ReturnType<typeof resolvedOf>) =>
					state.set.bundles.find((entry) => entry.name === "kit");
				assert.strictEqual(entryOf(resolvedOf(yield* engine.folder(dir)))?.state, "present");
				assert.deepStrictEqual(yield* engine.rejectionDiagnostics(kit), []);

				yield* writeTree(dir, { "bundles/shared/kit/okfit.toml": BROKEN });
				const outcome = yield* send(engine, [changed(kit)]);
				assert.deepStrictEqual(outcome.rejected, [kit]);
				const kept = entryOf(resolvedOf(yield* engine.folder(dir)));
				assert.strictEqual(kept?.state, "present");
				assert.strictEqual(kept?.profileName, "none");
				const served = yield* engine.rejectionDiagnostics(kit);
				assert.strictEqual(served.length, 1);
				assert.strictEqual(served[0]?.code, "bundle-config-invalid");
				assert.strictEqual(served[0]?.file, kit);

				// On first sight the same file makes the entry invalid, and no rejection diagnostic is served.
				const first = yield* build();
				yield* send(first, [added(folderAt(dir))]);
				assert.strictEqual(entryOf(resolvedOf(yield* first.folder(dir)))?.state, "invalid");
				assert.deepStrictEqual(yield* first.rejectionDiagnostics(kit), []);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a config event reads no file a folder has not placed", () => {
		const calls: Array<string> = [];
		return withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { ...PROJECT_TREE, "outside/secret.toml": 'secret = "x"\n', "stranger/other.toml": OWN });
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const kit = join(dir, "bundles/shared/kit/okfit.toml");
				const secret = join(dir, "outside/secret.toml");
				const stranger = join(dir, "stranger/other.toml");

				// Positive control: a recorded project file is read by the event, so the recorder sees reads.
				calls.length = 0;
				yield* send(engine, [changed(join(dir, "okfit.toml"))]);
				assert.isAbove(touching(calls, join(dir, "okfit.toml")).length, 0);

				// A path no folder has on record is never read by the event itself: discovery decides whether it matters.
				calls.length = 0;
				yield* send(engine, [changed(stranger), removed(stranger)]);
				assert.deepStrictEqual(touching(calls, stranger), []);

				// A mounted bundle's file that now leads out of its checkout is placed by the resolver, which refuses it: no
				// read follows the link, from the event or from the resolution.
				yield* gone(dir, "bundles/shared/kit/okfit.toml");
				yield* Effect.promise(() => symlink(secret, kit));
				calls.length = 0;
				const outcome = yield* send(engine, [changed(kit)]);
				assert.strictEqual(outcome.folders.size, 1);
				assert.deepStrictEqual(touching(calls, secret, kit), []);
				const entry = resolvedOf(yield* engine.folder(dir)).set.bundles.find((bundle) => bundle.name === "kit");
				assert.strictEqual(entry?.state, "invalid");
			}),
		).pipe(Effect.provide(recordingFolders(calls)));
	});

	it.effect("removing the local override removes the override", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const local = join(dir, "okfit.local.toml");
				yield* writeTree(dir, { "okfit.local.toml": BROKEN });
				yield* send(engine, [changed(local)]);
				assert.isTrue(Option.isSome((yield* sourceAt(engine, local))?.rejection ?? Option.none()));

				yield* gone(dir, "okfit.local.toml");
				yield* send(engine, [removed(local)]);
				const state = resolvedOf(yield* engine.folder(dir));
				assert.isTrue(Option.isNone(state.resolved.localConfig));
				assert.notStrictEqual(state.resolved.config.lint?.missing_index, "error");
				assert.isUndefined(yield* sourceAt(engine, local));
				assert.deepStrictEqual(yield* engine.rejectionDiagnostics(local), []);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("removing a rejected project config falls back to defaults", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const project = join(dir, "okfit.toml");
				yield* writeTree(dir, { "okfit.toml": TYPO });
				yield* send(engine, [changed(project)]);
				assert.strictEqual(resolvedOf(yield* engine.folder(dir)).resolved.config.lint?.broken_links, "error");

				yield* gone(dir, "okfit.toml");
				yield* send(engine, [removed(project)]);
				const state = resolvedOf(yield* engine.folder(dir));
				assert.isTrue(Option.isNone(state.resolved.discovered));
				assert.strictEqual(state.resolved.config.lint?.broken_links, OkfitConfig.DEFAULTS.lint?.broken_links);
				// The checkout the old file declared is gone; what is left is the default bundle, which is not mounted.
				assert.deepStrictEqual(state.set.checkouts, []);
				assert.deepStrictEqual(
					state.set.bundles.map((entry) => [entry.name, entry.state]),
					[["okf", "not-mounted"]],
				);
				assert.isUndefined(yield* sourceAt(engine, project));
				assert.deepStrictEqual(yield* engine.rejectionDiagnostics(project), []);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a new nearer config file is seen", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				yield* writeTree(dir, { "okfit.toml": TYPO });
				yield* send(engine, [changed(join(dir, "okfit.toml"))]);

				const nearer = join(dir, ".okfit.toml");
				yield* writeTree(dir, { ".okfit.toml": '[lint]\nbroken_links = "off"\n' });
				const outcome = yield* send(engine, [changed(nearer)]);
				const state = resolvedOf(yield* engine.folder(dir));
				assert.strictEqual(state.resolved.config.lint?.broken_links, "off");
				assert.strictEqual(Option.getOrThrow(state.resolved.discovered).path, nearer);
				assert.include(outcome.accepted, nearer);
				// The file it replaced is no longer read by any folder, so it is no longer on record.
				assert.isUndefined(yield* sourceAt(engine, join(dir, "okfit.toml")));
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("the same text again resolves nothing", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const before = yield* engine.sources();
				const outcome = yield* send(engine, [changed(join(dir, "okfit.toml")), changed(join(dir, "okfit.local.toml"))]);
				assert.deepStrictEqual(outcome.decoded, []);
				assert.deepStrictEqual(outcome.accepted, []);
				assert.deepStrictEqual(outcome.rejected, []);
				assert.strictEqual(outcome.folders.size, 0);
				assert.deepStrictEqual(outcome.recomputed, []);
				assert.deepStrictEqual(yield* engine.sources(), before);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("sources lists every config file and the documents", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				yield* send(engine, [added(folderAt(dir))]);
				const all = yield* engine.sources();
				const configs = all.filter((source) => source.kind === "config");
				assert.deepStrictEqual(
					configs.map((source) => source.path).sort(),
					[
						join(dir, "okfit.local.toml"),
						join(dir, "okfit.toml"),
						join(dir, "bundles/shared/okfit.toml"),
						join(dir, "bundles/shared/kit/okfit.toml"),
						join(dir, "bundles/shared/patterns/okfit.toml"),
					].sort(),
				);
				assert.isTrue(configs.every((source) => source.revision === 1 && Option.isNone(source.rejection)));
				const documents = all.filter((source) => source.kind === "documents");
				assert.strictEqual(documents.length, 1);
				assert.strictEqual(documents[0]?.path, "");

				// The documents entry follows the documents source.
				const opened = yield* engine.dispatch(
					eventOf([{ _tag: "DocumentOpened", path: join(dir, "x.md"), text: "x" }], { validate: "none" }),
				);
				assert.isAbove(opened.sequence, 0);
				const moved = (yield* engine.sources()).find((source) => source.kind === "documents");
				assert.isAbove(moved?.revision ?? 0, documents[0]?.revision ?? 0);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a config file two folders share is one source", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { ...PROJECT_TREE, "sub/.keep": "" });
				const engine = yield* build();
				const sub = join(dir, "sub");
				yield* send(engine, [added(folderAt(dir)), added(folderAt(sub))]);
				const project = join(dir, "okfit.toml");
				assert.strictEqual((yield* engine.sources()).filter((source) => source.path === project).length, 1);
				assert.isTrue((yield* engine.bundles()).every((bundle) => bundle.folders.length === 2));

				yield* writeTree(dir, { "okfit.toml": TYPO });
				const outcome = yield* send(engine, [changed(project)]);
				assert.deepStrictEqual(outcome.rejected, [project]);
				assert.strictEqual(outcome.folders.size, 2);
				assert.strictEqual((yield* engine.sources()).filter((source) => source.path === project).length, 1);
				resolvedOf(yield* engine.folder(dir));
				resolvedOf(yield* engine.folder(sub));
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("two folders that reach one root share it", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"kb/okfit.toml": OWN,
					"kb/index.md": "# Kb\n",
					"a/okfit.toml": '[bundles.kb]\npath = "../kb"\n',
					"b/okfit.toml": '[bundles.kb]\npath = "../kb"\naccess = "read"\n',
				});
				const engine = yield* build();
				const a = join(dir, "a");
				const b = join(dir, "b");
				yield* send(engine, [added(folderAt(a)), added(folderAt(b))]);
				const listed = yield* engine.bundles();
				assert.strictEqual(listed.length, 1);
				assert.strictEqual(listed[0]?.root, join(dir, "kb"));
				assert.deepStrictEqual(listed[0]?.folders, [a, b]);
				assert.strictEqual(listed[0]?.access, "read");
				assert.isTrue(Option.isSome(listed[0]?.entry ?? Option.none()));
				// One set of inputs, written once.
				assert.strictEqual(yield* engine.configRevision(join(dir, "kb")), 1);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("removing a folder clears what only it reached", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"aa/okfit.toml": OWN,
					"aa/index.md": "# Aa\n",
					"kb/okfit.toml": OWN,
					"kb/index.md": "# Kb\n",
					"a/okfit.toml": '[bundles.aa]\npath = "../aa"\n[bundles.kb]\npath = "../kb"\n',
					"b/okfit.toml": '[bundles.kb]\npath = "../kb"\n',
				});
				const engine = yield* build();
				const a = join(dir, "a");
				const b = join(dir, "b");
				const aa = join(dir, "aa");
				const kb = join(dir, "kb");
				yield* send(engine, [added(folderAt(a)), added(folderAt(b))]);
				const validated = yield* send(engine, [], { validate: [aa, kb] });
				assert.deepStrictEqual([...validated.bundles.keys()].sort(), [aa, kb]);
				assert.isTrue(Option.isSome(yield* engine.result(aa)));

				yield* send(engine, [{ _tag: "FolderRemoved", folder: a }]);
				assert.isTrue(Option.isNone(yield* engine.folder(a)));
				assert.isTrue(Option.isNone(yield* engine.result(aa)));
				assert.strictEqual((yield* engine.bundleDiagnostics(aa)).size, 0);
				const listed = yield* engine.bundles();
				assert.deepStrictEqual(
					listed.map((bundle) => [bundle.root, bundle.folders]),
					[[kb, [b]]],
				);
				// The root b still reaches keeps its inputs and its result.
				assert.isTrue(Option.isSome(yield* engine.result(kb)));
				assert.isTrue(listed[0]?.loaded);
				// What only the removed folder read is no longer on record.
				assert.isUndefined(yield* sourceAt(engine, join(a, "okfit.toml")));
				assert.isDefined(yield* sourceAt(engine, join(b, "okfit.toml")));
				// A root with no inputs is not validated.
				assert.strictEqual((yield* send(engine, [], { validate: [aa] })).bundles.size, 0);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a folder change on an engine built by make dies", () =>
		Effect.gen(function* () {
			const engine = yield* makeEngine({ untracked: false });
			for (const change of [
				added(folderAt("/repo")),
				{ _tag: "FolderRemoved", folder: "/repo" } as const,
				changed("/repo/okfit.toml"),
				removed("/repo/okfit.toml"),
			]) {
				const exit = yield* Effect.exit(engine.dispatch(eventOf([change], { validate: "none" })));
				assert.isTrue(exit._tag === "Failure" && exit.cause.reasons.some((reason) => reason._tag === "Die"));
			}
			// Positive control: the same engine takes a change it does handle.
			const fine = yield* engine.dispatch(eventOf([pinned(inputsAt())], { validate: "none" }));
			assert.strictEqual(fine.folders.size, 0);
			assert.deepStrictEqual(
				(yield* engine.sources()).map((source) => source.kind),
				["documents"],
			);
		}).pipe(Effect.provide(enginePlatform({}))),
	);
});

describe("the engine's folders beside pins and validation", () => {
	it.effect("a root that is pinned and reached by a folder stays owned by its pin", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				const kit = join(dir, "bundles/shared/kit");
				const mine = inputsAt(kit, { projectRoot: dir, config: OkfitConfig.DEFAULTS });
				yield* send(engine, [{ _tag: "BundlePinned", inputs: mine }], { validate: [kit] });
				assert.strictEqual(yield* engine.configRevision(kit), 1);

				yield* send(engine, [added(folderAt(dir))]);
				// Listed once, with the folder that reaches it and whether it has a result; the pin's inputs are untouched.
				const listed = (yield* engine.bundles()).filter((bundle) => bundle.root === kit);
				assert.strictEqual(listed.length, 1);
				assert.deepStrictEqual(listed[0]?.folders, [dir]);
				assert.isTrue(listed[0]?.loaded);
				assert.isTrue(Option.isSome(listed[0]?.entry ?? Option.none()));
				assert.strictEqual(yield* engine.configRevision(kit), 1);

				// The folder's removal does not clear what the pin owns.
				yield* send(engine, [{ _tag: "FolderRemoved", folder: dir }]);
				assert.isTrue(Option.isSome(yield* engine.result(kit)));
				assert.strictEqual(yield* engine.configRevision(kit), 1);
				assert.deepStrictEqual(
					(yield* engine.bundles()).map((bundle) => [bundle.root, bundle.folders]),
					[[kit, []]],
				);
				const [pinnedOnly] = yield* engine.bundles();
				assert.isDefined(pinnedOnly);
				assert.isTrue(Option.isNone(pinnedOnly?.entry ?? Option.none()));

				// When the pin ends while a folder reaches the root, the folder's inputs take over.
				yield* send(engine, [added(folderAt(dir))]);
				yield* send(engine, [{ _tag: "BundleUnpinned", root: kit }]);
				assert.isTrue(Option.isNone(yield* engine.result(kit)));
				const taken = yield* send(engine, [], { validate: [kit] });
				assert.strictEqual(taken.bundles.get(kit)?._tag, "Validated");
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("a config change validates the bundles that have a result, and only when a folder was resolved", () =>
		withDir("okfit-folders-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, PROJECT_TREE);
				const engine = yield* build();
				const kit = join(dir, "bundles/shared/kit");
				yield* send(engine, [added(folderAt(dir))]);
				yield* send(engine, [], { validate: [kit] });
				assert.isTrue(Option.isSome(yield* engine.result(kit)));

				yield* writeTree(dir, { "okfit.toml": PROJECT.replace('"error"', '"warn"') });
				const edited = yield* engine.dispatch(eventOf([changed(join(dir, "okfit.toml"))], { tier: "edit" }));
				// `patterns` has no result, so it is left alone.
				assert.deepStrictEqual([...edited.bundles.keys()], [kit]);
				assert.strictEqual(edited.bundles.get(kit)?._tag, "Validated");

				const same = yield* engine.dispatch(eventOf([changed(join(dir, "okfit.toml"))], { tier: "edit" }));
				assert.strictEqual(same.folders.size, 0);
				assert.strictEqual(same.bundles.size, 0);
			}),
		).pipe(Effect.provide(foldersPlatform)),
	);

	it.effect("the default profile does not change the severity a mounted bundle's rejection is served at", () =>
		Effect.gen(function* () {
			// `rejectionDiagnostics` reads the severity from `OkfitConfig.DEFAULTS`; the set resolver reads it from
			// `mergeWithProfile({ extensions: {} })`. They agree for every config key the default profile could move.
			const resolver = yield* mergeWithProfile({ extensions: {} });
			for (const code of ["bundle-config-invalid", "config-misplaced-key"] as const) {
				assert.strictEqual(
					OkfitConfig.severityFor(resolver.config, code),
					OkfitConfig.severityFor(OkfitConfig.DEFAULTS, code),
				);
			}
			// Positive control: the profile does move a key, so the comparison could have failed.
			assert.notStrictEqual(resolver.config.lint?.status_missing, OkfitConfig.DEFAULTS.lint?.status_missing);
		}),
	);
});
