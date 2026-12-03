import { Git, GitRef, GitRemote } from "@effected/git";
import { PullRequest } from "@effected/github";
import { Effect, Option } from "effect";
import { MountGitError } from "../mounts/plumbing.js";
import { bundleRootsOf, failWith, inCheckout, isGenerated, withReplayTree } from "../submit/edits.js";
import type { InFlightEntry } from "../submit/inflight.js";
import { REPLAY_PREFIX, commitTree } from "../submit/publish.js";
import type { TreeVerdict } from "../submit/verifyTree.js";
import type { SettleJob } from "./change.js";
import { entryPatch } from "./change.js";

/**
 * What rebuilding an entry's change on the moved base came to.
 *
 * @internal
 */
export type RebuildResult =
	| { readonly _tag: "Pushed"; readonly pushedCommit: string }
	| { readonly _tag: "Conflict"; readonly paths: ReadonlyArray<string> }
	| { readonly _tag: "Invalid"; readonly verdict: TreeVerdict }
	/** The branch holds a commit okfit did not push; `head` is what it holds (empty when unreadable). */
	| { readonly _tag: "Foreign"; readonly head: string }
	| { readonly _tag: "InQueue" }
	/** Merged or closed (or its branch deleted) since settle read it. */
	| { readonly _tag: "NotOpen" }
	| { readonly _tag: "SigningUnavailable" };

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The remote-tracking ref the lease is measured against. */
const trackingRef = (branch: string): string => `refs/remotes/origin/${branch}`;

/**
 * Fetches the entry's branch into its tracking ref and reads it: none when the branch is gone from the remote.
 */
const fetchTip = (job: SettleJob, tree: string, branch: string) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const fetched = yield* git
			.fetch(tree, {
				remote: job.url,
				ref: `+refs/heads/${branch}:${trackingRef(branch)}`,
				recurseSubmodules: false,
			})
			.pipe(
				Effect.as(true),
				Effect.catchTag("UnknownRefError", () => Effect.succeed(false)),
				Effect.mapError(failWith(job.checkout, job.dir, tree, "lease-fetch")),
			);
		if (!fetched) return Option.none<string>();
		return Option.some(
			yield* git
				.revParse(tree, trackingRef(branch))
				.pipe(Effect.mapError(failWith(job.checkout, job.dir, tree, "lease-fetch"))),
		);
	}).pipe(inCheckout);

/**
 * The one force push settle makes, to `refs/heads/<entry.branch>` and nowhere else, under a lease.
 *
 * @remarks
 * The kit's `forceWithLease` is a boolean: git then measures the push against the remote-tracking ref of the remote it
 * names. A bare URL has no tracking ref (git answers every such lease `stale info`), so the push names the URL as a
 * remote the run defines for itself (`-c remote.<url>.fetch=...`), whose fetch refspec maps the branch to
 * `refs/remotes/origin/<branch>`. In order: fetch the branch into that ref and require it to be `pushedCommit`
 * (else `Foreign`), re-read the pull request and require it open (else `NotOpen`), out of the merge queue (else
 * `InQueue`) and headed at `pushedCommit` (else `Foreign`), then push. A push the lease refuses (the branch moved after
 * the fetch) is `Foreign`. Never `force: true`. An explicit `--force-with-lease=<ref>:<sha>` is not expressible through
 * the kit.
 *
 * Not exported from any barrel.
 *
 * @internal
 */
export const leasePush = (job: SettleJob, entry: InFlightEntry, tree: string) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const pulls = yield* PullRequest;
		const fail = (operation: string) => failWith(job.checkout, job.dir, tree, operation);
		const refuse = (operation: string, message: string) =>
			new MountGitError({ checkout: job.checkout.path, operation, message });
		const { branch } = entry;
		if (Option.isNone(entry.pushedCommit))
			return yield* refuse("lease", "the entry records no pushed commit to lease against");
		const pushed = entry.pushedCommit.value;
		if (Option.isNone(entry.pr)) return yield* refuse("lease", "the entry records no pull request");
		if (!GitRef.isBranchName(branch) || branch === job.followed) {
			return yield* refuse("lease", "the entry's branch is not one okfit may force-push");
		}
		// A key is `name=value` to git: a URL holding `=` or a line break cannot be a remote's name in `-c`.
		if (/[=\n\r\0]/.test(job.url)) return yield* refuse("lease", "the checkout's origin URL cannot name a lease");
		if (Option.isSome(Option.flatMap(GitRemote.parse(job.url), GitRemote.localPath))) {
			return yield* refuse("lease", "refusing to push to a local repository");
		}

		const tip = yield* fetchTip(job, tree, branch);
		if (Option.isNone(tip)) return { _tag: "NotOpen" } as const;
		if (tip.value !== pushed) return { _tag: "Foreign", head: tip.value } as const;

		const info = yield* pulls.get(entry.pr.value);
		if (info.merged || info.state === "closed") return { _tag: "NotOpen" } as const;
		const state = yield* pulls.mergeState(entry.pr.value);
		if (Option.isSome(state.mergeQueueEntry)) return { _tag: "InQueue" } as const;
		if (info.headSha !== pushed) return { _tag: "Foreign", head: info.headSha } as const;

		const refused = yield* git
			.push(tree, { remote: job.url, refspec: `HEAD:refs/heads/${branch}`, forceWithLease: true })
			.pipe(
				Git.withRunOptions({ config: { [`remote.${job.url}.fetch`]: `+refs/heads/${branch}:${trackingRef(branch)}` } }),
				inCheckout,
				Effect.as(false),
				Effect.catchTag("NonFastForwardError", () => Effect.succeed(true)),
				Effect.mapError(fail("push")),
			);
		if (refused) {
			const head = yield* fetchTip(job, tree, branch).pipe(Effect.orElseSucceed(() => Option.none<string>()));
			return { _tag: "Foreign", head: Option.getOrElse(head, () => "") } as const;
		}
		return { _tag: "Pushed", info } as const;
	});

/**
 * Rebuilds an in-flight entry's change on the moved base in a side worktree (`withReplayTree` at `origin/<followed>`),
 * regenerates and validates it, makes one commit with the original message, and pushes it over okfit's own branch
 * under a lease ({@link leasePush}).
 *
 * @remarks
 * The entry's patch ({@link entryPatch}) and then `extra` (a second patch, the agent's fix) are applied three-way; a
 * conflict is `Conflict` with the paths and the tree is discarded. A clean replay that `validate` rejects is `Invalid`.
 * The commit reuses the message (title, body and trailers) of the commit okfit pushed. After a push the pull
 * request's auto-merge is requested again when the policy asks for it; that request failing never turns a push that
 * happened into a failure. A replay that changes nothing but generated files, or reaches outside the writable
 * bundles, fails `MountGitError`, as does an entry with no recorded pushed commit or pull request.
 *
 * @internal
 */
export const rebuildEntry = (
	job: SettleJob,
	entry: InFlightEntry,
	options: { readonly extra: Option.Option<Uint8Array>; readonly signTimeoutMillis: number },
) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const pulls = yield* PullRequest;
		const fail = (operation: string) => failWith(job.checkout, job.dir, "", operation);
		const refuse = (operation: string, message: string) =>
			new MountGitError({ checkout: job.checkout.path, operation, message });
		if (Option.isNone(entry.pushedCommit))
			return yield* refuse("lease", "the entry records no pushed commit to lease against");
		const pushed = entry.pushedCommit.value;
		if (!OBJECT_ID.test(pushed)) return yield* refuse("lease", "the entry's pushed commit is not an object id");
		if (!GitRef.isBranchName(entry.branch) || entry.branch === job.followed) {
			return yield* refuse("lease", "the entry's branch is not one okfit may force-push");
		}

		// Cheap early answer, before any worktree: what the remote branch holds right now.
		const heads = yield* git
			.lsRemote(job.dir, job.url, { heads: true, patterns: [`refs/heads/${entry.branch}`] })
			.pipe(inCheckout, Effect.mapError(fail("ls-remote")));
		const remote = heads.find((head) => head.ref === `refs/heads/${entry.branch}`);
		if (remote === undefined) return { _tag: "NotOpen" } as const satisfies RebuildResult;
		if (remote.sha !== pushed) return { _tag: "Foreign", head: remote.sha } as const satisfies RebuildResult;

		const patch = yield* entryPatch(job, entry);
		const head = yield* git.revParse(job.dir, "HEAD").pipe(inCheckout, Effect.mapError(fail("replay-head")));
		const writable = bundleRootsOf(job.checkout, job.set, { writable: true });
		const pinned = { ...job.checkout, branch: Option.some(job.followed) };

		const built = yield* withReplayTree(
			pinned,
			{ head, paths: [], notCarried: [], bundles: [] },
			`${REPLAY_PREFIX}${entry.topic}`,
			(tree) =>
				Effect.gen(function* () {
					const inTree = (operation: string) => failWith(job.checkout, job.dir, tree, operation);
					// The branch as it stands now, and the message okfit gave its commit.
					const tip = yield* fetchTip(job, tree, entry.branch);
					if (Option.isNone(tip)) return { _tag: "NotOpen" } as const satisfies RebuildResult;
					if (tip.value !== pushed) return { _tag: "Foreign", head: tip.value } as const satisfies RebuildResult;
					const message = (yield* git.commitInfo(tree, pushed).pipe(inCheckout, Effect.mapError(inTree("commit-info"))))
						.message;

					const conflicts = yield* Effect.gen(function* () {
						yield* git.apply(tree, patch, { threeWay: true });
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
					if (Option.isSome(conflicts))
						return { _tag: "Conflict", paths: conflicts.value } as const satisfies RebuildResult;

					const staged = yield* git
						.stagedChanges(tree, { relative: true, renames: false })
						.pipe(inCheckout, Effect.mapError(inTree("staged")));
					const carried = staged.filter((path) => !isGenerated(path, writable));
					const bundles = writable.filter((root) => carried.some((path) => root === "" || path.startsWith(`${root}/`)));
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
							SubmitInvalid: (error) =>
								Effect.succeed({ result: { _tag: "Invalid", verdict: error.verdict } as RebuildResult }),
							SubmitSigningTimeout: () => Effect.succeed({ result: { _tag: "SigningUnavailable" } as RebuildResult }),
							SigningFailedError: () => Effect.succeed({ result: { _tag: "SigningUnavailable" } as RebuildResult }),
							SubmitNothing: () => refuse("rebuild-nothing", "the followed branch already holds this change"),
							SubmitOutsideRoots: () =>
								refuse("rebuild-outside-roots", "the rebuilt change reaches outside the bundles okfit may write"),
						}),
					);
					if ("result" in made) return made.result;

					const lease = yield* leasePush(job, entry, tree);
					if (lease._tag !== "Pushed") return lease satisfies RebuildResult;
					// The branch moved: whatever follows must not turn it into a failure the record cannot explain.
					if (job.policy.merge === "auto-squash") yield* pulls.setAutoMerge(lease.info, "squash").pipe(Effect.ignore);
					return { _tag: "Pushed", pushedCommit: made.commit } as RebuildResult;
				}),
		).pipe(
			Effect.catchTag("ReplayConflict", (error) =>
				error.paths.length === 0
					? Effect.fail(refuse("replay-head", "the checkout's HEAD moved while its change was rebuilt"))
					: Effect.succeed({ _tag: "Conflict", paths: error.paths } as RebuildResult),
			),
		);
		return built;
	});
