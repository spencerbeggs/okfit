import { Doc } from "@effected/cli-kit";
import type { OkfitConfig } from "@okfit/core";
import type { BundleEntry, BundleSet } from "@okfit/engine";
import { loadStaleCandidates, repositoryTrustFor, runVerifyIds } from "@okfit/engine";
import type { DateTime } from "effect";
import { Effect } from "effect";
import { humanVerifyBatchDoc } from "../render/verify.js";
import { pickConcepts, readyPlan } from "./verify-picker.js";

/**
 * Issue #228: the interactive half of `okfit stale --verify`. Opens the verify
 * picker over the concepts stale at `now`, then attests the picks and rolls
 * each `stale_after` forward in the same write. Fails `Cancelled` on Esc, `q`,
 * Ctrl-C or a "no" answer, and `NotInteractive` when no screen can mount;
 * writes nothing in either case.
 *
 * @public
 */
export const reverifyStale = (options: {
	/** The set the bundle belongs to, for the picker's headings. */
	readonly set: BundleSet;
	readonly bundleRoot: string;
	readonly projectRoot: string;
	readonly config: OkfitConfig;
	readonly now: DateTime.Utc;
	readonly at: DateTime.Utc;
	readonly dryRun: boolean;
	/** The bundle written into: required, so no route can write without the engine's read-only guard. */
	readonly entry: BundleEntry;
}) =>
	Effect.gen(function* () {
		const { bundleRoot, projectRoot, config } = options;
		const picked = yield* pickConcepts(
			{ set: options.set, at: options.at, now: options.now },
			{
				plan: readyPlan(
					options.entry,
					loadStaleCandidates({ bundleRoot, projectRoot, config, now: options.now, at: options.at }),
				),
				empty: () => "nothing to re-verify: no stale concepts",
				message: "Re-verify which stale concepts?",
			},
		).pipe(repositoryTrustFor(options.entry));
		const first = picked?.bundles[0];
		if (picked === undefined || first === undefined) return;
		const result = yield* runVerifyIds({
			bundleRoot,
			projectRoot,
			config,
			at: options.at,
			now: options.now,
			dryRun: options.dryRun,
			ids: first.ids,
			promote: picked.promote,
			refreshStaleAfter: true,
			entry: options.entry,
		});
		yield* Doc.print(
			humanVerifyBatchDoc({
				by: result.by,
				at: result.at,
				dryRun: result.dryRun,
				verified: result.verified,
				skipped: result.skipped,
			}),
		);
	});
