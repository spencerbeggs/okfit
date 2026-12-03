import { Effect, Option, Result } from "effect";
import { printable } from "../submit/edits.js";
import type { InFlightEntry } from "../submit/inflight.js";
import type { CheckoutResult } from "./checkout.js";
import { CheckoutNotBuilt, patchPathFor, rebuildCheckout } from "./checkout.js";
import type { SettleRun, Step } from "./entry.js";
import { shownPr, shownTopic } from "./entry.js";
import type { SettleOutcome } from "./outcome.js";
import { REASONS } from "./outcome.js";

/** One switch of the checkout: every merged entry dropped at once, or one entry withdrawn, or one resolved. */
type Move =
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

const indexesOf = (move: Move): ReadonlyArray<number> => (move.kind === "land" ? move.indexes : [move.index]);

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
 * Makes the checkout moves a foreground run's steps call for, one `rebuildCheckout` each, under the lock the caller
 * holds: Land (the merged entries dropped), Withdraw (the entry saved as a patch and dropped) and Resolve (the entry
 * carried back as working changes with conflict markers, marked `needs-resolution` with an empty `localCommit`).
 *
 * @remarks
 * After each move, in order: every kept entry's new local commit is written to the record, then the moved entry's
 * own change, then the conflicted paths join the record's list. An entry a move could not carry (`notCarried`) is
 * resolved in the same run. A move that fails (`CheckoutNotBuilt`: nothing moved; a `MountGitError` after the switch:
 * the edits are in the work tree) leaves its entries in the record as they were and reports `Failed`; no further move
 * is made in this run. Nothing under the git directory's `okfit-settle/` is ever removed here.
 *
 * @internal
 */
export const runMoves = (run: SettleRun, steps: ReadonlyArray<Step>, recorded: ReadonlySet<string>) =>
	Effect.gen(function* () {
		const { job, ledger, scrub } = run;
		const known = new Set(recorded);
		const outcomes = new Map<number, SettleOutcome>();
		const saved = new Set<string>();
		const unapplied = new Set<string>();
		const leftover = new Set<string>();
		const overwritten = new Set<string>();
		const queue = movesOf(steps);
		let stopped = false;

		const failed = (index: number, operation: string, message: string) => {
			const entry = ledger.at(index);
			outcomes.set(index, {
				_tag: "Failed",
				topic: entry === undefined ? "entry" : shownTopic(entry),
				operation,
				message,
			});
		};

		/** The record's changes after a move switched the checkout. */
		const record = (move: Move, keep: ReadonlyArray<number>, result: CheckoutResult) =>
			Effect.gen(function* () {
				for (const { topic, commit } of result.localCommits) {
					const index = keep.find((at) => ledger.at(at)?.topic === topic);
					const entry = index === undefined ? undefined : ledger.at(index);
					if (index === undefined || entry === undefined) continue;
					known.add(commit);
					yield* ledger.update(index, { ...entry, localCommit: commit });
				}
				for (const index of indexesOf(move)) {
					const entry = ledger.at(index);
					if (entry === undefined) continue;
					const base = { topic: shownTopic(entry), pr: shownPr(entry) };
					if (move.kind === "land") {
						yield* ledger.remove(index);
						outcomes.set(index, { _tag: "Landed", ...base });
					} else if (move.kind === "withdraw") {
						yield* ledger.remove(index);
						const patch = patchPathFor(job.gitDir, entry).slice(job.gitDir.length + 1);
						outcomes.set(index, { _tag: "Withdrawn", ...base, patch: printable(patch) });
					} else {
						const paths = move.paths.length > 0 ? move.paths : result.conflicted.map(printable);
						yield* ledger.update(index, {
							...entry,
							state: "needs-resolution",
							localCommit: "",
							reason: Option.some(move.reason),
							conflictPaths: paths,
						});
						outcomes.set(index, {
							_tag: "NeedsResolution",
							...base,
							reason: move.reason,
							paths,
							check: Option.none(),
						});
					}
				}
				yield* ledger.addConflicted(result.conflicted);
			});

		while (queue.length > 0) {
			const move = queue.shift() as Move;
			const leaving = indexesOf(move);
			if (stopped) {
				for (const index of leaving) {
					failed(
						index,
						"checkout",
						"an earlier checkout move in this run failed, so settle moved nothing more; run settle again",
					);
				}
				continue;
			}
			const keep = ledger.live().filter((index) => !leaving.includes(index));
			const entryAt = (index: number) => ledger.at(index) as InFlightEntry;
			const plan = {
				keep: keep.map(entryAt),
				marked: move.kind === "resolve" ? Option.some(entryAt(move.index)) : Option.none<InFlightEntry>(),
				withdraw:
					move.kind === "withdraw"
						? Option.some({ entry: entryAt(move.index), patchPath: patchPathFor(job.gitDir, entryAt(move.index)) })
						: Option.none(),
				recorded: [...known],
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
				continue;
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
		}
		const sorted = (values: ReadonlySet<string>) => [...values].sort();
		return {
			outcomes,
			saved: sorted(saved),
			unapplied: sorted(unapplied),
			// A backup this run kept is news in `saved`, never also a leftover of a later move.
			leftover: sorted(leftover).filter((name) => !saved.has(name)),
			overwrittenGenerated: sorted(overwritten),
		} satisfies MovesDone;
	});
