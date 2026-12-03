import { Git, GitRef } from "@effected/git";
import type { Effect, Option } from "effect";
import { Effect as E, FileSystem, Path } from "effect";
import type { BundleSet, CheckoutEntry } from "../config/set.js";
import { MountGitError, escapePattern, refusedConfigKeys } from "../mounts/plumbing.js";
import { bundleRootsOf, failWith, inCheckout, untrustedConfigError } from "../submit/edits.js";
import type { InFlightEntry } from "../submit/inflight.js";
import type { SubmitPolicy } from "../submit/policy.js";
import type { Signing } from "../submit/signing.js";

/**
 * What settle needs to work on one checkout: where it is and which repository it follows, the commit its followed
 * branch stood at when settle read it, and how a commit there is made and signed.
 *
 * @internal
 */
export interface SettleJob {
	readonly checkout: CheckoutEntry;
	/** The checkout's directory, as the set placed it (`CheckoutEntry.real`). */
	readonly dir: string;
	/** The checkout's git directory. */
	readonly gitDir: string;
	/** The checkout's `origin` URL as written: every fetch and push names it. */
	readonly url: string;
	readonly followed: string;
	/** The fetched `origin/<followed>` commit settle read. */
	readonly base: string;
	readonly set: Pick<BundleSet, "bundles">;
	readonly policy: SubmitPolicy;
	readonly signing: Signing;
	/** The consumer repository a commit trailer names: only a public one. */
	readonly consumer: Option.Option<string>;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** `index.md` and `log.md` at any depth inside a writable bundle root: the generated files, never carried. */
const generatedExcludes = (roots: ReadonlyArray<string>): ReadonlyArray<string> =>
	roots.flatMap((root) =>
		["index.md", "log.md"].map((name) => (root === "" ? `**/${name}` : `${escapePattern(root)}/**/${name}`)),
	);

/**
 * The commit an entry's change is read from: its local commit, or (for an entry whose local commit is gone) the commit
 * okfit pushed, after fetching its branch from the checkout's origin. A name from the record goes into a ref: it must
 * be a full object id (never an option) and, for the branch, a plain branch name.
 */
const sourceCommit = (
	job: SettleJob,
	entry: InFlightEntry,
	fail: (operation: string) => (cause: { readonly message: string }) => MountGitError,
) =>
	E.gen(function* () {
		const git = yield* Git;
		const refuse = (operation: string, message: string) =>
			new MountGitError({ checkout: job.checkout.path, operation, message });
		const recorded =
			entry.localCommit !== "" ? entry.localCommit : entry.pushedCommit._tag === "Some" ? entry.pushedCommit.value : "";
		if (recorded === "") return yield* refuse("entry-commit", "the in-flight entry has no recorded commit");
		if (!OBJECT_ID.test(recorded))
			return yield* refuse("entry-commit", "the in-flight entry's commit is not an object id");
		if (entry.localCommit === "") {
			if (!GitRef.isBranchName(entry.branch)) {
				return yield* refuse("entry-commit", "the in-flight entry's branch is not a valid branch name");
			}
			yield* git
				.fetch(job.dir, {
					remote: job.url,
					ref: `+refs/heads/${entry.branch}:refs/remotes/origin/${entry.branch}`,
					recurseSubmodules: false,
				})
				.pipe(
					E.mapError((error) =>
						error._tag === "UnknownRefError"
							? refuse("fetch", `the branch "${entry.branch}" no longer exists on the remote`)
							: fail("fetch")(error),
					),
				);
		}
		return recorded;
	}).pipe(inCheckout);

/**
 * The entry's change as a patch against its own parent, the generated files (`index.md`, `log.md` of a writable bundle)
 * left out.
 *
 * @remarks
 * For an entry with a `localCommit` that commit's diff against its first parent; for one without, the diff of its
 * `pushedCommit` against its parent, after fetching `refs/heads/<branch>` from the checkout's origin. An entry with
 * neither fails `MountGitError` (`entry-commit`, no recorded commit). The commit is read in a temporary detached
 * worktree (the kit has no commit-to-parent patch, only the working tree against a ref), removed when this returns;
 * nothing of the checkout's own files or index is read or written. Every git call runs in the kit's untrusted mode after
 * the checkout's own config passes the mount plumbing's allow-list.
 *
 * @internal
 */
export const entryPatch = (
	job: SettleJob,
	entry: InFlightEntry,
): Effect.Effect<Uint8Array, MountGitError, Git | FileSystem.FileSystem | Path.Path> =>
	E.gen(function* () {
		const git = yield* Git;
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const fail = (operation: string, tree = "") => failWith(job.checkout, job.dir, tree, operation);

		// The first git call: the checkout's own config may hold only what git writes for a checkout.
		const refused = yield* refusedConfigKeys(job.dir).pipe(inCheckout, E.mapError(fail("config-list")));
		if (refused.length > 0) return yield* untrustedConfigError(job.checkout, refused);

		const commit = yield* sourceCommit(job, entry, fail);
		const temp = yield* fs
			.makeTempDirectoryScoped({ prefix: "okfit-settle-" })
			.pipe(E.flatMap(fs.realPath), E.mapError(fail("temp-directory")));
		const tree = path.join(temp, "tree");
		yield* E.addFinalizer(() => git.worktreeRemove(job.dir, tree, { force: true }).pipe(inCheckout, E.ignore));
		yield* git
			.worktreeAdd(job.dir, tree, { ref: commit, detach: true })
			.pipe(inCheckout, E.mapError(fail("worktree-add", tree)));
		const exclude = generatedExcludes(bundleRootsOf(job.checkout, job.set, { writable: true }));
		return yield* git
			.workTreePatch(tree, `${commit}^1`, { exclude })
			.pipe(inCheckout, E.mapError(fail("entry-patch", tree)));
	}).pipe(E.scoped);
