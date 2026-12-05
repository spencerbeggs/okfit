/**
 * Shared path-containment helper for `session/documents.ts`, `session/registry.ts` and `features/diagnostics.ts`.
 * Not part of the public surface.
 *
 * @internal
 */
import { isAbsolute, join, relative, sep } from "node:path";

/**
 * The path functions containment needs: `node:path`'s posix or win32 object, or Effect's `Path` service.
 *
 * @internal
 */
export interface PathRules {
	readonly relative: (from: string, to: string) => string;
	readonly isAbsolute: (p: string) => boolean;
	readonly sep: string;
}

/**
 * Whether `path` is `root` itself or under it, by `rules.relative` (case-insensitive on win32): the same rule as the
 * engine's `withinRoot`.
 *
 * @internal
 */
export const isUnderWith = (rules: PathRules, root: string, path: string): boolean => {
	const rel = rules.relative(root, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${rules.sep}`) && !rules.isAbsolute(rel));
};

const HOST: PathRules = { relative, isAbsolute, sep };

/**
 * {@link isUnderWith} with the host's rules (`node:path`), the one every `src/` caller uses.
 *
 * @internal
 */
export const isUnder = (root: string, path: string): boolean => isUnderWith(HOST, root, path);

/**
 * `path` spelled under `root` when it is under `realRoot` instead (an editor sends the real path of a file reached
 * through a link); any other path is returned as it is.
 *
 * @internal
 */
export const respellUnder = (root: string, realRoot: string | undefined, path: string): string =>
	isUnder(root, path) || realRoot === undefined || !isUnder(realRoot, path)
		? path
		: join(root, relative(realRoot, path));
