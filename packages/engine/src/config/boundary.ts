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
 * - `leaves`: the path goes through `link`, a link stored inside the declared checkout `checkout` that leads out of it
 *   or cannot be resolved; nothing under its target was touched.
 *
 * @internal
 */
export type Boundary =
	| { readonly _tag: "resolved"; readonly real: string; readonly within: ReadonlyArray<string> }
	| { readonly _tag: "absent"; readonly real: string; readonly within: ReadonlyArray<string> }
	| { readonly _tag: "leaves"; readonly checkout: string; readonly link: string };

/** The most links a consumer chain may expand before the path counts as absent (Linux's `MAXSYMLINKS`). */
const MAX_LINKS = 40;

/** A failure that means "there is nothing there" rather than "the disk could not be read". */
const isAbsence = (error: PlatformError.PlatformError): boolean =>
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
 * A `..` segment steps to the parent of the real directory the walk has reached, as the operating system does.
 * Two declared checkouts with one real directory both hold every link in it. A directory swapped for a link while a
 * command runs is the exposure a single bundle has always had: the answer describes the disk when it was walked.
 * A failure to `lstat` other than absence propagates.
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
			const info = yield* fs.lstat(next).pipe(
				Effect.map(Option.some),
				Effect.catchIf(isAbsence, () => Effect.succeed(Option.none<FileSystem.File.Info>())),
			);
			if (Option.isNone(info)) return landed("absent", path.join(next, ...pending));
			if (info.value.type === "SymbolicLink") {
				const innermost = holding(current).at(-1);
				if (innermost !== undefined) {
					const real = yield* Effect.option(fs.realPath(next));
					if (Option.isNone(real) || !withinRoot(innermost.real, real.value, path)) {
						return { _tag: "leaves", checkout: innermost.name, link: next } as const;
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
			if (info.value.type !== "Directory" && pending.length > 0) {
				return landed("absent", path.join(next, ...pending));
			}
			current = next;
		}
		return landed("resolved", current);
	});
