import type { SigningFailedError } from "@effected/git";
import { Git, GitRemote } from "@effected/git";
import type { GitHubError, GitHubGraphQLError, PullRequestInfo, Repo } from "@effected/github";
import { PullRequest } from "@effected/github";
import type { FileSystem, Path } from "effect";
import { Effect, Option, Result } from "effect";
import type { MountGitError } from "../mounts/plumbing.js";
import {
	OBJECT_ID,
	bundleRootsOf,
	failWith,
	inCheckout,
	isGenerated,
	underRoots,
	withBaseTree,
} from "../submit/edits.js";
import type { InFlightEntry } from "../submit/inflight.js";
import type { SubmitInvalid, SubmitNothing, SubmitOutsideRoots, SubmitSigningTimeout } from "../submit/publish.js";
import { REPLAY_PREFIX, commitTree } from "../submit/publish.js";
import type { TreeVerdict } from "../submit/verifyTree.js";
import type { SettleJob } from "./change.js";
import {
	REFUSAL,
	assertAllowed,
	dropTracking,
	entryPatch,
	fetchTip,
	refusal,
	trackingRef,
	validateEntry,
} from "./change.js";

/**
 * What rebuilding an entry's change on the moved base came to.
 *
 * @internal
 */
export type RebuildResult =
	/** Pushed; `autoMerge` is whether the auto-merge re-request was made and succeeded (false when not asked for). */
	| { readonly _tag: "Pushed"; readonly pushedCommit: string; readonly autoMerge: boolean }
	| { readonly _tag: "Conflict"; readonly paths: ReadonlyArray<string> }
	| { readonly _tag: "Invalid"; readonly verdict: TreeVerdict }
	/** The branch holds a commit okfit did not push; `head` is what it holds, left out unless it is an object id. */
	| { readonly _tag: "Foreign"; readonly head?: string }
	| { readonly _tag: "InQueue" }
	/** Merged or closed (or its branch deleted) since settle read it. */
	| { readonly _tag: "NotOpen" }
	| { readonly _tag: "SigningUnavailable" }
	/** The followed branch already holds the entry's change: the replay changes nothing but generated files. */
	| { readonly _tag: "Nothing" };

/** A `Foreign` answer; the head is carried only when it is an object id (it is read from the remote or GitHub). */
const foreign = (head: string | undefined): Extract<RebuildResult, { readonly _tag: "Foreign" }> => ({
	_tag: "Foreign",
	...(head !== undefined && OBJECT_ID.test(head) ? { head } : {}),
});

/** The pull request is the one this checkout's repository holds for okfit's own branch, into the followed branch. */
const isOurs = (job: SettleJob, entry: InFlightEntry, info: PullRequestInfo): boolean => {
	if (Option.isNone(entry.pr) || info.number !== entry.pr.value) return false;
	if (info.head !== entry.branch || info.base !== job.followed) return false;
	// The kit reports no head repository: the pull request's own address at least names this repository, not a fork's.
	const [host, owner, name, kind] = URL.canParse(info.url)
		? [new URL(info.url).host, ...new URL(info.url).pathname.split("/").filter((part) => part !== "")]
		: [];
	return kind === "pull" && `${host}/${owner}/${name}`.toLowerCase() === job.checkout.repo.toLowerCase();
};

/**
 * Whether `commit` is exactly one commit beyond `base` (the commit the tree was built on, captured by okfit itself): it
 * has a first parent and no second, and nothing but itself is reachable from it that `base` does not already hold.
 * Every git call here runs with the checkout's replace refs, grafts file and commit-graph off (`inCheckout`), so none
 * of them can answer for a commit's parents. A parent that does not exist is the only failure that means "no parent";
 * any other stays a typed error.
 *
 * It is also the check that the checkout holds the real `commit`: the ancestry count runs first, and git's
 * symmetric-difference walk (`rev-list --left-right base...commit`) checks each starting object's bytes against its id,
 * so a forged loose object planted under `commit`'s name fails it (`hash mismatch`, a typed error). `rev-parse` of a
 * parent, `git log` and `cat-file` do not check (probed, git 2.56): every read of `commit`'s message or parents runs
 * after this, and the kit has no raw object read to verify them from the bytes themselves.
 */
const isOneCommitBeyond = (job: SettleJob, tree: string, commit: string, base: string) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const resolves = (ref: string) =>
			git.revParse(tree, ref).pipe(
				Effect.as(true),
				// `rev-parse --verify <commit>^N` of a parent that is not there: git's fixed "Needed a single revision"
				// (the kit captures stderr under LC_ALL=C), exit 128. Anything else is a real failure.
				Effect.catchTag("GitCommandError", (error) =>
					error.kind === "failed" && error.exitCode === 128 && error.stderr.includes("Needed a single revision")
						? Effect.succeed(false)
						: Effect.fail(error),
				),
			);
		// First: the walk that verifies `commit`'s bytes (above), before anything reads its parents.
		if ((yield* git.aheadBehind(tree, base, commit)).behind !== 1) return false;
		return (yield* resolves(`${commit}^1`)) && !(yield* resolves(`${commit}^2`));
	}).pipe(inCheckout, Effect.mapError(failWith(job.checkout, job.dir, tree, "lease-shape")));

/**
 * Whether a commit message is one okfit's submit wrote for `topic`: a whole line `Okfit-Topic: <topic>` in its last
 * paragraph, the trailer block (never the title or the body, and never a substring of a line).
 */
const hasTopicTrailer = (message: string, topic: string): boolean => {
	const paragraphs = message.replace(/\s+$/, "").split(/\r?\n[ \t]*\r?\n/);
	return paragraphs.length >= 2 && (paragraphs.at(-1) ?? "").split(/\r?\n/).includes(`Okfit-Topic: ${topic}`);
};

type LeaseResult =
	| { readonly _tag: "Pushed"; readonly info: PullRequestInfo }
	| Exclude<RebuildResult, { readonly _tag: "Pushed" | "Conflict" | "Invalid" | "SigningUnavailable" | "Nothing" }>;

/**
 * The one force push settle makes, to `refs/heads/<entry.branch>` and nowhere else, under a lease. Private to this
 * module: it trusts that {@link validateEntry} has passed for `entry`, which `rebuildEntry` ensures.
 *
 * @remarks
 * The kit's `forceWithLease` is a boolean: git then measures the push against the remote-tracking ref of the remote it
 * names. A bare URL has no tracking ref (git answers every such lease `stale info`), so the push names the URL as a
 * remote the run defines for itself (`-c remote.<url>.fetch=...`), whose fetch refspec maps the branch to
 * `refs/remotes/origin/<branch>`. In order: fetch the branch into that ref and require it to be `pushedCommit`
 * (else `Foreign`), require it to be one okfit-made commit on the base (one parent, one commit beyond, an
 * `Okfit-Topic` trailer for the entry's topic; else `Foreign`), re-read the pull request, which must be this repository's, headed at the entry's branch and based on
 * the followed one (else a refusal), open (else `NotOpen`), out of the merge queue (else `InQueue`) and headed at
 * `pushedCommit` (else `Foreign`), then push. A push the lease refuses (the branch moved after the fetch) is
 * `Foreign`. Never `force: true`. An explicit `--force-with-lease=<ref>:<sha>` is not expressible through the kit.
 */
const leasePush = (job: SettleJob, entry: InFlightEntry, pushed: string, tree: string, base: string, made: string) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const pulls = yield* PullRequest;
		const { branch } = entry;
		if (Option.isNone(entry.pr)) return yield* refusal(job, REFUSAL.noPullRequest, "the entry records no pull request");
		// A key is `name=value` to git: a URL holding `=` or a line break cannot be a remote's name in `-c`.
		if (/[=\n\r\0]/.test(job.url))
			return yield* refusal(job, REFUSAL.lease, "the checkout's origin URL cannot name a lease");
		if (Option.isSome(Option.flatMap(GitRemote.parse(job.url), GitRemote.localPath))) {
			return yield* refusal(job, REFUSAL.lease, "refusing to push to a local repository");
		}

		const tip = yield* fetchTip(job, tree, branch);
		if (Option.isNone(tip)) return { _tag: "NotOpen" } as const satisfies LeaseResult;
		if (tip.value !== pushed) return foreign(tip.value);

		// The branch is okfit's own only if it is one commit on history the followed branch already holds, and that
		// commit is one okfit's submit made for this topic (the namespace comes from a config file an agent can edit).
		if (!(yield* isOneCommitBeyond(job, tree, pushed, base))) return foreign(pushed);
		// `git log` does not check the commit's bytes against its id: this read is trusted only because the shape check
		// above verified them (`isOneCommitBeyond`). Keep it after that check.
		const replaced = yield* git
			.commitInfo(tree, pushed)
			.pipe(inCheckout, Effect.mapError(failWith(job.checkout, job.dir, tree, "lease-message")));
		if (!hasTopicTrailer(replaced.message, entry.topic)) return foreign(pushed);

		const info = yield* pulls.get(entry.pr.value);
		if (!isOurs(job, entry, info)) {
			return yield* refusal(job, REFUSAL.notOurs, "the pull request is not this repository's for the entry's branch");
		}
		if (info.merged || info.state === "closed") return { _tag: "NotOpen" } as const satisfies LeaseResult;
		const state = yield* pulls.mergeState(entry.pr.value);
		if (Option.isSome(state.mergeQueueEntry)) return { _tag: "InQueue" } as const satisfies LeaseResult;
		if (info.headSha !== pushed) return foreign(info.headSha);

		// `made` is the commit this push sends (the one the rebuild just made, never `HEAD` read again): what the remote
		// branch holds afterwards when the push landed.
		const sent = yield* git
			.push(tree, { remote: job.url, refspec: `HEAD:refs/heads/${branch}`, forceWithLease: true })
			.pipe(
				Git.withRunOptions({ config: { [`remote.${job.url}.fetch`]: `+refs/heads/${branch}:${trackingRef(branch)}` } }),
				inCheckout,
				Effect.as("pushed" as const),
				Effect.catchTag("NonFastForwardError", () => Effect.succeed("refused" as const)),
				Effect.mapError(failWith(job.checkout, job.dir, tree, "push")),
				Effect.result,
			);
		if (Result.isFailure(sent)) {
			// A failed push is not proof the remote refused it (the connection can drop after the ref moved): the branch
			// read again by its full ref decides. Holding the commit just made, it was pushed.
			const head = yield* fetchTip(job, tree, branch).pipe(Effect.orElseSucceed(() => Option.none<string>()));
			if (Option.contains(head, made) && OBJECT_ID.test(made)) {
				return { _tag: "Pushed", info } as const satisfies LeaseResult;
			}
			return yield* Effect.fail(sent.failure);
		}
		if (sent.success === "refused") {
			const head = yield* fetchTip(job, tree, branch).pipe(Effect.orElseSucceed(() => Option.none<string>()));
			return foreign(Option.getOrUndefined(head));
		}
		return { _tag: "Pushed", info } as const satisfies LeaseResult;
	});

type Commit = ReturnType<typeof commitTree>;

/** What rebuilding can fail with beyond the results: the typed git failures, GitHub's, and the validation's own. */
export type RebuildError =
	| MountGitError
	| GitHubError
	| GitHubGraphQLError
	| Exclude<
			Effect.Error<Commit>,
			SubmitInvalid | SubmitNothing | SubmitOutsideRoots | SubmitSigningTimeout | SigningFailedError
	  >;

/** What rebuilding needs: git, the filesystem, the pull request service for the checkout's repository, and the commit step's. */
export type RebuildServices = Git | FileSystem.FileSystem | Path.Path | PullRequest | Repo | Effect.Services<Commit>;

/**
 * Rebuilds an in-flight entry's change on the moved base in a side worktree (`withBaseTree` at `origin/<followed>`:
 * nothing is read from the checkout's working tree), regenerates and validates it, makes one commit with the original
 * message, and pushes it over okfit's own branch under a lease.
 *
 * @remarks
 * The entry is vetted first ({@link validateEntry}); a hostile record is a `MountGitError` before anything is fetched.
 * The entry's patch ({@link entryPatch}, left out with `withEntry: false`) and then `extra` (a second patch, the
 * agent's fix or resolution) are applied three-way; a
 * conflict is `Conflict` with the paths and the tree is discarded. A clean replay that `validate` rejects is `Invalid`;
 * one that changes nothing but generated files is `Nothing`. The commit reuses the message of the commit okfit pushed.
 * After a push the pull request's auto-merge is requested again when the policy asks for it; `Pushed.autoMerge` says
 * whether that worked, and its failing never turns a push that happened into a failure. An entry with no recorded
 * pushed commit or pull request, a replay reaching outside the writable bundles, or a pull request that is not this
 * repository's for the entry's branch fails `MountGitError`. The tracking ref the lease fetches is removed again.
 *
 * @internal
 */
export const rebuildEntry = (
	job: SettleJob,
	entry: InFlightEntry,
	options: {
		readonly extra: Option.Option<Uint8Array>;
		/** How long signing may take; unset, it is not timed (a foreground submit waits for its signer). */
		readonly signTimeoutMillis?: number;
		/**
		 * Whether the entry's own change is applied before `extra`. Default true; false for an entry whose edits are all
		 * working changes (no local commit), where `extra` already holds the whole change.
		 */
		readonly withEntry?: boolean;
	},
): Effect.Effect<RebuildResult, RebuildError, RebuildServices> =>
	Effect.gen(function* () {
		const git = yield* Git;
		const pulls = yield* PullRequest;
		// Before anything network-facing: the checkout's own config must pass the allow-list.
		yield* assertAllowed(job);
		const valid = yield* validateEntry(job, entry);
		if (Option.isNone(valid.pushed)) {
			return yield* refusal(job, REFUSAL.noCommit, "the entry records no pushed commit to lease against");
		}
		const pushed = valid.pushed.value;

		// Cheap early answer, before any worktree: what the remote branch holds right now.
		const heads = yield* git
			.lsRemote(job.dir, job.url, { heads: true, patterns: [`refs/heads/${entry.branch}`] })
			.pipe(inCheckout, Effect.mapError(failWith(job.checkout, job.dir, "", "ls-remote")));
		const remote = heads.find((head) => head.ref === `refs/heads/${entry.branch}`);
		if (remote === undefined) return { _tag: "NotOpen" } as const satisfies RebuildResult;
		if (remote.sha !== pushed) return foreign(remote.sha);

		const patch = options.withEntry === false ? undefined : yield* entryPatch(job, entry);
		const writable = bundleRootsOf(job.checkout, job.set, { writable: true });
		const pinned = { ...job.checkout, branch: Option.some(job.followed) };

		return yield* withBaseTree(
			pinned,
			`${REPLAY_PREFIX}${entry.topic}`,
			// `base` is the commit the tree is built on, as okfit resolved it: the shape check measures against this id.
			(tree, base): Effect.Effect<RebuildResult, RebuildError, RebuildServices> =>
				Effect.gen(function* () {
					const inTree = (operation: string) => failWith(job.checkout, job.dir, tree, operation);
					// The branch as it stands now, and the message okfit gave its commit.
					const tip = yield* fetchTip(job, tree, entry.branch);
					if (Option.isNone(tip)) return { _tag: "NotOpen" } as const satisfies RebuildResult;
					if (tip.value !== pushed) return foreign(tip.value);
					// Before the message is read: the shape check verifies the commit's bytes (`git log` does not), and a branch
					// that is not okfit's shape is answered before anything is built.
					if (!(yield* isOneCommitBeyond(job, tree, pushed, base))) return foreign(pushed);
					const { message } = yield* git
						.commitInfo(tree, pushed)
						.pipe(inCheckout, Effect.mapError(inTree("commit-info")));

					const conflicts = yield* Effect.gen(function* () {
						if (patch !== undefined) yield* git.apply(tree, patch, { threeWay: true });
						if (Option.isSome(options.extra)) yield* git.apply(tree, options.extra.value, { threeWay: true });
						return Option.none<ReadonlyArray<string>>();
					}).pipe(
						inCheckout,
						Effect.catchTags({
							ApplyConflictError: (error) => Effect.succeed(Option.some(error.paths)),
							PatchDoesNotApplyError: (error) => Effect.succeed(Option.some(error.paths)),
						}),
						Effect.mapError(inTree("apply")),
					);
					if (Option.isSome(conflicts)) return { _tag: "Conflict", paths: conflicts.value } satisfies RebuildResult;

					const staged = yield* git
						.stagedChanges(tree, { relative: true, renames: false })
						.pipe(inCheckout, Effect.mapError(inTree("staged")));
					const carried = staged.filter((path) => !isGenerated(path, writable));
					const bundles = writable.filter((root) => carried.some((path) => underRoots(path, [root])));
					const stop = (result: RebuildResult) => Effect.succeed({ result });
					const made = yield* commitTree(
						{
							checkout: job.checkout,
							set: job.set,
							signing: job.signing,
							followed: job.followed,
							edits: { bundles, paths: carried },
						},
						tree,
						message,
						options.signTimeoutMillis,
					).pipe(
						Effect.map((commit) => ({ commit })),
						Effect.catchTags({
							SubmitInvalid: (error) => stop({ _tag: "Invalid", verdict: error.verdict }),
							SubmitSigningTimeout: () => stop({ _tag: "SigningUnavailable" }),
							SigningFailedError: () => stop({ _tag: "SigningUnavailable" }),
							SubmitNothing: () => stop({ _tag: "Nothing" }),
							SubmitOutsideRoots: () =>
								Effect.fail(
									refusal(job, REFUSAL.outsideRoots, "the rebuilt change reaches outside the bundles okfit may write"),
								),
						}),
					);
					if ("result" in made) return made.result;

					const lease = yield* leasePush(job, entry, pushed, tree, base, made.commit);
					if (lease._tag !== "Pushed") return lease;
					// The branch moved: a failing re-request must not turn that into a failure the record cannot explain.
					const autoMerge =
						job.policy.merge === "auto-squash"
							? yield* pulls.setAutoMerge(lease.info, "squash").pipe(
									Effect.as(true),
									Effect.orElseSucceed(() => false),
								)
							: false;
					return { _tag: "Pushed", pushedCommit: made.commit, autoMerge };
				}),
		).pipe(Effect.ensuring(dropTracking(job, entry.branch)));
	});
