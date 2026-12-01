import { relative, sep } from "node:path";
import { Git } from "@effected/git";
import { Effect, Option } from "effect";
import type { BundleSet, CheckoutEntry } from "../config/set.js";
import { MountGitError } from "../mounts/plumbing.js";

/**
 * What a writable checkout's working tree holds beyond `HEAD`, once the generated files are set aside.
 *
 * @public
 */
export interface CheckoutEdits {
	/** The commit the edits are measured against: the checkout's `HEAD`. */
	readonly head: string;
	/** Changed tracked paths and untracked, non-ignored files, checkout-relative POSIX paths, sorted. */
	readonly paths: ReadonlyArray<string>;
	/**
	 * The checkout-relative POSIX bundle root directories (`alpha`, `teams/beta`) holding at least one of `paths`. A
	 * directory, not a set name: a consumer can rename a checkout's bundle, and a directory is what survives.
	 */
	readonly bundles: ReadonlyArray<string>;
}

/** Every git call here runs in the checkout, which is another repository's content: the kit's untrusted mode. */
const inCheckout = Git.withRunOptions({ untrusted: { reuse: "scope" } });

const GENERATED = new Set(["index.md", "log.md"]);

const posix = (path: string): string => (sep === "/" ? path : path.split(sep).join("/"));

/**
 * Reads a checkout's pending edits: the tracked paths that differ from `HEAD` (staged or not) and the untracked files
 * git does not ignore, in the checkout itself and not the consumer. `index.md` and `log.md` at any depth inside a
 * bundle root of the set are generated and left out. `bundles` names the root directories of the set's bundles in
 * this checkout that hold a remaining path.
 *
 * @public
 */
export const collectEdits = (
	checkout: Pick<CheckoutEntry, "name" | "path" | "real">,
	set: Pick<BundleSet, "bundles">,
): Effect.Effect<CheckoutEdits, MountGitError, Git> => {
	const dir = checkout.real ?? checkout.path;
	const fail = (operation: string) => (cause: { readonly message: string }) =>
		new MountGitError({ checkout: checkout.path, operation, message: cause.message.split(dir).join("<checkout>") });
	const roots = set.bundles.flatMap((bundle) =>
		Option.isSome(bundle.checkout) && bundle.checkout.value === checkout.name
			? [posix(relative(dir, bundle.realRoot ?? bundle.root))]
			: [],
	);
	const within = (root: string, path: string): boolean => root === "" || path.startsWith(`${root}/`);

	return Effect.gen(function* () {
		const git = yield* Git;
		const state = yield* git.workTreeState(dir).pipe(Effect.mapError(fail("edits")));
		if (state.head === undefined) {
			return yield* new MountGitError({
				checkout: checkout.path,
				operation: "edits",
				message: "the checkout has no commit yet, so there is nothing to compare against",
			});
		}
		const changed = yield* git.workingChanges(dir, { relative: true }).pipe(Effect.mapError(fail("edits")));
		const paths = changed
			.filter((path) => {
				const name = path.slice(path.lastIndexOf("/") + 1);
				return !(GENERATED.has(name) && roots.some((root) => within(root, path)));
			})
			.sort();
		const bundles = roots.filter((root) => paths.some((path) => within(root, path))).sort();
		return { head: state.head, paths, bundles };
	}).pipe(inCheckout);
};
