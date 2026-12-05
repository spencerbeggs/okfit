import { CliExit } from "@effected/cli-kit";
import type { BundleEntry, BundleSet } from "@okfit/engine";
import type { Path } from "effect";
import { Console, Effect, Result } from "effect";
import { bundleHeading } from "./bundle-set.js";

/** What one bundle's `run` gave: the entry as it was given and its success or typed failure. */
interface BundleOutcome<B, A, E> {
	readonly entry: B;
	readonly result: Result.Result<A, E>;
}

/**
 * Runs `run` for each of `entries` in order and prints what it gave, under a heading when there are several bundles.
 *
 * @remarks
 * Stdout is for results. A bundle's result is printed under its `bundleHeading` (already one clean line) when the run
 * covers several bundles, and nothing is printed above it that the command did not print before for one. A bundle
 * that failed has no result, so it has no heading on stdout: `onFailure` renders the failure itself, on stderr, and
 * is handed `heading`, the bundle's heading when the run is grouped (else `undefined`), to print there when the
 * failure belongs under it (a writer that failed) and to leave out when the failure's own line already names the
 * bundle (a bundle refused before it was written). It returns the exit code the failure deserves, which goes to
 * `CliExit.set`, and the later bundles still run. `CliExit` keeps the highest code set, so the process exits with the
 * highest code of any bundle once all have run; a code of `0` changes nothing. A defect is not caught, and neither
 * is an interrupt.
 *
 * It answers each bundle's outcome in order, so a caller that needs them (a JSON report of what each bundle did) reads
 * them from the result rather than collecting them from `print` and `onFailure`.
 *
 * `grouped` overrides the several-entries default for a run whose plan covered more bundles than are written (one
 * bundle picked of several still names itself).
 *
 * `run` must not print: the heading is written after `run` and before `print`, so anything `run` prints would land
 * above its own bundle's heading. The entries may carry more than a `BundleEntry` (a picked bundle's ids): `run`,
 * `print` and `onFailure` get each one back as it was given.
 *
 * @internal
 */
export const perBundle = <B extends BundleEntry, A, E, R, RPrint = never, RFail = never>(input: {
	readonly set: BundleSet;
	readonly entries: ReadonlyArray<B>;
	readonly grouped?: boolean;
	readonly run: (entry: B) => Effect.Effect<A, E, R>;
	readonly print: (entry: B, result: A) => Effect.Effect<void, never, RPrint>;
	readonly onFailure: (entry: B, error: E, heading: string | undefined) => Effect.Effect<number, never, RFail>;
}): Effect.Effect<ReadonlyArray<BundleOutcome<B, A, E>>, never, R | RPrint | RFail | Path.Path | CliExit> =>
	Effect.gen(function* () {
		const grouped = input.grouped ?? input.entries.length > 1;
		const outcomes: Array<BundleOutcome<B, A, E>> = [];
		for (const entry of input.entries) {
			const heading = grouped ? bundleHeading(input.set, entry) : undefined;
			const result = yield* Effect.result(input.run(entry));
			outcomes.push({ entry, result });
			if (Result.isSuccess(result)) {
				if (heading !== undefined) yield* Console.log(heading);
				yield* input.print(entry, result.success);
			} else {
				yield* CliExit.set(yield* input.onFailure(entry, result.failure, heading));
			}
		}
		return outcomes;
	});
