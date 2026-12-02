import { ErrorText } from "@effected/kit";
import { ToolRefusal } from "@effected/mcp-kit";
import type { AppDirs, Xdg } from "@effected/xdg";
import type { LoadedBundle, OkfitConfig } from "@okfit/core";
import { Bundle } from "@okfit/core";
import type { OwnBundlePlacement, ResolvedProjectConfig } from "@okfit/engine";
import { describesOwnBundle, placeOwnBundle, provideConfig, resolveProjectConfig } from "@okfit/engine";
import type { FileSystem, Path } from "effect";
import { Effect, Option } from "effect";

const CONFIG_HINT =
	"Check the project's .okfit.toml, okfit.toml, or .config/okfit.toml for a syntax or schema error; remove it to fall back to defaults.";

const NO_OWN_BUNDLE =
	"This project's config describes a bundle set with no bundle of its own (no [bundle] table), and this server serves one bundle.";
const NO_OWN_BUNDLE_HINT =
	"Run okfit-mcp from inside a bundle's own project, or use the okfit CLI (okfit validate, okfit graph, okfit context), which acts on a bundle set.";

const PLACEMENT_HINT =
	"The project's [bundle] path goes through a link stored in a declared checkout that leaves it; point [bundle] path at the bundle's own directory, or fix the checkout's link.";

/**
 * Config resolution and the boundary rule's placement of the `[bundle]` bundle, with every failure collapsed to a
 * `ToolRefusal`: a bundle whose path a declared checkout's link leads out of is refused before anything of it is
 * stat'ed, loaded or written (the same rule the CLI's bundle set applies).
 *
 * @internal
 */
export const resolveServed = (
	projectRoot: string,
): Effect.Effect<
	{ readonly resolved: ResolvedProjectConfig; readonly placement: OwnBundlePlacement },
	ToolRefusal,
	FileSystem.FileSystem | Path.Path | AppDirs | Xdg
> =>
	Effect.gen(function* () {
		const resolved = yield* resolveProjectConfig({
			pathArg: Option.none(),
			explicitConfigPath: Option.none(),
			cwd: projectRoot,
		}).pipe(
			provideConfig({ explicitConfigPath: Option.none(), discoveryCwd: projectRoot }),
			Effect.mapError((cause) => {
				const remediation = { hint: CONFIG_HINT, suggestedTool: "describe_vocabulary" };
				return ToolRefusal.refuse(ErrorText.describe(cause), remediation);
			}),
			// A set with no [bundle] table has no bundle for this server to serve: refuse as every other "no bundle here"
			// does, rather than fall back to the default `okf/` the config no longer implies.
			Effect.filterOrFail(describesOwnBundle, () => ToolRefusal.refuse(NO_OWN_BUNDLE, { hint: NO_OWN_BUNDLE_HINT })),
		);
		const placement = yield* placeOwnBundle(resolved).pipe(
			Effect.mapError((cause) => ToolRefusal.refuse(ErrorText.describe(cause), { hint: CONFIG_HINT })),
		);
		if (placement.state === "invalid") {
			return yield* ToolRefusal.refuse(placement.issues[0]?.message ?? "the bundle's path leaves a checkout", {
				hint: PLACEMENT_HINT,
			});
		}
		return { resolved, placement };
	});

/**
 * Config resolution alone, with every failure collapsed to a `ToolRefusal`.
 * `describe_vocabulary` uses this (`validate_bundle` uses {@link resolveServed} for the placement); every other tool
 * goes through {@link loadToolContext}.
 *
 * The requirement union (`FileSystem.FileSystem | Path.Path | AppDirs | Xdg`)
 * is inlined here rather than named, so API Extractor never needs a local
 * type alias exported from the package's entry point (K-32-adjacent; a
 * private `ToolServices` alias failed `ae-forgotten-export` at the entry
 * point in this task's own build).
 *
 * @internal
 */
export const resolveConfigOnly = (
	projectRoot: string,
): Effect.Effect<ResolvedProjectConfig, ToolRefusal, FileSystem.FileSystem | Path.Path | AppDirs | Xdg> =>
	Effect.map(resolveServed(projectRoot), (served) => served.resolved);

/** Everything a tool needs about the project, reloaded on every call (N-9). @internal */
export interface ToolContext {
	readonly projectRoot: string;
	readonly bundleRoot: string;
	readonly config: OkfitConfig;
	readonly profile: ResolvedProjectConfig["profile"];
	readonly bundle: LoadedBundle;
	/** `read` when a declared checkout with `access = "read"` contains the bundle: the write tool refuses it. */
	readonly access: OwnBundlePlacement["access"];
}

/**
 * Resolve config and load the bundle, fresh, for one tool call (N-9). No
 * cache and no `reload` tool: correct under mid-session edits, trivially
 * testable, and the bundles in scope are small.
 *
 * @internal
 */
export const loadToolContext = (
	projectRoot: string,
): Effect.Effect<ToolContext, ToolRefusal, FileSystem.FileSystem | Path.Path | AppDirs | Xdg> =>
	Effect.gen(function* () {
		const { resolved, placement } = yield* resolveServed(projectRoot);
		const bundle = yield* Bundle.load({ root: resolved.bundleRoot }).pipe(
			Effect.mapError((cause) => {
				const remediation = {
					hint: `The bundle root "${resolved.bundleRoot}" does not exist or could not be read; check the config's [bundle].path, or run \`okfit init\`.`,
				};
				return ToolRefusal.refuse(cause.message, remediation);
			}),
		);
		return {
			projectRoot,
			bundleRoot: resolved.bundleRoot,
			config: resolved.config,
			profile: resolved.profile,
			bundle,
			access: placement.access,
		};
	});
