import { OkfVersion } from "@okfit/core";
import type { BundleSet, Distribution, JsonFixes, SetRunResult } from "@okfit/engine";
import { collectSet, forDiagnostics, json } from "@okfit/engine";
import { Effect, Option } from "effect";
import { CLI_VERSION } from "../version.js";
import { scopeSet } from "./bundle-set.js";

/**
 * What `validate` and `lint` report about a set run: the findings (narrowed to the positional targets, conformance
 * dropped for `lint`), the exit code over them, and the collected `bundles` array.
 *
 * @remarks
 * Naming a bundle asks about that bundle only, so the findings of the set itself are left out.
 *
 * @internal
 */
export const reportOf = (options: {
	readonly result: SetRunResult;
	readonly named: boolean;
	readonly targets: ReadonlyArray<string>;
	readonly cwd: string;
	/** `lint` reports the lint and profile tiers only. */
	readonly withoutConformance?: boolean;
}) =>
	Effect.gen(function* () {
		const collected = collectSet({ ...options.result, issues: options.named ? [] : options.result.issues });
		const ran = options.result.runs.flatMap((run) =>
			Option.isSome(run.result) ? [{ name: run.entry.name, bundle: run.result.value.bundle }] : [],
		);
		const diagnostics = yield* scopeSet(
			options.withoutConformance === true
				? collected.diagnostics.filter((d) => d.source !== "core.conformance")
				: collected.diagnostics,
			options.targets,
			ran,
			options.cwd,
		);
		return { collected, diagnostics, code: forDiagnostics(diagnostics) };
	});

/**
 * The JSON envelope of a `validate` or `lint` run. One bundle in the run: its root, profile and OKF version, as for a
 * single-bundle project; several: the project root and nulls.
 *
 * @internal
 */
export const reportEnvelope = (options: {
	readonly set: BundleSet;
	readonly result: SetRunResult;
	readonly report: Effect.Success<ReturnType<typeof reportOf>>;
	readonly distribution: Option.Option<Distribution>;
	readonly target?: string;
	readonly fixes?: JsonFixes;
}) => {
	const { set, result, report } = options;
	const sole = result.runs.length === 1 ? result.runs[0] : undefined;
	const soleResult = sole === undefined ? undefined : Option.getOrUndefined(sole.result);
	return json({
		okfitVersion: CLI_VERSION,
		producer: "okfit",
		okfVersion: soleResult === undefined ? null : Option.getOrNull(OkfVersion.declared(soleResult.bundle)),
		root: sole === undefined ? set.projectRoot : sole.entry.root,
		profile:
			soleResult === undefined || sole === undefined
				? null
				: Option.match(sole.entry.profile, { onNone: () => null, onSome: (p) => p.name }),
		exitCode: report.code,
		concepts: report.collected.concepts,
		diagnostics: report.diagnostics,
		bundles: report.collected.bundles,
		configSources: set.sources,
		// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
		...(options.target === undefined ? {} : { target: options.target }),
		...(options.fixes === undefined ? {} : { fixes: options.fixes }),
		...(Option.isSome(options.distribution) ? { distribution: options.distribution.value } : {}),
	});
};
