import type { RenderedDiagnostic } from "../render/sort.js";
import { collect, sort } from "../render/sort.js";
import { withFallbackRange } from "../session/range.js";
import type { StepResult } from "./bundleStep.js";

/**
 * Every finding of one step as the session renders it: core's two tiers, the profile's, then the migration findings
 * (the step's own list, or the run's when that is empty), range-less ones pointed at their frontmatter, in sorted order.
 * Pure, so it can be a fact's compute.
 *
 * @internal
 */
export const renderDiagnostics = (step: StepResult): ReadonlyArray<RenderedDiagnostic> => {
	const { run } = step;
	const migration = step.migration.length > 0 ? step.migration : run.migration;
	return sort(
		collect(run.report.conformance, run.report.lint, run.profileDiagnostics, migration).map((diagnostic) =>
			withFallbackRange(run.bundle, diagnostic),
		),
	);
};
