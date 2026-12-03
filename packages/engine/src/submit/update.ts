import { Git } from "@effected/git";
import { Effect, Option, Result } from "effect";
import type { SettleJob } from "../settle/change.js";
import { validateEntry } from "../settle/change.js";
import type { CheckoutResult } from "../settle/checkout.js";
import { rebuildCheckout } from "../settle/checkout.js";
import { shownPr } from "../settle/entry.js";
import { makeLedger } from "../settle/ledger.js";
import { REASONS } from "../settle/outcome.js";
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

/** What an update needs beyond the settle job: the record as read under the lock, the entry's index, the edits. */
export interface UpdateInput {
	readonly job: SettleJob;
	readonly file: InFlightFile;
	readonly index: number;
	readonly edits: CheckoutEdits;
}

/** The followed branch's commit as the rebuild's own fetch left it: the base the checkout is rebuilt on. */
const fetchedBase = (job: SettleJob) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const base = yield* git
			.revParse(job.dir, `refs/remotes/origin/${job.followed}^{commit}`)
			.pipe(inCheckout, Effect.mapError(failWith(job.checkout, job.dir, "", "base")));
		return OBJECT_ID.test(base) ? Option.some(base) : Option.none<string>();
	});

/**
 * Rebuilds the checkout on `base` with `plan`'s `keep` and `marked`, then writes what it came to: each kept entry's new
 * local commit (one that no longer applies keeps no local commit: its change is on its pull request), `marked`'s
 * entry as `markedAs`, and the conflicted paths with their baselines. Answers whether the checkout moved; a rebuild that
 * fails leaves the checkout and the record as they were.
 */
const moveAndRecord = (
	input: UpdateInput,
	base: string,
	entries: ReadonlyArray<InFlightEntry>,
	plan: {
		readonly keep: ReadonlyArray<number>;
		readonly asKept: (index: number) => InFlightEntry;
		readonly marked: Option.Option<{
			readonly index: number;
			readonly markedAs: (result: CheckoutResult) => InFlightEntry;
		}>;
	},
) =>
	Effect.gen(function* () {
		const { job, file } = input;
		const recorded = file.entries.map((entry) => entry.localCommit).filter((commit) => commit !== "");
		const moved = yield* Effect.result(
			rebuildCheckout(
				{ ...job, base },
				{
					keep: plan.keep.map(plan.asKept),
					marked: Option.map(plan.marked, ({ index }) => entries[index] as InFlightEntry),
					withdraw: Option.none(),
					recorded,
				},
			),
		);
		if (Result.isFailure(moved)) {
			yield* Effect.logWarning(
				`okfit could not move the checkout after the update: ${printable(moved.failure.message)}`,
			);
			return false;
		}
		const result = moved.success;
		const ledger = yield* makeLedger(job.gitDir, { entries, conflicted: file.conflicted }, true);
		const commits = new Map(result.localCommits.map(({ topic, commit }) => [topic, commit]));
		const notCarried = new Set(result.notCarried);
		yield* ledger.updateAll([
			...plan.keep.map((index) => {
				const entry = entries[index] as InFlightEntry;
				const kept = plan.asKept(index);
				const commit = commits.get(entry.topic) ?? (notCarried.has(entry.topic) ? "" : kept.localCommit);
				return [index, { ...entry, localCommit: commit }] as const;
			}),
			...Option.toArray(plan.marked).map(({ index, markedAs }) => [index, markedAs(result)] as const),
		]);
		yield* ledger.addConflicted(result.baselines);
		return true;
	});

/**
 * Updates the pull request of an entry settle marked needs-resolution with the agent's working edits: its resolution of
 * a conflict, or its fix for a failed check.
 *
 * @remarks
 * The entry is vetted first (`validateEntry`). The push goes only through settle's `rebuildEntry`, so every lease
 * guard runs; its `extra` is the working edits as a replay carries them, applied after the entry's own change when it
 * has a local commit (the check-failed route: the old change plus the fix, one commit) and alone when it has none (the
 * conflict route: the edits are the whole change). `Pushed`: the entry gets the new pushed commit, `state` `open`, no
 * reason or conflict paths and every count at 0, written before the checkout is rebuilt so the change is one local
 * commit. `Conflict` (the base moved again): nothing pushed, and the checkout is resolved onto the new base the way
 * settle's Resolve does (the edits carried with markers where they clash, the entry marked again), so the agent
 * resolves against the base the next update meets. Every other answer pushes nothing and moves nothing: `Invalid`,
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
		yield* validateEntry(job, entry);
		const extra = yield* editsPatch(job.checkout, edits);
		const rebuilt = yield* rebuildEntry(job, entry, { extra: Option.some(extra), withEntry: entry.localCommit !== "" });
		const refused = (code: "foreign-commit" | "in-merge-queue" | "pull-request-not-open", message: string) =>
			({ _tag: "Refused", checkout: name, code, message }) satisfies SubmitOutcome;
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
				const entries = file.entries.map((each, at) => (at === index ? updated : each));
				// Recorded before the checkout moves: with no local commit the entry's change reads from the pushed commit.
				yield* (yield* InFlightRecord).write(job.gitDir, { entries, conflicted: file.conflicted });
				const base = yield* fetchedBase(job);
				const moved = Option.isSome(base)
					? yield* moveAndRecord(input, base.value, entries, {
							keep: entries.map((_, at) => at),
							// The pushed commit, in the object store already, is the change the new local commit is built from.
							asKept: (at) =>
								at === index ? { ...updated, localCommit: rebuilt.pushedCommit } : (entries[at] as InFlightEntry),
							marked: Option.none(),
						})
					: false;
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
				const paths = rebuilt.paths.map(printable);
				const base = yield* fetchedBase(job);
				if (Option.isSome(base)) {
					yield* moveAndRecord(input, base.value, file.entries, {
						keep: file.entries.flatMap((_, at) => (at === index ? [] : [at])),
						asKept: (at) => file.entries[at] as InFlightEntry,
						marked: Option.some({
							index,
							markedAs: (result) => ({
								...entry,
								state: "needs-resolution",
								localCommit: "",
								reason: Option.some(REASONS.conflict),
								conflictPaths: paths.length > 0 ? paths : result.conflicted.map(printable),
							}),
						}),
					});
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
