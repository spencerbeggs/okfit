import { Effect } from "effect";
import type {
	ConflictedPath,
	InFlightEntry,
	InFlightFile,
	InFlightRecordError,
	RetiredCommit,
} from "../submit/inflight.js";
import { InFlightRecord } from "../submit/inflight.js";

/**
 * The in-flight record of one checkout as a settle run changes it: entries stay at the index they were read at (a
 * removed one leaves its slot empty), and every change is written through `InFlightRecord.write` at once, unless the
 * run only reads (`check`), when it stays in memory.
 *
 * @internal
 */
export interface Ledger {
	/** The entry at `index` now, `undefined` once removed. */
	readonly at: (index: number) => InFlightEntry | undefined;
	/** The indexes still holding an entry, in record order. */
	readonly live: () => ReadonlyArray<number>;
	readonly file: () => InFlightFile;
	readonly update: (index: number, entry: InFlightEntry) => Effect.Effect<void, InFlightRecordError>;
	/** Several updates as one write. */
	readonly updateAll: (
		changes: ReadonlyArray<readonly [index: number, entry: InFlightEntry]>,
	) => Effect.Effect<void, InFlightRecordError>;
	readonly remove: (index: number) => Effect.Effect<void, InFlightRecordError>;
	/**
	 * Adds paths to the record's top-level `conflicted` list (a union, sorted by path); a path already listed keeps the
	 * lower of its two baselines.
	 */
	readonly addConflicted: (paths: ReadonlyArray<ConflictedPath>) => Effect.Effect<void, InFlightRecordError>;
	/** Removes the retired commits of `topics` (their entries' change is in the checkout again); writes on a change. */
	readonly dropRetired: (topics: ReadonlyArray<string>) => Effect.Effect<void, InFlightRecordError>;
}

/** A ledger over `initial`, the record read from `gitDir`; `write: false` keeps every change in memory. */
export const makeLedger = (gitDir: string, initial: InFlightFile, write: boolean) =>
	Effect.gen(function* () {
		const record = yield* InFlightRecord;
		const slots: Array<InFlightEntry | undefined> = [...initial.entries];
		let conflicted: ReadonlyArray<ConflictedPath> = initial.conflicted;
		let retired: ReadonlyArray<RetiredCommit> = initial.retired;
		const file = (): InFlightFile => ({
			entries: slots.filter((entry): entry is InFlightEntry => entry !== undefined),
			conflicted,
			retired,
		});
		const persist = write ? Effect.suspend(() => record.write(gitDir, file())) : Effect.void;
		const ledger: Ledger = {
			at: (index) => slots[index],
			live: () => slots.flatMap((entry, index) => (entry === undefined ? [] : [index])),
			file,
			update: (index, entry) =>
				Effect.suspend(() => {
					slots[index] = entry;
					return persist;
				}),
			updateAll: (changes) =>
				Effect.suspend(() => {
					if (changes.length === 0) return Effect.void;
					for (const [index, entry] of changes) slots[index] = entry;
					return persist;
				}),
			remove: (index) =>
				Effect.suspend(() => {
					slots[index] = undefined;
					return persist;
				}),
			addConflicted: (paths) =>
				Effect.suspend(() => {
					const merged = new Map(conflicted.map((item) => [item.path, item.baseline]));
					for (const { path, baseline } of paths) merged.set(path, Math.min(merged.get(path) ?? baseline, baseline));
					const next = [...merged]
						.map(([path, baseline]) => ({ path, baseline }))
						.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
					const same =
						next.length === conflicted.length &&
						next.every((item, at) => item.path === conflicted[at]?.path && item.baseline === conflicted[at]?.baseline);
					if (same) return Effect.void;
					conflicted = next;
					return persist;
				}),
			dropRetired: (topics) =>
				Effect.suspend(() => {
					const kept = retired.filter((item) => !topics.includes(item.topic));
					if (kept.length === retired.length) return Effect.void;
					retired = kept;
					return persist;
				}),
		};
		return ledger;
	});
