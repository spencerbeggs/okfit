import type { FileSystem, PlatformError } from "effect";
import { Effect } from "effect";
import type { ConfigRead, ConfigReader } from "../../src/config/set.js";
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

/** {@link makeConfigFiles} over `decode`, with a `read` that stages one file and applies the fate `Stands`. */
export const makeReadingFiles = (decode?: ConfigReader): ReadingFiles => {
	const files = decode === undefined ? makeConfigFiles() : makeConfigFiles(decode);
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
