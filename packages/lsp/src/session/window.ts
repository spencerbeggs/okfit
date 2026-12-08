import type { BundleLoadError, Diagnostic, LinkGraph, LoadedBundle, OkfitConfig } from "@okfit/core";
import { OKF_SPEC_VERSION } from "@okfit/core";
import type {
	DiagnosticsByFile,
	Engine,
	EngineChange,
	EngineFolderServices,
	FolderInput,
	FolderState,
	MigrationFixKind,
	MigrationFixPlan,
	RenderedDiagnostic,
	RevalidateError,
	RevalidateTier,
} from "@okfit/engine";
import { makeEngine } from "@okfit/engine";
import type { ConceptSignal } from "@okfit/profiles";
import type { PlatformError, Scope } from "effect";
import { DateTime, Effect, Option, Path } from "effect";

/**
 * One bundle root's view of the window engine: the editor buffers that shadow its files and what its last validation
 * left, each answered from the engine. Nothing here validates; {@link WindowEngine.revalidate} does.
 *
 * @remarks
 * `open` and `change` pass the document's version on to the engine when it is given, and `close` forgets the buffer. A
 * buffer is shared by the whole window: the engine keys it by absolute path, so a file under two roots is one buffer.
 *
 * @internal
 */
export interface RootSession {
	/** Absolute, resolved bundle root. */
	readonly root: string;
	/** Shadows `path` with an editor buffer. Validates nothing. */
	readonly open: (path: string, text: string, version?: number) => Effect.Effect<void>;
	/** Replaces the buffer of `path`. Validates nothing. */
	readonly change: (path: string, text: string, version?: number) => Effect.Effect<void>;
	/** Drops the buffer of `path`, so the file on disk is read again. Validates nothing. */
	readonly close: (path: string) => Effect.Effect<void>;
	/** The bundle of the last validation that succeeded; `None` before one. */
	readonly bundle: () => Effect.Effect<Option.Option<LoadedBundle>>;
	/** The link graph of {@link RootSession.bundle}. */
	readonly graph: () => Effect.Effect<Option.Option<LinkGraph>>;
	/** Every concept's trust signal from the last validation that succeeded, keyed by concept id. */
	readonly signals: () => Effect.Effect<Option.Option<ReadonlyMap<string, ConceptSignal>>>;
	/** The config the caller holds for the root (the bundle entry's), handed back as given. */
	readonly config: () => OkfitConfig;
	/**
	 * Plans the safe migration fixes of the bundle over the open buffers, as `BundleSession.planMigration` does. `None`
	 * for a root the engine holds no inputs for, or a bundle that does not read as older than OKF 0.3. Writes nothing.
	 */
	readonly planMigration: (options: {
		readonly files?: ReadonlyArray<string>;
		readonly only?: ReadonlyArray<MigrationFixKind>;
		readonly now: DateTime.Utc;
	}) => Effect.Effect<Option.Option<MigrationFixPlan>, PlatformError.PlatformError | BundleLoadError>;
}

/**
 * What validating one bundle root came to.
 *
 * @remarks
 * `Validated` carries the engine's own `changed` (only the files whose diagnostics moved since the root's last
 * validation, keyed by bundle-relative posix path, `""` for bundle-level) and `current` (every file's diagnostics).
 * `Refused` is a bundle the engine would not read (a declared checkout whose config it refuses): it carries the finding
 * and no `current`, so the diagnostics the root published earlier are the caller's to clear. `Failed` is a validation
 * that could not finish; the last result stays as it was. `Unknown` is a root the engine holds no inputs for (no folder
 * reaches it as a present bundle).
 *
 * @internal
 */
export type RootOutcome =
	| {
			readonly _tag: "Validated";
			readonly changed: DiagnosticsByFile;
			readonly current: DiagnosticsByFile;
			readonly bundle: LoadedBundle;
	  }
	| { readonly _tag: "Refused"; readonly finding: Diagnostic }
	| { readonly _tag: "Failed"; readonly error: RevalidateError }
	| { readonly _tag: "Unknown" };

/**
 * The engine of one editor window: every workspace folder, every bundle root they reach and every open buffer, over one
 * {@link Engine}. It adds no span of its own: `Engine.dispatch` covers a validation, and a buffer edit opens none.
 *
 * @internal
 */
export interface WindowEngine {
	/**
	 * Adds or re-resolves a workspace folder from disk in one event that validates nothing, and answers what the folder
	 * resolved to with the config files that event accepted and rejected. Never interrupted part-way: an interrupt that
	 * arrives while it runs waits for it to finish.
	 */
	readonly resolve: (folder: string) => Effect.Effect<{
		readonly state: FolderState;
		readonly accepted: ReadonlyArray<string>;
		readonly rejected: ReadonlyArray<string>;
	}>;
	/** Drops a workspace folder and, with it, the bundle roots no other folder reaches. Never interrupted part-way. */
	readonly remove: (folder: string) => Effect.Effect<void>;
	/** What a workspace folder resolves to now; `None` for a folder the engine does not know. */
	readonly folder: (folder: string) => Effect.Effect<Option.Option<FolderState>>;
	/**
	 * Config files changed or vanished on disk: one event, validating nothing; answers the folders that resolved to a new
	 * state and the config files it accepted and rejected. Never interrupted part-way.
	 */
	readonly configChanged: (
		changed: ReadonlyArray<string>,
		removed: ReadonlyArray<string>,
	) => Effect.Effect<{
		readonly folders: ReadonlyMap<string, FolderState>;
		readonly accepted: ReadonlyArray<string>;
		readonly rejected: ReadonlyArray<string>;
	}>;
	/** Validates one bundle root on `tier`; `now` is read once by the caller. */
	readonly revalidate: (root: string, tier: RevalidateTier, now: DateTime.Utc) => Effect.Effect<RootOutcome>;
	/** The view of one root; `config` is the entry's config the caller holds. */
	readonly session: (root: string, config: OkfitConfig) => RootSession;
	/**
	 * The rejection of every config file on record, as the engine renders it: one diagnostic per file, `file` the absolute
	 * path of the config file, only for a file that still has a last good value in force (a file that was never good is
	 * reported by its folder's or its bundle's own failure).
	 *
	 * @remarks
	 * Unsanitised on purpose: the message and the quoted text of a rejection of a mounted bundle's config are another
	 * repository's content, and the front end decides what to show of them.
	 */
	readonly rejections: () => Effect.Effect<ReadonlyArray<RenderedDiagnostic>>;
}

/**
 * The clock of an event that validates nothing: a folder or buffer change reads no time, and the engine never reads a
 * clock of its own, so a fixed value stands in.
 */
const UNUSED_NOW = DateTime.makeUnsafe(0);

/** The folder a workspace folder is resolved as: discovery walks up from the folder, as a command run in it would. */
const inputOf = (folder: string): FolderInput => ({
	folder,
	resolve: { pathArg: Option.none(), explicitConfigPath: Option.none(), cwd: folder },
	discoveryCwd: folder,
});

/**
 * Builds the window's engine: it resolves each folder's bundle set, validates every bundle those sets reach with the
 * migration report toward OKF 0.3, and captures the services once. The scope's finalizer disposes the engine.
 *
 * @internal
 */
export const makeWindowEngine = (): Effect.Effect<WindowEngine, never, EngineFolderServices | Scope.Scope> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const engine: Engine = yield* makeEngine({ untracked: false, migrationTarget: OKF_SPEC_VERSION });

		/** One event that validates nothing, on the `edit` tier, so no step runs and no diagnostics move. */
		const commit = (changes: ReadonlyArray<EngineChange>) =>
			engine.dispatch({ changes, now: UNUSED_NOW, tier: "edit", validate: "none" });
		const buffer = (file: string, text: string, version: number | undefined) => ({
			path: file,
			text,
			// exactOptionalPropertyTypes: omit the key rather than set it to undefined.
			...(version === undefined ? {} : { version }),
		});

		const resolve: WindowEngine["resolve"] = (folder) =>
			Effect.uninterruptible(
				Effect.gen(function* () {
					const outcome = yield* commit([{ _tag: "FolderAdded", folder: inputOf(folder) }]);
					const state = Option.getOrUndefined(yield* engine.folder(folder));
					if (state === undefined) return yield* Effect.die(new Error("the engine holds no state for the folder"));
					return { state, accepted: outcome.accepted, rejected: outcome.rejected };
				}),
			);

		const rejections: WindowEngine["rejections"] = () =>
			Effect.gen(function* () {
				const found: Array<RenderedDiagnostic> = [];
				for (const source of yield* engine.sources()) {
					if (source.kind !== "config" || Option.isNone(source.rejection)) continue;
					for (const diagnostic of yield* engine.diagnosticsFor(source.path)) {
						// The file's own findings are bundle-relative; its rejection is the one whose file is the absolute path.
						if (diagnostic.file === source.path) found.push(diagnostic);
					}
				}
				return found;
			});

		return {
			resolve,
			remove: (folder) => Effect.uninterruptible(Effect.asVoid(commit([{ _tag: "FolderRemoved", folder }]))),
			folder: (folder) => engine.folder(folder),
			configChanged: (changed, removed) =>
				Effect.uninterruptible(
					Effect.gen(function* () {
						const outcome = yield* commit([
							...changed.map((file) => ({ _tag: "ConfigChanged", path: file }) as const),
							...removed.map((file) => ({ _tag: "ConfigRemoved", path: file }) as const),
						]);
						return { folders: outcome.folders, accepted: outcome.accepted, rejected: outcome.rejected };
					}),
				),
			revalidate: (root, tier, now) =>
				Effect.gen(function* () {
					const key = path.resolve(root);
					const outcome = yield* engine.dispatch({ changes: [], now, tier, validate: [key] });
					const one = outcome.bundles.get(key);
					// The engine validates only the roots that have inputs: a root no folder reaches is not in the outcome.
					if (one === undefined) return { _tag: "Unknown" } as const;
					switch (one._tag) {
						case "Validated":
							return { _tag: "Validated", changed: one.changed, current: one.current, bundle: one.bundle } as const;
						case "Refused":
							return { _tag: "Refused", finding: one.finding } as const;
						case "Failed":
							return { _tag: "Failed", error: one.error } as const;
					}
				}),
			session: (root, config): RootSession => {
				const key = path.resolve(root);
				return {
					root: key,
					open: (file, text, version) =>
						Effect.asVoid(commit([{ _tag: "DocumentOpened", ...buffer(file, text, version) }])),
					change: (file, text, version) =>
						Effect.asVoid(commit([{ _tag: "DocumentChanged", ...buffer(file, text, version) }])),
					close: (file) => Effect.asVoid(commit([{ _tag: "DocumentClosed", path: file }])),
					bundle: () => engine.bundle(key),
					graph: () => engine.graph(key),
					signals: () => engine.signals(key),
					config: () => config,
					planMigration: (options) => engine.planMigration(key, options),
				};
			},
			rejections,
		};
	});
