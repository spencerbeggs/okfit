import { ConfigFileReadError } from "@effected/config-file";
import { Git } from "@effected/git";
import { GlobPattern } from "@effected/glob";
import { descend } from "@effected/walker";
import type { Access } from "@okfit/core";
import { Diagnostic, OkfitConfig, Reference, RepoIdentity } from "@okfit/core";
import type { Profile } from "@okfit/profiles";
import { Effect, FileSystem, Option, Path, PlatformError, Runtime, Schema, Struct } from "effect";
import { ConfigMalformedError } from "../errors.js";
import { confinedReal, realOrAbsent, withinRoot } from "../validate/repository.js";
import type { ConfigSourceInfo } from "./local.js";
import type { ResolvedProjectConfig } from "./resolve.js";
import { mergeWithProfile } from "./resolve.js";

/** Whether a bundle's root is there and readable: `invalid` is a governing config that fails to parse. @public */
export type BundleState = "present" | "not-mounted" | "invalid";

/**
 * A name a bundle declares for a repository (and optionally a directory in it) that its concepts refer into.
 *
 * @public
 */
export interface ReferenceRoot {
	readonly name: string;
	/** The repository, normalised. */
	readonly repo: string;
	/** `""`, or a directory in the repository. */
	readonly path: string;
	/** The absolute directory when the repository is present here (a present checkout, or the consumer's own repository). */
	readonly local: Option.Option<string>;
}

/**
 * One bundle of a {@link BundleSet}: its own governing config, profile, project root, access and state.
 *
 * @public
 */
export interface BundleEntry {
	readonly name: string;
	/** Absolute bundle root. */
	readonly root: string;
	/** The consumer's root for the `[bundle]` bundle; the bundle's config directory otherwise. */
	readonly projectRoot: string;
	/** `DEFAULTS < profile < the bundle's governing file`. */
	readonly config: OkfitConfig;
	readonly profile: Option.Option<Profile>;
	readonly profileName: string;
	readonly configPath: string | undefined;
	readonly access: Access;
	readonly state: BundleState;
	readonly declaredIn: "project" | "local";
	/** The checkout the bundle sits in. */
	readonly checkout: Option.Option<string>;
	readonly purpose: Option.Option<string>;
	readonly references: ReadonlyMap<string, ReferenceRoot>;
	/** `config-misplaced-key` and `bundle-config-invalid`, at the severity of the bundle's own config. */
	readonly issues: ReadonlyArray<Diagnostic>;
}

/**
 * A repository checkout the config states is present here.
 *
 * @public
 */
export interface CheckoutEntry {
	readonly name: string;
	/** The repository, normalised. */
	readonly repo: string;
	/** Absolute directory. */
	readonly path: string;
	readonly kind: "submodule" | "clone" | "path";
	readonly access: Access;
	readonly state: "present" | "not-mounted";
	readonly declaredIn: "project" | "local";
	readonly purpose: Option.Option<string>;
}

/**
 * The bundles and checkouts one resolved config describes.
 *
 * @public
 */
export interface BundleSet {
	readonly projectRoot: string;
	/** The top-level `repo`, else the project root's `origin` remote, normalised. */
	readonly repo: Option.Option<string>;
	readonly bundles: ReadonlyArray<BundleEntry>;
	readonly checkouts: ReadonlyArray<CheckoutEntry>;
	readonly sources: ReadonlyArray<ConfigSourceInfo>;
	/** Findings that belong to no bundle: a checkout root config that does not parse, a discovered directory whose name is not a bundle name. */
	readonly issues: ReadonlyArray<Diagnostic>;
}

/**
 * The config describes a bundle set that cannot exist: two bundles with one name or one real path, or an unusable
 * discovery glob. `declarations` lists where each offender was declared.
 *
 * @public
 */
export class BundleSetConfigError extends Schema.TaggedError<BundleSetConfigError>()("BundleSetConfigError", {
	reason: Schema.String,
	declarations: Schema.Array(Schema.String),
}) {
	/** A refused request: the config asks for something that cannot be, so the caller fixes the request (exit 64). */
	override readonly [Runtime.errorExitCode] = 64;
	override get message(): string {
		return `${this.reason}: ${this.declarations.join("; ")}`;
	}
}

/**
 * `--bundle <name>` named a bundle the set does not hold.
 *
 * @public
 */
export class UnknownBundleError extends Schema.TaggedError<UnknownBundleError>()("UnknownBundleError", {
	name: Schema.String,
	declared: Schema.Array(Schema.String),
}) {
	/** A refused request: the caller named a bundle the set does not hold (exit 64). */
	override readonly [Runtime.errorExitCode] = 64;
	override get message(): string {
		return `unknown bundle "${this.name}"; declared: ${this.declared.length === 0 ? "none" : this.declared.join(", ")}`;
	}
}

/** A bundle before its governing config is read. */
interface Draft {
	readonly name: string;
	readonly root: string;
	readonly access: Access;
	readonly declaredIn: "project" | "local";
	readonly checkout: Option.Option<string>;
	readonly purpose: Option.Option<string>;
	/** Where the config declared it, for a duplicate report. */
	readonly declaration: string;
}

const GOVERNING_FILE = "okfit.toml";

/** Keys a mounted bundle's own config must not carry, with the file each belongs in. */
const MISPLACED_KEYS = [
	["bundles", "consumer's config (the project's okfit.toml)"],
	["checkouts", "consumer's config (the project's okfit.toml)"],
	["repo", "consumer's config (the project's okfit.toml)"],
	["bundle_set", "knowledge repository's root okfit.toml"],
	["contribute", "knowledge repository's root okfit.toml"],
] as const;

const narrower = (a: Access, b: Access): Access => (a === "read" || b === "read" ? "read" : "read-write");

/** A repository's normalised identity (the raw text when it does not normalise). */
const normalised = (repo: string): string => Option.getOrElse(RepoIdentity.normalize(repo), () => repo);

const isNotFound = (error: PlatformError.PlatformError): boolean => error.reason._tag === "NotFound";

/** Whether `target` is a directory: an absent path is `false`; any other failure (permissions, I/O) propagates. */
const isDirectory = (fs: FileSystem.FileSystem, target: string) =>
	fs.stat(target).pipe(
		Effect.map((info) => info.type === "Directory"),
		Effect.catchIf(isNotFound, () => Effect.succeed(false)),
	);

/** A directory with at least one entry. An absent path and an empty directory are both "nothing mounted here". */
const hasEntries = (fs: FileSystem.FileSystem, target: string) =>
	Effect.flatMap(isDirectory(fs, target), (dir) =>
		dir ? Effect.map(fs.readDirectory(target), (entries) => entries.length > 0) : Effect.succeed(false),
	);

/** `fs.exists` already answers `false` for NotFound only and fails every other reason. */
const fileExists = (fs: FileSystem.FileSystem, target: string) => fs.exists(target);

const NAME_RULE =
	"a bundle name is a lower-case letter then lower-case letters, digits or hyphens, 2 to 32 characters, and not a URL scheme such as http or file";

type ConfigRead =
	| { readonly ok: true; readonly config: OkfitConfig }
	| { readonly ok: false; readonly message: string };

/**
 * Reads a config file. A file that does not decode or validate is `ok: false` with the message naming it; a
 * filesystem failure (not NotFound, which callers have excluded) propagates as a `PlatformError`.
 */
const readConfigFile = (file: string): Effect.Effect<ConfigRead, PlatformError.PlatformError, FileSystem.FileSystem> =>
	OkfitConfig.read(file).pipe(
		Effect.map((config): ConfigRead => ({ ok: true, config })),
		Effect.catch((error) =>
			error instanceof ConfigFileReadError && PlatformError.isPlatformError(error.cause)
				? Effect.fail(error.cause)
				: Effect.succeed<ConfigRead>({
						ok: false,
						message: new ConfigMalformedError({
							path: file,
							cause: error,
						}).message,
					}),
		),
	);

/** Every `okfit.toml` the globs match under `cwd` (links never followed), as one bundle per directory, the root itself excluded. */
interface Discovered {
	readonly bundles: ReadonlyArray<{ readonly name: string; readonly root: string }>;
	/** Directories that hold an okfit.toml but whose name is not a valid bundle name: skipped. */
	readonly rejected: ReadonlyArray<{ readonly name: string; readonly file: string }>;
}

const discover = (
	cwd: string,
	globs: ReadonlyArray<string>,
): Effect.Effect<Discovered, BundleSetConfigError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const found = new Map<string, { readonly name: string; readonly root: string }>();
		const rejected = new Map<string, { readonly name: string; readonly file: string }>();
		for (const glob of globs) {
			const failure = (reason: string) =>
				new BundleSetConfigError({ reason, declarations: [`bundle_set.discover "${glob}" under ${cwd}`] });
			const pattern = yield* GlobPattern.compile(glob).pipe(
				Effect.mapError((cause) => failure(`discovery glob does not compile (${cause.message})`)),
			);
			const matches = yield* descend(pattern, { cwd, match: "file" }).pipe(
				Effect.mapError((cause) => failure(`discovery walk failed (${cause.message})`)),
			);
			for (const match of matches) {
				const dir = path.dirname(match);
				if (dir === "." || dir === "") continue;
				const root = path.resolve(cwd, dir);
				const name = path.basename(root);
				if (!Reference.isValidName(name)) rejected.set(root, { name, file: path.resolve(cwd, match) });
				else if (!found.has(root)) found.set(root, { name, root });
			}
		}
		return { bundles: [...found.values()], rejected: [...rejected.values()] };
	});

/** The project file with the local overlay folded over it: what the consumer's config declares. */
const effectiveFileOf = (resolved: Pick<ResolvedProjectConfig, "fileConfig" | "localConfig">): OkfitConfig =>
	Option.match(resolved.localConfig, {
		onNone: () => resolved.fileConfig,
		onSome: (local) => OkfitConfig.merge(resolved.fileConfig, local),
	});

/**
 * Whether the consumer's config describes a bundle of its own: it has a `[bundle]` table, or declares no set at all
 * (no `bundles`, `checkouts` or `bundle_set`), so the default `okf` path applies. Pure: reads the file and its local
 * overlay, never the disk. A front end that serves one bundle uses it to tell "nothing to serve here" from "serve the
 * `[bundle]` bundle".
 *
 * @public
 */
export const describesOwnBundle = (resolved: Pick<ResolvedProjectConfig, "fileConfig" | "localConfig">): boolean => {
	const declared = effectiveFileOf(resolved);
	const declaresSet =
		declared.bundles !== undefined || declared.checkouts !== undefined || declared.bundle_set !== undefined;
	return declared.bundle !== undefined || !declaresSet;
};

/** The consumer's own repository: the `repo` key, else the project root's `origin`; any failure to ask git is `None`. */
const ownRepository = (resolved: ResolvedProjectConfig): Effect.Effect<Option.Option<string>, never, Git> =>
	Effect.gen(function* () {
		const declared = resolved.config.repo;
		if (declared !== undefined) return RepoIdentity.normalize(declared);
		const git = yield* Git;
		const url = yield* git.remoteUrl(resolved.projectRoot, { remote: "origin" }).pipe(
			Effect.catch(() => Effect.succeed(Option.none<string>())),
			Effect.catchDefect(() => Effect.succeed(Option.none<string>())),
		);
		return Option.flatMap(url, RepoIdentity.normalize);
	});

interface Governing {
	readonly state: BundleState;
	readonly config: OkfitConfig;
	readonly profile: Option.Option<Profile>;
	readonly profileName: string;
	readonly configPath: string | undefined;
	readonly issues: ReadonlyArray<Diagnostic>;
}

/** Reads `<root>/okfit.toml` as the bundle's governing config and merges it `DEFAULTS < profile < file`. */
const readGoverning = (
	root: string,
): Effect.Effect<Governing, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const file = path.join(root, GOVERNING_FILE);
		const defaults = yield* mergeWithProfile({ extensions: {} });
		const absent: Governing = { state: "not-mounted", ...defaults, configPath: undefined, issues: [] };
		if (!(yield* hasEntries(fs, root)) || !(yield* fileExists(fs, file))) return absent;

		const read = yield* readConfigFile(file);
		if (!read.ok) {
			return {
				...absent,
				state: "invalid",
				configPath: file,
				issues: severityIssue(defaults.config, "bundle-config-invalid", file, read.message),
			};
		}
		const parsed = read.config;
		const own = Struct.omit(
			parsed,
			MISPLACED_KEYS.map(([key]) => key),
		);
		const merged = yield* mergeWithProfile(own);
		const issues = MISPLACED_KEYS.filter(([key]) => parsed[key] !== undefined).flatMap(([key, where]) =>
			severityIssue(
				merged.config,
				"config-misplaced-key",
				file,
				`"${key}" in ${file} is ignored; it belongs in the ${where}`,
			),
		);
		return { state: "present", ...merged, configPath: file, issues } satisfies Governing;
	});

/** One diagnostic at the severity the config gives `code`, or none when it is `off`. */
const severityIssue = (
	config: OkfitConfig,
	code: "config-misplaced-key" | "bundle-config-invalid",
	file: string,
	message: string,
): ReadonlyArray<Diagnostic> => {
	const severity = OkfitConfig.severityFor(config, code);
	return severity === "off" ? [] : [Diagnostic.make({ file, code, severity, message })];
};

const rejectedIssues = (
	config: OkfitConfig,
	rejected: ReadonlyArray<{ readonly name: string; readonly file: string }>,
): ReadonlyArray<Diagnostic> =>
	rejected.flatMap((r) =>
		severityIssue(
			config,
			"bundle-config-invalid",
			r.file,
			`directory "${r.name}" is not a bundle name and was skipped: ${NAME_RULE}`,
		),
	);

/**
 * The absolute directory a reference root names under `dir`, or `None` when it cannot be trusted: the real path of
 * `dir/sub` must stay inside the real path of `dir` (the checkout, or the consumer's own repository) and be an
 * existing directory. A root that is a link out of `dir`, a file, absent or written to climb out is not mounted, so
 * nothing under it is ever stat'ed, read, listed or passed to git. An empty `sub` is `dir` itself.
 *
 * @internal
 */
export const rootWithin = (
	fs: FileSystem.FileSystem,
	path: Path.Path,
	dir: string,
	sub: string,
): Effect.Effect<Option.Option<string>, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const absolute = path.resolve(dir, sub);
		if (sub !== "" && !withinRoot(dir, absolute, path)) return Option.none();
		const real = sub === "" ? yield* realOrAbsent(dir) : yield* confinedReal(dir, absolute);
		if (Option.isNone(real)) return Option.none();
		return (yield* isDirectory(fs, real.value)) ? Option.some(absolute) : Option.none();
	});

/** One reference table as {@link ReferenceRoot}s, local where a present checkout or the consumer's own repository holds the repository and the root stays inside it. */
const referencesOf = (
	config: OkfitConfig,
	projectRoot: string,
	own: Option.Option<string>,
	presentCheckouts: ReadonlyArray<{ readonly repo: string; readonly dir: string }>,
): Effect.Effect<ReadonlyMap<string, ReferenceRoot>, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const roots = new Map<string, ReferenceRoot>();
		for (const [name, reference] of Object.entries(config.references ?? {})) {
			const repo = normalised(reference.repo);
			const sub = reference.path ?? "";
			const checkout = presentCheckouts.find((c) => RepoIdentity.equals(c.repo, repo));
			const dir =
				checkout !== undefined
					? checkout.dir
					: Option.isSome(own) && RepoIdentity.equals(own.value, repo)
						? projectRoot
						: undefined;
			const local = dir === undefined ? Option.none<string>() : yield* rootWithin(fs, path, dir, sub);
			roots.set(name, { name, repo, path: sub, local });
		}
		return roots;
	});

/**
 * Turns one resolved config into the bundles and checkouts it describes.
 *
 * @remarks
 * Reads the disk and asks git about the project root's `origin`, never the network. A bundle with its own
 * `okfit.toml` is governed by it (profile, lint, types, actors, references); the consumer's config only says where
 * it is and what may be done with it. An absent root is `not-mounted`, never an error.
 *
 * @public
 */
export const resolveBundleSet = (
	resolved: ResolvedProjectConfig,
): Effect.Effect<
	BundleSet,
	BundleSetConfigError | PlatformError.PlatformError,
	FileSystem.FileSystem | Path.Path | Git
> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const { projectRoot } = resolved;
		const declared = effectiveFileOf(resolved);
		const origin = (key: "bundles" | "checkouts" | "bundle_set", name?: string): "project" | "local" =>
			(
				name === undefined
					? resolved.fileConfig[key] !== undefined
					: (resolved.fileConfig[key] as Record<string, unknown> | undefined)?.[name] !== undefined
			)
				? "project"
				: "local";

		const repo = yield* ownRepository(resolved);
		const defaultConfig = (yield* mergeWithProfile({ extensions: {} })).config;
		const issues: Array<Diagnostic> = [];

		// Checkouts first: a [bundles.<n>] that points at a checkout's bundle narrows its access instead of declaring a second bundle.
		const checkouts: Array<CheckoutEntry> = [];
		const checkoutDrafts: Array<Draft> = [];
		const consumed = new Set<string>();
		for (const [name, checkout] of Object.entries(declared.checkouts ?? {})) {
			const dir = path.resolve(projectRoot, checkout.path);
			const present = yield* hasEntries(fs, dir);
			const access = checkout.access ?? "read";
			const declaredIn = origin("checkouts", name);
			const purpose = Option.fromNullishOr(checkout.purpose);
			checkouts.push({
				name,
				repo: normalised(checkout.repo),
				path: dir,
				kind: checkout.kind ?? "path",
				access,
				state: present ? "present" : "not-mounted",
				declaredIn,
				purpose,
			});

			const direct = (names: ReadonlyArray<string>) => names.map((n) => ({ name: n, root: path.join(dir, n) }));
			let candidates: ReadonlyArray<{ readonly name: string; readonly root: string }> = direct(checkout.bundles ?? []);
			const rootConfigFile = path.join(dir, GOVERNING_FILE);
			if (present && (yield* fileExists(fs, rootConfigFile))) {
				const rootConfig = yield* readConfigFile(rootConfigFile);
				if (!rootConfig.ok) {
					// The checkout's own config is the only way to know which bundles it holds: resolve none of them.
					candidates = [];
					issues.push(
						...severityIssue(
							defaultConfig,
							"bundle-config-invalid",
							rootConfigFile,
							`${rootConfig.message}; the bundles of checkout "${name}" were not resolved`,
						),
					);
				} else if (rootConfig.config.bundle_set !== undefined) {
					const discovered = yield* discover(dir, rootConfig.config.bundle_set.discover);
					issues.push(...rejectedIssues(defaultConfig, discovered.rejected));
					const wanted = checkout.bundles;
					candidates =
						wanted === undefined
							? discovered.bundles
							: wanted.map((n) => discovered.bundles.find((d) => d.name === n) ?? { name: n, root: path.join(dir, n) });
				}
			}
			for (const candidate of candidates) {
				let bundleAccess = access;
				for (const [key, direct] of Object.entries(declared.bundles ?? {})) {
					if (key === candidate.name && path.resolve(projectRoot, direct.path) === candidate.root) {
						consumed.add(key);
						if (direct.access !== undefined) bundleAccess = narrower(access, direct.access);
					}
				}
				checkoutDrafts.push({
					name: candidate.name,
					root: candidate.root,
					access: bundleAccess,
					declaredIn,
					checkout: Option.some(name),
					purpose,
					declaration: `[checkouts.${name}] bundle "${candidate.name}" at ${candidate.root}`,
				});
			}
		}

		const drafts: Array<Draft> = [];
		const hasOwnBundle = describesOwnBundle(resolved);
		const own: Draft | undefined = hasOwnBundle
			? {
					name: declared.bundle?.name ?? path.basename(resolved.bundleRoot),
					root: resolved.bundleRoot,
					access: "read-write",
					declaredIn: "project",
					checkout: Option.none(),
					purpose: Option.none(),
					declaration: "[bundle]",
				}
			: undefined;
		if (own !== undefined) drafts.push(own);
		for (const [name, direct] of Object.entries(declared.bundles ?? {})) {
			if (consumed.has(name)) continue;
			drafts.push({
				name,
				root: path.resolve(projectRoot, direct.path),
				access: direct.access ?? "read-write",
				declaredIn: origin("bundles", name),
				checkout: Option.none(),
				purpose: Option.none(),
				declaration: `[bundles.${name}]`,
			});
		}
		if (declared.bundle_set !== undefined) {
			const discovered = yield* discover(projectRoot, declared.bundle_set.discover);
			issues.push(...rejectedIssues(defaultConfig, discovered.rejected));
			for (const found of discovered.bundles) {
				drafts.push({
					name: found.name,
					root: found.root,
					access: "read-write",
					declaredIn: origin("bundle_set"),
					checkout: Option.none(),
					purpose: Option.none(),
					declaration: `[bundle_set] discovered "${found.name}" at ${found.root}`,
				});
			}
		}
		drafts.push(...checkoutDrafts);

		// Duplicates: one name, or one real path (only for roots that exist).
		const byName = new Map<string, Array<Draft>>();
		for (const draft of drafts) byName.set(draft.name, [...(byName.get(draft.name) ?? []), draft]);
		for (const [name, group] of byName) {
			if (group.length > 1) {
				return yield* new BundleSetConfigError({
					reason: `bundle name "${name}" is declared more than once`,
					declarations: group.map((d) => d.declaration),
				});
			}
		}
		const byReal = new Map<string, Array<Draft>>();
		for (const draft of drafts) {
			if (!(yield* isDirectory(fs, draft.root))) continue;
			const real = yield* fs.realPath(draft.root);
			byReal.set(real, [...(byReal.get(real) ?? []), draft]);
		}
		for (const [real, group] of byReal) {
			if (group.length > 1) {
				return yield* new BundleSetConfigError({
					reason: `bundles share one directory (${real})`,
					declarations: group.map((d) => d.declaration),
				});
			}
		}

		const presentCheckouts = checkouts.filter((c) => c.state === "present").map((c) => ({ repo: c.repo, dir: c.path }));
		const bundles: Array<BundleEntry> = [];
		for (const draft of drafts) {
			if (draft === own) {
				bundles.push({
					name: draft.name,
					root: draft.root,
					projectRoot,
					config: resolved.config,
					profile: resolved.profile,
					profileName: resolved.profileName,
					configPath: resolved.configPath,
					access: draft.access,
					state: (yield* isDirectory(fs, draft.root)) ? "present" : "not-mounted",
					declaredIn: "project",
					checkout: Option.none(),
					purpose: Option.none(),
					references: yield* referencesOf(resolved.config, projectRoot, repo, presentCheckouts),
					issues: [],
				});
				continue;
			}
			const governing = yield* readGoverning(draft.root);
			bundles.push({
				name: draft.name,
				root: draft.root,
				projectRoot: draft.root,
				config: governing.config,
				profile: governing.profile,
				profileName: governing.profileName,
				configPath: governing.configPath,
				access: draft.access,
				state: governing.state,
				declaredIn: draft.declaredIn,
				checkout: draft.checkout,
				purpose: draft.purpose,
				references: yield* referencesOf(governing.config, projectRoot, repo, presentCheckouts),
				issues: governing.issues,
			});
		}

		return { projectRoot, repo, bundles, checkouts, sources: resolved.sources, issues };
	});

/**
 * Picks the bundles a command acts on: every one when `name` is `None`, else the one named.
 *
 * @public
 */
export const selectBundles = (
	set: BundleSet,
	name: Option.Option<string>,
): Effect.Effect<ReadonlyArray<BundleEntry>, UnknownBundleError> =>
	Option.match(name, {
		onNone: () => Effect.succeed(set.bundles),
		onSome: (wanted) => {
			const found = set.bundles.filter((b) => b.name === wanted);
			return found.length > 0
				? Effect.succeed(found)
				: Effect.fail(new UnknownBundleError({ name: wanted, declared: set.bundles.map((b) => b.name) }));
		},
	});
