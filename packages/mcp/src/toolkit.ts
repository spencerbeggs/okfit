import type { Git } from "@effected/git";
import type { AppDirs, Xdg } from "@effected/xdg";
import type { Distribution } from "@okfit/engine";
import type { GitHistory } from "@okfit/profiles";
import type { FileSystem, Path } from "effect";
import { Effect, Semaphore } from "effect";
import { Toolkit } from "effect/ai";
import type { Digest } from "effect/crypto";
import { applyMigrationFixesTool, handleApplyMigrationFixes } from "./tools/applyMigrationFixes.js";
import { conceptNeighbors, handleConceptNeighbors } from "./tools/conceptNeighbors.js";
import { describeVocabulary, handleDescribeVocabulary } from "./tools/describeVocabulary.js";
import { getConcept, handleGetConcept } from "./tools/getConcept.js";
import { handleListBundles, listBundles } from "./tools/listBundles.js";
import { handleListConcepts, listConcepts } from "./tools/listConcepts.js";
import { handleStaleReport, staleReport } from "./tools/staleReport.js";
import { handleValidateBundle, validateBundle } from "./tools/validateBundle.js";

/**
 * The eight tools: seven read-only (N-10) and `apply_migration_fixes`, which
 * writes the two safe OKF migration fixes. The order here is the tool set's
 * own order; `agents/okf-docs.md`'s `tools:` allowlist mirrors the read
 * tools.
 *
 * @public
 */
export const OkfitToolkit = Toolkit.make(
	listBundles,
	describeVocabulary,
	listConcepts,
	getConcept,
	conceptNeighbors,
	staleReport,
	validateBundle,
	applyMigrationFixesTool,
);

/**
 * The platform services the handlers run on: config and bundle loading
 * (`FileSystem`, `Path`, `AppDirs`, `Xdg`), the body and content digests
 * (`Digest`), and `validate_bundle`'s `generated-at-drift` lint (`Git`,
 * `GitHistory`).
 *
 * @public
 */
export type ToolServices = FileSystem.FileSystem | Path.Path | AppDirs | Xdg | Digest.Digest | Git | GitHistory;

/**
 * The handler layer. `projectRoot` is closed over from the bin (N-21);
 * the bundle itself reloads on every call inside each handler (N-9).
 * `distribution` (okfit #137) is whatever `ServerLayer` was given -- the two
 * handlers that render the CLI's envelope, `validate_bundle` and `stale_report` with `all`, need it.
 *
 * The {@link ToolServices} are captured once, when this layer builds, and
 * provided to every call. Since Effect 4.1 a tool's declared `dependencies`
 * become per-request `McpRequest<"Requires", S>` requirements, which a
 * plain `Layer.provide` no longer meets; these services are fixed for the
 * server's lifetime, so the build-time capture is the shape that fits.
 *
 * @public
 */
export const ToolsLayer = (projectRoot: string, distribution?: Distribution) =>
	OkfitToolkit.toLayer(
		Effect.gen(function* () {
			const services = yield* Effect.context<ToolServices>();
			// One writer at a time: two apply_migration_fixes calls never interleave their plans and writes.
			const lock = yield* Semaphore.make(1);
			const provide = <A, E>(effect: Effect.Effect<A, E, ToolServices>): Effect.Effect<A, E> =>
				Effect.provide(effect, services);
			return {
				list_bundles: () => provide(handleListBundles(projectRoot)),
				describe_vocabulary: (params) => provide(handleDescribeVocabulary(projectRoot, params)),
				list_concepts: (params) => provide(handleListConcepts(projectRoot, params)),
				get_concept: (params) => provide(handleGetConcept(projectRoot, params)),
				concept_neighbors: (params) => provide(handleConceptNeighbors(projectRoot, params)),
				stale_report: (params) => provide(handleStaleReport(projectRoot, params, distribution)),
				validate_bundle: (params) => provide(handleValidateBundle(projectRoot, params, distribution)),
				apply_migration_fixes: (params) => provide(handleApplyMigrationFixes(projectRoot, params, lock)),
			};
		}),
	);
