import type { Layer } from "effect";
import { Effect, FileSystem } from "effect";

/**
 * A `FileSystem` whose every method dies when called, for proving a program reads nothing. Built from the
 * members `FileSystem.makeNoop` defines, so a method added upstream is covered without an edit here.
 */
export const dyingFileSystem: Layer.Layer<FileSystem.FileSystem> = FileSystem.layerNoop(
	Object.fromEntries(
		Object.entries(FileSystem.makeNoop({}))
			.filter(([, member]) => typeof member === "function")
			.map(([name]) => [name, () => Effect.die(`FileSystem.${name} must not be called`)]),
	),
);
