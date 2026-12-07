import type { MemoryFileSystemSeed } from "@effected/memfs";
import { MemoryFileSystem } from "@effected/memfs";
import type { FileSystem, PlatformError } from "effect";
import { Effect, Layer } from "effect";
import type { ConfigRead } from "../../src/config/set.js";
import type { ConfigFilesShape, ConfigRole } from "../../src/engine/configFiles.js";
import { makeConfigFiles, stagedActions } from "../../src/engine/configFiles.js";

/** The component with `read`: what a resolution does for one bundle file when the set it reads it for stands. */
export interface ReadingFiles extends ConfigFilesShape {
	/** Stages `file`, then applies what it found as the resolution's actions would, and answers what was staged. */
	readonly read: (
		role: ConfigRole,
		file: string,
	) => Effect.Effect<ConfigRead, PlatformError.PlatformError, FileSystem.FileSystem>;
}

/** {@link makeConfigFiles} with a `read` that stages one file and applies the fate `Stands`. */
export const makeReadingFiles = (): ReadingFiles => {
	const files = makeConfigFiles();
	return {
		...files,
		read: (role, file) =>
			Effect.gen(function* () {
				const staged = yield* files.stage(role, file);
				for (const action of stagedActions(file, staged, { _tag: "Stands" })) files.apply(action);
				return staged.answer;
			}),
	};
};

/** A read of the watched file that happens once per stage when the text is on record, and three times when it is decoded. */
export const COMPARED = 1;

/** The reads a stage that decodes makes: the text compared, the decode's own read, and the text read once more to settle. */
export const DECODED = 3;

/** What a test does around one read of the watched file: it gets the volume and the read, and answers the read's result. */
export type AroundRead = (
	base: FileSystem.FileSystem,
	read: Effect.Effect<string, PlatformError.PlatformError>,
) => Effect.Effect<string, PlatformError.PlatformError>;

/** A volume whose text reads of one file are counted, and one of them can be changed. */
export interface WatchedVolume {
	readonly layer: Layer.Layer<FileSystem.FileSystem>;
	/** How many text reads of the file the volume has served, counting a read that failed. */
	readonly reads: () => number;
}

/**
 * A volume over `seed` that counts every `readFileString` of `file`, so a test counts decodes without a seam in the
 * component: a stage reads the file once when its text is on record ({@link COMPARED}) and {@link DECODED} times when it
 * decodes. `around`, when given, runs in place of the `nth` read (the first is 1), with the real read to run when it chooses.
 */
export const watchedVolume = (
	seed: MemoryFileSystemSeed,
	file: string,
	around?: { readonly nth: number; readonly run: AroundRead },
): WatchedVolume => {
	let reads = 0;
	const layer = Layer.provideMerge(
		MemoryFileSystem.layerFaulty((base) => ({
			readFileString: (path, encoding) => {
				if (path !== file) return undefined;
				reads += 1;
				return around !== undefined && reads === around.nth
					? around.run(base, base.readFileString(path, encoding))
					: undefined;
			},
		})),
		MemoryFileSystem.layerWith(seed),
	);
	return { layer, reads: () => reads };
};
