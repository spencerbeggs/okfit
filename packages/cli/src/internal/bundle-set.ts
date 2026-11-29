import { Git } from "@effected/git";
import type { LoadedBundle } from "@okfit/core";
import { Bundle, Diagnostic, OkfVersion, OkfitConfig } from "@okfit/core";
import type {
	BundleEntry,
	BundleSet,
	JsonBundle,
	RenderedDiagnostic,
	ResolvedProjectConfig,
	TargetResolutionError,
} from "@okfit/engine";
import { Targets, loadSet, resolveBundleSet, resolveProjectConfig, selectBundles, writableOf } from "@okfit/engine";
import type { PlatformError } from "effect";
import { Console, Effect, FileSystem, Option, Path } from "effect";
import { scopeTo } from "./scope.js";
import { ValidateUsageError } from "./validate-usage.js";

/**
 * What every command that reads config needs, resolved once: the merged config, the bundle set it describes and
 * the bundles `--bundle` selects.
 *
 * @internal
 */
export interface ProjectSet {
	readonly resolved: ResolvedProjectConfig;
	readonly set: BundleSet;
	/** Every bundle of the set, or the one `--bundle` names. */
	readonly selected: ReadonlyArray<BundleEntry>;
	/** `--bundle` was given. */
	readonly named: boolean;
	/** The project's own `[bundle]` bundle, when it declares one. */
	readonly own: Option.Option<BundleEntry>;
}

/**
 * The one path every command takes to its bundles: resolve the config (`--no-local` skips the local file), resolve the
 * bundle set it describes, and select with `--bundle`.
 *
 * @remarks
 * A project whose only bundle is its own `[bundle]` and whose root is missing keeps today's failure (the load error
 * naming the root) instead of becoming a "not mounted" note: nothing declared a set, so nothing is optional.
 *
 * @internal
 */
export const resolveSet = (input: {
	readonly root: Option.Option<string>;
	readonly config: Option.Option<string>;
	readonly bundle: Option.Option<string>;
	readonly noLocal: boolean;
	readonly cwd: string;
	/** Fail as a single-bundle project always did when its only bundle's root is missing (default). `context` reads no bundle and passes `false`. */
	readonly requireRoot?: boolean;
}) =>
	Effect.gen(function* () {
		const resolved = yield* resolveProjectConfig({
			pathArg: input.root,
			explicitConfigPath: input.config,
			cwd: input.cwd,
			noLocal: input.noLocal,
		});
		const set = yield* resolveBundleSet(resolved).pipe(Effect.provide(Git.layer));
		const selected = yield* selectBundles(set, input.bundle);
		const own = Option.fromNullishOr(set.bundles.find((entry) => entry.config === resolved.config));
		const only = selected[0];
		if (
			input.requireRoot !== false &&
			set.bundles.length === 1 &&
			only !== undefined &&
			only.state === "not-mounted" &&
			Option.isSome(own)
		) {
			yield* Bundle.load({ root: only.root });
		}
		return { resolved, set, selected, named: Option.isSome(input.bundle), own } satisfies ProjectSet;
	});

/** The path of `entry` relative to the project root, with forward slashes (`.` for the root itself). */
export const relativeBundlePath = (set: BundleSet, entry: BundleEntry, path: Path.Path): string => {
	const relative = path.relative(set.projectRoot, entry.root);
	return relative === "" ? "." : relative.split(path.sep).join("/");
};

/** `bundle <name> (<path>)`: the heading of a bundle's group in text output. */
export const bundleHeading = (set: BundleSet, entry: BundleEntry, path: Path.Path): string =>
	`bundle ${entry.name} (${relativeBundlePath(set, entry, path)})`;

/** The one line a bundle that is not mounted gets in text output. */
export const notMountedLine = (set: BundleSet, entry: BundleEntry, path: Path.Path): string =>
	`${bundleHeading(set, entry, path)}: not mounted`;

/** The `bundles` array of a JSON envelope for `entries`, with each bundle's concept count and OKF version from `loaded`. */
export const jsonBundles = (
	set: BundleSet,
	entries: ReadonlyArray<BundleEntry>,
	loaded: ReadonlyMap<string, LoadedBundle>,
	path: Path.Path,
): ReadonlyArray<JsonBundle> =>
	entries.map((entry) => {
		const bundle = entry.state === "present" ? loaded.get(entry.name) : undefined;
		return {
			name: entry.name,
			path: relativeBundlePath(set, entry, path),
			access: entry.access,
			state: entry.state,
			declared_in: entry.declaredIn,
			concepts: bundle === undefined ? 0 : bundle.concepts.size,
			okf_version: bundle === undefined ? null : Option.getOrNull(OkfVersion.declared(bundle)),
			profile: bundle === undefined ? null : Option.match(entry.profile, { onNone: () => null, onSome: (p) => p.name }),
		};
	});

/** `--verbose`: each loaded config file and its tier, one line each, on stderr. */
export const printSources = (set: BundleSet) =>
	Effect.forEach(set.sources, (source) => Console.error(`config ${source.tier} ${source.path}`), { discard: true });

/** One note per read-only bundle a run over every bundle skipped, on stderr. */
export const printSkipped = (skipped: ReadonlyArray<BundleEntry>) =>
	Effect.forEach(
		skipped,
		(entry) =>
			Console.error(
				`note: skipped bundle "${entry.name}": read-only${Option.isSome(entry.checkout) ? ` (checkout "${entry.checkout.value}")` : ""}`,
			),
		{ discard: true },
	);

/**
 * Splits `entries` for a command that writes: the present ones it may change and the read-only ones it skips (each
 * of which gets a note). A bundle that is not mounted is neither: the caller reports it.
 */
export const writablePresent = (entries: ReadonlyArray<BundleEntry>) => {
	const present = entries.filter((entry) => entry.state === "present");
	return writableOf(present);
};

const usage = (reason: string) => new ValidateUsageError({ reason });

/** The longest-rooted present bundle that holds the existing file `arg` names (absolute, or relative to `cwd`). */
const ownerByPath = (entries: ReadonlyArray<BundleEntry>, arg: string, cwd: string) =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const absolute = path.isAbsolute(arg) ? arg : path.resolve(cwd, arg);
		if (!(yield* fs.exists(absolute).pipe(Effect.orElseSucceed(() => false)))) return undefined;
		const real = yield* fs.realPath(absolute).pipe(Effect.orElseSucceed(() => absolute));
		let best: { readonly entry: BundleEntry; readonly length: number } | undefined;
		for (const entry of entries) {
			const root = yield* fs.realPath(entry.root).pipe(Effect.orElseSucceed(() => entry.root));
			const relative = path.relative(root, real);
			if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
				continue;
			}
			if (best === undefined || root.length > best.length) best = { entry, length: root.length };
		}
		return best?.entry;
	});

/**
 * The bundle that holds the concepts `args` name: the one `--bundle` names, else the one a path argument lies in,
 * else the only present one, else the one that resolves every argument as an id.
 *
 * @remarks
 * `--bundle` must agree with a path argument that lies in another bundle (a usage error). Arguments that lie in
 * different bundles are a usage error: a command acts on one bundle at a time. An id several bundles hold is
 * ambiguous and names the bundles. An id none holds fails with the target error of the first bundle.
 */
export const holdingBundle = (project: ProjectSet, args: ReadonlyArray<string>, cwd: string) =>
	Effect.gen(function* () {
		const present = project.set.bundles.filter((entry) => entry.state === "present");
		const owners = new Map<string, { readonly entry: BundleEntry; readonly arg: string }>();
		for (const arg of args) {
			const owner = yield* ownerByPath(present, arg, cwd);
			if (owner !== undefined && !owners.has(owner.name)) owners.set(owner.name, { entry: owner, arg });
		}
		if (owners.size > 1) {
			return yield* usage(
				`${[...owners.values()].map((o) => o.arg).join(", ")} lie in different bundles (${[...owners.keys()].join(", ")}); run one bundle at a time`,
			);
		}
		const byPath = [...owners.values()][0];
		const named = project.named ? project.selected[0] : undefined;
		if (named !== undefined) {
			if (byPath !== undefined && byPath.entry.name !== named.name) {
				return yield* usage(
					`--bundle ${named.name} disagrees with ${byPath.arg}, which lies in bundle ${byPath.entry.name}`,
				);
			}
			if (named.state !== "present") return yield* usage(`bundle "${named.name}" is not mounted here (${named.state})`);
			return named;
		}
		if (byPath !== undefined) return byPath.entry;
		const candidates = project.selected.filter((entry) => entry.state === "present");
		const first = candidates[0];
		if (first === undefined) return yield* usage("no bundle of this project is mounted");
		if (candidates.length === 1) return first;
		const loaded = yield* loadSet(project.set);
		const holders: Array<BundleEntry> = [];
		let failure: TargetResolutionError | PlatformError.PlatformError | undefined;
		for (const entry of candidates) {
			const own = loaded.loaded.get(entry.root);
			if (own === undefined) continue;
			const found = yield* Effect.result(Targets.resolve(args, own.bundle, cwd));
			if (found._tag === "Success") holders.push(entry);
			else failure ??= found.failure;
		}
		const [holder] = holders;
		if (holder !== undefined && holders.length === 1) return holder;
		if (holders.length > 1) {
			return yield* usage(
				`${args.join(", ")} is held by bundles ${holders.map((h) => h.name).join(", ")}; name one with --bundle`,
			);
		}
		if (failure !== undefined) return yield* failure;
		return yield* usage(`${args.join(", ")} is held by no bundle`);
	});

/**
 * The one bundle a command with no target writes to: the one `--bundle` names, or the only present one. More than one
 * present bundle and no `--bundle` is a usage error naming `what`.
 */
export const soleBundle = (project: ProjectSet, what: string) =>
	Effect.gen(function* () {
		const named = project.named ? project.selected[0] : undefined;
		if (named !== undefined) {
			if (named.state !== "present") return yield* usage(`bundle "${named.name}" is not mounted here (${named.state})`);
			return named;
		}
		const candidates = project.selected.filter((entry) => entry.state === "present");
		const [only] = candidates;
		if (only === undefined) return yield* usage("no bundle of this project is mounted");
		if (candidates.length > 1) {
			return yield* usage(
				`${what} acts on one bundle; name it with --bundle (${candidates.map((entry) => entry.name).join(", ")})`,
			);
		}
		return only;
	});

/**
 * Narrows `diagnostics` to the named targets, each resolved in the bundles that ran.
 *
 * @remarks
 * With one bundle this is the single-bundle narrowing unchanged. With several, a finding survives when its bundle
 * resolved a target to its file; a target no bundle holds fails with the error the first bundle gives for it, as
 * the single-bundle run does.
 */
export const scopeSet = (
	diagnostics: ReadonlyArray<RenderedDiagnostic>,
	targets: ReadonlyArray<string>,
	ran: ReadonlyArray<{ readonly name: string; readonly bundle: LoadedBundle }>,
	cwd: string,
) =>
	Effect.gen(function* () {
		const [only] = ran;
		if (targets.length === 0 || only === undefined) return targets.length === 0 ? diagnostics : [];
		if (ran.length === 1) return yield* scopeTo(diagnostics, targets, only.bundle, cwd);
		const scopes = new Map<string, Set<string>>();
		for (const target of targets) {
			let held = false;
			for (const { name, bundle } of ran) {
				const found = yield* Effect.result(Targets.resolve([target], bundle, cwd, { files: true }));
				if (found._tag !== "Success") continue;
				held = true;
				const scope = scopes.get(name) ?? new Set<string>();
				for (const resolved of found.success) scope.add(resolved.path);
				scopes.set(name, scope);
			}
			// A target none holds is the single-bundle error, from the first bundle.
			if (!held) yield* Targets.resolve([target], only.bundle, cwd, { files: true });
		}
		return diagnostics.filter(
			(diagnostic) => diagnostic.bundle !== undefined && scopes.get(diagnostic.bundle)?.has(diagnostic.file) === true,
		);
	});

/**
 * `config-local-tracked`: git lists the local config file in its index, so the bundles private to this machine are
 * on their way into the repository. Asks through the kit's `Git` from the file's own directory; an unanswerable
 * question (not a repository, git missing) is no finding. Nothing when the run loaded no local file or the lint is `off`.
 */
export const localTrackedFindings = (set: BundleSet, config: OkfitConfig) =>
	Effect.gen(function* () {
		const local = set.sources.find((source) => source.tier === "local");
		const severity = OkfitConfig.severityFor(config, "config-local-tracked");
		if (local === undefined || severity === "off") return [] as ReadonlyArray<Diagnostic>;
		const path = yield* Path.Path;
		const git = yield* Git;
		const entries = yield* git
			.lsFiles(path.dirname(local.path), { pathspec: [path.basename(local.path)] })
			.pipe(Effect.orElseSucceed(() => []));
		if (entries.length === 0) return [] as ReadonlyArray<Diagnostic>;
		const file = path.relative(set.projectRoot, local.path);
		return [
			Diagnostic.make({
				file,
				code: "config-local-tracked",
				severity,
				message: `${file} is tracked by git, but it names bundles private to this machine; untrack it (git rm --cached ${file}) and add it to .gitignore`,
			}),
		];
	});

/** Every present bundle of the set, loaded, by name: what a JSON envelope's `bundles` counts concepts from. */
export const loadedByName = (set: BundleSet) =>
	Effect.map(loadSet(set), (loaded) => new Map([...loaded.loaded.values()].map(({ name, bundle }) => [name, bundle])));
