/**
 * How much input a depth-aware test reads: `sample` in the `fast` tier, `full` in every other run (a local run with no
 * tier included).
 *
 * @remarks
 * `vitest.config.ts` sets `OKFIT_TEST_DEPTH` from the tier with `depthOf` in `lib/scripts/test-tiers.ts`, which is
 * where the rule is written; this module only reads it. A test that reads it is named in `DEPTH_AWARE_TESTS` there, so
 * the `release` tier runs it at full depth. A value that is neither `sample` nor `full` throws, so a misspelling cannot
 * quietly run the small depth.
 */
export type TestDepth = "sample" | "full";

/** The depth of this run. */
export const testDepth = (): TestDepth => {
	const raw = process.env.OKFIT_TEST_DEPTH;
	if (raw === undefined || raw === "full") return "full";
	if (raw === "sample") return "sample";
	throw new Error(`OKFIT_TEST_DEPTH must be "sample" or "full", got ${JSON.stringify(raw)}`);
};
