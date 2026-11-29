import type { Git, GitCommandError, UnknownRefError } from "@effected/git";
import type { BundleLoadError, Diagnostic, LoadedBundle } from "@okfit/core";
import { Bundle } from "@okfit/core";
import type { ConceptOutsideRepositoryError, GitHistory, GitHistoryError } from "@okfit/profiles";
import type { DateTime, FileSystem, Path, PlatformError } from "effect";
import { Effect, Option } from "effect";
import type { Digest } from "effect/crypto";
import type { BundleEntry, BundleSet } from "../config/set.js";
import type { ReferenceContext } from "./references.js";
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
	readonly runs: ReadonlyArray<BundleRun>;
	/** `set.issues` unchanged: findings that belong to no bundle. */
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
 * `report.lint`. A `not-mounted` or `invalid` entry is not run and has no result. A bundle that fails to load fails
 * the whole run, as a single bundle does today.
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
	| PlatformError.PlatformError,
	FileSystem.FileSystem | Path.Path | Git | GitHistory | Digest.Digest
> =>
	Effect.gen(function* () {
		// Load every present bundle of the set first, selected or not: a reference may land in a bundle that is not
		// being validated, and it must still read as a concept (and as a local-only one).
		const present = options.set.bundles.filter((entry) => entry.state === "present");
		const loaded = new Map<string, { readonly name: string; readonly bundle: LoadedBundle }>();
		for (const entry of present) {
			loaded.set(entry.root, { name: entry.name, bundle: yield* Bundle.load({ root: entry.root }) });
		}
		const localOnly = new Set(
			options.set.bundles.filter((entry) => entry.declaredIn === "local").map((entry) => entry.name),
		);
		const runs: Array<BundleRun> = [];
		for (const entry of options.bundles) {
			const own = loaded.get(entry.root);
			if (entry.state !== "present" || own === undefined) {
				runs.push({ entry, result: Option.none() });
				continue;
			}
			const references: ReferenceContext = {
				references: entry.references,
				loaded,
				localOnly,
				declaredIn: entry.declaredIn,
			};
			const result = yield* run({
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
			});
			runs.push({
				entry,
				result: Option.some({
					...result,
					report: { ...result.report, lint: [...result.report.lint, ...entry.issues] },
				}),
			});
		}
		return { runs, issues: options.set.issues };
	});
