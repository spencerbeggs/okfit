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

/**
 * Whether a bundle's root is there and readable: `invalid` is a governing config that fails to parse, or a checkout's
 * bundle whose directory or `okfit.toml` is a link that leaves the checkout (nothing of it is read).
 *
 * @public
 */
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
	/**
	 * The repository is present here (a present checkout, or the consumer's own repository) but `path` names no
	 * directory in it (a typo, or a file): a reference through this root is `reference-missing`, not "not present here".
	 * `false` when the repository is absent, and when `path` leaves the repository through a link (not mounted).
	 */
	readonly missing: boolean;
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
	/**
	 * The top-level `repo`, else the project root's `origin` remote, normalised. The remote is asked only when a bundle
	 * declares a reference to a repository no present checkout holds, so it is `None` for a set with no such reference.
	 */
	readonly repo: Option.Option<string>;
	readonly bundles: ReadonlyArray<BundleEntry>;
	/** The project's own `[bundle]` bundle, when the config describes one: the one definition every front end uses. */
	readonly own: Option.Option<BundleEntry>;
	readonly checkouts: ReadonlyArray<CheckoutEntry>;
	/** The consumer's effective config (`DEFAULTS < profile < file`): its `[lint]` governs every finding of the set itself. */
	readonly config: OkfitConfig;
	readonly sources: ReadonlyArray<ConfigSourceInfo>;
	/** Findings that belong to no bundle: a checkout root config that does not parse, a discovered directory whose name is not a bundle name. */
	readonly issues: ReadonlyArray<Diagnostic>;
}

/**
 * The config describes a bundle set that cannot exist: two bundles with one name or one real path, one bundle inside
 * another, or an unusable discovery glob. `declarations` lists where each offender was declared.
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

/** A bundle a checkout may hold, before it is confined to the checkout. */
interface Candidate {
	readonly name: string;
	readonly root: string;
	/** Not found by the checkout's own discovery: not mounted, never touched. */
	readonly unfound?: true;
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
	/** A checkout's bundle that must not be read: nothing beyond its root link is touched, and it joins no path check. */
	readonly blocked: Option.Option<{ readonly state: BundleState; readonly issues: ReadonlyArray<Diagnostic> }>;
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

interface Discovered {
	readonly bundles: ReadonlyArray<{ readonly name: string; readonly root: string }>;
	/** Directories that hold an okfit.toml but whose name is not a valid bundle name: skipped. */
	readonly rejected: ReadonlyArray<{ readonly name: string; readonly file: string }>;
}

/**
 * A `FileSystem` for walking an untrusted checkout: nothing is stat'ed, listed, read or resolved through a link that
 * leaves `base`. Every method first requires the target's parent directory to be confined inside `base` by real path
 * (the checkout directory itself is allowed), and answers `NotFound` (`exists`: `false`) otherwise, so a root such as
 * `groups/team` behind a `groups` link out is never reached. The one thing consulted about such a link is the link
 * itself (its `lstat`, and the real-path resolution that decides it leaves). A link that does leave answers `stat` with
 * its own `lstat` (the walker `stat`s every link it passes over); one named like a governing config answers as a file,
 * so the bundle it sits in is still discovered and the config is then refused and reported by {@link readGoverning}.
 *
 * The walker calls only `exists`, `lstat`, `readDirectory`, `readLink`, `realPath` and `stat`; each is guarded here.
 * `readFile` and `readFileString` are guarded too, though it never calls them. `open` and the write methods are not
 * reachable from a walk.
 */
const confinedWalk = (fs: FileSystem.FileSystem, path: Path.Path, base: string): FileSystem.FileSystem => {
	// Walk the parent's segments from `base`, never past a link that leaves it: each segment is `lstat`ed only after
	// every segment above it was shown to stay inside, and a link is resolved (its real path, not what lies beyond) to
	// decide that. An absent segment ends the walk: nothing is there to reach.
	const parentConfined = (target: string): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			const parent = path.dirname(target);
			if (target === base || parent === base) return true;
			if (!withinRoot(base, parent, path)) return false;
			let prefix = base;
			for (const segment of path.relative(base, parent).split(path.sep)) {
				prefix = path.join(prefix, segment);
				const info = yield* fs.lstat(prefix).pipe(Effect.orElseSucceed(() => undefined));
				if (info === undefined) return true;
				if (info.type !== "SymbolicLink") continue;
				const real = yield* confinedReal(base, prefix).pipe(
					Effect.provideService(FileSystem.FileSystem, fs),
					Effect.provideService(Path.Path, path),
					Effect.orElseSucceed(() => Option.none<string>()),
				);
				if (Option.isNone(real)) return false;
			}
			return true;
		});
	const notFound = (method: string, target: string) =>
		PlatformError.systemError({ _tag: "NotFound", module: "FileSystem", method, pathOrDescriptor: target });
	const guard =
		<A>(method: string, call: (target: string) => Effect.Effect<A, PlatformError.PlatformError>) =>
		(target: string) =>
			Effect.flatMap(parentConfined(target), (ok) => (ok ? call(target) : Effect.fail(notFound(method, target))));
	const stat = guard("stat", (target) =>
		fs.lstat(target).pipe(
			Effect.flatMap((info) =>
				info.type !== "SymbolicLink"
					? fs.stat(target)
					: confinedReal(base, target).pipe(
							Effect.flatMap((real) =>
								Option.isSome(real)
									? fs.stat(target)
									: Effect.succeed(
											path.basename(target) === GOVERNING_FILE ? { ...info, type: "File" as const } : info,
										),
							),
						),
			),
			Effect.provideService(FileSystem.FileSystem, fs),
			Effect.provideService(Path.Path, path),
		),
	);
	return {
		...fs,
		stat,
		lstat: guard("lstat", (target) => fs.lstat(target)),
		readLink: guard("readLink", (target) => fs.readLink(target)),
		realPath: guard("realPath", (target) => fs.realPath(target)),
		readFile: guard("readFile", (target) => fs.readFile(target)),
		readFileString: (target, encoding) =>
			guard("readFileString", (confined) => fs.readFileString(confined, encoding))(target),
		readDirectory: (target, options) =>
			guard("readDirectory", (confined) => fs.readDirectory(confined, options))(target),
		exists: (target) =>
			Effect.flatMap(parentConfined(target), (ok) => (ok ? fs.exists(target) : Effect.succeed(false))),
	};
};

/**
 * Every `okfit.toml` the globs match under `cwd` (links never followed), as one bundle per directory, the root itself
 * excluded. With `untrusted` (a checkout), the walk never stats through a link that leaves `cwd`.
 */
const discover = (
	cwd: string,
	globs: ReadonlyArray<string>,
	untrusted = false,
): Effect.Effect<Discovered, BundleSetConfigError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const fs = yield* FileSystem.FileSystem;
		const walkFs = untrusted ? confinedWalk(fs, path, cwd) : fs;
		const found = new Map<string, { readonly name: string; readonly root: string }>();
		const rejected = new Map<string, { readonly name: string; readonly file: string }>();
		for (const glob of globs) {
			const failure = (reason: string) =>
				new BundleSetConfigError({ reason, declarations: [`bundle_set.discover "${glob}" under ${cwd}`] });
			const pattern = yield* GlobPattern.compile(glob).pipe(
				Effect.mapError((cause) => failure(`discovery glob does not compile (${cause.message})`)),
			);
			const matches = yield* descend(pattern, { cwd, match: "file" }).pipe(
				Effect.provideService(FileSystem.FileSystem, walkFs),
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

/**
 * The consumer's own repository: the `repo` key, else the project root's `origin`; any failure to ask git is `None`.
 * Git is asked only when `needed`: nothing resolves against the consumer's repository unless a bundle declares a
 * reference to one no present checkout holds.
 */
const ownRepository = (
	resolved: ResolvedProjectConfig,
	needed: boolean,
): Effect.Effect<Option.Option<string>, never, Git> =>
	Effect.gen(function* () {
		const declared = resolved.config.repo;
		if (declared !== undefined) return RepoIdentity.normalize(declared);
		if (!needed) return Option.none<string>();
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

/** Where a checkout's bundle came from, for the message of a link that leaves the checkout. */
interface CheckoutOrigin {
	readonly checkout: string;
	readonly bundle: string;
}

/** The finding for a checkout's bundle (or its config file) reached through a link that leaves the checkout. */
const escapeIssue = (
	config: OkfitConfig,
	origin: CheckoutOrigin,
	file: string,
	what: "directory" | "okfit.toml",
): ReadonlyArray<Diagnostic> =>
	severityIssue(
		config,
		"bundle-config-invalid",
		file,
		what === "directory"
			? `bundle "${origin.bundle}" of checkout "${origin.checkout}": its directory is a link that leaves the checkout (or cannot be resolved), so it was not loaded`
			: `bundle "${origin.bundle}" of checkout "${origin.checkout}": its okfit.toml is a link that leaves the checkout or the bundle's directory, so it was not loaded`,
	);

/**
 * Reads `<root>/okfit.toml` as the bundle's governing config and merges it `DEFAULTS < profile < file`. A checkout's
 * bundle (`untrusted`) is read only when the config file's real path stays inside the bundle root's real path; a
 * `okfit.toml` that is a link out is `invalid` (with the finding at the severity `issueConfig` gives) and never read.
 */
const readGoverning = (
	root: string,
	options: { readonly issueConfig: OkfitConfig; readonly untrusted?: CheckoutOrigin },
): Effect.Effect<Governing, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const file = path.join(root, GOVERNING_FILE);
		const defaults = yield* mergeWithProfile({ extensions: {} });
		const absent: Governing = { state: "not-mounted", ...defaults, configPath: undefined, issues: [] };
		if (!(yield* hasEntries(fs, root))) return absent;
		if (options.untrusted !== undefined && Option.isNone(yield* confinedReal(root, file))) {
			return {
				...absent,
				state: "invalid",
				issues: escapeIssue(options.issueConfig, options.untrusted, file, "okfit.toml"),
			};
		}
		if (!(yield* fileExists(fs, file))) return absent;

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

/** Where a reference root's directory is, inside the repository's directory. */
type RootState =
	| { readonly _tag: "found"; readonly dir: string }
	| { readonly _tag: "missing" }
	| { readonly _tag: "escapes" };

/**
 * Classifies the directory a reference root names under `dir` (a present checkout, or the consumer's own repository):
 * `found` when the real path of `dir/sub` stays inside the real path of `dir` and is a directory, `missing` when it
 * stays inside (as far as it exists) but is absent or not a directory, `escapes` when it climbs out, is a link out, or
 * cannot be resolved. Only `found` is ever stat'ed, read, listed or passed to git; an empty `sub` is `dir` itself.
 */
const classifyRoot = (
	fs: FileSystem.FileSystem,
	path: Path.Path,
	dir: string,
	sub: string,
): Effect.Effect<RootState, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const absolute = path.resolve(dir, sub);
		if (sub !== "" && !withinRoot(dir, absolute, path)) return { _tag: "escapes" } as const;
		const real = sub === "" ? yield* realOrAbsent(dir) : yield* confinedReal(dir, absolute);
		if (Option.isNone(real)) return { _tag: "escapes" } as const;
		return (yield* isDirectory(fs, real.value))
			? ({ _tag: "found", dir: absolute } as const)
			: ({ _tag: "missing" } as const);
	});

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
	Effect.map(classifyRoot(fs, path, dir, sub), (state) =>
		state._tag === "found" ? Option.some(state.dir) : Option.none<string>(),
	);

/** The directory holding `repo`: a present checkout of it, else the project root when `repo` is the consumer's own. */
const repositoryDir = (
	repo: string,
	projectRoot: string,
	own: Option.Option<string>,
	presentCheckouts: ReadonlyArray<{ readonly repo: string; readonly dir: string }>,
): string | undefined => {
	const checkout = presentCheckouts.find((c) => RepoIdentity.equals(c.repo, repo));
	if (checkout !== undefined) return checkout.dir;
	return Option.isSome(own) && RepoIdentity.equals(own.value, repo) ? projectRoot : undefined;
};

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
			const dir = repositoryDir(repo, projectRoot, own, presentCheckouts);
			const state = dir === undefined ? undefined : yield* classifyRoot(fs, path, dir, sub);
			roots.set(name, {
				name,
				repo,
				path: sub,
				local: state?._tag === "found" ? Option.some(state.dir) : Option.none<string>(),
				missing: state?._tag === "missing",
			});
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

		// Every finding of the set itself takes its severity from the consumer's effective config, never a default table.
		const consumerConfig = resolved.config;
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

			// A checkout is another repository's content: its root config, its bundles' directories and their configs are
			// untrusted, so each is resolved by real path and must stay inside the checkout before it is stat'ed or read.
			const direct = (names: ReadonlyArray<string>): ReadonlyArray<Candidate> =>
				names.map((n) => ({ name: n, root: path.join(dir, n) }));
			let candidates: ReadonlyArray<Candidate> = direct(checkout.bundles ?? []);
			const rootConfigFile = path.join(dir, GOVERNING_FILE);
			if (present && Option.isNone(yield* confinedReal(dir, rootConfigFile))) {
				candidates = [];
				issues.push(
					...severityIssue(
						consumerConfig,
						"bundle-config-invalid",
						rootConfigFile,
						`checkout "${name}": its okfit.toml is a link that leaves the checkout, so it was not read; the bundles of checkout "${name}" were not resolved`,
					),
				);
			} else if (present && (yield* fileExists(fs, rootConfigFile))) {
				const rootConfig = yield* readConfigFile(rootConfigFile);
				if (!rootConfig.ok) {
					// The checkout's own config is the only way to know which bundles it holds: resolve none of them.
					candidates = [];
					issues.push(
						...severityIssue(
							consumerConfig,
							"bundle-config-invalid",
							rootConfigFile,
							`${rootConfig.message}; the bundles of checkout "${name}" were not resolved`,
						),
					);
				} else if (rootConfig.config.bundle_set !== undefined) {
					const discovered = yield* discover(dir, rootConfig.config.bundle_set.discover, true);
					issues.push(...rejectedIssues(consumerConfig, discovered.rejected));
					const wanted = checkout.bundles;
					// A listed name discovery did not find is not mounted: the direct-naming fallback is for a checkout
					// that declares no bundle_set.
					candidates =
						wanted === undefined
							? discovered.bundles
							: wanted.map(
									(n): Candidate =>
										discovered.bundles.find((d) => d.name === n) ?? {
											name: n,
											root: path.join(dir, n),
											unfound: true,
										},
								);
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
				const escapes =
					present && candidate.unfound !== true && Option.isNone(yield* confinedReal(dir, candidate.root));
				checkoutDrafts.push({
					name: candidate.name,
					root: candidate.root,
					access: bundleAccess,
					declaredIn,
					checkout: Option.some(name),
					purpose,
					declaration: `[checkouts.${name}] bundle "${candidate.name}" at ${candidate.root}`,
					blocked: escapes
						? Option.some({
								state: "invalid",
								issues: escapeIssue(
									consumerConfig,
									{ checkout: name, bundle: candidate.name },
									candidate.root,
									"directory",
								),
							})
						: candidate.unfound === true
							? Option.some({ state: "not-mounted", issues: [] })
							: Option.none(),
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
					blocked: Option.none(),
				}
			: undefined;
		if (own !== undefined) drafts.push(own);
		// A bundle whose lexical root lies inside a DECLARED checkout is the checkout's content, whoever named it: it is
		// held to the checkout's boundary (confined by real path, its config read untrusted) and to the checkout's
		// access, which it may narrow and never widen. The test is lexical, consumer text against consumer text, so no
		// link is resolved to decide it. A root outside every declared checkout stays the consumer's own, trusted.
		const inDeclaredCheckout = (draft: Draft) =>
			Effect.gen(function* () {
				const holder = checkouts
					.filter((c) => withinRoot(c.path, draft.root, path))
					.reduce<CheckoutEntry | undefined>(
						(deepest, c) => (deepest === undefined || c.path.length > deepest.path.length ? c : deepest),
						undefined,
					);
				if (holder === undefined) return draft;
				// The checkout directory itself is the consumer's own path; anything beneath it is the checkout's.
				const escapes =
					holder.state === "present" &&
					draft.root !== holder.path &&
					Option.isNone(yield* confinedReal(holder.path, draft.root));
				return {
					...draft,
					access: narrower(holder.access, draft.access),
					checkout: Option.some(holder.name),
					purpose: holder.purpose,
					blocked: escapes
						? Option.some({
								state: "invalid" as const,
								issues: escapeIssue(
									consumerConfig,
									{ checkout: holder.name, bundle: draft.name },
									draft.root,
									"directory",
								),
							})
						: draft.blocked,
				} satisfies Draft;
			});
		for (const [name, direct] of Object.entries(declared.bundles ?? {})) {
			if (consumed.has(name)) continue;
			// Without an `access` of its own, a bundle inside a checkout takes the checkout's.
			drafts.push(
				yield* inDeclaredCheckout({
					name,
					root: path.resolve(projectRoot, direct.path),
					access: direct.access ?? "read-write",
					declaredIn: origin("bundles", name),
					checkout: Option.none(),
					purpose: Option.none(),
					declaration: `[bundles.${name}]`,
					blocked: Option.none(),
				}),
			);
		}
		if (declared.bundle_set !== undefined) {
			const discovered = yield* discover(projectRoot, declared.bundle_set.discover);
			issues.push(...rejectedIssues(consumerConfig, discovered.rejected));
			for (const found of discovered.bundles) {
				drafts.push(
					yield* inDeclaredCheckout({
						name: found.name,
						root: found.root,
						access: "read-write",
						declaredIn: origin("bundle_set"),
						checkout: Option.none(),
						purpose: Option.none(),
						declaration: `[bundle_set] discovered "${found.name}" at ${found.root}`,
						blocked: Option.none(),
					}),
				);
			}
		}
		drafts.push(...checkoutDrafts);

		// Duplicates: one name, or one real path (only for roots that exist), and one bundle inside another.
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
		// A blocked draft is never stat'ed: its root may lead out of its checkout.
		const byReal = new Map<string, Array<Draft>>();
		for (const draft of drafts) {
			if (Option.isSome(draft.blocked) || !(yield* isDirectory(fs, draft.root))) continue;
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
		// Bundles may not be nested, whatever their access: the outer one loads the inner one's files as its own
		// concepts, so a read-only inner bundle would be written through the outer one. Siblings are not nested.
		for (const [inner, [innerDraft]] of byReal) {
			for (const [outer, [outerDraft]] of byReal) {
				if (inner === outer || innerDraft === undefined || outerDraft === undefined) continue;
				if (withinRoot(outer, inner, path)) {
					return yield* new BundleSetConfigError({
						reason: `bundles may not be nested: bundle "${innerDraft.name}" lies inside bundle "${outerDraft.name}" (${inner} is inside ${outer}); move one of them`,
						declarations: [outerDraft.declaration, innerDraft.declaration],
					});
				}
			}
		}

		const presentCheckouts = checkouts.filter((c) => c.state === "present").map((c) => ({ repo: c.repo, dir: c.path }));
		// Read every bundle's governing config first: whether git is asked about the consumer's repository depends on them.
		const governings = new Map<Draft, Governing>();
		const defaultGoverning = yield* mergeWithProfile({ extensions: {} });
		for (const draft of drafts) {
			if (draft === own) continue;
			governings.set(
				draft,
				Option.isSome(draft.blocked)
					? {
							state: draft.blocked.value.state,
							...defaultGoverning,
							configPath: undefined,
							issues: draft.blocked.value.issues,
						}
					: yield* readGoverning(draft.root, {
							issueConfig: consumerConfig,
							...(Option.isSome(draft.checkout)
								? { untrusted: { checkout: draft.checkout.value, bundle: draft.name } }
								: {}),
						}),
			);
		}
		const configs = [...(own === undefined ? [] : [resolved.config]), ...[...governings.values()].map((g) => g.config)];
		const needsOwnRepository = configs.some((config) =>
			Object.values(config.references ?? {}).some(
				(reference) => !presentCheckouts.some((c) => RepoIdentity.equals(c.repo, normalised(reference.repo))),
			),
		);
		const repo = yield* ownRepository(resolved, needsOwnRepository);

		const bundles: Array<BundleEntry> = [];
		let ownEntry: BundleEntry | undefined;
		for (const draft of drafts) {
			if (draft === own) {
				ownEntry = {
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
				};
				bundles.push(ownEntry);
				continue;
			}
			const governing = governings.get(draft);
			if (governing === undefined) continue;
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

		return {
			projectRoot,
			repo,
			bundles,
			own: Option.fromNullishOr(ownEntry),
			checkouts,
			config: consumerConfig,
			sources: resolved.sources,
			issues,
		};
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
