import type { Git } from "@effected/git";
import type { BundleLoadError, LinkGraph, LoadedBundle, OkfitConfig } from "@okfit/core";
import type { ConceptSignal, GitHistory, Profile } from "@okfit/profiles";
import type { FileSystem, Option, PlatformError } from "effect";
import { Context, DateTime, Effect, Path, Scope } from "effect";
import type { Digest } from "effect/crypto";
import { localConfigPath } from "../config/local.js";
import { make as makeEngine } from "../engine/Engine.js";
import type { EngineChange, EngineEvent } from "../engine/events.js";
import { PROJECT_CONFIG_NAMES } from "../init/scaffold.js";
import type { MigrationFixKind } from "../migrate/findings.js";
import type { MigrationFixPlan } from "../migrate/fix.js";
import type { RenderedDiagnostic } from "../render/sort.js";
import type { ReferenceContext } from "../validate/references.js";
import type { DiagnosticsByFile } from "./diff.js";
import type { RevalidateError, RevalidateTier } from "./tier.js";

export type { RevalidateError, RevalidateTier } from "./tier.js";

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
	 * disk. Writes nothing. It loads the bundle afresh through the overlay, in turn with the revalidates, so the bundle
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

const CONFIG_BASENAMES: ReadonlySet<string> = new Set(
	PROJECT_CONFIG_NAMES.flatMap((name) => [name, localConfigPath(name)]).map((name) =>
		name.slice(name.lastIndexOf("/") + 1),
	),
);

/**
 * The clock of an event that validates nothing: a document change reads no time, and the engine never reads a clock
 * of its own, so a fixed value stands in.
 */
const UNUSED_NOW = DateTime.makeUnsafe(0);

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
			const root = path.resolve(options.root);
			// `make` takes no `Scope`, so the engine is built in one that is never closed, as the session never released its
			// refs before; the engine's fact graph is garbage once the session is dropped.
			const scope = yield* Scope.make();
			const engine = yield* Scope.provide(scope)(makeEngine({ untracked: false }));

			/** Commits one change and validates nothing, so no step runs and no diagnostics move. */
			const commit = (change: EngineChange): Effect.Effect<void> =>
				Effect.asVoid(engine.dispatch({ changes: [change], now: UNUSED_NOW, tier: "edit", validate: "none" }));
			const buffer = (file: string, text: string, version: number | undefined) => ({
				path: file,
				text,
				...(version === undefined ? {} : { version }),
			});

			yield* commit({ _tag: "BundlePinned", inputs: options });

			return BundleSession.of({
				root,
				open: (file, text, version) => commit({ _tag: "DocumentOpened", ...buffer(file, text, version) }),
				change: (file, text, version) => commit({ _tag: "DocumentChanged", ...buffer(file, text, version) }),
				close: (file) => commit({ _tag: "DocumentClosed", path: file }),
				watchedFilesChanged: (paths) =>
					Effect.succeed({ configChanged: paths.some((file) => CONFIG_BASENAMES.has(path.basename(file))) }),
				revalidate: Effect.fn("BundleSession.revalidate")(function* (revalidate: RevalidateOptions) {
					const event: EngineEvent = {
						changes: [],
						now: revalidate.now,
						tier: revalidate.tier,
						validate: [root],
						...(revalidate.references === undefined ? {} : { references: new Map([[root, revalidate.references]]) }),
					};
					const outcome = (yield* engine.dispatch(event)).bundles.get(root);
					if (outcome === undefined) return yield* Effect.die(new Error("the session's bundle was not validated"));
					switch (outcome._tag) {
						case "Validated":
							return { changed: outcome.changed, current: outcome.current, bundle: outcome.bundle };
						case "Failed":
							return yield* Effect.fail(outcome.error);
						case "Refused":
							// A pinned bundle is never refused (its step has no checkout): a fixed message, never a mounted repository's text.
							return yield* Effect.die(new Error("the session's pinned bundle was refused"));
					}
				}),
				bundle: () => engine.bundle(root),
				graph: () => engine.graph(root),
				signals: () => engine.signals(root),
				config: () => options.config,
				planMigration: (plan) => engine.planMigration(root, plan),
			});
		});
}
