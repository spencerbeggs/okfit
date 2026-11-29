import { CliExit, CliTheme } from "@effected/cli-kit";
import { Git } from "@effected/git";
import { OKF_SPEC_VERSION, OkfitConfig, OkfitConfigFile, SCHEMA_DIRECTIVE } from "@okfit/core";
import type { RenderedDiagnostic, ScaffoldOptions } from "@okfit/engine";
import {
	CONFIG_RELATIVE_PATH,
	InitOverwriteError,
	Now,
	collect,
	configValue,
	ensureLocalConfigIgnored,
	files,
	forDiagnostics,
	provideConfig,
	resolveBundleRoot,
	resolveProjectRoot,
	run,
	targetPaths,
} from "@okfit/engine";
import { GitHistory, Profiles } from "@okfit/profiles";
import { Console, DateTime, Effect, FileSystem, Layer, Option, Path } from "effect";
import { Command, Flag } from "effect/cli";
import { placeInitTargets } from "../internal/initBoundary.js";
import type { InitConfigLocation } from "../internal/initWizard.js";
import { INIT_CONFIG_LOCATIONS, initWizard } from "../internal/initWizard.js";
import { rootFlag } from "../internal/root.js";
import type { Counts } from "../render/human.js";
import { displayRoot, human, summary } from "../render/human.js";

/** K-1: no `mustExist` — existence is checked by `provideConfig`, identical to `validate`'s flag. */
const configFlag = Flag.File("config").pipe(
	Flag.optional,
	Flag.withDescription("explicit config file; skips discovery"),
);

/**
 * K-3: `Flag.String`, deliberately not `Flag.Literals` against
 * `PROFILE_NAMES` (`PROFILES/Profile.ts:10`) — an unrecognised name is a
 * CLI-rendered warning (K-4), matching `Profiles.get`'s own `Option.none`
 * contract (P-38), not a parser-level `CliError.InvalidValue`.
 */
const profileFlag = Flag.String("profile").pipe(
	Flag.optional,
	Flag.withDescription(
		"profile to scaffold with (default: the config's bundle.profile or software-project; prompted for when interactive)",
	),
);

/** `--bundle <dir>`: project-relative; validated by the wizard before anything else (usage error, exit 64). */
const bundleFlag = Flag.String("bundle").pipe(
	Flag.optional,
	Flag.withDescription(
		"bundle directory, relative to the project root (default: the config's bundle.path or okf; prompted for when interactive)",
	),
);

/** `--config-location`: where the config file is written, one of the three discovered names (C-1). */
const configLocationFlag = Flag.Literals("config-location", INIT_CONFIG_LOCATIONS).pipe(
	Flag.optional,
	Flag.withDescription("where to write the config file (default: .config/okfit.toml; prompted for when interactive)"),
);

/**
 * Stands in for `profile.config` when `Profiles.get` returns `None`.
 * `OkfitConfig.merge` only visits `Object.keys(override)`
 * (`CORE/OkfitConfig.ts:229-245`), so merging this in leaves every other key
 * at the base's value — it exists only to satisfy `merge`'s signature.
 */
const NO_PROFILE_CONFIG: OkfitConfig = { extensions: {} };

/**
 * `bundle` and `bundle.profile`/`bundle.path` are all `optionalKey` in the
 * schema (`CORE/OkfitConfig.ts`), so the type checker sees `string |
 * undefined` two levels deep even though `OkfitConfig.DEFAULTS` always sets
 * both at runtime — the same `??` fallback `commands/validate.ts`'s own
 * `DEFAULT_PROFILE_NAME` uses.
 */
const DEFAULT_PROFILE_NAME: string = OkfitConfig.DEFAULTS.bundle?.profile ?? "software-project";

/** See {@link DEFAULT_PROFILE_NAME}. */
const DEFAULT_BUNDLE_PATH: string = OkfitConfig.DEFAULTS.bundle?.path ?? "okf";

const countsOf = (diagnostics: ReadonlyArray<RenderedDiagnostic>, concepts: number): Counts => ({
	errors: diagnostics.filter((diagnostic) => diagnostic.severity === "error").length,
	warnings: diagnostics.filter((diagnostic) => diagnostic.severity === "warning").length,
	info: diagnostics.filter((diagnostic) => diagnostic.severity === "info").length,
	concepts,
});

/**
 * `okfit init [--root <dir>] [--profile <name>] [--bundle <dir>] [--config-location <name>]
 * [--config <file>]` (K-2, K-3; no `--format`, human output only, K-6).
 *
 * Interactive runs prompt (the kit's Ink screens, `initWizard`) for each of
 * profile, bundle directory and config location whose flag was not given;
 * every prompt happens after discovery and before any write (step 4), so a
 * cancel exits 130 with nothing written.
 *
 * Handler order, fixed by the contract:
 *
 *  1. `cwd = process.cwd()`; `discoveryCwd = Option.getOrElse(path, () => cwd)`.
 *  2. `provideConfig({ explicitConfigPath: config, discoveryCwd })` wraps
 *     everything from step 3 on, identical to `validate`'s own pre-flight
 *     (K-57).
 *  3. `sources = yield* (yield* OkfitConfigFile).discover`; the winner is
 *     `sources[0]`.
 *  4. `profileName = Option.getOrElse(input.profile, () =>
 *     fileConfig.bundle?.profile ?? DEFAULTS.bundle.profile)` (K-3, the one
 *     difference from `validate`'s step 4), then `--bundle`/`--config-location`
 *     likewise, all three through `initWizard`. `Profiles.get(profileName)`.
 *     `None` and `profileName !== "none"` warns (K-4); `"none"` is silent.
 *  5. `merged = OkfitConfig.merge(OkfitConfig.merge(DEFAULTS, profileConfig),
 *     fileConfig)`, `profileConfig` falling back to `NO_PROFILE_CONFIG` when
 *     no profile resolved.
 *  6. `projectRoot`/`bundleRoot` via `@okfit/engine`'s `config/anchor.ts`; `now = yield* Now`;
 *     `layout` falls back to `Profiles.softwareProject.layout` when no
 *     profile resolved (this file's own decision 2 above — `Layout` has no
 *     `DEFAULTS` equivalent).
 *  7. `paths = targetPaths(...)`; every path stat-ed; ANY existing fails
 *     with `InitOverwriteError` before a single byte is written (K-28).
 *  8. `mkdir -p` every target's parent, THEN write `configValue(...)`
 *     through `OkfitConfigFile.write` and every `files(...)` entry through
 *     `fs.writeFileString` — `OkfitConfigFile.write` deliberately does not
 *     create its parent (`CF/index.d.ts:517-521`), and `save` is unusable
 *     here since it targets the XDG `defaultPath`, which K-14 forbids.
 *  9. `Console.log` the K-51 success line, then make the project's `.gitignore` ignore the local config files
 *     (`ensureLocalConfigIgnored`; a skipped step is a stderr warning).
 * 10. self-validate (K-29): `run({ root: bundleRoot, projectRoot, config: merged,
 *     profile, now })` over the bundle just written, rendered exactly as
 *     `validate --format human` does, `CliExit.set` to its
 *     `forDiagnostics` result. The handler SUCCEEDS (K-7); the failure path
 *     is only `InitOverwriteError` at step 7, or an infrastructure error
 *     that already carries its own `[Runtime.errorExitCode]`.
 *
 * @public
 */
/** The `init` handler body, parameterised on `cwd` so tests can drive it against a temp project. */
export const initProgram = (input: InitInput, cwd: string) =>
	Effect.gen(function* () {
		const discoveryCwd = Option.getOrElse(input.root, () => cwd);

		yield* provideConfig({ explicitConfigPath: input.config, discoveryCwd })(
			Effect.gen(function* () {
				const configFile = yield* OkfitConfigFile;
				const sources = yield* configFile.discover;
				const winner = sources[0];
				const fileConfig: OkfitConfig = winner === undefined ? { extensions: {} } : winner.value;

				// Every prompt happens here, before any write: a cancel (exit 130)
				// leaves the disk untouched. A setting given as a flag is never
				// prompted for; a non-interactive run takes the defaults.
				const defaultBundle = fileConfig.bundle?.path ?? DEFAULT_BUNDLE_PATH;
				const answers = yield* initWizard(
					{ profile: input.profile, bundle: input.bundle, location: input.configLocation },
					{
						profile: fileConfig.bundle?.profile ?? DEFAULT_PROFILE_NAME,
						bundle: defaultBundle,
						location: CONFIG_RELATIVE_PATH,
					},
				);
				const profileName = answers.profile;
				const profile = Profiles.get(profileName);
				if (Option.isNone(profile) && profileName !== "none") {
					yield* Console.error(`warning: unknown profile "${profileName}"; continuing with defaults`);
				}

				const profileConfig = Option.match(profile, {
					onNone: () => NO_PROFILE_CONFIG,
					onSome: (resolved) => resolved.config,
				});
				const mergedBase = OkfitConfig.merge(OkfitConfig.merge(OkfitConfig.DEFAULTS, profileConfig), fileConfig);
				// The chosen bundle directory wins over every layer: it flows into the
				// bundle root, the written config's `bundle.path`, and the self-validate.
				const merged: OkfitConfig = { ...mergedBase, bundle: { ...mergedBase.bundle, path: answers.bundle } };

				const path = yield* Path.Path;
				const fs = yield* FileSystem.FileSystem;

				const projectRoot = resolveProjectRoot({
					pathArg: input.root,
					explicitConfigPath: input.config,
					discovered:
						winner === undefined ? Option.none() : Option.some({ path: winner.path, resolver: winner.resolver }),
					cwd,
					path,
				});
				const bundleRoot = resolveBundleRoot(projectRoot, merged, path);
				const now = yield* Now;

				const layout = Option.match(profile, {
					onNone: () => Profiles.softwareProject.layout,
					onSome: (resolved) => resolved.layout,
				});

				const scaffoldOptions: ScaffoldOptions = {
					projectRoot,
					bundleRoot,
					layout,
					profileName,
					projectTitle: path.basename(projectRoot),
					today: DateTime.formatIso(now).slice(0, 10),
					okfVersion: merged.okf_version ?? OKF_SPEC_VERSION,
				};

				const paths = targetPaths(scaffoldOptions);
				// `targetPaths` names all three config locations so the overwrite
				// check sees any of them; only the chosen one is written, so only
				// its parent is created (no stray `.config/` beside `okfit.toml`).
				const configTargets = new Set(INIT_CONFIG_LOCATIONS.map((location) => `${projectRoot}/${location}`));
				const written = [...paths.filter((target) => !configTargets.has(target)), `${projectRoot}/${answers.location}`];

				// The checkout boundary, before anything below is stat'ed or written: a target that a declared checkout's
				// link leads out of, or that a read checkout contains, is refused (exit 64) and nothing is written.
				yield* placeInitTargets({
					projectRoot,
					fileConfig,
					bundleName: merged.bundle?.name ?? path.basename(bundleRoot),
					bundleRoot,
					written: [...written, path.join(projectRoot, ".gitignore")],
					statted: paths.filter((target) => !written.includes(target)),
					resolve: { pathArg: input.root, explicitConfigPath: input.config, cwd },
				});

				const existing: Array<string> = [];
				for (const target of paths) {
					if (yield* fs.exists(target)) {
						existing.push(target);
					}
				}
				if (existing.length > 0) {
					return yield* new InitOverwriteError({ paths: existing, cwd });
				}

				for (const target of written) {
					yield* fs.makeDirectory(path.dirname(target), { recursive: true });
				}

				const bundlePath = answers.bundle;
				// The `#:schema` directive rides `write`'s `header` option (C-10, C-22;
				// effected#650): the service emits it verbatim ahead of the document,
				// and because SCHEMA_DIRECTIVE already ends in a newline nothing is
				// added between them, so the bytes match the hand-prepended form.
				yield* configFile.write(configValue({ ...scaffoldOptions, bundlePath }), `${projectRoot}/${answers.location}`, {
					header: SCHEMA_DIRECTIVE,
				});

				const scaffoldFiles = yield* files(scaffoldOptions);
				for (const file of scaffoldFiles) {
					yield* fs.writeFileString(file.path, file.contents);
				}

				yield* Console.log(`Initialized ${displayRoot(cwd, bundleRoot, path)} with the ${profileName} profile`);

				// The local config override is personal to one checkout: keep it out of git. A skipped step
				// (a linked or non-file `.gitignore`) warns and init carries on, like an unknown profile.
				const ignored = yield* ensureLocalConfigIgnored(projectRoot);
				if (ignored.outcome === "created" || ignored.outcome === "updated") {
					yield* Console.log(
						`${ignored.outcome === "created" ? "Created" : "Updated"} ${displayRoot(cwd, ignored.path, path)} to ignore the local config files`,
					);
				} else if (ignored.outcome === "skipped") {
					yield* Console.error(`warning: skipped ${displayRoot(cwd, ignored.path, path)}: ${ignored.reason}`);
				}

				const result = yield* run({ root: bundleRoot, projectRoot, config: merged, profile, now }).pipe(
					Effect.provide(Layer.mergeAll(Git.layer, GitHistory.layer)),
				);
				const diagnostics = collect(result.report.conformance, result.report.lint, result.profileDiagnostics);
				const theme = yield* CliTheme;
				for (const line of human(diagnostics, { paint: theme.paint })) {
					yield* Console.log(line);
				}
				yield* Console.error(
					summary(countsOf(diagnostics, result.bundle.concepts.size), displayRoot(cwd, bundleRoot, path)),
				);
				yield* CliExit.set(forDiagnostics(diagnostics));
			}),
		);
	});

/** `okfit init`'s parsed flags and argument. */
interface InitInput {
	readonly root: Option.Option<string>;
	readonly config: Option.Option<string>;
	readonly profile: Option.Option<string>;
	readonly bundle: Option.Option<string>;
	readonly configLocation: Option.Option<InitConfigLocation>;
}

/** @public */
export const initCommand = Command.make(
	"init",
	{ root: rootFlag, config: configFlag, profile: profileFlag, bundle: bundleFlag, configLocation: configLocationFlag },
	(input) => initProgram(input, process.cwd()),
).pipe(
	Command.withDescription(
		"Scaffold a new OKF bundle: a config file, the bundle's root and per-directory index files, a project stub, and an initial log entry.",
	),
);
