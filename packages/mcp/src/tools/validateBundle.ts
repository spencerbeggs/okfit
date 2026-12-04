import { ErrorText } from "@effected/kit";
import { ToolRefusal } from "@effected/mcp-kit";
import type { Distribution } from "@okfit/engine";
import { DocumentPathError, collectSet, forDiagnostics, provideDocuments, runSet, setEnvelope } from "@okfit/engine";
import { Effect, Option } from "effect";
import { Tool } from "effect/ai";
import { McpToolError } from "../errors.js";
import { conflictingInputs, isBundleRefusal } from "../internal/bundleRefusal.js";
import { resolveNow } from "../internal/resolveNow.js";
import { OwnBundleLoaded, resolveSet, selectEntry } from "../internal/servedSet.js";
import type { ValidateBundleParams } from "../schema/tools.js";
import { ValidateBundleParams as Params, ValidateBundleSuccess } from "../schema/tools.js";
import { MCP_VERSION } from "../version.js";

const DESCRIPTION =
	'Returns the report `okfit validate --format json` prints: each diagnostic, the summary, the exit code and a bundles array. bundle picks the bundle (default the project\'s own); all: true reports every bundle, each finding naming its bundle (not with bundle or documents). target "0.3" adds migrate diagnostics. documents: [{ path, text }] stand in for disk (nothing is written).';

/**
 * No `dependencies`: since Effect 4.1 a declared dependency becomes a
 * per-request `McpRequest<"Requires", S>` requirement. The platform services
 * the handler needs are captured once when `ToolsLayer` builds instead
 * (`toolkit.ts`), so the handler's own requirement channel is `never`.
 *
 * `Git`, `GitHistory` and `Digest` reach the handler the same way: B3
 * widened `run()`'s requirement channel so it can run `Provenance.lint`'s
 * `generated-at-drift` check (S-8, S-16) and its body-digest tier (issue
 * #19). `server.ts`'s `ServerLayer` builds `Git`/`GitHistory` from the
 * `ChildProcessSpawner` `@okfit/engine`'s `OkfitPlatform` supplies, which
 * also merges `NodeCrypto.layerDigest` beside `NodeServices.layer`.
 *
 * @public
 */
export const validateBundle = Tool.make("validate_bundle", {
	description: DESCRIPTION,
	parameters: Params,
	success: ValidateBundleSuccess,
	failure: McpToolError,
})
	.annotate(Tool.Title, "Validate the bundle")
	.annotate(Tool.Readonly, true)
	.annotate(Tool.Idempotent, true)
	.annotate(Tool.OpenWorld, false);

/**
 * Resolves the set and runs the engine's `runSet` over the one chosen bundle (or, with `all`, every bundle of the set),
 * as the CLI's `validate` does, so the references into the other bundles are checked and every finding reads as the
 * CLI's does. The envelope is the engine's `setEnvelope` over `collectSet`, the one builder the CLI's `--format json`
 * calls too. A selection the set cannot answer is a refusal envelope on the success channel; the project's own bundle
 * declared but absent, a config that will not load and a bundle that fails to load stay a `ToolRefusal`. `success` is
 * `JsonEnvelope`, imported from `@okfit/engine` and used verbatim (N-35's own carve-out: data reuse, not envelope
 * reuse); `JsonErrorEnvelope` is never returned -- that is the CLI's stdout convention for an exit-3 infrastructure
 * failure, and here that failure is a typed `McpToolError` instead, so `forDiagnostics`' `0 | 1 | 2` result is always
 * reachable. `okfitVersion` is `MCP_VERSION`, not `CLI_VERSION` (J-2): the field names the package that produced the
 * report, and `producer` says which package that is so a reader comparing this report with `okfit validate --format
 * json` does not read the two versions as drift (okfit #75). `distribution` is whatever `ServerLayer` was given
 * (okfit #137) -- `null` unless the launching bin came through `@okfit/plugin`. A bundle named alone is `named`, so the
 * findings of the set itself are left out, as for `okfit validate --bundle`.
 *
 * @public
 */
export const handleValidateBundle = (projectRoot: string, params: ValidateBundleParams, distribution?: Distribution) =>
	Effect.gen(function* () {
		const all = params.all === true;
		if (all && params.bundle !== undefined) return conflictingInputs(["all", "bundle"]);
		if (all && params.documents !== undefined) return conflictingInputs(["all", "documents"]);
		const set = yield* resolveSet(projectRoot);
		// The entry says which declared checkout (if any) holds the bundle: the git trust `runSet` reads it under.
		const chosen = all ? undefined : yield* selectEntry(set, params.bundle);
		if (chosen !== undefined && isBundleRefusal(chosen)) return chosen;
		const bundles = chosen === undefined ? set.bundles : [chosen];
		const now = yield* resolveNow(params.now);
		const nameOf = (root: string) => set.bundles.find((entry) => entry.root === root)?.name;
		const result = yield* runSet({
			set,
			bundles,
			now,
			// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
			...(params.target === undefined ? {} : { target: params.target }),
		}).pipe(
			provideDocuments(chosen === undefined ? set.projectRoot : chosen.root, params.documents ?? []),
			Effect.mapError((cause) => {
				if (cause instanceof DocumentPathError) {
					const remediation = {
						hint: "Give each document path relative to the bundle root, in posix form, naming a .md file once (for example metrics/churn.md).",
					};
					return ToolRefusal.refuse(cause.message, remediation);
				}
				// A bundle that fails to load names its root; say which bundle that is.
				const root = "root" in cause && typeof cause.root === "string" ? cause.root : undefined;
				const name = root === undefined ? undefined : nameOf(root);
				const remediation = {
					hint:
						root === undefined
							? "Call the tool again; if it keeps failing, check the project's config and the bundle's files."
							: `The bundle root "${root}" does not exist or could not be read; check the config's [bundle].path, or run \`okfit init\`, or the checkout holding the bundle.`,
				};
				return ToolRefusal.refuse(
					name === undefined ? ErrorText.describe(cause) : `bundle "${name}": ${ErrorText.describe(cause)}`,
					remediation,
				);
			}),
		);
		// The own bundle's run already loaded it: tell the server, so a concept added since boot is listed. Stand-in
		// documents are not on disk, so a run that was given any never reports a bundle that includes them.
		if (params.documents === undefined) {
			const ownName = Option.map(set.own, (own) => own.name);
			const ownRun = result.runs.find((run) => Option.isSome(ownName) && run.entry.name === ownName.value);
			if (ownRun !== undefined && Option.isSome(ownRun.result))
				yield* (yield* OwnBundleLoaded)(ownRun.result.value.bundle);
		}
		// Naming one bundle asks about that bundle only, so the findings of the set itself are left out.
		const collected = collectSet({ ...result, issues: all ? result.issues : [] });
		return setEnvelope({
			okfitVersion: MCP_VERSION,
			producer: "@okfit/mcp",
			set,
			result,
			collected,
			diagnostics: collected.diagnostics,
			exitCode: forDiagnostics(collected.diagnostics),
			// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
			...(params.target === undefined ? {} : { target: params.target }),
			...(distribution === undefined ? {} : { distribution }),
		});
	});
