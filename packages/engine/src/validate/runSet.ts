import type { Git, GitCommandError, UnknownRefError } from "@effected/git";
import type { BundleLoadError } from "@okfit/core";
import { Diagnostic, OkfitConfig } from "@okfit/core";
import type { ConceptOutsideRepositoryError, GitHistory, GitHistoryError } from "@okfit/profiles";
import { RepositoryConfigRefusedError } from "@okfit/profiles";
import type { DateTime, FileSystem, Path, PlatformError } from "effect";
import { Effect, Option } from "effect";
import type { Digest } from "effect/crypto";
import { localTrackedFindings } from "../config/localTracked.js";
import { repositoryTrustFor } from "../config/repositoryTrust.js";
import type { BundleEntry, BundleSet } from "../config/set.js";
import { plainLine } from "../render/plainLine.js";
import { loadSet, referenceContextFor } from "./references.js";
import type { RunResult } from "./run.js";
import { run } from "./run.js";

/**
 * What to validate: the bundles of `set` that `bundles` names (from `selectBundles`), each by its own rules.
 *
 * @public
 */
export interface SetRunOptions {
	readonly set: BundleSet;
	readonly bundles: ReadonlyArray<BundleEntry>;
	readonly now: DateTime.Utc;
	readonly skipProvenance?: boolean;
	readonly skipUntracked?: boolean;
	readonly target?: string;
}

/**
 * One bundle's run. `result` is `None` for a bundle that is `not-mounted` or `invalid`: it has nothing to validate.
 *
 * @public
 */
export interface BundleRun {
	readonly entry: BundleEntry;
	readonly result: Option.Option<RunResult>;
}

/**
 * The outcome of {@link runSet}: one {@link BundleRun} per requested bundle, in order, and the set's own findings.
 *
 * @public
 */
export interface SetRunResult {
	/** `set.projectRoot`: what a bundle's path is reported relative to. */
	readonly projectRoot: string;
	readonly runs: ReadonlyArray<BundleRun>;
	/** `set.issues` plus the findings of the run itself that belong to no bundle (`config-local-tracked`). */
	readonly issues: ReadonlyArray<Diagnostic>;
}

/**
 * The findings a bundle's run does not already carry: `entry.issues` for an entry with no result (an `invalid` config,
 * which has nothing to validate), and none otherwise, because `runSet` appends them to `report.lint` of a bundle that ran.
 *
 * @public
 */
export const diagnosticsOf = (bundleRun: BundleRun): ReadonlyArray<Diagnostic> =>
	Option.isSome(bundleRun.result) ? [] : bundleRun.entry.issues;

/**
 * Validates the requested bundles of a set by their own config, profile and project root, one after another.
 *
 * @remarks
 * Loads every present bundle of the set, selected or not, so references can land in any of them, then calls {@link run} once per requested present entry and appends the entry's own findings (`config-misplaced-key`) to its
 * `report.lint`. A `not-mounted` or `invalid` entry is not run and has no result. A bundle in a declared checkout whose
 * own git config names a key okfit will not run git under has no result either, and carries one `bundle-config-invalid`
 * finding (at the consumer's severity) naming the bundle and the refused keys, so the other bundles still report. A
 * bundle that fails to load, or a refusal in the consumer's own repository, fails the whole run.
 *
 * @public
 */
export const runSet = (
	options: SetRunOptions,
): Effect.Effect<
	SetRunResult,
	| BundleLoadError
	| GitHistoryError
	| GitCommandError
	| UnknownRefError
	| ConceptOutsideRepositoryError
	| RepositoryConfigRefusedError
	| PlatformError.PlatformError,
	FileSystem.FileSystem | Path.Path | Git | GitHistory | Digest.Digest
> =>
	Effect.gen(function* () {
		// Load every present bundle of the set first, selected or not: a reference may land in a bundle that is not
		// being validated, and it must still read as a concept (and as a local-only one).
		const loadedSet = yield* loadSet(options.set);
		const { loaded } = loadedSet;
		const runs: Array<BundleRun> = [];
		for (const entry of options.bundles) {
			const own = loaded.get(entry.root);
			if (entry.state !== "present" || own === undefined) {
				runs.push({ entry, result: Option.none() });
				continue;
			}
			const references = referenceContextFor(entry, loadedSet);
			// A checkout whose own git config names a refused key is that bundle's finding, never the run's failure: the
			// other bundles still report. A refusal in the consumer's own repository still fails the run.
			const ran = yield* run({
				root: entry.root,
				bundle: own.bundle,
				references,
				projectRoot: entry.projectRoot,
				config: entry.config,
				profile: entry.profile,
				now: options.now,
				configPath: entry.configPath,
				...(options.skipProvenance === undefined ? {} : { skipProvenance: options.skipProvenance }),
				...(options.skipUntracked === undefined ? {} : { skipUntracked: options.skipUntracked }),
				...(options.target === undefined ? {} : { target: options.target }),
			}).pipe(
				repositoryTrustFor(entry),
				Effect.catchTag("RepositoryConfigRefusedError", (refused) =>
					Option.isSome(entry.checkout) ? Effect.succeed(refused) : Effect.fail(refused),
				),
			);
			if (ran instanceof RepositoryConfigRefusedError) {
				const severity = OkfitConfig.severityFor(options.set.config, "bundle-config-invalid");
				const finding =
					severity === "off"
						? []
						: [
								Diagnostic.make({
									file: "",
									code: "bundle-config-invalid",
									severity,
									// The refused key names come from the checkout's own git config: one plain line, like every text from another repository.
									message: plainLine(`bundle "${entry.name}" was not validated: ${ran.message}`),
								}),
							];
				runs.push({ entry: { ...entry, issues: [...entry.issues, ...finding] }, result: Option.none() });
				continue;
			}
			runs.push({
				entry,
				result: Option.some({
					...ran,
					report: { ...ran.report, lint: [...ran.report.lint, ...entry.issues] },
				}),
			});
		}
		// The git tier: asking whether the local file is tracked is provenance, so both skips turn it off.
		const tracked =
			options.skipProvenance === true || options.skipUntracked === true ? [] : yield* localTrackedFindings(options.set);
		return { projectRoot: options.set.projectRoot, runs, issues: [...options.set.issues, ...tracked] };
	});
