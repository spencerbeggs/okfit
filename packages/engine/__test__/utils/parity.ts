import { DateTime, Effect, Option, Path, Runtime, Schema } from "effect";
import { provideConfig } from "../../src/config/layer.js";
import { resolveProjectConfig } from "../../src/config/resolve.js";
import type { BundleSet } from "../../src/config/set.js";
import { resolveBundleSet, selectBundles } from "../../src/config/set.js";
import type { FolderServices } from "../../src/engine/Engine.js";
import { makeForFolders } from "../../src/engine/Engine.js";
import { forDiagnostics } from "../../src/render/exit.js";
import { JsonEnvelope } from "../../src/render/json.js";
import { collectSet, setEnvelope } from "../../src/render/set.js";
import type { SetRunResult } from "../../src/validate/runSet.js";
import { runSet } from "../../src/validate/runSet.js";
import { eventOf } from "./engine.js";
import { added, folderAt } from "./folders.js";
import { commit, git, initRepo } from "./git.js";
import { writeTree } from "./set.js";

/** What both reports are built from: the same shape `validate --format json` takes its options in. */
export interface ReportOptions {
	/** The clock, an ISO instant. */
	readonly now: string;
	/** `--bundle <name>`: only that bundle is acted on, and the set's own findings are left out. */
	readonly bundle?: string;
	/** `--skip-provenance`: the git-backed lints are skipped. */
	readonly skipProvenance?: boolean;
	/** `--target <version>`. */
	readonly target?: string;
}

/**
 * The envelope `okfit validate --format json` prints for a run of `result` over `set`, built exactly as the CLI builds it
 * (`reportOf` then `reportEnvelope`, with no positional targets), minus the keys that name the program: `okfit_version`,
 * `producer` and `distribution`. Both reports go through this one function, so a difference between them is a difference
 * between the two run results.
 */
const envelopeOf = (set: BundleSet, result: SetRunResult, options: ReportOptions) =>
	Effect.gen(function* () {
		const named = options.bundle !== undefined;
		// Naming a bundle asks about that bundle only, so the findings of the set itself are left out.
		const collected = collectSet({ ...result, issues: named ? [] : result.issues }, yield* Path.Path);
		const diagnostics = collected.diagnostics;
		const envelope = setEnvelope({
			okfitVersion: "parity",
			producer: "parity",
			set,
			result,
			collected,
			diagnostics,
			exitCode: forDiagnostics(diagnostics),
			// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
			...(options.target === undefined ? {} : { target: options.target }),
		});
		const {
			okfit_version: _version,
			producer: _producer,
			distribution: _distribution,
			...report
		} = Schema.encodeSync(JsonEnvelope)(envelope);
		return report;
	});

/**
 * `okfit validate --format json`'s envelope through `runSet`, without `okfit_version`, `producer`, `distribution`: the
 * project's config is resolved from `projectRoot`, its bundle set is run whole, and the bundles `selectBundles` picks are
 * reported.
 */
export const referenceReport = (
	projectRoot: string,
	options: ReportOptions,
): Effect.Effect<unknown, unknown, FolderServices> =>
	Effect.gen(function* () {
		const resolved = yield* resolveProjectConfig({
			pathArg: Option.none(),
			explicitConfigPath: Option.none(),
			cwd: projectRoot,
		}).pipe(provideConfig({ explicitConfigPath: Option.none(), discoveryCwd: projectRoot }));
		const set = yield* resolveBundleSet(resolved);
		const selected = yield* selectBundles(set, Option.fromNullishOr(options.bundle));
		const result = yield* runSet({
			set,
			bundles: selected,
			now: DateTime.makeUnsafe(options.now),
			skipProvenance: options.skipProvenance ?? false,
			...(options.target === undefined ? {} : { target: options.target }),
		});
		return yield* envelopeOf(set, result, options);
	});

/**
 * The same envelope built from the engine: `FolderAdded` for the project in one event, then `validate` of the roots of
 * the selected entries in a second, then `setRun` for those entries. `skipProvenance` is the `edit` tier; the engine runs
 * the git-backed lints (`untracked: true`) on the `full` tier, so `referenceReport` passes `runSet` no skip.
 *
 * @remarks
 * The roots are not known before the folder resolves, so the folder is added in its own event (nothing validated), the
 * selection is made over the resolved set, and the second event validates the selected roots. Both events run on the
 * run's tier: the set's own findings (`config-local-tracked`) are published by the event that resolves the folder, which
 * on the `full` tier asks git. A front end that adds a folder and validates in one dispatch gets the same by naming
 * the run's tier on it.
 */
export const engineReport = (
	projectRoot: string,
	options: ReportOptions,
): Effect.Effect<unknown, unknown, FolderServices> =>
	Effect.scoped(
		Effect.gen(function* () {
			const engine = yield* makeForFolders({ untracked: true });
			const now = DateTime.makeUnsafe(options.now);
			const tier = options.skipProvenance === true ? "edit" : "full";
			yield* engine.dispatch({ ...eventOf([added(folderAt(projectRoot))], { tier, validate: "none" }), now });
			const state = Option.getOrUndefined(yield* engine.folder(projectRoot));
			if (state === undefined) return yield* Effect.die(new Error("the engine holds no state for the folder"));
			if (state._tag === "Failed") return yield* Effect.fail(state.error);
			const selected = yield* selectBundles(state.set, Option.fromNullishOr(options.bundle));
			const outcome = yield* engine.dispatch({
				...eventOf([], {
					tier,
					validate: selected.flatMap((entry) => (entry.state === "present" ? [entry.root] : [])),
					...(options.target === undefined ? {} : { target: options.target }),
				}),
				now,
			});
			for (const one of outcome.bundles.values()) if (one._tag === "Failed") return yield* Effect.fail(one.error);
			const result = Option.getOrUndefined(yield* engine.setRun(projectRoot, selected));
			if (result === undefined) return yield* Effect.die(new Error("the engine gave no run for the folder"));
			return yield* envelopeOf(state.set, result, options);
		}),
	);

/** The commit date of every seeded repository: pinned, so no report depends on when the test ran. */
const SEED_DATE = "2026-09-02T00:00:00Z";

/**
 * A real git repository at `dir` whose `origin` is `o/n` (the repository the fixtures' references name): `committed` is
 * written and committed at {@link SEED_DATE}, then `uncommitted` is written and left untracked.
 */
export const seedRepo = (
	dir: string,
	committed: Readonly<Record<string, string>>,
	uncommitted: Readonly<Record<string, string>> = {},
) =>
	Effect.gen(function* () {
		yield* writeTree(dir, committed);
		yield* Effect.sync(() => {
			initRepo(dir);
			git(dir, ["remote", "add", "origin", "https://github.com/o/n.git"]);
			commit(dir, "seed", SEED_DATE);
		});
		yield* writeTree(dir, uncommitted);
	});

/** What two failures must agree on: the tag, the message, and the process exit code the error asks for. */
export const failureOf = (error: unknown) => {
	const read = (key: PropertyKey): unknown =>
		typeof error === "object" && error !== null ? Reflect.get(error, key) : undefined;
	return { tag: read("_tag"), message: read("message"), exitCode: read(Runtime.errorExitCode) };
};

/** Replaces `root` in every string of `value` by `<root>`, so a stored report does not hold a temp path. */
export const withoutRoot = (value: unknown, root: string): unknown => {
	if (typeof value === "string") return value.replaceAll(root, "<root>");
	if (Array.isArray(value)) return value.map((item) => withoutRoot(item, root));
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutRoot(item, root)]));
	}
	return value;
};
