import { join } from "node:path";
import { AtomicFile } from "@effected/files";
import { Git, GitRef } from "@effected/git";
import type { Effect as EffectType, Path } from "effect";
import { Data, Effect, FileSystem, Option } from "effect";
import { MountGitError } from "../mounts/plumbing.js";
import { OBJECT_ID, bundleRootsOf, failWith, inCheckout, isGenerated, printable, withTreeAt } from "../submit/edits.js";
import type { InFlightEntry } from "../submit/inflight.js";
import { isTopic } from "../submit/policy.js";
import { LOCAL_BRANCH, sameBytes, snapshotEdits, wouldLose } from "../submit/publish.js";
import type { SettleJob } from "./change.js";
import { assertAllowed, entryPatch, refusal, validateEntry } from "./change.js";

/**
 * What a checkout is rebuilt into: the entries that stay in flight as local commits, the one entry carried back as
 * working changes with conflict markers allowed (Resolve), and the one taken out and saved as a patch (Withdraw).
 *
 * @internal
 */
export interface CheckoutPlan {
	/** Become local commits on the base, in `submittedAt` order. */
	readonly keep: ReadonlyArray<InFlightEntry>;
	/** Applied as working changes, markers allowed. */
	readonly marked: Option.Option<InFlightEntry>;
	/** Saved to `patchPath` (which must be {@link patchPathFor} of the entry) and left out of the new state. */
	readonly withdraw: Option.Option<{ readonly entry: InFlightEntry; readonly patchPath: string }>;
}

/**
 * What the rebuilt checkout holds.
 *
 * @internal
 */
export interface CheckoutResult {
	/** The local commit each carried `keep` entry now has. */
	readonly localCommits: ReadonlyArray<{ readonly topic: string; readonly commit: string }>;
	/** Checkout-relative paths now holding conflict markers, or whose edit was saved because it would not apply. */
	readonly conflicted: ReadonlyArray<string>;
	/** Topics of `keep` entries that did not apply on the base: not committed (the caller sends them to Resolve). */
	readonly notCarried: ReadonlyArray<string>;
	/**
	 * Generated files (`index.md`, `log.md` of a writable bundle) whose working edits were not carried: the switch put
	 * the new tree's version there, which `okfit sync` regenerates. The same meaning as `moveCheckout`'s field.
	 */
	readonly overwrittenGenerated: ReadonlyArray<string>;
	/** Returned to the followed branch, `okf/local` deleted. */
	readonly onFollowed: boolean;
}

/**
 * The checkout's new state could not be built, or the checkout changed while it was: nothing in the checkout was
 * touched. The message is okfit's own, with no absolute checkout path.
 *
 * @internal
 */
export class CheckoutNotBuilt extends Data.TaggedError("CheckoutNotBuilt")<{ readonly message: string }> {}

/** The directory under the git directory where settle saves patches. */
const SETTLE_DIR = "okfit-settle";

/** The temporary branch the side tree is built on; it never outlives the build. */
const SIDE_BRANCH = "okfit-settle/checkout";

/**
 * Where a withdrawn entry's change is saved: `<gitDir>/okfit-settle/<topic>-<pr>.patch`. A topic that is not a topic
 * (a hostile record) never reaches the name: it reads `entry`, so the path stays inside the directory.
 *
 * @internal
 */
export const patchPathFor = (gitDir: string, entry: InFlightEntry): string => {
	const topic = isTopic(entry.topic) ? entry.topic : "entry";
	const pr = Option.filter(entry.pr, (n) => Number.isSafeInteger(n) && n > 0);
	return join(gitDir, SETTLE_DIR, `${topic}${Option.match(pr, { onNone: () => "", onSome: (n) => `-${n}` })}.patch`);
};

/** The message of a local commit settle rebuilds: okfit's own text, from the vetted topic and branch only. */
const localMessage = (entry: InFlightEntry): string =>
	`okfit: in flight on ${entry.branch}\n\nOkfit-Topic: ${entry.topic}\nOkfit-Branch: ${entry.branch}`;

/** The working changes settle carries over the switch, read once. */
interface Snapshot {
	readonly head: string;
	/** Every working change but nested repositories and generated files, sorted. */
	readonly carried: ReadonlyArray<string>;
	/** Each carried path's patch against `head`, in `carried` order. */
	readonly patches: ReadonlyArray<Uint8Array>;
	/** Each carried path's bytes, `undefined` for one that is no file. */
	readonly bytes: ReadonlyArray<Uint8Array | undefined>;
	/** The paths `head` tracks. */
	readonly tracked: ReadonlySet<string>;
	/** Every path `workingChanges` listed, as read. */
	readonly changed: ReadonlyArray<string>;
}

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
};

/**
 * Rebuilds a checkout after one of its pull requests merged (Land), hit a real conflict (Resolve) or was closed
 * (Withdraw): the new state is built to the side and the checkout switches to it in one step.
 *
 * @remarks
 * In order:
 *
 * 1. Refusals, before anything else runs: the checkout's own config must pass the allow-list, every entry of the plan
 *    must pass `validateEntry` with a `localCommit` that is empty or an object id, `job.base` must be an object id, and
 *    the withdraw patch path must be {@link patchPathFor} of its entry (`MountGitError` otherwise).
 * 2. The snapshot, read once: `HEAD`, every working change (rename detection off) but nested repositories and the
 *    generated files of a writable bundle, one work-tree patch per path against `HEAD`, and each path's bytes.
 * 3. The entries' patches, read from the object store with no fetch (`entryPatch`), and the withdraw patch written
 *    under `<gitDir>/okfit-settle/` with `AtomicFile` confined to the git directory (a link, or a file where the
 *    directory goes, refuses).
 * 4. In a temporary worktree at `job.base` (no fetch, `withTreeAt`), each `keep` entry with a local commit is applied
 *    three-way and committed unsigned, in `submittedAt` order; one that does not apply is `notCarried` and the tree is
 *    reset to the last commit. A `keep` entry with no local commit has its edits among the working changes already.
 * 5. Before the switch: the checkout must still hold the snapshot (`HEAD`, the list of changes, the bytes), the move
 *    may destroy nothing the snapshot does not carry (`wouldLose`; generated files are named in
 *    `overwrittenGenerated`), and a move back to the followed branch must not reset a local followed branch holding a
 *    commit the base does not. Then every patch step 7 will apply is written, as one backup, to
 *    `<gitDir>/okfit-settle/unsubmitted-<commit>.patch` (confined the same way): a run that stops after the switch
 *    loses nothing.
 * 6. The switch: a forced checkout of the new commit by object id on `okf/local`, or on the followed branch when no
 *    local commit and no marked entry remain (then `okf/local` is deleted). Hooks, fsmonitor and repository filters
 *    never run (`inCheckout`).
 * 7. The marked entry's patch (none for an entry with no local commit: its edits are working changes already), then
 *    each carried path's patch, applied three-way. A path that conflicts keeps its markers; a patch that will not apply
 *    at all stays in the backup (which then holds only those) and its paths are listed; with every patch applied the
 *    backup is removed. An untracked path the new tree does not track was left in place by the switch and is not
 *    applied again. Last, the index is reset to the new commit, so nothing is staged and nothing unmerged.
 *
 * Every failure before step 6 leaves the checkout's files, index, refs and `HEAD` as they were: `CheckoutNotBuilt`
 * (or `MountGitError` for a refusal); the git directory may keep the withdraw patch and the backup. Step 7 never
 * fails the result for a patch; only a failure to reset the index fails it (`MountGitError`), after the switch, with
 * every edit in the work tree. No network call is made.
 *
 * @internal
 */
export const rebuildCheckout = (
	job: SettleJob,
	plan: CheckoutPlan,
): EffectType.Effect<CheckoutResult, CheckoutNotBuilt | MountGitError, Git | FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const git = yield* Git;
		const fs = yield* FileSystem.FileSystem;
		const { dir } = job;
		const writable = bundleRootsOf(job.checkout, job.set, { writable: true });
		/** A failure before the switch: a refusal stays one, anything else is `CheckoutNotBuilt`. */
		const notBuilt =
			(operation: string, tree = "") =>
			(cause: { readonly message: string }): CheckoutNotBuilt | MountGitError => {
				const error = cause instanceof MountGitError ? cause : failWith(job.checkout, dir, tree, operation)(cause);
				return error.operation === "untrusted-config"
					? error
					: new CheckoutNotBuilt({ message: `${operation}: ${printable(error.message)}` });
			};
		const stop = (message: string) => Effect.fail(new CheckoutNotBuilt({ message }));

		// 1. Refusals.
		yield* assertAllowed(job);
		if (!OBJECT_ID.test(job.base)) return yield* refusal(job, "entry", "the base is not an object id");
		if (!GitRef.isBranchName(job.followed)) {
			return yield* refusal(job, "entry", "the followed branch is not a valid branch name");
		}
		const withdraw = Option.getOrUndefined(plan.withdraw);
		const marked = Option.getOrUndefined(plan.marked);
		const entries = [...plan.keep, ...(marked === undefined ? [] : [marked]), ...(withdraw ? [withdraw.entry] : [])];
		for (const entry of entries) {
			yield* validateEntry(job, entry);
			if (entry.localCommit !== "" && !OBJECT_ID.test(entry.localCommit)) {
				return yield* refusal(job, "entry-commit", "the in-flight entry's commit is not an object id");
			}
		}
		if (withdraw !== undefined && withdraw.patchPath !== patchPathFor(job.gitDir, withdraw.entry)) {
			return yield* refusal(job, "entry", "the withdraw patch is not where settle saves patches");
		}

		// 2. The snapshot, read once.
		const read = Effect.gen(function* () {
			const head = yield* git.revParse(dir, "HEAD");
			const changed = yield* git.workingChanges(dir, { relative: true, renames: false });
			return { head, changed };
		}).pipe(inCheckout, Effect.mapError(notBuilt("snapshot")));
		const first = yield* read;
		if (!OBJECT_ID.test(first.head)) return yield* stop("snapshot: the checkout's HEAD is not a commit");
		const carried = first.changed.filter((rel) => !rel.endsWith("/") && !isGenerated(rel, writable)).sort();
		const snapshot: Snapshot = yield* Effect.gen(function* () {
			const tracked = new Set((yield* git.lsTree(dir, first.head)).map((entry) => entry.path));
			const patches = yield* Effect.forEach(carried, (rel) => git.workTreePatch(dir, first.head, { include: [rel] }));
			return { ...first, carried, patches, tracked, bytes: yield* snapshotEdits(dir, carried) };
		}).pipe(inCheckout, Effect.mapError(notBuilt("snapshot")));

		// 3. The entries' patches, and the withdraw patch saved.
		const patchOf = (entry: InFlightEntry) =>
			entryPatch(job, entry, { fetch: false }).pipe(Effect.mapError(notBuilt("entry-patch")));
		const keep = yield* Effect.forEach(
			[...plan.keep]
				.filter((entry) => entry.localCommit !== "")
				.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt)),
			(entry) => patchOf(entry).pipe(Effect.map((patch) => ({ entry, patch }))),
		);
		const markedPatch = marked === undefined || marked.localCommit === "" ? undefined : yield* patchOf(marked);
		const save = (file: string, bytes: Uint8Array) =>
			AtomicFile.makeParents(file, { confineTo: job.gitDir }).pipe(
				Effect.andThen(AtomicFile.write(file, bytes, { confineTo: job.gitDir })),
			);
		const settleDir = join(job.gitDir, SETTLE_DIR);
		if (withdraw !== undefined) {
			const patch = yield* patchOf(withdraw.entry);
			yield* save(withdraw.patchPath, patch).pipe(
				Effect.mapError(
					() =>
						new CheckoutNotBuilt({
							message: "the withdrawn change could not be saved under the git directory's okfit-settle",
						}),
				),
			);
		}

		// 4. The side tree: the base, then each keep entry as a local commit.
		const pinned = { ...job.checkout, branch: Option.some(job.followed) };
		const built = yield* withTreeAt(pinned, job.base, SIDE_BRANCH, (tree, base) =>
			Effect.gen(function* () {
				let tip = base;
				const localCommits: Array<{ readonly topic: string; readonly commit: string }> = [];
				const notCarried: Array<string> = [];
				for (const { entry, patch } of keep) {
					const applied = yield* git.apply(tree, patch, { threeWay: true }).pipe(
						Effect.as(true),
						Effect.catchTags({
							ApplyConflictError: () => Effect.succeed(false),
							PatchDoesNotApplyError: () => Effect.succeed(false),
						}),
					);
					if (!applied) {
						yield* git.reset(tree, { mode: "hard", ref: tip });
						notCarried.push(entry.topic);
						continue;
					}
					yield* git.commit(tree, localMessage(entry), { sign: false, allowEmpty: true });
					tip = yield* git.revParse(tree, "HEAD");
					if (!OBJECT_ID.test(tip)) return yield* stop("a local commit's id is not an object id");
					localCommits.push({ topic: entry.topic, commit: tip });
				}
				return { tip, localCommits, notCarried };
			}).pipe(inCheckout, Effect.mapError(notBuilt("build", tree))),
		).pipe(Effect.mapError(notBuilt("build")));

		// 5. Before the switch.
		const now = yield* read;
		const unchanged =
			now.head === snapshot.head &&
			now.changed.join("\n") === snapshot.changed.join("\n") &&
			sameBytes(snapshot.bytes, yield* snapshotEdits(dir, snapshot.carried));
		if (!unchanged) return yield* stop("the checkout changed while settle built its new state; run settle again");
		const { lost, regenerated } = yield* wouldLose(
			{ dir, head: snapshot.head, carried: snapshot.carried, writable },
			built.tip,
		).pipe(Effect.mapError(notBuilt("would-lose")));
		if (lost.length > 0) {
			return yield* stop(
				`moving the checkout would overwrite ${lost.map(printable).join(", ")}, which settle cannot carry; move or remove ${lost.length === 1 ? "it" : "them"} and run settle again`,
			);
		}
		const onFollowed = built.localCommits.length === 0 && marked === undefined;
		const followedRef = `refs/heads/${job.followed}`;
		if (onFollowed) {
			const blocked = yield* Effect.gen(function* () {
				if (!(yield* git.refExists(dir, followedRef))) return false;
				const tip = yield* git.revParse(dir, followedRef);
				const base = yield* git.mergeBaseOption(dir, tip, built.tip);
				return Option.getOrUndefined(base) !== tip;
			}).pipe(inCheckout, Effect.mapError(notBuilt("followed-branch")));
			if (blocked) {
				return yield* stop(
					`the local ${printable(job.followed)} branch holds commits the followed branch does not; settle will not reset it`,
				);
			}
		}
		const target = new Set(
			(yield* git.lsTree(dir, built.tip).pipe(inCheckout, Effect.mapError(notBuilt("ls-tree")))).map(
				(entry) => entry.path,
			),
		);
		// What step 7 applies: the marked entry's patch first (the record's paths are its own text, so only the ones git
		// tracks on either side are named), then each carried path's. An untracked path the new tree does not track is
		// left where it is by the switch, and a deleted one the new tree does not hold has nothing to carry.
		const reapply = [
			...(markedPatch === undefined || marked === undefined
				? []
				: [{ patch: markedPatch, paths: marked.paths.filter((rel) => target.has(rel) || snapshot.tracked.has(rel)) }]),
			...snapshot.carried.flatMap((rel, index) => {
				const patch = snapshot.patches[index];
				const leftInPlace = !snapshot.tracked.has(rel) && !target.has(rel);
				const nothing = snapshot.bytes[index] === undefined && !target.has(rel);
				return patch === undefined || leftInPlace || nothing ? [] : [{ patch, paths: [rel] }];
			}),
		];
		// A copy of everything step 7 applies, written before the switch, so a run that stops after it loses nothing. It
		// is removed once every patch applied, and otherwise keeps only the ones that did not.
		const backup =
			reapply.length === 0
				? undefined
				: yield* Effect.gen(function* () {
						for (let n = 1; n <= 99; n++) {
							const file = join(settleDir, `unsubmitted-${built.tip}${n === 1 ? "" : `-${n}`}.patch`);
							if (!(yield* fs.exists(file))) {
								yield* save(file, concat(reapply.map((entry) => entry.patch)));
								return Option.some(file);
							}
						}
						return Option.none<string>();
					}).pipe(
						Effect.mapError(
							() =>
								new CheckoutNotBuilt({
									message: "the unsubmitted edits could not be saved under the git directory's okfit-settle",
								}),
						),
						Effect.flatMap(
							Option.match({
								onNone: () => stop("the git directory's okfit-settle already holds 99 saved patches for this commit"),
								onSome: Effect.succeed,
							}),
						),
					);

		// 6. The switch, by object id.
		yield* git
			.checkout(dir, built.tip, { force: true, branch: onFollowed ? job.followed : LOCAL_BRANCH })
			// The backup stays on a failed switch: a checkout git left half moved still has every edit in it.
			.pipe(inCheckout, Effect.mapError(notBuilt("switch")));
		if (onFollowed) {
			// Best effort: the checkout is on the followed branch either way; a left-over okf/local holds nothing new.
			yield* Effect.gen(function* () {
				if (yield* git.refExists(dir, `refs/heads/${LOCAL_BRANCH}`)) {
					yield* git.branchDelete(dir, LOCAL_BRANCH, { force: true });
				}
			}).pipe(inCheckout, Effect.ignore);
		}

		// 7. The marked entry, then the unsubmitted edits, as working changes. No patch fails the result.
		const conflicted = new Set<string>();
		const unapplied: Array<Uint8Array> = [];
		for (const { patch, paths } of reapply) {
			yield* git.apply(dir, patch, { threeWay: true }).pipe(
				inCheckout,
				Effect.catchTag("ApplyConflictError", (error) =>
					Effect.sync(() => {
						for (const rel of error.paths) conflicted.add(rel);
					}),
				),
				Effect.catch((error) =>
					Effect.sync(() => {
						unapplied.push(patch);
						for (const rel of error._tag === "PatchDoesNotApplyError" && error.paths.length > 0 ? error.paths : paths) {
							conflicted.add(rel);
						}
					}),
				),
			);
		}
		if (backup !== undefined) {
			// The backup already holds every unapplied patch: a failure here leaves more in it, never less.
			yield* (
				unapplied.length === 0
					? fs.remove(backup)
					: AtomicFile.write(backup, concat(unapplied), { confineTo: job.gitDir })
			).pipe(Effect.ignore);
		}
		yield* git.reset(dir, { mode: "mixed", ref: built.tip }).pipe(
			inCheckout,
			Effect.mapError((cause) => {
				const error = failWith(job.checkout, dir, "", "index-reset")(cause);
				return new MountGitError({
					checkout: error.checkout,
					operation: error.operation,
					message: printable(error.message),
				});
			}),
		);

		return {
			localCommits: built.localCommits,
			conflicted: [...conflicted].sort(),
			notCarried: built.notCarried,
			overwrittenGenerated: regenerated,
			onFollowed,
		};
	});
