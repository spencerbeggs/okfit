import { UntrustedText } from "@effected/kit";
/**
 * The findings of a bundle set itself, grouped by the file each is published on.
 *
 * @packageDocumentation
 */

import type { RenderedDiagnostic } from "@okfit/engine";
import { collect, setLevelFindings } from "@okfit/engine";
import type { Path } from "effect";
import { Option } from "effect";

import { isUnder } from "../internal/paths.js";

import type { SetResolution } from "../session/registry.js";

/** The longest set-level message sent: a checkout's refusal names a path and a reason. */
const SET_MESSAGE_CAP = 2000;

/** The key a finding no file can carry is grouped under. */
export const UNPLACED = "";

/**
 * Every set-level finding of `resolution`, grouped by the absolute file it is published on (`""` for a finding no file
 * can carry, which the caller logs).
 *
 * A resolved set contributes `setLevelFindings` and the issues of every `invalid` entry; a failed one a single
 * `config-invalid` error. A finding goes on the file it names when that file (resolved against the set's project root)
 * is under `folder`, otherwise on the consumer's config file (the project source of the set, or the `configPath` a
 * failure names). Every message is one plain line, capped.
 *
 * @internal
 */
export const setReportFor = (
	folder: string,
	resolution: SetResolution,
	path: Path.Path,
): ReadonlyMap<string, ReadonlyArray<RenderedDiagnostic>> => {
	const report = new Map<string, Array<RenderedDiagnostic>>();
	const place = (target: string, finding: RenderedDiagnostic): void => {
		const message = UntrustedText.line(finding.message, { limit: SET_MESSAGE_CAP });
		const list = report.get(target) ?? [];
		list.push({ ...finding, message });
		report.set(target, list);
	};

	if (resolution._tag === "Failed") {
		const target = Option.getOrElse(resolution.configPath, () => UNPLACED);
		place(target, {
			source: "core.lint",
			file: target,
			code: "config-invalid",
			severity: "error",
			message: resolution.message,
		});
		return report;
	}

	const { set } = resolution;
	const consumerConfig = set.sources.find((source) => source.tier === "project")?.path ?? UNPLACED;
	const seen = new Set<string>();
	const findings = [
		...setLevelFindings(set, false),
		...set.bundles.flatMap((entry) => (entry.state === "invalid" ? collect([], entry.issues, [], [], entry.name) : [])),
	];
	for (const finding of findings) {
		const key = `${finding.file}\u0000${finding.code}\u0000${finding.message}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const named = finding.file === "" ? undefined : path.resolve(set.projectRoot, finding.file);
		place(named !== undefined && isUnder(folder, named) ? named : consumerConfig, finding);
	}
	return report;
};
