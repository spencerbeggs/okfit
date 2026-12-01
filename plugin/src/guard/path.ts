import { readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

/** The target of the symbolic link at `path`, or `undefined` when `path` is not a link or does not exist. */
export type ReadLink = (path: string) => string | undefined;

export const nodeReadLink: ReadLink = (path) => {
	try {
		return readlinkSync(path);
	} catch {
		return undefined;
	}
};

/** How many dangling links one target may pass through before it is given up on (a loop never resolves). */
const MAX_LINK_HOPS = 16;

/**
 * The real path of the deepest existing ancestor of `absolute`, with the unresolved remainder appended. A
 * component that does not exist but is a dangling symbolic link is replaced by its target, so a write through it
 * is judged where it would land. Gives up and returns `absolute` after `hops` links.
 */
const realWithRemainder = (absolute: string, real: RealPath, readLink: ReadLink, hops: number): string => {
	let current = absolute;
	let remainder = "";
	for (;;) {
		const resolved = real(current);
		if (resolved !== undefined) return remainder === "" ? resolved : join(resolved, remainder);
		const link = readLink(current);
		if (link !== undefined) {
			if (hops <= 0) return absolute;
			const landed = realWithRemainder(resolve(dirname(current), link), real, readLink, hops - 1);
			return remainder === "" ? landed : join(landed, remainder);
		}
		const parent = dirname(current);
		if (parent === current) return absolute;
		const piece = relative(parent, current);
		remainder = remainder === "" ? piece : join(piece, remainder);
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
	readLink: ReadLink = nodeReadLink,
): ReadOnlyRoot | undefined => {
	const written = resolve(isAbsolute(target) ? target : join(cwd, target));
	const candidates = [written, realWithRemainder(written, real, readLink, MAX_LINK_HOPS)];
	for (const root of roots) {
		const realRoot = real(root.path);
		if (realRoot === undefined) continue;
		const bases = [resolve(root.path), realRoot];
		if (candidates.some((candidate) => bases.some((base) => within(candidate, base)))) return root;
	}
	return undefined;
};
