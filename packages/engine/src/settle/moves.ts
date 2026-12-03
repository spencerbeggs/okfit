import { Git } from "@effected/git";
import { Effect, Option, Result } from "effect";
import { OBJECT_ID, inCheckout, printable } from "../submit/edits.js";
import type { InFlightEntry } from "../submit/inflight.js";
import type { CheckoutPlan, CheckoutResult } from "./checkout.js";
import { CheckoutNotBuilt, dropPatchPathFor, patchPathFor, rebuildCheckout } from "./checkout.js";
import type { SettleRun, Step } from "./entry.js";
import { shownPr, shownTopic } from "./entry.js";
import type { SettleOutcome } from "./outcome.js";
import { REASONS } from "./outcome.js";

/**
 * One switch of the checkout: entries dropped, every merged entry landed at once, one withdrawn, one resolved, or every
 * entry kept and rebuilt with one of them read as `as` (submit's update of a pull request: `as` names the pushed commit
 * as the change its new local commit is built from).
 */
type Move =
	| { readonly kind: "drop"; readonly indexes: ReadonlyArray<number> }
	| { readonly kind: "rebuild"; readonly index: number; readonly as: InFlightEntry }
	| { readonly kind: "land"; readonly indexes: ReadonlyArray<number> }
	| { readonly kind: "withdraw"; readonly index: number }
	| {
			readonly kind: "resolve";
			readonly index: number;
			readonly paths: ReadonlyArray<string>;
			readonly reason: string;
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
	move.kind === "land" || move.kind === "drop" ? move.indexes : [move.index];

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
	 * Rebuilds the checkout keeping every entry, the one at `index` built from `as`; an entry that no longer carries is
	 * resolved in the same run. Only a failure leaves an outcome for `index` (`Failed`).
	 */
	readonly rebuild: (
		index: number,
		as: InFlightEntry,
	) => Effect.Effect<void, never, Effect.Services<ReturnType<typeof rebuildCheckout>>>;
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

	/**
	 * The entry at `index` as every move plans it. The invariant every successful move keeps: each entry's change is in
	 * a recorded local commit `HEAD` holds, or it is working edits. An entry whose `localCommit` is `""` while a commit
	 * of its topic is retired (a submit pushed its change and could not move the checkout) has its change in neither
	 * the working edits nor a commit of its own: the retired commit holds the old version and the pull request's pushed
	 * commit the current one. It is planned as built from that pushed commit (a validated object id, in the object store
	 * since the submit made it), so the rebuilt checkout holds its change as a local commit and the retired commit can go.
	 */
	const plannedAt = (index: number): InFlightEntry => {
		const entry = entryAt(index);
		if (entry.localCommit !== "") return entry;
		const pushed = Option.getOrUndefined(entry.pushedCommit);
		const retired = ledger.file().retired.some((item) => item.topic === entry.topic);
		return retired && pushed !== undefined && OBJECT_ID.test(pushed) ? { ...entry, localCommit: pushed } : entry;
	};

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
						// Its new local commit is written with the kept ones above; nothing else changes.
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
			// A retired commit stays recorded only while the rebuilt HEAD's history still holds it.
			const held = yield* historyOf(job);
			yield* ledger.keepRetired((commit) => held === undefined || held.has(commit));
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
				keep: keep.map((index) => (move.kind === "rebuild" && index === move.index ? move.as : plannedAt(index))),
				marked: move.kind === "resolve" ? Option.some(plannedAt(move.index)) : Option.none(),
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
				queue.push({ kind: "resolve", index, paths: [], reason: REASONS.notCarried });
			}
		});

	const drain = (queue: Array<Move>) =>
		Effect.gen(function* () {
			while (queue.length > 0) yield* make(queue.shift() as Move, queue);
		});

	return {
		drop: (indexes) => (indexes.length === 0 ? Effect.void : drain([{ kind: "drop", indexes }])),
		run: (steps) => drain(movesOf(steps)),
		rebuild: (index, as) => drain([{ kind: "rebuild", index, as }]),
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

/**
 * Every commit `HEAD`'s history holds beyond the base (`base..HEAD`, by object id), read after a switch; `undefined`
 * when it cannot be read, which keeps every retired commit recorded.
 */
const historyOf = (job: SettleRun["job"]) =>
	Effect.gen(function* () {
		const git = yield* Git;
		const head = yield* git.revParse(job.dir, "HEAD");
		if (!OBJECT_ID.test(head)) return undefined;
		return new Set(yield* git.revList(job.dir, `${job.base}..${head}`));
	}).pipe(
		inCheckout,
		Effect.orElseSucceed(() => undefined),
	);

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
