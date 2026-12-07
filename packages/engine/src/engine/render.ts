import { LineIndex } from "@effected/source";
import { DiagnosticRange, OkfitConfig } from "@okfit/core";
import { Option } from "effect";
import type { RenderedDiagnostic } from "../render/sort.js";
import { collect, sort } from "../render/sort.js";
import { FILE_START, withFallbackRange } from "../session/range.js";
import type { StepResult } from "./bundleStep.js";
import type { Rejection } from "./configFiles.js";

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

/**
 * A rejection as the one diagnostic a front end shows on the file: `file` the absolute path, `source: "core.lint"`,
 * `message` and `range` the rejection's (a rejection with no range points at the start of the file, as the session
 * points a finding that names no place). Roles `project` and `local`: `code: "config-invalid"`, `severity: "error"`.
 * Role `bundle`: `code: "bundle-config-invalid"` at the default severity of that code, and no diagnostic when that is
 * `"off"`.
 *
 * @internal
 */
export const rejectionDiagnostics = (rejection: Option.Option<Rejection>): ReadonlyArray<RenderedDiagnostic> => {
	if (Option.isNone(rejection)) return [];
	const { path, role, text, message, range } = rejection.value;
	const severity =
		role === "bundle" ? OkfitConfig.severityFor(OkfitConfig.DEFAULTS, "bundle-config-invalid") : ("error" as const);
	if (severity === "off") return [];
	return [
		{
			source: "core.lint",
			file: path,
			range: Option.match(range, {
				onNone: () => FILE_START,
				onSome: (span) => {
					const { offset, length } = LineIndex.make(text).rangeOf(span);
					return DiagnosticRange.make({ offset, length, line: span.start.line, character: span.start.character });
				},
			}),
			code: role === "bundle" ? "bundle-config-invalid" : "config-invalid",
			severity,
			message,
		},
	];
};
