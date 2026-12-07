import { NodeCrypto } from "@effect/platform-node";
import type { Git } from "@effected/git";
import { MemoryFileSystem } from "@effected/memfs";
import type { AppDirs, Xdg } from "@effected/xdg";
import { GitHistory } from "@okfit/profiles";
import type { FileSystem, Path } from "effect";
import { Deferred, Effect, Layer, Option, PlatformError } from "effect";
import type { Digest } from "effect/crypto";
import { makeForFolders } from "../../src/engine/Engine.js";
import type { EngineChange, EngineEvent, FolderInput, FolderState } from "../../src/engine/events.js";
import { testEnv } from "./configEnv.js";
import { eventOf } from "./engine.js";
import { recordedFileSystem } from "./references.js";
import { gitAnswering } from "./set.js";

/** The services a folders engine is built over: real Node files, the test XDG paths, and `Git` and `GitHistory` doubles. */
export const foldersPlatform: Layer.Layer<
	FileSystem.FileSystem | Path.Path | Digest.Digest | Git | GitHistory | AppDirs | Xdg
> = Layer.mergeAll(testEnv, NodeCrypto.layerDigest, gitAnswering(undefined), GitHistory.layerTest({}));

/**
 * {@link foldersPlatform} with its `FileSystem` observed by the kit's recorder, mirrored into `calls` as
 * `<method> <path>` for every member that is called.
 */
export const recordingFolders = (calls: Array<string>): typeof foldersPlatform =>
	Layer.provideMerge(recordedFileSystem(calls), foldersPlatform);

/**
 * {@link foldersPlatform} where a read of any path in `blocked` fails with a `PermissionDenied` `PlatformError` (not a
 * `NotFound`): the set is read at each call, so a test arms and disarms a path by adding and deleting it.
 */
export const unreadableFolders = (blocked: ReadonlySet<string>): typeof foldersPlatform => {
	const denied = (method: string, path: string) =>
		PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method, pathOrDescriptor: path });
	return Layer.provideMerge(
		MemoryFileSystem.layerFaulty({
			readFile: (path) => (blocked.has(path) ? Effect.fail(denied("readFile", path)) : undefined),
			readFileString: (path) => (blocked.has(path) ? Effect.fail(denied("readFileString", path)) : undefined),
		}),
		foldersPlatform,
	);
};

/** A latch on one read: while `armed`, the first read of `target` says it arrived, then waits to be released. */
export interface ReadGate {
	armed: boolean;
	target: string;
	readonly arrived: Deferred.Deferred<void>;
	readonly release: Deferred.Deferred<void>;
}

/** A gate on `target`, disarmed. */
export const readGate = (target: string): ReadGate => ({
	armed: false,
	target,
	arrived: Deferred.makeUnsafe<void>(),
	release: Deferred.makeUnsafe<void>(),
});

/** {@link foldersPlatform} where the read of `gate.target` stops at the gate while it is armed, then carries on. */
export const gatedFolders = (gate: ReadGate): typeof foldersPlatform =>
	Layer.provideMerge(
		MemoryFileSystem.layerFaulty((base) => ({
			readFileString: (path, encoding) =>
				gate.armed && path === gate.target
					? Deferred.succeed(gate.arrived, undefined).pipe(
							Effect.andThen(Deferred.await(gate.release)),
							Effect.andThen(base.readFileString(path, encoding)),
						)
					: undefined,
		})),
		foldersPlatform,
	);

/** The folder at `dir`, resolved the way a command resolves the project it runs in: discovery walks up from `cwd`. */
export const folderAt = (cwd: string, overrides: Partial<FolderInput["resolve"]> = {}): FolderInput => ({
	folder: cwd,
	resolve: { pathArg: Option.none(), explicitConfigPath: Option.none(), cwd, ...overrides },
	discoveryCwd: cwd,
});

/** A `FolderAdded` change. */
export const added = (folder: FolderInput): EngineChange => ({ _tag: "FolderAdded", folder });

/** A `ConfigChanged` change. */
export const changed = (path: string): EngineChange => ({ _tag: "ConfigChanged", path });

/** A `ConfigRemoved` change. */
export const removed = (path: string): EngineChange => ({ _tag: "ConfigRemoved", path });

/** The state a folder is in, failing the test when it has none. */
const stateFound = (state: Option.Option<FolderState> | FolderState | undefined): FolderState => {
	const found = state === undefined ? undefined : Option.isOption(state) ? Option.getOrUndefined(state) : state;
	if (found === undefined) throw new Error("the folder has no state");
	return found;
};

/** The state of a folder that must be `Resolved`; any other state fails the test with what it was. */
export const resolvedOf = (state: Option.Option<FolderState> | FolderState | undefined) => {
	const found = stateFound(state);
	if (found._tag !== "Resolved") throw new Error(`expected Resolved, got Failed with ${found.error._tag}`);
	return found;
};

/** The state of a folder that must be `Failed`; any other state fails the test with what it was. */
export const failedOf = (state: Option.Option<FolderState> | FolderState | undefined) => {
	const found = stateFound(state);
	if (found._tag !== "Failed") throw new Error("expected Failed, got Resolved");
	return found;
};

/** An engine over folders that resolve no bundle's references from git. */
export const build = () => makeForFolders({ untracked: false });

/** The engine {@link build} makes. */
export type FoldersEngine = Effect.Success<ReturnType<typeof build>>;

/** One event of folder or config changes: committed, and nothing validated unless `overrides` says so. */
export const send = (
	engine: FoldersEngine,
	changes: ReadonlyArray<EngineChange>,
	overrides: Partial<EngineEvent> = {},
) => engine.dispatch(eventOf(changes, { tier: "edit", validate: "none", ...overrides }));

/** The source of one config file, `undefined` when the engine does not list it. */
export const sourceAt = (engine: FoldersEngine, file: string) =>
	Effect.map(engine.sources(), (all) => all.find((source) => source.kind === "config" && source.path === file));
