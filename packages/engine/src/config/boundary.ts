import type { PlatformError } from "effect";
import { Effect, FileSystem, Option, Path } from "effect";
import { withinRoot } from "../validate/repository.js";

/**
 * A declared checkout whose directory resolved under the boundary rule: its name and the real path of its directory.
 *
 * @internal
 */
export interface KnownCheckout {
	readonly name: string;
	readonly real: string;
}

/**
 * A directory whose real path is already established under the boundary rule (the project root, a checkout, a bundle
 * root): a walk of a path lexically inside `path` starts at `real` instead of walking `path` again.
 *
 * @internal
 */
export interface BoundaryAnchor {
	readonly path: string;
	readonly real: string;
}

/**
 * Where a path lands under the boundary rule.
 *
 * - `resolved`: it exists; `real` is its real path and `within` the declared checkouts whose real directory contains
 *   it, outermost first.
 * - `absent`: a segment is missing (or a file is used as a directory, or a consumer link chain loops or dangles);
 *   `real` is the real path of the part that exists with the rest appended lexically, and `within` as above.
 * - `leaves`: containment in the declared checkout `checkout` cannot be shown, so nothing under `link` was touched.
 *   `reason` `link`: `link` is a link stored inside the checkout that leads out of it or cannot be resolved;
 *   `unreadable`: `link` is a path inside the checkout the walk could not `lstat` (a permission failure, say).
 *
 * @internal
 */
export type Boundary =
	| { readonly _tag: "resolved"; readonly real: string; readonly within: ReadonlyArray<string> }
	| { readonly _tag: "absent"; readonly real: string; readonly within: ReadonlyArray<string> }
	| {
			readonly _tag: "leaves";
			readonly checkout: string;
			readonly link: string;
			readonly reason: "link" | "unreadable";
	  };

/** The most links a consumer chain may expand before the path counts as absent (Linux's `MAXSYMLINKS`). */
const MAX_LINKS = 40;

/**
 * A failure that means "there is nothing there" rather than "the disk could not be read".
 *
 * @internal
 */
export const isAbsence = (error: PlatformError.PlatformError): boolean =>
	error.reason._tag === "NotFound" || error.reason._tag === "BadResource";

/**
 * Resolves `target` (absolute) under the one checkout rule: a symbolic link that physically lives inside a declared
 * checkout may not lead outside that checkout; a link stored anywhere else belongs to the consumer and is followed.
 *
 * @remarks
 * The walk starts at the deepest anchor that lexically contains `target` (at its real path), else at the filesystem
 * root, and takes one segment at a time from a directory whose real path is known, so "where a link lives" is the real
 * path of the directory holding it, whatever spelling, table or alias led there.
 *
 * Each segment is `lstat`ed, and nothing is ever `stat`ed, listed or read:
 *
 * - missing (or under a file): the rest is appended lexically and the answer is `absent`; nothing further is touched;
 * - a directory or a file: the walk continues;
 * - a link held by one or more `checkouts` (their real directory contains the real directory holding the link): its
 *   `realPath` is the one consultation, and the result must lie inside the INNERMOST such checkout (so inside every
 *   enclosing one). Anything else, or a failure to resolve it (dangling, a loop, a permission failure), is `leaves`.
 *   A link to another declared checkout's directory therefore leaves too;
 * - a link held by no checkout is the consumer's: its text is read (`readLink`, the link itself) and walked segment by
 *   segment like the rest, so a consumer chain that passes through a checkout's link holds that link to its checkout
 *   (a `realPath` of the consumer link would resolve the checkout's link unseen). More than {@link MAX_LINKS} consumer
 *   expansions, or a link whose text cannot be read, is `absent`.
 *
 * A `..` in a link's text steps to the parent of the real directory the walk has reached, as the operating system
 * does; a `..` in `target` itself (a path written in config) was already folded lexically by whoever built `target`.
 * Two declared checkouts with one real directory both hold every link in it. A directory swapped for a link while a
 * command runs is the exposure a single bundle has always had: the answer describes the disk when it was walked.
 * A failure to `lstat` other than absence is `leaves` (`unreadable`) when the directory being read lies inside a
 * declared checkout, so a checkout cannot fail a whole command by making its own content unreadable; in the
 * consumer's territory it propagates.
 *
 * @internal
 */
export const resolveBoundary = (input: {
	readonly target: string;
	readonly anchors: ReadonlyArray<BoundaryAnchor>;
	readonly checkouts: ReadonlyArray<KnownCheckout>;
}): Effect.Effect<Boundary, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const { target, checkouts } = input;
		/** The checkouts whose real directory contains `real`, outermost first. */
		const holding = (real: string) =>
			checkouts
				.filter((checkout) => withinRoot(checkout.real, real, path))
				.sort((a, b) => a.real.length - b.real.length);
		const landed = (_tag: "resolved" | "absent", real: string): Boundary => ({
			_tag,
			real,
			within: holding(real).map((checkout) => checkout.name),
		});
		const anchor = input.anchors
			.filter((candidate) => withinRoot(candidate.path, target, path))
			.reduce<BoundaryAnchor | undefined>(
				(deepest, candidate) =>
					deepest === undefined || candidate.path.length > deepest.path.length ? candidate : deepest,
				undefined,
			);
		const fsRoot = path.parse(target).root;
		let current = anchor?.real ?? fsRoot;
		const pending = path
			.relative(anchor?.path ?? fsRoot, target)
			.split(path.sep)
			.filter((segment) => segment !== "");
		let expansions = 0;
		while (pending.length > 0) {
			const segment = pending.shift() as string;
			if (segment === ".") continue;
			if (segment === "..") {
				current = path.dirname(current);
				continue;
			}
			const next = path.join(current, segment);
			const innermost = holding(current).at(-1);
			const read = yield* Effect.result(fs.lstat(next));
			if (read._tag === "Failure" && !isAbsence(read.failure)) {
				if (innermost === undefined) return yield* Effect.fail(read.failure);
				return { _tag: "leaves", checkout: innermost.name, link: next, reason: "unreadable" } as const;
			}
			if (read._tag === "Failure") return landed("absent", path.join(next, ...pending));
			const info = read.success;
			if (info.type === "SymbolicLink") {
				if (innermost !== undefined) {
					const real = yield* Effect.option(fs.realPath(next));
					if (Option.isNone(real) || !withinRoot(innermost.real, real.value, path)) {
						return { _tag: "leaves", checkout: innermost.name, link: next, reason: "link" } as const;
					}
					current = real.value;
					continue;
				}
				const text = yield* Effect.option(fs.readLink(next));
				expansions += 1;
				if (Option.isNone(text) || expansions > MAX_LINKS) return landed("absent", path.join(next, ...pending));
				if (path.isAbsolute(text.value)) current = path.parse(text.value).root;
				pending.unshift(...text.value.split(/[\\/]+/).filter((part) => part !== ""));
				continue;
			}
			if (info.type !== "Directory" && pending.length > 0) {
				return landed("absent", path.join(next, ...pending));
			}
			current = next;
		}
		return landed("resolved", current);
	});

/**
 * The one text for a path the boundary rule refused, shared by the set's `bundle-config-invalid` finding and every
 * refusal that quotes it: `subject` is the bundle's name (for `directory` and `okfit.toml`) or the path (for `path`).
 *
 * @public
 */
export const escapeText = (input: {
	readonly subject: string;
	readonly what: "directory" | "okfit.toml" | "path";
	readonly checkout: string;
	readonly link: string;
	readonly reason: "link" | "unreadable";
	/** What the refusal means for the caller: a reader did not load it (default); a writer wrote nothing. */
	readonly outcome?: "not-loaded" | "not-written";
}): string => {
	const { subject, what, checkout, link, reason } = input;
	const outcome = input.outcome === "not-written" ? "nothing was written" : "it was not loaded";
	if (what === "path") {
		return reason === "link"
			? `${subject} goes through a link stored in checkout "${checkout}" that leaves the checkout (${link}), or one that cannot be resolved, so ${outcome}`
			: `${subject} goes through a path inside checkout "${checkout}" that cannot be read (${link}), so containment cannot be proved and ${outcome}`;
	}
	const head = `bundle "${subject}" of checkout "${checkout}"`;
	if (reason === "unreadable") {
		return what === "directory"
			? `${head}: its directory goes through a path inside the checkout that cannot be read (${link}), so containment cannot be proved and ${outcome}`
			: `${head}: its okfit.toml cannot be read (${link}), so ${outcome}`;
	}
	return what === "directory"
		? `${head}: its directory goes through a link that leaves the checkout (${link}), or one that cannot be resolved, so ${outcome}`
		: `${head}: its okfit.toml is a link that leaves the checkout or the bundle's directory (${link}), so ${outcome}`;
};
