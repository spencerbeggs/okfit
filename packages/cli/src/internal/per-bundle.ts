import { CliExit } from "@effected/cli-kit";
import type { BundleEntry, BundleSet } from "@okfit/engine";
import { Console, Effect, Path, Result } from "effect";
import { bundleHeading } from "./bundle-set.js";

/**
 * Runs `run` for each of `entries` in order and prints what it gave, under a heading when there are several bundles.
 *
 * @remarks
 * One bundle's typed failure is that bundle's outcome: `onFailure` renders it (after the bundle's heading) and returns
 * the exit code it deserves, which goes to `CliExit.set`, and the later bundles still run. `CliExit` keeps the highest
 * code set, so the process exits with the highest code of any bundle once all have run; a code of `0` changes nothing.
 * A defect is not caught, and neither is an interrupt. With a single entry nothing is printed that the command did not
 * print before. The heading is `bundleHeading`, which is already one clean line.
 *
 * `run` must not print: the heading is written after `run` and before `print` or `onFailure`, so anything `run` prints
 * would land above its own bundle's heading.
 *
 * @internal
 */
export const perBundle = <A, E, R, RPrint = never, RFail = never>(input: {
	readonly set: BundleSet;
	readonly entries: ReadonlyArray<BundleEntry>;
	readonly run: (entry: BundleEntry) => Effect.Effect<A, E, R>;
	readonly print: (entry: BundleEntry, result: A) => Effect.Effect<void, never, RPrint>;
	readonly onFailure: (entry: BundleEntry, error: E) => Effect.Effect<number, never, RFail>;
}): Effect.Effect<void, never, R | RPrint | RFail | Path.Path | CliExit> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const grouped = input.entries.length > 1;
		for (const entry of input.entries) {
			const outcome = yield* Effect.result(input.run(entry));
			if (grouped) yield* Console.log(bundleHeading(input.set, entry, path));
			if (Result.isSuccess(outcome)) {
				yield* input.print(entry, outcome.success);
			} else {
				yield* CliExit.set(yield* input.onFailure(entry, outcome.failure));
			}
		}
	});
