import { Git } from "@effected/git";
import { PullRequest } from "@effected/github";
import { Data, Effect, FileSystem, Option, Path } from "effect";
import type { BundleSet, CheckoutEntry } from "../config/set.js";
import type { CheckoutEdits } from "./edits.js";
import { bundleRootsOf, collectEdits, isGenerated, inCheckout as untrusted, withReplayTree } from "./edits.js";
import type { SubmitPolicy } from "./policy.js";
import { branchFor, matchesNeedsApproval } from "./policy.js";
import type { Signing } from "./signing.js";
import type { TreeVerdict } from "./verifyTree.js";
import { verifyTree } from "./verifyTree.js";

/**
 * The local branch a writable checkout sits on after a submit: `origin/<followed>` plus one local commit per
 * in-flight pull request.
 *
 * @internal
 */
export const LOCAL_BRANCH = "okf/local";

/**
 * The prefix of the temporary local branch a replay builds on; it never outlives the replay.
 *
 * @internal
 */
export const REPLAY_PREFIX = "okfit-submit/";

/**
 * The edited tree has errors in a bundle it touches.
 *
 * @internal
 */
export class SubmitInvalid extends Data.TaggedError("SubmitInvalid")<{ readonly verdict: TreeVerdict }> {}

/** Every pathspec a path list gives git matches only that path: a file named `beta/*.md` is not a glob. */
const literal = Git.withRunOptions({ env: { GIT_LITERAL_PATHSPECS: "1" } });

/**
 * What one submit carries, resolved by the preflight.
 *
 * @internal
 */
export interface Publish {
	readonly checkout: CheckoutEntry;
	/** The checkout's directory, as the set placed it. */
	readonly dir: string;
	/** The checkout's `origin` URL as written: every fetch and push names it. */
	readonly url: string;
	readonly edits: CheckoutEdits;
	/** The set the edits were collected against: its bundle roots say which files are generated. */
	readonly set: Pick<BundleSet, "bundles">;
	/** The bytes of each of `edits.paths` when the edits were collected, `undefined` for a path that was no file. */
	readonly bytes: ReadonlyArray<Uint8Array | undefined>;
	readonly policy: SubmitPolicy;
	readonly signing: Signing;
	readonly followed: string;
	readonly topic: string;
	readonly title: string;
	readonly body: Option.Option<string>;
	/** The consumer repository the `Okfit-Consumer` trailer names: only a public one; none writes no trailer. */
	readonly consumer: Option.Option<string>;
}

const commitMessage = (job: Publish): string =>
	[
		job.title,
		...Option.toArray(job.body).filter((text) => text.trim() !== ""),
		[`Okfit-Topic: ${job.topic}`, ...Option.toArray(job.consumer).map((repo) => `Okfit-Consumer: ${repo}`)].join("\n"),
	].join("\n\n");

const localMessage = (job: Publish, branch: string): string =>
	`okfit: in flight on ${branch}: ${job.title}\n\nOkfit-Topic: ${job.topic}\nOkfit-Branch: ${branch}`;

/** The checkout with its followed branch pinned, so a replay never follows `okf/local` itself. */
const pinned = (job: Publish): CheckoutEntry => ({ ...job.checkout, branch: Option.some(job.followed) });

/**
 * Regenerate and validate the replayed tree, stage everything and commit it, signed per the preflight. Returns the
 * commit and whether some path needs a human approval.
 */
const commitTree = (job: Publish, tree: string) =>
	Effect.gen(function* () {
		const verdict = yield* verifyTree(tree, job.edits.bundles);
		if (verdict.blocking.length > 0) return yield* new SubmitInvalid({ verdict });
		const git = yield* Git;
		yield* git.add(tree, ["."]).pipe(untrusted);
		const commit = git.commit(tree, commitMessage(job), { sign: job.signing.sign });
		yield* (job.signing.sign ? Git.withRunOptions(commit, { config: job.signing.config }) : commit).pipe(untrusted);
		return yield* git.revParse(tree, "HEAD").pipe(untrusted);
	});

/** Every tree entry at `ref` but the generated files, as `mode oid path` lines. */
const contentOf = (tree: string, ref: string, roots: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const entries = yield* git.lsTree(tree, ref);
		return entries
			.filter((entry) => !isGenerated(entry.path, roots))
			.map((entry) => `${entry.mode} ${entry.oid} ${entry.path}`)
			.sort()
			.join("\n");
	});

/**
 * The first remote branch of this topic (`okf/<topic>`, `okf/<topic>-2`, ...) whose content, generated files aside,
 * is exactly what `tree` committed: an earlier submit that pushed and stopped before its pull request was opened.
 */
const reusable = (job: Publish, tree: string, taken: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const base = job.policy.branchPattern.split("{topic}").join(job.topic);
		// The topic's own branch first, then its numbered siblings in order: the names `branchFor` hands out.
		const rank = (name: string): number =>
			name === base
				? 1
				: name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1))
					? Number(name.slice(base.length + 1))
					: 0;
		const candidates = taken.filter((name) => rank(name) > 0).sort((a, b) => rank(a) - rank(b));
		const roots = bundleRootsOf(job.checkout, job.set);
		const ours = yield* contentOf(tree, "HEAD", roots);
		for (const name of candidates) {
			yield* git.fetch(tree, { remote: job.url, ref: `refs/heads/${name}`, recurseSubmodules: false });
			const tip = yield* git.revParse(tree, "FETCH_HEAD");
			if ((yield* contentOf(tree, tip, roots)) === ours) return Option.some({ branch: name, tip });
		}
		return Option.none<{ readonly branch: string; readonly tip: string }>();
	}).pipe(untrusted);

/**
 * The pull-request flow from the replay on: build the branch in a temporary worktree at `origin/<followed>`, push it
 * (or reuse a remote branch of the topic that already holds exactly this change), open or update its pull request
 * with auto-merge per `[contribute] merge`. Off `okf/local` it also builds, unsigned in the worktree, the local commit
 * {@link moveCheckout} later puts the checkout on. The checkout itself is not touched.
 *
 * @internal
 */
export const publishPullRequest = (job: Publish, onLocal: boolean) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const pulls = yield* PullRequest;
		const heads = yield* git.lsRemote(job.dir, job.url, { heads: true }).pipe(untrusted);
		const taken = heads.map((entry) => entry.ref.replace(/^refs\/heads\//, ""));

		const built = yield* withReplayTree(pinned(job), job.edits, `${REPLAY_PREFIX}${job.topic}`, (tree) =>
			Effect.gen(function* () {
				const approval = matchesNeedsApproval(job.edits.paths, job.policy.needsApproval);
				const head = yield* commitTree(job, tree);
				const reuse = yield* reusable(job, tree, taken);
				const branch = Option.isSome(reuse)
					? reuse.value.branch
					: branchFor(job.policy.branchPattern, job.topic, new Set(taken));
				// Submit never pushes to a remote branch that exists: a reused one already holds this change.
				if (Option.isNone(reuse)) {
					yield* git.push(tree, { remote: job.url, refspec: `HEAD:refs/heads/${branch}` }).pipe(untrusted);
				}
				// Off okf/local, the checkout's local commit is this tree on origin/<followed>, unsigned, made here so the
				// checkout's own files are only touched once the pull request is open.
				const local = onLocal
					? Option.none<string>()
					: Option.some(
							yield* Effect.gen(function* () {
								yield* git.reset(tree, { mode: "soft", ref: "HEAD~1" });
								yield* git.commit(tree, localMessage(job, branch), { sign: false });
								return yield* git.revParse(tree, "HEAD");
							}).pipe(untrusted),
						);
				return {
					branch,
					pushed: Option.isSome(reuse) ? reuse.value.tip : head,
					waitingOnApproval: approval.length > 0,
					local,
				};
			}),
		);

		const { pullRequest } = yield* pulls.upsert({
			title: job.title,
			head: built.branch,
			base: job.followed,
			...Option.match(job.body, { onNone: () => ({}), onSome: (body) => ({ body }) }),
		});
		if (job.policy.merge === "auto-squash") yield* pulls.setAutoMerge(pullRequest, "squash");
		return { ...built, pullRequest };
	});

/**
 * Whether the checkout still holds exactly what was collected: the same `HEAD`, the same edited paths (generated
 * files aside) and the same bytes in each. Anything else, an edit made while the submit ran included, means the
 * checkout must not be moved.
 *
 * @internal
 */
export const stillCollected = (job: Publish) =>
	Effect.gen(function* () {
		const git = yield* Git;
		if ((yield* git.revParse(job.dir, "HEAD").pipe(untrusted)) !== job.edits.head) return false;
		const now = yield* collectEdits(job.checkout, job.set);
		if (now.paths.join("\n") !== job.edits.paths.join("\n")) return false;
		if (now.notCarried.join("\n") !== job.edits.notCarried.join("\n")) return false;
		return sameBytes(job.bytes, yield* snapshotEdits(job.dir, job.edits.paths));
	});

/**
 * Whether moving the checkout's work tree to `target` (a forced checkout, a hard reset) leaves every path the submit did
 * not carry as it is: none is tracked at `HEAD` or at `target`, so each is an untracked file the move never touches.
 * A tracked one would be reset to `target`'s version, losing the change.
 */
const keepsNotCarried = (job: Publish, target: string) =>
	Effect.gen(function* () {
		if (job.edits.notCarried.length === 0) return true;
		const git = yield* Git;
		const pathspec = job.edits.notCarried.map((path) => path.replace(/\/$/, ""));
		for (const ref of [job.edits.head, target]) {
			if ((yield* git.lsTree(job.dir, ref, { pathspec }).pipe(literal, untrusted)).length > 0) return false;
		}
		return true;
	});

/**
 * Leave the checkout seeing its own change, when it still holds exactly what was submitted ({@link stillCollected}):
 * onto `okf/local` at the local commit built in the worktree, or, already there, the edits recorded as one more local
 * commit. Unsigned, with hooks off and literal pathspecs. `None` when the checkout changed, or when the move onto
 * `okf/local` would reset a path the submit did not carry ({@link keepsNotCarried}), and it was left as it is.
 *
 * @internal
 */
export const moveCheckout = (job: Publish, branch: string, local: Option.Option<string>) =>
	Effect.gen(function* () {
		if (!(yield* stillCollected(job))) return Option.none<string>();
		const git = yield* Git;
		if (Option.isSome(local)) {
			if (!(yield* keepsNotCarried(job, local.value))) return Option.none<string>();
			yield* git.checkout(job.dir, local.value, { force: true, branch: LOCAL_BRANCH }).pipe(untrusted);
			return Option.some(local.value);
		}
		yield* git.add(job.dir, job.edits.paths).pipe(literal, untrusted);
		yield* git.commit(job.dir, localMessage(job, branch), { sign: false }).pipe(untrusted);
		return Option.some(yield* git.revParse(job.dir, "HEAD").pipe(untrusted));
	});

/** How many times a push that lost a race to the followed branch is rebuilt and tried again. */
const PUSH_RETRIES = 3;

/**
 * The bytes of each path under `dir`, `undefined` for a path that is not a file there.
 *
 * @internal
 */
export const snapshotEdits = (dir: string, paths: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		return yield* Effect.forEach(paths, (rel) =>
			fs.readFile(path.join(dir, rel)).pipe(Effect.orElseSucceed(() => undefined)),
		);
	});

const sameBytes = (a: ReadonlyArray<Uint8Array | undefined>, b: ReadonlyArray<Uint8Array | undefined>): boolean =>
	a.length === b.length &&
	a.every((left, index) => {
		const right = b[index];
		return left === undefined || right === undefined
			? left === right
			: left.length === right.length && left.every((byte, at) => byte === right[at]);
	});

/**
 * The push flow from the replay on: build, commit and push to the followed branch itself, rebuilding on a fresh
 * `origin/<followed>` when the push loses a race (up to {@link PUSH_RETRIES} more times; still losing fails with the
 * `NonFastForwardError`). The checkout then fast-forwards to the pushed commit only when it still holds exactly the
 * edits that were submitted ({@link stillCollected}), on the followed branch (or detached) and behind the pushed
 * commit, and the reset keeps every path not carried ({@link keepsNotCarried}); otherwise it is left as it is.
 *
 * @internal
 */
export const publishPush = (job: Publish) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const pushed = yield* withReplayTree(pinned(job), job.edits, `${REPLAY_PREFIX}${job.topic}`, (tree) =>
			Effect.gen(function* () {
				const head = yield* commitTree(job, tree);
				yield* git.push(tree, { remote: job.url, refspec: `HEAD:refs/heads/${job.followed}` }).pipe(untrusted);
				return head;
			}),
		).pipe(Effect.retry({ times: PUSH_RETRIES, while: (error) => error._tag === "NonFastForwardError" }));

		const moved = yield* Effect.gen(function* () {
			if (!(yield* stillCollected(job))) return false;
			const branch = yield* git.currentBranch(job.dir).pipe(untrusted);
			if (Option.isSome(branch) && branch.value !== job.followed) return false;
			const base = yield* git.mergeBaseOption(job.dir, job.edits.head, pushed).pipe(untrusted);
			if (Option.getOrUndefined(base) !== job.edits.head) return false;
			if (!(yield* keepsNotCarried(job, pushed))) return false;
			yield* git.reset(job.dir, { mode: "hard", ref: pushed }).pipe(untrusted);
			return true;
		});
		return { pushed, moved };
	});
