import { posix } from "node:path";
import { Effect, Path } from "effect";

/** An Effect `Path` service over one of `node:path`'s rule sets (`posix`, or `win32` to test Windows paths). */
export const pathOver = (rules: typeof posix): Path.Path =>
	Path.make({
		sep: rules.sep,
		basename: rules.basename,
		dirname: rules.dirname,
		extname: rules.extname,
		format: rules.format,
		fromFileUrl: () => Effect.die("unused"),
		isAbsolute: rules.isAbsolute,
		join: rules.join,
		normalize: rules.normalize,
		parse: rules.parse,
		relative: rules.relative,
		resolve: rules.resolve,
		toFileUrl: () => Effect.die("unused"),
		toNamespacedPath: rules.toNamespacedPath,
	});

/** The POSIX `Path`, for a test that builds a set envelope. */
export const posixPath: Path.Path = pathOver(posix);
