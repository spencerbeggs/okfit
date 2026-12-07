import { NodeCrypto } from "@effect/platform-node";
import type { Git } from "@effected/git";
import { MemoryFileSystem } from "@effected/memfs";
import type { AppDirs, Xdg } from "@effected/xdg";
import { GitHistory } from "@okfit/profiles";
import type { FileSystem, Path } from "effect";
import { Layer, Option } from "effect";
import type { Digest } from "effect/crypto";
import type { EngineChange, FolderInput, FolderState } from "../../src/engine/events.js";
import { testEnv } from "./configEnv.js";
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
	Layer.provideMerge(
		MemoryFileSystem.layerSpied(
			MemoryFileSystem.recorder({
				onCall: (method, paths) => {
					for (const path of paths) calls.push(`${method} ${path}`);
				},
			}).spies,
		),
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

/** The state of a folder that must be `Resolved`; any other state fails the test with what it was. */
export const resolvedOf = (state: Option.Option<FolderState> | FolderState | undefined) => {
	const found = state === undefined ? undefined : Option.isOption(state) ? Option.getOrUndefined(state) : state;
	if (found === undefined) throw new Error("the folder has no state");
	if (found._tag !== "Resolved") throw new Error(`expected Resolved, got Failed with ${found.error._tag}`);
	return found;
};

/** The state of a folder that must be `Failed`; any other state fails the test with what it was. */
export const failedOf = (state: Option.Option<FolderState> | FolderState | undefined) => {
	const found = state === undefined ? undefined : Option.isOption(state) ? Option.getOrUndefined(state) : state;
	if (found === undefined) throw new Error("the folder has no state");
	if (found._tag !== "Failed") throw new Error("expected Failed, got Resolved");
	return found;
};
