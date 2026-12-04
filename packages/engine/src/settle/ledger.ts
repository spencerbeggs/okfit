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
	/** Adds commits a rebuild made to the record's `built` list, before its switch; writes on a change. */
	readonly addBuilt: (commits: ReadonlyArray<string>) => Effect.Effect<void, InFlightRecordError>;
	/** Removes `commits` from `built` (a move that stopped before its switch); writes on a change. */
	readonly removeBuilt: (commits: ReadonlyArray<string>) => Effect.Effect<void, InFlightRecordError>;
	/** Empties `built` once a move's switch and record write are done; writes on a change. */
	readonly clearBuilt: () => Effect.Effect<void, InFlightRecordError>;
}

/** A ledger over `initial`, the record read from `gitDir`; `write: false` keeps every change in memory. */
export const makeLedger = (gitDir: string, initial: InFlightFile, write: boolean) =>
	Effect.gen(function* () {
		const record = yield* InFlightRecord;
		const slots: Array<InFlightEntry | undefined> = [...initial.entries];
		let conflicted: ReadonlyArray<ConflictedPath> = initial.conflicted;
		let retired: ReadonlyArray<RetiredCommit> = initial.retired;
		let built: ReadonlyArray<string> = initial.built;
		const file = (): InFlightFile => ({
			entries: slots.filter((entry): entry is InFlightEntry => entry !== undefined),
			conflicted,
			retired,
			built,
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
			addBuilt: (commits) =>
				Effect.suspend(() => {
					const added = commits.filter((commit) => !built.includes(commit));
					if (added.length === 0) return Effect.void;
					built = [...built, ...added];
					return persist;
				}),
			removeBuilt: (commits) =>
				Effect.suspend(() => {
					const kept = built.filter((commit) => !commits.includes(commit));
					if (kept.length === built.length) return Effect.void;
					built = kept;
					return persist;
				}),
			clearBuilt: () =>
				Effect.suspend(() => {
					if (built.length === 0) return Effect.void;
					built = [];
					return persist;
				}),
		};
		return ledger;
	});
