import { Git } from "@effected/git";
import { Effect, Option, Result } from "effect";
import type { SettleJob } from "../settle/change.js";
import { refusal, validateEntry } from "../settle/change.js";
import type { SettleRun } from "../settle/entry.js";
import { invalidReason, shownPr } from "../settle/entry.js";
import { makeLedger } from "../settle/ledger.js";
import { checkoutMoves } from "../settle/moves.js";
import { rebuildEntry } from "../settle/rebuild.js";
import type { CheckoutEdits } from "./edits.js";
import { OBJECT_ID, editsPatch, failWith, inCheckout, printable } from "./edits.js";
import type { InFlightEntry, InFlightFile } from "./inflight.js";
import { InFlightRecord } from "./inflight.js";
import type { SubmitOutcome } from "./run.js";

/** The fixed messages of the update route's refusals: okfit's own text, from the vetted checkout name and topic. */
const foreignMessage = (checkout: string, topic: string): string =>
	`the pull request's branch holds a commit okfit did not push, so okfit will not update it; fix the pull request by hand, or drop the entry with okfit bundles settle ${printable(checkout)} --drop ${topic}`;
const IN_QUEUE =
	"the pull request is in the merge queue, so okfit will not push to it; nothing was pushed, so submit again once it leaves the queue";
const NOT_OPEN =
	"the pull request was merged or closed, or its branch deleted, since settle read it; nothing was pushed, so submit again for settle to land or withdraw it";
const SIGNING = "the commit could not be signed; nothing was pushed";

const STRAYS =
	"HEAD holds commits okfit did not record, so okfit will not update the pull request: the change it was opened for could be lost; restore okf/local to the commits okfit recorded, then submit again";
const NOT_HELD =
	"HEAD no longer holds the local commit okfit recorded for this change, so okfit will not update the pull request: the change it was opened for could be lost; restore okf/local to hold it, then submit again";
const TWICE =
	"HEAD holds two local commits okfit recorded for this change, so okfit will not tell which one the pull request holds; run okfit bundles settle to rebuild the checkout, then submit again";
const NOT_MOVED =
	"the change still conflicts with the followed branch, and okfit could not move the checkout onto it to show where; nothing was pushed and the checkout was left as it is: submit again";

/** What an update needs beyond the settle job: the record as read under the lock, the entry's index, the edits. */
export interface UpdateInput {
	readonly job: SettleJob;
	readonly file: InFlightFile;
	readonly index: number;
	readonly edits: CheckoutEdits;
	/** Removes the checkout's paths, the token and credentials from a message. */
	readonly scrub: (text: string) => string;
}

/** The followed branch's commit as the last fetch left it: the base the checkout is measured and rebuilt on. */
const fetchedBase = (job: SettleJob) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const base = yield* git
			.revParse(job.dir, `refs/remotes/origin/${job.followed}^{commit}`)
			.pipe(inCheckout, Effect.mapError(failWith(job.checkout, job.dir, "", "base")));
		return OBJECT_ID.test(base) ? Option.some(base) : Option.none<string>();
	});

/** Every commit `HEAD` holds beyond `base`, by object id. */
const beyondBase = (job: SettleJob, base: string) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const head = yield* git
			.revParse(job.dir, "HEAD")
			.pipe(inCheckout, Effect.mapError(failWith(job.checkout, job.dir, "", "local-commits")));
		if (!OBJECT_ID.test(head)) return yield* refusal(job, "local-commits", "the checkout's HEAD is not a commit");
		return yield* git
			.revList(job.dir, `${base}..${head}`)
			.pipe(inCheckout, Effect.mapError(failWith(job.checkout, job.dir, "", "local-commits")));
	});

/**
 * Where the entry's change is in the checkout, which decides what the push carries: the one recorded local commit of
 * this entry that `HEAD` holds (its own, or one a submit retired), or none (its edits are all working changes). Every
 * commit `HEAD` holds beyond the base must be one okfit recorded, and a recorded local commit must still be there;
 * otherwise a refusal message, and nothing is pushed: a record that says the change is in the working tree while `HEAD`
 * holds a commit okfit does not know would push the pull request without its change.
 */
const sourceOf = (job: SettleJob, file: InFlightFile, entry: InFlightEntry, base: string) =>
	Effect.gen(function* () {
		const beyond = new Set(yield* beyondBase(job, base));
		const known = new Set(recordedOf(file));
		if ([...beyond].some((commit) => !known.has(commit))) return Result.fail(STRAYS);
		if (entry.localCommit !== "" && !beyond.has(entry.localCommit)) return Result.fail(NOT_HELD);
		const own = [
			...(entry.localCommit === "" ? [] : [entry.localCommit]),
			...file.retired
				.filter((item) => item.topic === entry.topic && beyond.has(item.commit))
				.map((item) => item.commit),
		];
		if (own.length > 1) return Result.fail(TWICE);
		return Result.succeed(Option.fromNullishOr(own[0]));
	});

/** Every local commit the record names: the entries' own and the retired ones. */
const recordedOf = (file: InFlightFile): ReadonlyArray<string> => [
	...file.entries.map((each) => each.localCommit).filter((commit) => commit !== ""),
	...file.retired.map((item) => item.commit),
];

/**
 * Settle's checkout moves over `file`, on `base`: the same rebuild, record writes, retired-commit pruning and Resolve of
 * an entry that no longer carries as a foreground settle makes.
 */
const movesFor = (input: UpdateInput, file: InFlightFile, base: string) =>
	Effect.gen(function* () {
		const job = { ...input.job, base };
		const run: SettleRun = {
			job,
			mode: "foreground",
			signInBackground: true,
			signTimeoutMillis: 0,
			ledger: yield* makeLedger(job.gitDir, file, true),
			scrub: input.scrub,
			// The moves make no commit that is signed.
			signing: Effect.succeed(job.signing),
		};
		const invalid = new Set(file.entries.flatMap((each, at) => (Option.isSome(invalidReason(job, each)) ? [at] : [])));
		return checkoutMoves(run, new Set(recordedOf(file)), invalid);
	});

/**
 * Updates the pull request of an entry settle marked needs-resolution with the agent's working edits: its resolution of
 * a conflict, or its fix for a failed check.
 *
 * @remarks
 * The entry is vetted first (`validateEntry`). Then the checkout is measured against the followed branch's fetched
 * tip: every commit `HEAD` holds beyond it must be one okfit recorded (an entry's local commit or a retired one), and
 * the entry's own recorded commit must be there, else `Refused` `checkout-moved` and nothing is pushed. A push always
 * holds the pull request's change: when `HEAD` holds a recorded commit of this entry (its own, or one a submit
 * retired), the push is that commit's change with the working edits (the fix) on top, as one commit; when it holds
 * none, the working edits are the whole change (the conflict route). The push goes only through settle's
 * `rebuildEntry`, so every lease guard runs.
 *
 * `Pushed`: the entry gets the new pushed commit, `state` `open`, no reason or conflict paths and every count at 0, and
 * the local commit `HEAD` held for it joins the record's `retired` list, all written before the checkout is rebuilt by
 * settle's own moves (every entry kept, this one built from the pushed commit; an entry that no longer carries is
 * resolved in the same run). A rebuild that fails leaves the retired commit recorded, so the next move or update still
 * accounts for it; one that succeeds drops it. `Conflict` (the base moved again): nothing pushed, and the checkout is
 * resolved onto the new base the way settle's Resolve does; a Resolve that cannot be made is `Failed` (nothing pushed,
 * the checkout as it was, the entry still marked). Every other answer pushes nothing and moves nothing: `Invalid`,
 * `NothingToSubmit`, a `Refused` of its own for `Foreign`, `InQueue` and `NotOpen`, `Failed` for signing. A record entry
 * is never added: the one entry for the topic is rewritten in place.
 *
 * @internal
 */
export const updateMarked = (input: UpdateInput) =>
	Effect.gen(function* () {
		const { job, file, index, edits } = input;
		const name = job.checkout.name;
		const entry = file.entries[index] as InFlightEntry;
		const refused = (
			code: "checkout-moved" | "foreign-commit" | "in-merge-queue" | "pull-request-not-open",
			message: string,
		) => ({ _tag: "Refused", checkout: name, code, message }) satisfies SubmitOutcome;
		yield* validateEntry(job, entry);
		const measured = yield* fetchedBase(job);
		if (Option.isNone(measured)) return refused("checkout-moved", STRAYS);
		const source = yield* sourceOf(job, file, entry, measured.value);
		if (Result.isFailure(source)) return refused("checkout-moved", source.failure);
		const extra = yield* editsPatch(job.checkout, edits);
		// The push holds the pull request's change: from the local commit HEAD holds for it, with the working edits (the
		// fix) on top, or, when none, from the working edits alone (they are the whole change).
		const rebuilt = yield* rebuildEntry(
			job,
			Option.match(source.success, { onNone: () => entry, onSome: (commit) => ({ ...entry, localCommit: commit }) }),
			{ extra: Option.some(extra), withEntry: Option.isSome(source.success) },
		);
		switch (rebuilt._tag) {
			case "Pushed": {
				const updated: InFlightEntry = {
					...entry,
					localCommit: "",
					paths: [...new Set([...entry.paths, ...edits.paths])].sort(),
					pushedCommit: Option.some(rebuilt.pushedCommit),
					state: "open",
					reason: Option.none(),
					conflictPaths: [],
					repairs: 0,
					requeues: 0,
					rejections: 0,
				};
				// Recorded before the checkout moves: with no local commit the entry's change reads from the pushed commit, and
				// the local commit HEAD held for it stays recorded (retired) until a rebuild leaves it behind.
				const next: InFlightFile = {
					...file,
					entries: file.entries.map((each, at) => (at === index ? updated : each)),
					retired: [
						...file.retired,
						...Option.toArray(source.success)
							.filter((commit) => !file.retired.some((item) => item.commit === commit))
							.map((commit) => ({ topic: entry.topic, commit })),
					],
				};
				yield* (yield* InFlightRecord).write(job.gitDir, next);
				const base = yield* fetchedBase(job);
				let moved = false;
				if (Option.isSome(base)) {
					const moves = yield* movesFor(input, next, base.value);
					// The pushed commit, in the object store already, is the change the new local commit is built from.
					yield* moves.rebuild(index, { ...updated, localCommit: rebuilt.pushedCommit });
					moved = moves.done().outcomes.get(index)?._tag !== "Failed";
				}
				return {
					_tag: "Updated",
					checkout: name,
					pr: shownPr(entry),
					branch: entry.branch,
					paths: edits.paths,
					checkoutMoved: moved,
				} satisfies SubmitOutcome;
			}
			case "Conflict": {
				// The base moved again: the checkout is resolved onto it as settle's Resolve does, so the agent sees where.
				const paths = rebuilt.paths.map(printable);
				const base = yield* fetchedBase(job);
				// The entry carried back is the change as HEAD holds it: its own local commit, a retired one, or the edits.
				const resolving: InFlightFile = {
					...file,
					entries: file.entries.map((each, at) =>
						at === index
							? Option.match(source.success, {
									onNone: () => each,
									onSome: (commit) => ({ ...each, localCommit: commit }),
								})
							: each,
					),
				};
				const moves = Option.isSome(base) ? yield* movesFor(input, resolving, base.value) : undefined;
				if (moves !== undefined) yield* moves.run([{ _tag: "Resolve", index, paths }]);
				if (moves?.done().outcomes.get(index)?._tag !== "NeedsResolution") {
					return { _tag: "Failed", checkout: name, operation: "checkout", message: NOT_MOVED } satisfies SubmitOutcome;
				}
				return { _tag: "Conflict", checkout: name, paths } satisfies SubmitOutcome;
			}
			case "Invalid":
				return { _tag: "Invalid", checkout: name, verdict: rebuilt.verdict } satisfies SubmitOutcome;
			case "Nothing":
				return {
					_tag: "NothingToSubmit",
					checkout: name,
					notCarried: edits.notCarried,
					alreadyOn: Option.some({ branch: job.followed, paths: edits.paths }),
				} satisfies SubmitOutcome;
			case "Foreign":
				return refused("foreign-commit", foreignMessage(name, entry.topic));
			case "InQueue":
				return refused("in-merge-queue", IN_QUEUE);
			case "NotOpen":
				return refused("pull-request-not-open", NOT_OPEN);
			case "SigningUnavailable":
				return { _tag: "Failed", checkout: name, operation: "sign", message: SIGNING } satisfies SubmitOutcome;
		}
	});
