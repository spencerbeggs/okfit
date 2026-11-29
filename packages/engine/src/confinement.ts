import { AtomicFile } from "@effected/files";
import { confineReal } from "@effected/walker";
import type { LoadedBundle } from "@okfit/core";
import { Effect, FileSystem, Path } from "effect";

/**
 * OKF 0.3 section 3.2: a consumer does not follow a symbolic link out of the bundle. Whether the file `relative`
 * under `root` leaves `root` through a symbolic link, with no bundle loaded: `confineReal` answers on the whole
 * path, so a link at the file itself or at any directory above it that resolves outside `root`, or that dangles,
 * is an escape (the rule `Bundle.load` applies). A missing file is resolved from its real existing ancestor, so
 * it is not an escape inside `root` and is one under a directory that links out. A regular file under real
 * directories, and a link that stays inside `root`, are not escapes. The one implementation behind
 * {@link escapesBundle} and `okfit context`. It is a check, not a read: a read that must not follow a link out uses
 * core's `readConfinedBytes`.
 *
 * @public
 */
export const escapesRoot = Effect.fn("okfit/confinement/escapesRoot")(function* (root: string, relative: string) {
	const path = yield* Path.Path;
	return yield* confineReal(root, path.join(root, relative)).pipe(
		Effect.match({ onFailure: () => true, onSuccess: () => false }),
	);
});

/**
 * Whether a reserved `index.md` or `log.md` of a loaded bundle escapes it (OKF 0.3 section 3.2). `Bundle.load`
 * records `symlink-escape` on a link that resolves outside the root and on a dangling one, and drops it, so a load
 * diagnostic answers first. {@link escapesRoot} decides every other case, a link that appeared after the load
 * included, at the file or at a directory above it. A reserved file that escapes is never read and never written, in any mode.
 *
 * @public
 */
export const escapesBundle = Effect.fn("okfit/confinement/escapesBundle")(function* (
	bundle: LoadedBundle,
	relative: string,
) {
	if (bundle.diagnostics.some((entry) => entry.code === "symlink-escape" && entry.file === relative)) return true;
	return yield* escapesRoot(bundle.root, relative);
});

/**
 * Whether `target` is, or lies under, a dangling link that points inside `root`: `AtomicFile.checkReadable` with
 * `links: "resolve"` answers `Absent` for it, as for a missing file, while the write refuses it at the link, and a refusing entry that does not resolve
 * has no `target`. A link that dangles is not a place a read or a write can reach, so sync skips it as a link out.
 *
 * @internal
 */
export const dangles = (root: string, target: string) =>
	Effect.map(
		AtomicFile.checkConfined(target, { confineTo: root }),
		(confinement) => confinement._tag === "Refused" && confinement.target === undefined,
	);

/**
 * What stands at `file` under `root` when a write to it is checked with the kit's own rule: the answer of
 * {@link classifyLink}.
 *
 * - `Confined`: no link at the file or at any directory below the root, so the write is not refused (the file may have
 *   changed since a refusal, or vanished).
 * - `Inside`: a link refuses the write, and the file's full real location stays under the root; `inside` is that
 *   location, root-relative with `/` separators, so a refusal can name where the link really leads.
 * - `Outside`: a link refuses the write and the file's full real location leaves the root, or cannot be resolved (a
 *   dangling link, a loop, a permission error): containment that cannot be proved is a link out.
 *
 * @public
 */
export type LinkClassification =
	| { readonly _tag: "Confined" }
	| { readonly _tag: "Inside"; readonly inside: string }
	| { readonly _tag: "Outside" };

/**
 * Classify what stands at `file` (bundle-relative) under `root`, to word a refusal: `AtomicFile.checkConfined` decides
 * WHETHER a write is refused (a link at the file or at any directory below the root), and this only says what kind of
 * refusal it is. The kind comes from the file's FULL real path (`AtomicFile.checkReadable` with `links: "resolve"`: `resolved`, else `wouldResolve`), never
 * from where the first refusing entry leads: a link to a directory inside the bundle that itself holds a link out
 * refuses at the first link, whose target is inside, while the file really leaves the bundle.
 *
 * @remarks
 * A filesystem failure of the check itself (an absent root) is on the error channel, as for `checkConfined`.
 *
 * @public
 */
export const classifyLink = Effect.fn("okfit/confinement/classifyLink")(function* (root: string, file: string) {
	const path = yield* Path.Path;
	const absolute = path.join(root, file);
	const confinement = yield* AtomicFile.checkConfined(absolute, { confineTo: root });
	if (confinement._tag === "Confined") {
		const confined: LinkClassification = { _tag: "Confined" };
		return confined;
	}
	// The kit's read rule with links resolved answers where the file really is (`resolved`), or where it would land when
	// it does not resolve (`wouldResolve`); both are compared against the root's real path.
	const read = yield* AtomicFile.checkReadable(absolute, { confineTo: root, links: "resolve" });
	// The kit reads a dangling link that stays inside the root as an absent file; the write refused it at the link
	// (`target` is absent when the refusing entry does not resolve), and a link that dangles is a link out here.
	if (read._tag === "Absent" && confinement.target === undefined) {
		const dangling: LinkClassification = { _tag: "Outside" };
		return dangling;
	}
	const realRoot =
		read._tag === "Confined" ? yield* Effect.flatMap(FileSystem.FileSystem, (fs) => fs.realPath(root)) : read.root;
	const location =
		read._tag === "Refused"
			? (read.resolved ?? read.wouldResolve)
			: read._tag === "Absent"
				? read.wouldResolve
				: read.path;
	const relative = location === undefined ? undefined : path.relative(realRoot, location);
	const classified: LinkClassification =
		relative === undefined || relative === "" || relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)
			? { _tag: "Outside" }
			: { _tag: "Inside", inside: relative.split(path.sep).join("/") };
	return classified;
});
