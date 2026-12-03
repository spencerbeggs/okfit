import { Effect, Option, Result } from "effect";
import { OBJECT_ID, printable } from "../submit/edits.js";
import type { InFlightEntry } from "../submit/inflight.js";
import type { CheckoutPlan, CheckoutResult } from "./checkout.js";
import { CheckoutNotBuilt, dropPatchPathFor, patchPathFor, rebuildCheckout } from "./checkout.js";
import type { SettleRun, Step } from "./entry.js";
import { shownPr, shownTopic } from "./entry.js";
import type { SettleOutcome } from "./outcome.js";
import { REASONS } from "./outcome.js";

/**
 * How one entry is rebuilt by a `rebuild` move: `as` (the entry with its pushed commit as `localCommit`, the change its
 * new local commit is built from) and `from`, the retired commit holding the change the checkout had before the push,
 * which a Resolve carries back when `as` no longer carries (its fixes are working edits already).
 */
interface Rebuilt {
	readonly as: InFlightEntry;
	readonly from: Option.Option<string>;
}

/**
 * One switch of the checkout: entries dropped, every merged entry landed at once, one withdrawn, one resolved (from
 * `from` when the change is a retired commit), or every entry kept and rebuilt with the ones in `replace` built from
 * their pushed commit: the move that finishes an update.
 */
type Move =
	| { readonly kind: "drop"; readonly indexes: ReadonlyArray<number> }
	| { readonly kind: "rebuild"; readonly replace: ReadonlyMap<number, Rebuilt> }
	| { readonly kind: "land"; readonly indexes: ReadonlyArray<number> }
	| { readonly kind: "withdraw"; readonly index: number }
	| {
			readonly kind: "resolve";
			readonly index: number;
			readonly paths: ReadonlyArray<string>;
			readonly reason: string;
			readonly from?: string;
	  };

/**
 * What the checkout moves came to: an outcome for each entry a move was for, and the checkout-level lists the
 * report carries (all printable).
 *
 * @internal
 */
export interface MovesDone {
	readonly outcomes: ReadonlyMap<number, SettleOutcome>;
	readonly saved: ReadonlyArray<string>;
	readonly unapplied: ReadonlyArray<string>;
	readonly leftover: ReadonlyArray<string>;
	readonly overwrittenGenerated: ReadonlyArray<string>;
}

const indexesOf = (move: Move): ReadonlyArray<number> =>
	move.kind === "land" || move.kind === "drop"
		? move.indexes
		: move.kind === "rebuild"
			? [...move.replace.keys()]
			: [move.index];

/** The moves the foreground steps call for: the landings together first, then each withdrawal, then each resolution. */
const movesOf = (steps: ReadonlyArray<Step>): Array<Move> => {
	const lands = steps.flatMap((step) => (step._tag === "Land" ? [step.index] : []));
	return [
		...(lands.length > 0 ? [{ kind: "land", indexes: lands } as const] : []),
		...steps.flatMap((step) => (step._tag === "Withdraw" ? [{ kind: "withdraw", index: step.index } as const] : [])),
		...steps.flatMap((step) =>
			step._tag === "Resolve"
				? [{ kind: "resolve", index: step.index, paths: step.paths, reason: REASONS.conflict } as const]
				: [],
		),
	];
};

/**
 * The checkout moves of one foreground run, under the lock the caller holds. Make `drops` first with
 * {@link CheckoutMoves.drop}, then the steps' moves with {@link CheckoutMoves.run}; {@link CheckoutMoves.done} has what
 * they came to.
 *
 * @internal
 */
export interface CheckoutMoves {
	readonly drop: (
		indexes: ReadonlyArray<number>,
	) => Effect.Effect<void, never, Effect.Services<ReturnType<typeof rebuildCheckout>>>;
	readonly run: (
		steps: ReadonlyArray<Step>,
	) => Effect.Effect<void, never, Effect.Services<ReturnType<typeof rebuildCheckout>>>;
	/**
	 * Rebuilds the checkout keeping every entry, the one at `index` built from `as` (an update's move right after its
	 * push); an entry that no longer carries is resolved in the same run, the updated one from `from`. Only a failure
	 * leaves an outcome for `index` (`Failed`).
	 */
	readonly rebuild: (
		index: number,
		rebuilt: Rebuilt,
	) => Effect.Effect<void, never, Effect.Services<ReturnType<typeof rebuildCheckout>>>;
	/**
	 * Finishes the move an update could not make after its push: the same `rebuild`, each entry of a retired commit's
	 * topic built from its pushed commit. `true` when the record holds no retired commit afterwards (nothing to finish
	 * included); `false` when it could not be planned or made, and nothing else may move the checkout in this run.
	 */
	readonly finish: () => Effect.Effect<boolean, never, Effect.Services<ReturnType<typeof rebuildCheckout>>>;
	readonly done: () => MovesDone;
}

/**
 * Makes the checkout moves a foreground run calls for, one `rebuildCheckout` each: Drop (entries forgotten, each
 * local commit saved as a patch), Land (the merged entries dropped), Withdraw (the entry saved as a patch and dropped)
 * and Resolve (the entry carried back as working changes with conflict markers, marked `needs-resolution` with an
 * empty `localCommit`).
 *
 * @remarks
 * After each move, in order: the kept entries' new local commits are written to the record in one write, then the
 * moved entries' own changes, then the conflicted paths join the record's list. An entry a move could not carry
 * (`notCarried`) is resolved in the same run. While an entry in `invalid` is in the record (one that fails
 * `validateEntry`, which `rebuildCheckout` refuses to keep), no move but a drop is made: each entry that wanted one is
 * `Failed` `blocked`. A move that fails (`CheckoutNotBuilt`: nothing moved; a `MountGitError` after the switch: the
 * edits are in the work tree) leaves its entries in the record as they were and reports `Failed`; no further move is
 * made in this run. Nothing under the git directory's `okfit-settle/` is ever removed here.
 *
 * @internal
 */
export const checkoutMoves = (
	run: SettleRun,
	recorded: ReadonlySet<string>,
	invalid: ReadonlySet<number>,
): CheckoutMoves => {
	const { job, ledger, scrub } = run;
	const known = new Set(recorded);
	const blocked = new Set(invalid);
	const outcomes = new Map<number, SettleOutcome>();
	const saved = new Set<string>();
	const unapplied = new Set<string>();
	const leftover = new Set<string>();
	const overwritten = new Set<string>();
	let stopped = false;

	const topicAt = (index: number) => {
		const entry = ledger.at(index);
		return entry === undefined ? `#${index + 1}` : shownTopic(entry, index);
	};
	const failed = (index: number, operation: string, message: string) =>
		outcomes.set(index, { _tag: "Failed", topic: topicAt(index), operation, message });
	const entryAt = (index: number) => ledger.at(index) as InFlightEntry;

	/** The record's changes after a move switched the checkout. */
	const record = (move: Move, keep: ReadonlyArray<number>, result: CheckoutResult) =>
		Effect.gen(function* () {
			// A drop's entries whose local commit was saved, in the plan's order: what `result.dropped` names in turn.
			const saving = move.kind === "drop" ? move.indexes.filter((i) => entryAt(i).localCommit !== "") : [];
			const commits = result.localCommits.flatMap(({ topic, commit }) => {
				const index = keep.find((at) => ledger.at(at)?.topic === topic);
				const entry = index === undefined ? undefined : ledger.at(index);
				return index === undefined || entry === undefined ? [] : [[index, { ...entry, localCommit: commit }] as const];
			});
			for (const [, entry] of commits) known.add(entry.localCommit);
			yield* ledger.updateAll(commits);
			for (const index of indexesOf(move)) {
				const entry = ledger.at(index);
				if (entry === undefined) continue;
				const base = { topic: shownTopic(entry, index), pr: shownPr(entry) };
				switch (move.kind) {
					case "drop": {
						yield* ledger.remove(index);
						blocked.delete(index);
						outcomes.set(index, {
							_tag: "Dropped",
							topic: base.topic,
							patch: Option.map(Option.fromNullishOr(result.dropped[saving.indexOf(index)]), printable),
						});
						break;
					}
					case "land":
						yield* ledger.remove(index);
						outcomes.set(index, { _tag: "Landed", ...base });
						break;
					case "withdraw":
						yield* ledger.remove(index);
						outcomes.set(index, {
							_tag: "Withdrawn",
							...base,
							// A withdraw move always writes its patch (`rebuildCheckout` fails otherwise).
							patch: printable(Option.getOrThrow(result.withdrawn)),
						});
						break;
					case "rebuild":
						// Its new local commit is written with the kept ones above; its retired commit goes below.
						break;
					case "resolve": {
						const paths = move.paths.length > 0 ? move.paths : result.conflicted.map(printable);
						yield* ledger.update(index, {
							...entry,
							state: "needs-resolution",
							localCommit: "",
							reason: Option.some(move.reason),
							conflictPaths: paths,
						});
						outcomes.set(index, { _tag: "NeedsResolution", ...base, reason: move.reason, paths, check: Option.none() });
					}
				}
			}
			yield* ledger.addConflicted(result.baselines);
			// The one place a retired commit leaves the record: its entry's change is now in the checkout again, as the
			// new local commit the finishing rebuild made, or as the working edits its Resolve carried back from it. An
			// entry the rebuild could not carry keeps its retired commit until that Resolve has run.
			const finished =
				move.kind === "rebuild"
					? [...move.replace.keys()].flatMap((index) => {
							const topic = ledger.at(index)?.topic;
							return topic === undefined || result.notCarried.includes(topic) ? [] : [topic];
						})
					: move.kind === "resolve" && move.from !== undefined
						? Option.toArray(Option.fromNullishOr(ledger.at(move.index)?.topic))
						: [];
			yield* ledger.dropRetired(finished);
		});

	/** One move: the plan, the switch, the record; queues the `notCarried` entries for Resolve. */
	const make = (move: Move, queue: Array<Move>) =>
		Effect.gen(function* () {
			const leaving = indexesOf(move);
			if (stopped) {
				for (const index of leaving) {
					failed(
						index,
						"checkout",
						"an earlier checkout move in this run failed, so settle moved nothing more; run settle again",
					);
				}
				return;
			}
			const keep = move.kind === "rebuild" ? ledger.live() : ledger.live().filter((index) => !leaving.includes(index));
			// A drop of entries whose edits are all working changes moves nothing: they only leave the record.
			const switching = move.kind !== "drop" || leaving.some((index) => entryAt(index).localCommit !== "");
			// Rebuilding the checkout vets every entry it keeps, so an invalid one left in place blocks the switch.
			if (switching && (move.kind === "drop" ? keep.some((index) => blocked.has(index)) : blocked.size > 0)) {
				for (const index of leaving) failed(index, "blocked", REASONS.blocked);
				return;
			}
			if (!switching) {
				const written = yield* Effect.result(record(move, keep, emptyResult));
				if (Result.isFailure(written)) {
					stopped = true;
					for (const index of leaving) failed(index, "record", printable(scrub(written.failure.message)));
				}
				return;
			}
			const plan: CheckoutPlan = {
				keep: keep.map(
					(index) => (move.kind === "rebuild" ? move.replace.get(index)?.as : undefined) ?? entryAt(index),
				),
				marked:
					move.kind === "resolve"
						? Option.some(
								move.from === undefined ? entryAt(move.index) : { ...entryAt(move.index), localCommit: move.from },
							)
						: Option.none(),
				withdraw:
					move.kind === "withdraw"
						? Option.some({ entry: entryAt(move.index), patchPath: patchPathFor(job.gitDir, entryAt(move.index)) })
						: Option.none(),
				recorded: [...known],
				drops:
					move.kind === "drop"
						? leaving
								.map(entryAt)
								.filter((entry) => entry.localCommit !== "")
								.map((entry) => ({ entry, patchPath: dropPatchPathFor(job.gitDir, entry) }))
						: [],
			};
			const attempt = yield* Effect.result(
				rebuildCheckout(job, plan).pipe(Effect.tap((result) => record(move, keep, result))),
			);
			if (Result.isFailure(attempt)) {
				stopped = true;
				const error = attempt.failure;
				const operation =
					error instanceof CheckoutNotBuilt ? "checkout" : error._tag === "MountGitError" ? error.operation : "record";
				for (const index of leaving) failed(index, operation, printable(scrub(error.message)));
				return;
			}
			const result = attempt.success;
			for (const name of result.saved) saved.add(printable(name));
			for (const path of result.unapplied) unapplied.add(printable(path));
			for (const name of result.leftover) leftover.add(printable(name));
			for (const path of result.overwrittenGenerated) overwritten.add(printable(path));
			// A kept entry that no longer applies on the base is resolved in this same run.
			for (const topic of result.notCarried) {
				const index = keep.find((at) => ledger.at(at)?.topic === topic);
				if (index === undefined || queue.some((next) => indexesOf(next).includes(index))) continue;
				// An entry rebuilt from its pushed commit comes back from the change the checkout held before the push.
				const from =
					move.kind === "rebuild" ? Option.getOrUndefined(move.replace.get(index)?.from ?? Option.none()) : undefined;
				queue.push({
					kind: "resolve",
					index,
					paths: [],
					reason: REASONS.notCarried,
					...(from === undefined ? {} : { from }),
				});
			}
		});

	const drain = (queue: Array<Move>) =>
		Effect.gen(function* () {
			while (queue.length > 0) yield* make(queue.shift() as Move, queue);
		});

	return {
		drop: (indexes) => (indexes.length === 0 ? Effect.void : drain([{ kind: "drop", indexes }])),
		run: (steps) => drain(movesOf(steps)),
		rebuild: (index, rebuilt) => drain([{ kind: "rebuild", replace: new Map([[index, rebuilt]]) }]),
		finish: () =>
			Effect.gen(function* () {
				const retired = ledger.file().retired;
				if (retired.length === 0) return true;
				// Each retired commit's entry: the one of its topic whose change is its pushed commit (no local commit).
				const replace = new Map<number, Rebuilt>();
				for (const item of retired) {
					const index = ledger.live().find((at) => entryAt(at).topic === item.topic && entryAt(at).localCommit === "");
					const pushed = index === undefined ? undefined : Option.getOrUndefined(entryAt(index).pushedCommit);
					if (index === undefined || pushed === undefined || !OBJECT_ID.test(pushed)) return false;
					replace.set(index, { as: { ...entryAt(index), localCommit: pushed }, from: Option.some(item.commit) });
				}
				yield* drain([{ kind: "rebuild", replace }]);
				return ledger.file().retired.length === 0;
			}),
		done: () => {
			const sorted = (values: ReadonlySet<string>) => [...values].sort();
			return {
				outcomes,
				saved: sorted(saved),
				unapplied: sorted(unapplied),
				// A backup this run kept is news in `saved`, never also a leftover of a later move.
				leftover: sorted(leftover).filter((name) => !saved.has(name)),
				overwrittenGenerated: sorted(overwritten),
			};
		},
	};
};

/** What a drop that switches nothing records from: no new local commit, nothing conflicted. */
const emptyResult: CheckoutResult = {
	withdrawn: Option.none(),
	dropped: [],
	localCommits: [],
	conflicted: [],
	baselines: [],
	notCarried: [],
	overwrittenGenerated: [],
	onFollowed: false,
	saved: [],
	unapplied: [],
	leftover: [],
};
