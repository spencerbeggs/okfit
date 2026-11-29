import { PosixPath } from "@effected/walker";
import { OkfVersion } from "@okfit/core";
import { Option } from "effect";
import type { SetRunResult } from "../validate/runSet.js";
import { diagnosticsOf } from "../validate/runSet.js";
import type { JsonBundle } from "./json.js";
import type { RenderedDiagnostic } from "./sort.js";
import { collect, sort } from "./sort.js";

/**
 * What a JSON envelope needs from a run over a bundle set.
 *
 * @public
 */
export interface CollectedSet {
	/** Every finding of the run, each naming its bundle (none for a finding of the set itself), in `sort` order. */
	readonly diagnostics: ReadonlyArray<RenderedDiagnostic>;
	/** One entry per bundle of the run, in the order of the run. */
	readonly bundles: ReadonlyArray<JsonBundle>;
	/** The concepts of every bundle that ran; `0` for one that is not mounted or invalid. */
	readonly concepts: number;
}

const describeBundle = (
	result: SetRunResult,
	run: SetRunResult["runs"][number],
	concepts: number,
	okfVersion: string | null,
): JsonBundle => {
	const { entry } = run;
	const present = Option.isSome(run.result);
	const path = PosixPath.relative(result.projectRoot, entry.root);
	return {
		name: entry.name,
		path: path === "" ? "." : path,
		access: entry.access,
		state: entry.state,
		declared_in: entry.declaredIn,
		concepts,
		okf_version: okfVersion,
		profile: present ? Option.match(entry.profile, { onNone: () => null, onSome: (p) => p.name }) : null,
	};
};

/**
 * Turns a set run into the pieces of the JSON envelope: the flat, sorted findings with each bundle named, the `bundles`
 * array and the concept total.
 *
 * @remarks
 * A bundle named in the run stamps every finding it has, even when it is the only one, so a consumer never branches on
 * the count. The set's own findings (`SetRunResult.issues`) belong to no bundle and carry no `bundle`. A bundle that
 * is `not-mounted` or `invalid` is listed with `concepts: 0` and `null` for `okf_version` and `profile`; an invalid one
 * still reports its own config finding. The exit code is `forDiagnostics` over `diagnostics`, the worst across bundles.
 *
 * @public
 */
export const collectSet = (result: SetRunResult): CollectedSet => {
	const diagnostics: Array<RenderedDiagnostic> = [...collect([], result.issues, [])];
	const bundles: Array<JsonBundle> = [];
	let concepts = 0;
	for (const run of result.runs) {
		const { entry } = run;
		if (Option.isSome(run.result)) {
			const ran = run.result.value;
			diagnostics.push(
				...collect(ran.report.conformance, ran.report.lint, ran.profileDiagnostics, ran.migration, entry.name),
			);
			concepts += ran.bundle.concepts.size;
			bundles.push(
				describeBundle(result, run, ran.bundle.concepts.size, Option.getOrNull(OkfVersion.declared(ran.bundle))),
			);
		} else {
			diagnostics.push(...collect([], diagnosticsOf(run), [], [], entry.name));
			bundles.push(describeBundle(result, run, 0, null));
		}
	}
	return { diagnostics: sort(diagnostics), bundles, concepts };
};
