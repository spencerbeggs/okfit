import { Effect, Option } from "effect";
import { BundleReadOnlyError } from "../errors.js";
import type { BundleEntry } from "./set.js";

/**
 * Lets a write into `entry` proceed only when its access is `read-write`.
 *
 * @remarks
 * Call it before the first write and before any step that changes state elsewhere on the bundle's behalf (staging in
 * git). A `read` bundle fails {@link BundleReadOnlyError} naming the bundle and, when it came from one, its checkout.
 *
 * @public
 */
export const assertWritable = (entry: BundleEntry): Effect.Effect<void, BundleReadOnlyError> =>
	entry.access === "read-write"
		? Effect.void
		: Effect.fail(
				new BundleReadOnlyError({
					bundle: entry.name,
					root: entry.root,
					...(Option.isSome(entry.checkout) ? { checkout: entry.checkout.value } : {}),
				}),
			);

/**
 * Splits `entries` into the bundles a writer may change and the `read` ones it must skip, each in its given order.
 *
 * @public
 */
export const writableOf = (
	entries: ReadonlyArray<BundleEntry>,
): { readonly writable: ReadonlyArray<BundleEntry>; readonly skipped: ReadonlyArray<BundleEntry> } => ({
	writable: entries.filter((entry) => entry.access === "read-write"),
	skipped: entries.filter((entry) => entry.access !== "read-write"),
});

/**
 * The guard each writer runs on its optional `entry`: nothing when no entry was given (every caller before the set
 * existed) or when the run is a dry run, which reports and writes nothing; {@link assertWritable} otherwise.
 *
 * @internal
 */
export const guardWrite = (
	entry: BundleEntry | undefined,
	dryRun: boolean,
): Effect.Effect<void, BundleReadOnlyError> => (entry === undefined || dryRun ? Effect.void : assertWritable(entry));
