import type { Git, GitCommandError, UnknownRefError } from "@effected/git";
import type { BundleLoadError, LinkGraph, LoadedBundle, OkfitConfig } from "@okfit/core";
import { Bundle, Graph } from "@okfit/core";
import type {
	ConceptOutsideRepositoryError,
	ConceptSignal,
	GitHistory,
	GitHistoryError,
	Profile,
	RepositoryConfigRefusedError,
} from "@okfit/profiles";
import type { DateTime, PlatformError } from "effect";
import { Context, Effect, FileSystem, Option, Path, Ref, Semaphore } from "effect";
import type { Digest } from "effect/crypto";
import { localConfigPath } from "../config/local.js";
import { repositoryTrustFor } from "../config/repositoryTrust.js";
import { PROJECT_CONFIG_NAMES } from "../init/scaffold.js";
import type { MigrationFixKind } from "../migrate/findings.js";
import { migrationFindings, readsOlderThan } from "../migrate/findings.js";
import type { MigrationFixPlan } from "../migrate/fix.js";
import { planMigrationFixes } from "../migrate/fix.js";
import { readMarkdownSources } from "../move/sources.js";
import { OverlayDocuments, makeOverlayFileSystem } from "../overlay/layer.js";
import type { RenderedDiagnostic } from "../render/sort.js";
import { collect, sort } from "../render/sort.js";
import type { ReferenceContext } from "../validate/references.js";
import { run } from "../validate/run.js";
import type { DiagnosticsByFile } from "./diff.js";
import { diffDiagnostics, groupByFile } from "./diff.js";
import { withFallbackRange } from "./range.js";

/**
 * One bundle root's fixed inputs; `config` and `profile` come from the caller's
 * `resolveProjectConfig`.
 *
 * @public
 */
export interface BundleSessionOptions {
	readonly root: string;
	/** Absolute project root: the only place a repository `resource` is ever checked. */
	readonly projectRoot: string;
	readonly config: OkfitConfig;
	readonly profile: Option.Option<Profile>;
	/** The config file the project resolved, named in messages about it; omit when none was found (`undefined` is the same as absent). */
	readonly configPath?: string | undefined;
	/**
	 * The OKF version whose migration report the session adds (`"0.3"`), fixed for the session's life; omit it (or
	 * pass `undefined`) for no migration findings, ever. Each revalidate adds the `migrate` findings only while the
	 * bundle it just loaded reads as older than this version, so declaring the version in the root `index.md`
	 * buffer clears them on the next revalidate and removing it brings them back. A bundle that does not read as
	 * older does not have its non-concept Markdown read for them.
	 */
	readonly migrationTarget?: string | undefined;
	/**
	 * The declared checkout the bundle sits in, as the resolver placed it (`placeOwnBundle`'s `checkout`): `None` reads
	 * the bundle's repository as the consumer's own (the pin form of the kit's untrusted mode), `Some` under the strict
	 * allow-list. Omit it and the reads stay strict.
	 */
	readonly checkout?: Option.Option<string> | undefined;
}

/**
 * `edit` skips the git tier of the provenance lint (`skipProvenance: true`); `full` runs every tier.
 *
 * @public
 */
export type RevalidateTier = "edit" | "full";

/** @public */
export interface RevalidateOptions {
	/** Read once by the caller per revalidate; the engine never reads a Clock. */
	readonly now: DateTime.Utc;
	readonly tier: RevalidateTier;
	/**
	 * What the bundle's named references (`<name>:<path>`) resolve against, as `referenceContextFor` builds it from a
	 * loaded set. Absent means no reference lints run, which is exactly a bundle that declares none.
	 */
	readonly references?: ReferenceContext;
}

/** @public */
export interface RevalidateResult {
	/**
	 * Only files whose diagnostic set differs from the previous revalidate, keyed by
	 * bundle-relative posix path (`""` for bundle-level); a file whose set became
	 * empty maps to `[]`. Includes files that are not open.
	 */
	readonly changed: ReadonlyMap<string, ReadonlyArray<RenderedDiagnostic>>;
	/**
	 * Every file's current diagnostic list, changed or not, keyed like `changed` (`""` for
	 * bundle-level). A file with no diagnostics is absent. A publisher that must send a
	 * URI's whole set (two keys sharing one document) reads the unchanged key from here.
	 */
	readonly current: DiagnosticsByFile;
	readonly bundle: LoadedBundle;
}

/**
 * Exactly `run`'s failure union.
 *
 * @public
 */
export type RevalidateError =
	| BundleLoadError
	| GitHistoryError
	| GitCommandError
	| UnknownRefError
	| ConceptOutsideRepositoryError
	| RepositoryConfigRefusedError
	| PlatformError.PlatformError;

/** @public */
export interface WatchedFilesOutcome {
	/** A config discovery file changed: re-resolve config and replace this session. */
	readonly configChanged: boolean;
}

/**
 * What `BundleSession.make` captures once.
 *
 * @public
 */
export type BundleSessionServices = FileSystem.FileSystem | Path.Path | Git | GitHistory | Digest.Digest;

/** @public */
export interface BundleSessionShape {
	/** Absolute, resolved bundle root. */
	readonly root: string;
	/**
	 * Shadow `path` with an editor buffer. A document whose parent directory does
	 * not exist on disk is not walked until that directory exists.
	 */
	readonly open: (path: string, text: string, version?: number) => Effect.Effect<void>;
	readonly change: (path: string, text: string, version?: number) => Effect.Effect<void>;
	readonly close: (path: string) => Effect.Effect<void>;
	readonly watchedFilesChanged: (paths: ReadonlyArray<string>) => Effect.Effect<WatchedFilesOutcome>;
	readonly revalidate: (options: RevalidateOptions) => Effect.Effect<RevalidateResult, RevalidateError>;
	readonly bundle: () => Effect.Effect<Option.Option<LoadedBundle>>;
	readonly graph: () => Effect.Effect<Option.Option<LinkGraph>>;
	/** Every concept's trust signal from the last revalidate, keyed by concept id. */
	readonly signals: () => Effect.Effect<Option.Option<ReadonlyMap<string, ConceptSignal>>>;
	readonly config: () => OkfitConfig;
	/**
	 * Plan the safe migration fixes (`planMigrationFixes`) toward `migrationTarget`, reading the open buffers rather than
	 * disk. Writes nothing. It loads the bundle afresh through the overlay, under the session's semaphore, so the bundle
	 * and every source the plan reads (non-concept Markdown, the root index) come from the same moment: a buffer typed
	 * since the last revalidate is planned, never half-seen. `None` when no `migrationTarget` is set or the bundle so
	 * loaded does not read as older than the target. It does not publish or store that load, and needs no revalidate first.
	 */
	readonly planMigration: (options: {
		readonly files?: ReadonlyArray<string>;
		readonly only?: ReadonlyArray<MigrationFixKind>;
		readonly now: DateTime.Utc;
	}) => Effect.Effect<Option.Option<MigrationFixPlan>, PlatformError.PlatformError | BundleLoadError>;
}

interface Loaded {
	readonly bundle: LoadedBundle;
	readonly graph: LinkGraph;
	readonly signals: ReadonlyMap<string, ConceptSignal>;
}

const CONFIG_BASENAMES: ReadonlySet<string> = new Set(
	PROJECT_CONFIG_NAMES.flatMap((name) => [name, localConfigPath(name)]).map((name) =>
		name.slice(name.lastIndexOf("/") + 1),
	),
);

/**
 * One bundle root's editor state (spec 4): open-document overlay, last loaded
 * bundle and graph, and last published diagnostics per file. Debounce is NOT
 * here: the caller (the LSP server) schedules revalidates; overlapping calls are
 * serialized so every change is reported exactly once.
 *
 * @public
 */
export class BundleSession extends Context.Service<BundleSession, BundleSessionShape>()("@okfit/engine/BundleSession") {
	/** Build a session; the returned operations need no services. */
	static readonly make = (
		options: BundleSessionOptions,
	): Effect.Effect<BundleSessionShape, never, BundleSessionServices> =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const underlying = yield* FileSystem.FileSystem;
			const context = yield* Effect.context<BundleSessionServices>();
			const root = path.resolve(options.root);
			const projectRoot = path.resolve(options.projectRoot);
			const overlay = OverlayDocuments.make();
			const fileSystem = makeOverlayFileSystem(underlying, overlay);
			const semaphore = yield* Semaphore.make(1);
			const published = yield* Ref.make<DiagnosticsByFile>(new Map());
			const loaded = yield* Ref.make<Option.Option<Loaded>>(Option.none());
			const target = options.migrationTarget;

			const revalidateNow = Effect.fn("BundleSession.revalidate")(function* (revalidate: RevalidateOptions) {
				const result = yield* run({
					root,
					projectRoot,
					config: options.config,
					profile: options.profile,
					...(options.configPath === undefined ? {} : { configPath: options.configPath }),
					now: revalidate.now,
					skipProvenance: revalidate.tier === "edit",
					skipUntracked: true,
					...(revalidate.references === undefined ? {} : { references: revalidate.references }),
				}).pipe(
					repositoryTrustFor(options.checkout === undefined ? undefined : { checkout: options.checkout }),
					Effect.provideService(FileSystem.FileSystem, fileSystem),
					Effect.provideContext(context),
				);
				// Recomputed from the bundle just loaded, so a buffer edit to the root index flips the report on or off.
				const markdown =
					target !== undefined && readsOlderThan(result.bundle, target)
						? yield* readMarkdownSources(result.bundle, { reserved: true }).pipe(
								Effect.provideService(FileSystem.FileSystem, fileSystem),
								Effect.provideContext(context),
							)
						: undefined;
				const migration =
					target !== undefined && markdown !== undefined
						? migrationFindings(result.bundle, options.config, target, markdown.sources, markdown.escaped)
						: [];
				const rendered = sort(
					collect(result.report.conformance, result.report.lint, result.profileDiagnostics, migration).map(
						(diagnostic) => withFallbackRange(result.bundle, diagnostic),
					),
				);
				const next = groupByFile(rendered);
				// One atomic read-diff-write: exactly-once reporting holds by construction.
				// The semaphore (below) is what keeps an older, slower run from landing last.
				const changed = yield* Ref.modify(published, (previous) => [diffDiagnostics(previous, next), next] as const);
				yield* Ref.set(
					loaded,
					Option.some({ bundle: result.bundle, graph: Graph.fromBundle(result.bundle), signals: result.signals }),
				);
				return { changed, current: next, bundle: result.bundle };
			});

			return BundleSession.of({
				root,
				open: (file, text, version) => overlay.open(path.resolve(file), text, version),
				change: (file, text, version) => overlay.change(path.resolve(file), text, version),
				close: (file) => overlay.close(path.resolve(file)),
				watchedFilesChanged: (paths) =>
					Effect.succeed({ configChanged: paths.some((file) => CONFIG_BASENAMES.has(path.basename(file))) }),
				revalidate: (revalidate) => semaphore.withPermit(revalidateNow(revalidate)),
				bundle: () =>
					Effect.map(
						Ref.get(loaded),
						Option.map((state) => state.bundle),
					),
				graph: () =>
					Effect.map(
						Ref.get(loaded),
						Option.map((state) => state.graph),
					),
				signals: () =>
					Effect.map(
						Ref.get(loaded),
						Option.map((state) => state.signals),
					),
				config: () => options.config,
				planMigration: (plan) =>
					semaphore.withPermit(
						Effect.gen(function* () {
							if (target === undefined) return Option.none<MigrationFixPlan>();
							// Loaded here, not taken from the last revalidate: the sources the plan reads come from the live overlay.
							const bundle = yield* Bundle.load({ root }).pipe(
								Effect.provideService(FileSystem.FileSystem, fileSystem),
								Effect.provideContext(context),
							);
							if (!readsOlderThan(bundle, target)) return Option.none<MigrationFixPlan>();
							return Option.some(
								yield* planMigrationFixes({
									bundle,
									config: options.config,
									target,
									now: plan.now,
									...(plan.files === undefined ? {} : { files: plan.files }),
									...(plan.only === undefined ? {} : { only: plan.only }),
								}).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.provideContext(context)),
							);
						}),
					),
			});
		});
}
