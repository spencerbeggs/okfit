import { Git } from "@effected/git";
import { Diagnostic, OkfitConfig } from "@okfit/core";
import { Effect, Path } from "effect";
import type { BundleSet } from "./set.js";

/**
 * `config-local-tracked`: git lists the local config file in its index, so the bundles private to this machine are on
 * their way into the repository. A finding of the set itself, not of any bundle.
 *
 * @remarks
 * Asks the kit's `Git` from the file's own directory whether the `local`-tier source of `set` is tracked. An
 * unanswerable question (not a repository, git missing) is no finding, and so is a run with no local file. The severity
 * comes from the consumer's effective config (`set.config`, whose `[lint]` is the consumer's whether or not it has a
 * `[bundle]` of its own); `off` omits the finding.
 *
 * @public
 */
export const localTrackedFindings = (
	set: BundleSet,
): Effect.Effect<ReadonlyArray<Diagnostic>, never, Git | Path.Path> =>
	Effect.gen(function* () {
		const local = set.sources.find((source) => source.tier === "local");
		if (local === undefined) return [];
		const severity = OkfitConfig.severityFor(set.config, "config-local-tracked");
		if (severity === "off") return [];
		const path = yield* Path.Path;
		const git = yield* Git;
		const entries = yield* git
			.lsFiles(path.dirname(local.path), { pathspec: [path.basename(local.path)] })
			.pipe(Effect.orElseSucceed(() => []));
		if (entries.length === 0) return [];
		const file = path.relative(set.projectRoot, local.path);
		return [
			Diagnostic.make({
				file,
				code: "config-local-tracked",
				severity,
				message: `${file} is tracked by git, but it names bundles private to this machine; untrack it (git rm --cached ${file}) and add it to .gitignore`,
			}),
		];
	});
