import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeCrypto } from "@effect/platform-node";
import { Git } from "@effected/git";
import { MemoryFileSystem } from "@effected/memfs";
import type { LoadedBundle } from "@okfit/core";
import { OkfVersion } from "@okfit/core";
import { GitHistory } from "@okfit/profiles";
import { Deferred, Effect, Graph, Layer, Option, PlatformError } from "effect";
import type { BundleSet } from "../../src/config/set.js";
import type { makeForFolders } from "../../src/engine/Engine.js";
import type { EngineChange, EngineEvent } from "../../src/engine/events.js";
import type { SnapshotNode } from "../../src/facts/snapshot.js";
import type { RevalidateTier } from "../../src/session/tier.js";
import type { BundleRun, SetRunResult } from "../../src/validate/runSet.js";
import { testEnv } from "./configEnv.js";
import { eventOf } from "./engine.js";
import type { ReadGate, foldersPlatform } from "./folders.js";
import { added, folderAt, resolvedOf } from "./folders.js";
import { TestPlatform } from "./platform.js";
import { recordedFileSystem } from "./references.js";
import { gitAnswering } from "./set.js";

type Engine = Effect.Success<ReturnType<typeof makeForFolders>>;

/** {@link foldersPlatform} over `git`: the project's repository answers `o/n`, the name the fixtures' references use. */
export const platformOver = (git: Layer.Layer<Git> = gitAnswering("o/n")): typeof foldersPlatform =>
	Layer.mergeAll(testEnv, NodeCrypto.layerDigest, git, GitHistory.layerTest({}));

/** {@link platformOver} with its `FileSystem` observed: `calls` holds every `<method> <path>` asked of it. */
export const recordingPlatform = (calls: Array<string>, git?: Layer.Layer<Git>): typeof foldersPlatform =>
	Layer.provideMerge(recordedFileSystem(calls), platformOver(git));

/**
 * {@link platformOver} where `open` of any path in `blocked` fails with a `PermissionDenied` `PlatformError`, so a bundle
 * whose `index.md` is blocked fails to load. The set is read at each call: a test arms and disarms a path by adding and
 * deleting it.
 */
export const unopenable = (blocked: ReadonlySet<string>): typeof foldersPlatform =>
	Layer.provideMerge(
		MemoryFileSystem.layerFaulty({
			open: (path) =>
				blocked.has(path)
					? Effect.fail(
							PlatformError.systemError({
								_tag: "PermissionDenied",
								module: "FileSystem",
								method: "open",
								pathOrDescriptor: path,
							}),
						)
					: undefined,
		}),
		platformOver(),
	);

/**
 * {@link platformOver} where `open` of `gate.target` stops at the gate while it is armed: it says it arrived, waits to be
 * released, then carries on. A bundle load opens its `index.md`, so a gate on one holds that bundle's step.
 */
export const gatedOpen = (gate: ReadGate): typeof foldersPlatform =>
	Layer.provideMerge(
		MemoryFileSystem.layerFaulty((base) => ({
			open: (path, options) =>
				gate.armed && path === gate.target
					? Deferred.succeed(gate.arrived, undefined).pipe(
							Effect.andThen(Deferred.await(gate.release)),
							Effect.andThen(base.open(path, options)),
						)
					: undefined,
		})),
		platformOver(),
	);

/** A home no one has: git looks there for a global config, a global ignore file and the XDG config, and finds none. */
const NO_GIT_HOME = join(tmpdir(), "okfit-no-git-home");

/**
 * Run options for every command the real `Git` layer spawns: no system, global or XDG git config, so what git reports
 * (untracked and ignored files, the tracked-local check) does not depend on the machine's own `core.excludesFile` or
 * `.gitconfig`. The setup git of `utils/git.ts` is isolated the same way.
 */
export const ISOLATED_GIT = Git.layerRunOptions({
	env: {
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		HOME: NO_GIT_HOME,
		XDG_CONFIG_HOME: NO_GIT_HOME,
	},
});

/**
 * The platform of a test that runs real git: the project is a real repository the test made, and git reads none of the
 * user's configuration ({@link ISOLATED_GIT}).
 */
export const realGitPlatform: typeof foldersPlatform = Layer.mergeAll(Git.layer, ISOLATED_GIT, GitHistory.layer).pipe(
	Layer.provideMerge(Layer.mergeAll(testEnv, TestPlatform)),
);

/** An event that changes nothing and validates exactly `roots`. */
export const validating = (
	engine: Engine,
	roots: ReadonlyArray<string>,
	tier: RevalidateTier,
	overrides: Partial<EngineEvent> = {},
) => engine.dispatch(eventOf([], { tier, validate: roots, ...overrides }));

/** One event of changes that validates nothing, on the `edit` tier: what resolving a folder or a config costs. */
export const committing = (
	engine: Engine,
	changes: ReadonlyArray<EngineChange>,
	overrides: Partial<EngineEvent> = {},
) => engine.dispatch(eventOf(changes, { tier: "edit", validate: "none", ...overrides }));

/** Adds the folder at `dir` and validates every bundle of its set on the `full` tier: the roots are returned in order. */
export const addAndValidateAll = (engine: Engine, dir: string, overrides: Partial<EngineEvent> = {}) =>
	Effect.gen(function* () {
		yield* committing(engine, [added(folderAt(dir))]);
		const roots = (yield* engine.bundles()).map((bundle) => bundle.root);
		const outcome = yield* validating(engine, roots, "full", overrides);
		return { roots, outcome };
	});

/** The bundle set a folder resolved to, failing the test when it is not resolved. */
export const setOf = (engine: Engine, dir: string) =>
	Effect.map(engine.folder(dir), (state): BundleSet => resolvedOf(state).set);

/** What of a loaded bundle two runs must agree on: where it is, what it declares, and what the loader saw of it. */
const viewOf = (bundle: LoadedBundle) => ({
	root: bundle.root,
	version: OkfVersion.declared(bundle),
	files: [...bundle.files].sort(),
	directories: [...bundle.directories].sort(),
	concepts: [...bundle.concepts.keys()].sort(),
	indexes: [...bundle.indexes.keys()].sort(),
	logs: [...bundle.logs.keys()].sort(),
	diagnostics: bundle.diagnostics,
});

/** A {@link SetRunResult} with each loaded bundle replaced by {@link viewOf} it, so two runs compare structurally. */
export const withoutBundles = (run: SetRunResult) => ({
	projectRoot: run.projectRoot,
	issues: run.issues,
	runs: run.runs.map((entry: BundleRun) => ({
		entry: entry.entry,
		result: Option.map(entry.result, (result) => ({ ...result, bundle: viewOf(result.bundle) })),
	})),
});

/** The run of the entry named `name`, failing the test when the set has none. */
export const runNamed = (run: SetRunResult, name: string): BundleRun => {
	const found = run.runs.find((entry) => entry.entry.name === name);
	if (found === undefined) throw new Error(`no run for ${name}`);
	return found;
};

/** The codes of the lint findings of a bundle's last result, by bundle name. */
export const lintCodesOf = (run: SetRunResult, name: string): ReadonlyArray<string> => {
	const found = runNamed(run, name);
	return Option.match(found.result, { onNone: () => [], onSome: (result) => result.report.lint.map((d) => d.code) });
};

/** The revision of the named source in the engine's live graph; `undefined` when no such node is live. */
export const revisionOfSource = (engine: Engine, name: string) =>
	Effect.map(engine.snapshot(), (graph) => {
		const nodes: ReadonlyArray<SnapshotNode> = Array.from(Graph.values(Graph.nodes(graph)));
		return nodes.find((node) => node.kind === "source" && node.name === name)?.revision;
	});
