import { ToolRefusal } from "@effected/mcp-kit";
import { OkfVersion } from "@okfit/core";
import type { Distribution } from "@okfit/engine";
import {
	DocumentPathError,
	JsonEnvelope,
	collect,
	forDiagnostics,
	json,
	provideDocuments,
	repositoryTrustFor,
	run,
} from "@okfit/engine";
import { Effect, Option } from "effect";
import { Tool } from "effect/ai";
import { McpToolError } from "../errors.js";
import { isBundleRefusal, toToolRefusal } from "../internal/bundleRefusal.js";
import { resolveNow } from "../internal/resolveNow.js";
import { resolveSet, selectEntry } from "../internal/servedSet.js";
import type { ValidateBundleParams } from "../schema/tools.js";
import { ValidateBundleParams as Params } from "../schema/tools.js";
import { MCP_VERSION } from "../version.js";

const DESCRIPTION =
	"Returns the report `okfit validate --format json` prints, unchanged: each diagnostic's file, code, severity, message and range, the summary counts and the CLI's exit code. Call it after editing any concept file. Optional target \"0.3\" adds migrate diagnostics (never in exit_code). Optional documents: [{ path, text }] (bundle-relative) stand in for disk, a new file included; nothing is written.";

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
	success: JsonEnvelope,
	failure: McpToolError,
})
	.annotate(Tool.Title, "Validate the bundle")
	.annotate(Tool.Readonly, true)
	.annotate(Tool.Idempotent, true)
	.annotate(Tool.OpenWorld, false);

/**
 * This tool does not call `loadContext`: `run()` calls `Bundle.load`
 * itself (`packages/engine/src/validate/run.ts:52-56`), so routing through
 * `loadContext` would load the bundle twice. It resolves the set and selects
 * the default bundle, and keeps its root, `config` **and** `profile` --
 * `run()` needs the profile. It has no `bundle` input yet, so a refusal to
 * choose one is a refused call. `success` is `JsonEnvelope`, imported from `@okfit/engine` and used
 * verbatim (N-35's own carve-out: data reuse, not envelope reuse);
 * `JsonErrorEnvelope` is never returned — that is the CLI's stdout
 * convention for an exit-3 infrastructure failure, and here that failure is
 * a typed `McpToolError` instead, so `forDiagnostics`' `0 | 1 | 2` result is
 * always reachable. `okfitVersion` is `MCP_VERSION`, not `CLI_VERSION`
 * (J-2): the field names the package that produced the report, and
 * `producer` says which package that is so a reader comparing this report
 * with `okfit validate --format json` does not read the two versions as
 * drift (okfit #75). `distribution` is whatever `ServerLayer` was given
 * (okfit #137) -- `null` unless the launching bin came through
 * `@okfit/plugin`.
 *
 * @public
 */
export const handleValidateBundle = (projectRoot: string, params: ValidateBundleParams, distribution?: Distribution) =>
	Effect.gen(function* () {
		// The entry says which declared checkout (if any) holds the bundle: the git trust its reads run under.
		const entry = yield* selectEntry(yield* resolveSet(projectRoot), undefined);
		if (isBundleRefusal(entry)) return yield* toToolRefusal(entry);
		const now = yield* resolveNow(params.now);
		const result = yield* run({
			root: entry.root,
			projectRoot: entry.projectRoot,
			config: entry.config,
			profile: entry.profile,
			now,
			configPath: entry.configPath,
			// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
			...(params.target === undefined ? {} : { target: params.target }),
		}).pipe(
			repositoryTrustFor(entry),
			provideDocuments(entry.root, params.documents ?? []),
			Effect.mapError((cause) => {
				if (cause instanceof DocumentPathError) {
					const remediation = {
						hint: "Give each document path relative to the bundle root, in posix form, naming a .md file once (for example metrics/churn.md).",
					};
					return ToolRefusal.refuse(cause.message, remediation);
				}
				const remediation = {
					hint: `The bundle root "${entry.root}" does not exist or could not be read; check the config's [bundle].path, or run \`okfit init\`.`,
				};
				return ToolRefusal.refuse(cause.message, remediation);
			}),
		);
		const diagnostics = collect(
			result.report.conformance,
			result.report.lint,
			result.profileDiagnostics,
			result.migration,
		);
		const code = forDiagnostics(diagnostics);
		return json({
			okfitVersion: MCP_VERSION,
			producer: "@okfit/mcp",
			okfVersion: Option.getOrNull(OkfVersion.declared(result.bundle)),
			root: entry.root,
			profile: Option.match(entry.profile, { onNone: () => null, onSome: (profile) => profile.name }),
			exitCode: code,
			concepts: result.bundle.concepts.size,
			diagnostics,
			// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
			...(params.target === undefined ? {} : { target: params.target }),
			...(distribution === undefined ? {} : { distribution }),
		});
	});
