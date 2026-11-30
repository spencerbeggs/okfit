import type { ConfigReadError } from "@effected/config-file";
import { OkfitConfig, OkfitConfigFile } from "@okfit/core";
import type { Profile } from "@okfit/profiles";
import { Profiles } from "@okfit/profiles";
import type { PlatformError } from "effect";
import { Console, Effect, FileSystem, Option, Path } from "effect";
import type { ConfigMalformedError } from "../errors.js";
import type { DiscoveredConfig } from "./anchor.js";
import { resolveBundleRoot, resolveProjectRoot } from "./anchor.js";
import type { ConfigSourceInfo } from "./local.js";
import { localConfigPath, tierOfResolver } from "./local.js";
import { readLocalOverlay } from "./overlay.js";
import { refuseReservedNames } from "./reserved.js";
import type { BundleSetConfigError } from "./set.js";

/**
 * `OkfitConfig.DEFAULTS.bundle.profile` is `"software-project"` at runtime
 * (the frozen literal always sets it), but `bundle` and `profile` are both
 * `optionalKey` in the schema, so the type checker sees `string | undefined`
 * two levels deep. The `?? "software-project"` fallback here is unreachable
 * in practice; it exists only to satisfy `noUncheckedIndexedAccess`-style
 * strictness without a non-null assertion. Formerly duplicated identically
 * in `commands/validate.ts` and `commands/context.ts`; this is its one home
 * now that both commands delegate to {@link resolveProjectConfig}.
 *
 * @public
 */
export const DEFAULT_PROFILE_NAME = OkfitConfig.DEFAULTS.bundle?.profile ?? "software-project";

/**
 * Everything `validate` and `context`'s handlers derive from config
 * discovery before diverging (contract §8.3): the merged config, the
 * resolved profile (and its name after the "none"/default rule), the
 * discovery source (if any), and the project/bundle roots.
 *
 * @public
 */
export interface ResolvedProjectConfig {
	readonly projectRoot: string;
	readonly bundleRoot: string;
	readonly config: OkfitConfig;
	readonly profile: Option.Option<Profile>;
	readonly profileName: string;
	readonly discovered: Option.Option<DiscoveredConfig>;
	/**
	 * `discovered`'s path, or `undefined` when no config file was found; what `RunOptions.configPath` and
	 * `BundleSessionOptions.configPath` take.
	 */
	readonly configPath: string | undefined;
	/** Every config file that was loaded, in load order (later overrides earlier). */
	readonly sources: ReadonlyArray<ConfigSourceInfo>;
	/** The winning file alone, before the profile and the local overlay (`{ extensions: {} }` when none). */
	readonly fileConfig: OkfitConfig;
	/** The local overlay file's own content, when it exists and was not skipped. */
	readonly localConfig: Option.Option<OkfitConfig>;
}

/**
 * Input to {@link resolveProjectConfig}: the same three values every command
 * handler already has in hand (its own `--root` flag, its own
 * `--config` flag, and `process.cwd()`) — nothing this function needs is
 * read from `process` itself.
 *
 * @public
 */
export interface ResolveProjectConfigInput {
	readonly pathArg: Option.Option<string>;
	readonly explicitConfigPath: Option.Option<string>;
	readonly cwd: string;
	/** Skip the local overlay file. */
	readonly noLocal?: boolean;
}

/**
 * `DEFAULTS < the file's profile < the file`: resolves the profile the file names (`bundle.profile`, else the
 * default; `"none"` skips it), warns about an unknown name and continues with defaults (K-4), and merges. The one
 * step `resolveProjectConfig` and a mounted bundle's governing config share.
 *
 * @internal
 */
export const mergeWithProfile = (
	file: OkfitConfig,
): Effect.Effect<{
	readonly config: OkfitConfig;
	readonly profile: Option.Option<Profile>;
	readonly profileName: string;
}> =>
	Effect.gen(function* () {
		const profileName = file.bundle?.profile ?? DEFAULT_PROFILE_NAME;
		const profile = profileName === "none" ? Option.none() : Profiles.get(profileName);
		if (profileName !== "none" && Option.isNone(profile)) {
			yield* Console.error(`warning: unknown profile "${profileName}"; continuing with defaults`);
		}
		const base = Option.match(profile, {
			onNone: () => OkfitConfig.DEFAULTS,
			onSome: (p) => OkfitConfig.merge(OkfitConfig.DEFAULTS, p.config),
		});
		return { config: OkfitConfig.merge(base, file), profile, profileName };
	});

/**
 * The config-resolution step byte-identical between `validate` and
 * `context`'s handlers (A2 review finding): discover, pick `sources[0]`,
 * default `{ extensions: {} }`, resolve the profile name and the K-4
 * unknown-profile warning, merge `DEFAULTS < profile < file` (D-28), then
 * resolve the project and bundle roots (K-12). Every message string and the
 * merge order are unchanged from the two commands' former inline copies.
 *
 * @public
 */
export const resolveProjectConfig = (
	input: ResolveProjectConfigInput,
): Effect.Effect<
	ResolvedProjectConfig,
	ConfigReadError | ConfigMalformedError | BundleSetConfigError | PlatformError.PlatformError,
	OkfitConfigFile | Path.Path | FileSystem.FileSystem
> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const fs = yield* FileSystem.FileSystem;
		const okfitConfigFile = yield* OkfitConfigFile;
		const sources = yield* okfitConfigFile.discover;
		const discoveredSource = sources[0];
		const fileConfig: OkfitConfig = discoveredSource === undefined ? { extensions: {} } : discoveredSource.value;

		// The overlay applies only when the winning source is a project file (discovered by the
		// "project" resolver, or named with --config), and sits beside that file.
		// The path comes from the discovered source (absolute) rather than the raw `--config` value.
		// `--config` may be relative (the explicit resolver reports it as given), so `sources` is made absolute
		// against the caller's cwd.
		const discoveredPath = discoveredSource === undefined ? undefined : path.resolve(input.cwd, discoveredSource.path);
		const projectFilePath: string | undefined =
			discoveredSource !== undefined &&
			(Option.isSome(input.explicitConfigPath) || discoveredSource.resolver === "project")
				? discoveredPath
				: undefined;
		// A name the file merge would silently drop is refused, whether or not a local file exists.
		if (discoveredPath !== undefined) yield* refuseReservedNames(discoveredPath);
		let localConfig: Option.Option<OkfitConfig> = Option.none();
		let localPath: string | undefined;
		if (projectFilePath !== undefined && input.noLocal !== true) {
			const candidate = localConfigPath(projectFilePath);
			// Only "the file is not there" is silent: `exists` maps NotFound to false and re-fails every other
			// reason (a PlatformError), and a read failure (a directory, no permission) stays a read error
			// naming the path, never "malformed".
			if (yield* fs.exists(candidate)) {
				yield* refuseReservedNames(candidate);
				const read = yield* readLocalOverlay(projectFilePath, candidate);
				localConfig = Option.some(read);
				localPath = candidate;
			}
		}
		const loaded: ReadonlyArray<ConfigSourceInfo> = [
			...(discoveredSource === undefined
				? []
				: [
						{
							path: discoveredPath ?? discoveredSource.path,
							tier: Option.isSome(input.explicitConfigPath) ? "project" : tierOfResolver(discoveredSource.resolver),
						} as const,
					]),
			...(localPath === undefined ? [] : [{ path: localPath, tier: "local" } as const]),
		];
		const effectiveFile: OkfitConfig = Option.match(localConfig, {
			onNone: () => fileConfig,
			onSome: (local) => OkfitConfig.merge(fileConfig, local),
		});

		const { config: merged, profile, profileName } = yield* mergeWithProfile(effectiveFile);

		const discovered: Option.Option<DiscoveredConfig> =
			discoveredSource === undefined
				? Option.none()
				: Option.some({
						path: discoveredSource.path,
						resolver: discoveredSource.resolver,
						...(discoveredSource.match?.dir !== undefined ? { dir: discoveredSource.match.dir } : {}),
					});
		const projectRoot = resolveProjectRoot({
			pathArg: input.pathArg,
			explicitConfigPath: input.explicitConfigPath,
			discovered,
			cwd: input.cwd,
			path,
		});
		const bundleRoot = resolveBundleRoot(projectRoot, merged, path);

		return {
			projectRoot,
			bundleRoot,
			config: merged,
			profile,
			profileName,
			discovered,
			configPath: discoveredSource?.path,
			sources: loaded,
			fileConfig,
			localConfig,
		};
	});
