import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { ReadOnlyRoot } from "./roots.js";

/** The real path of `path`, or `undefined` when it does not exist. */
export type RealPath = (path: string) => string | undefined;

export const nodeRealPath: RealPath = (path) => {
	try {
		return realpathSync.native(path);
	} catch {
		return undefined;
	}
};

const within = (candidate: string, base: string): boolean => {
	if (candidate === base) return true;
	const prefix = base.endsWith(sep) ? base : base + sep;
	return candidate.startsWith(prefix);
};

/** The real path of the deepest existing ancestor of `absolute`, with the unresolved remainder appended. */
const realWithRemainder = (absolute: string, real: RealPath): string => {
	let current = absolute;
	let remainder = "";
	for (;;) {
		const resolved = real(current);
		if (resolved !== undefined) return remainder === "" ? resolved : join(resolved, remainder);
		const parent = dirname(current);
		if (parent === current) return absolute;
		remainder = remainder === "" ? current.slice(parent.length + 1) : join(current.slice(parent.length + 1), remainder);
		current = parent;
	}
};

/**
 * The root a target falls under, or `undefined`. A target matches when its absolute path as written, or its real
 * path (the real path of its deepest existing ancestor plus the remainder), is the root's path or real path, or
 * lies beneath one of them. A root that does not exist matches nothing.
 */
export const rootOf = (
	target: string,
	cwd: string,
	roots: ReadonlyArray<ReadOnlyRoot>,
	real: RealPath,
): ReadOnlyRoot | undefined => {
	const written = resolve(isAbsolute(target) ? target : join(cwd, target));
	const candidates = [written, realWithRemainder(written, real)];
	for (const root of roots) {
		const realRoot = real(root.path);
		if (realRoot === undefined) continue;
		const bases = [resolve(root.path), realRoot];
		if (candidates.some((candidate) => bases.some((base) => within(candidate, base)))) return root;
	}
	return undefined;
};
