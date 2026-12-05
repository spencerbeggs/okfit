/**
 * Diagnostics publishing: document events and watched-file changes schedule a
 * debounced whole-bundle revalidate, and each revalidate publishes one
 * `textDocument/publishDiagnostics` per document URI whose diagnostics changed, carrying that URI's whole current set.
 *
 * @packageDocumentation
 */

import { ErrorText } from "@effected/kit";
import { LspUri } from "@effected/lsp";
import type { ReferenceContext, RevalidateTier } from "@okfit/engine";
import { loadSet, referenceContextFor, refusedCheckoutFinding, untrustedLine } from "@okfit/engine";
import { DateTime, Effect, FileSystem, Option, Path, Ref, Result } from "effect";
import { bomAt, toBufferRange } from "../convert/bom.js";
import { sourceTextOf, toLspDiagnostic } from "../convert/diagnostic.js";
import { URI_OPTIONS } from "../convert/platform.js";
import { warn } from "../internal/logLine.js";
import { isUnder, respellUnder } from "../internal/paths.js";
import type { LspTransportShape } from "../protocol/LspTransport.js";
import type { LspDiagnostic } from "../protocol/types.js";
import type { OpenDocuments } from "../session/documents.js";
import { makeDocumentMemory } from "../session/documents.js";
import type { SessionHandle, SessionRegistryShape, SetResolution } from "../session/registry.js";
import type { DocumentEvent } from "./documentSync.js";
import { UNPLACED, setReportFor } from "./setReport.js";

/**
 * The diagnostics feature a server wires onto document sync and
 * `workspace/didChangeWatchedFiles`.
 *
 * @public
 */
export interface DiagnosticsFeature {
	/** Updates the owning session's overlay and open-document memory, then schedules a revalidate; a document outside every bundle root is ignored. */
	readonly onDocumentEvent: (event: DocumentEvent) => Effect.Effect<void>;
	/**
	 * Absolute paths; a config file change rebuilds its bundle root's session
	 * once, however many workspace folders share it (the old one's
	 * diagnostics are cleared by the registry's `onDispose`), carries every
	 * open document the new session owns into it, and
	 * schedules a full revalidate on it -- a config that fails to load again
	 * is retried later exactly as before. Anything else schedules a full
	 * revalidate on every live session. A folder whose config failed is
	 * retried when a path under it changes, and a full revalidate is
	 * scheduled if it now builds.
	 */
	readonly onWatchedFiles: (paths: ReadonlyArray<string>) => Effect.Effect<void>;
	/** Re-resolves `folder`'s bundle set, rebuilding or releasing the sessions that changed (each rebuilt one reaches `adopt` through the registry's `onRebuilt`). */
	readonly resyncFolder: (folder: string) => Effect.Effect<void>;
	/**
	 * Carries every open document under a rebuilt session's root into it, then schedules its full revalidate: what a
	 * registry's `onRebuilt` calls, so a rebuild caused by any call (a command or a warm-up included) keeps the open
	 * buffers and republishes.
	 */
	readonly adopt: (handle: SessionHandle) => Effect.Effect<void>;
	/** The open-document memory `onDocumentEvent` records into: each open buffer's current text and version, for the features that compute edits against it. */
	readonly documents: OpenDocuments;
}

/**
 * The registry's scheduler callback: read now, revalidate, publish once per
 * document URI whose diagnostics changed.
 *
 * @public
 */
export type RevalidatePublisher = (handle: SessionHandle, tier: RevalidateTier) => Effect.Effect<void>;

/**
 * `makeRevalidatePublisher`'s result: the `RevalidatePublisher` a
 * `SessionRegistry` calls back into as `onRevalidate`, plus `clear` for its
 * `onDispose`.
 *
 * @public
 */
export interface DiagnosticsPublisher {
	readonly publish: RevalidatePublisher;
	/** Publishes `[]` for every URI `root`'s session last published non-empty, then forgets `root`. A root with nothing remembered is a no-op. */
	readonly clear: (root: string) => Effect.Effect<void>;
	/**
	 * Publishes the findings of `folder`'s bundle set itself (`setReportFor`) on the files they name, sending only the
	 * URIs whose set changed and `[]` for a URI that no longer has one. Remembered under `set:<folder>`, apart from the
	 * bundle roots, so a bundle's `clear` never clears it and it never clears a bundle's.
	 */
	readonly publishSet: (folder: string, resolution: SetResolution) => Effect.Effect<void>;
	/** Publishes `[]` for every URI `folder`'s set report last published and forgets the folder. */
	readonly clearSet: (folder: string) => Effect.Effect<void>;
}

/** A config file name okfit reads: a project config, a bundle's own, or the git-ignored local overlay of either. */
const CONFIG_FILE = /^\.?okfit(\.local)?\.toml$/u;

/**
 * What a publisher needs from the registry and the diagnostics feature, both built after it (the registry takes the
 * publisher as a constructor option): read lazily, so a publisher built without them reports no reference lints.
 *
 * @public
 */
export interface PublisherLinks {
	/** The session registry, once built. */
	readonly registry: () => SessionRegistryShape | undefined;
	/** Re-resolves `folder`'s set and carries every open document into the sessions that changed (`DiagnosticsFeature.resyncFolder`). */
	readonly resync: (folder: string) => Effect.Effect<void>;
}

/**
 * Builds a `DiagnosticsPublisher` a `SessionRegistry` is constructed
 * with (`publish` as `onRevalidate`, `clear` composed into `onDispose`). Per
 * session root, remembers the URIs last published non-empty -- added when a
 * publish's diagnostics are non-empty, dropped when they are `[]` -- so
 * `clear` knows exactly what to take back. A bundle-level diagnostic
 * (engine file `""`) publishes against the bundle root's `index.md`, together
 * with that file's own diagnostics in one notification, and is remembered
 * under that URI like any other. A failed revalidate logs a
 * warning and publishes nothing. Built before the registry, since the
 * registry needs `publish`/`clear` as constructor options and `clear` must
 * already exist for the registry's `onDispose` to close over.
 *
 * Ranges are the editor's: a URI whose open buffer starts with a BOM has its line-0 positions one character
 * further right (`convert/bom.ts`), `documents` being where that is read. The publisher remembers the BOM state
 * each URI was last sent with and resends a URI whose state changed (a file opened with a BOM, or closed), even
 * when the engine's diagnostics for it did not.
 *
 * @public
 */
export const makeRevalidatePublisher = (
	transport: LspTransportShape,
	documents: OpenDocuments,
	links?: PublisherLinks,
): Effect.Effect<DiagnosticsPublisher, never, Path.Path | FileSystem.FileSystem> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
		const platform = yield* Effect.context<Path.Path | FileSystem.FileSystem>();
		// Mutated only from synchronous, no-yield-point blocks (`remember`, `clear`'s read), so concurrent
		// publishes for different bundle roots never interleave a read with a write.
		const remembered = new Map<string, Set<string>>();
		// The BOM state each URI was last published with (absent: no BOM); read and written on the same terms.
		const sentWithBom = new Map<string, boolean>();

		const remember = (root: string, uri: string, isEmpty: boolean): void => {
			const current = remembered.get(root) ?? new Set<string>();
			if (isEmpty) current.delete(uri);
			else current.add(uri);
			if (current.size === 0) remembered.delete(root);
			else remembered.set(root, current);
		};

		/**
		 * The reference context a revalidate of `handle` runs with. A full revalidate resolves the set fresh: when the
		 * session no longer matches it, the folder is re-synced out of band and this revalidate stops (the rebuilt
		 * session schedules its own); a bundle that declares references loads the set and stores the context. An edit
		 * revalidate never resolves: it reuses the last full revalidate's context. `undefined` stops the revalidate.
		 */
		const referencesFor = (
			handle: SessionHandle,
			tier: RevalidateTier,
		): Effect.Effect<Option.Option<ReferenceContext> | undefined> =>
			Effect.gen(function* () {
				const registry = links?.registry();
				if (registry === undefined) return Option.none();
				if (tier === "edit") return yield* Ref.get(handle.references);
				const checked = yield* registry.check(handle);
				if (Option.isNone(checked)) return undefined;
				const { folder, resolution, entry, current } = checked.value;
				if (!current) {
					// Re-syncing replaces or releases this very session, which waits on this revalidate to finish: fork it.
					if (links !== undefined) yield* Effect.forkDetach(links.resync(folder));
					return undefined;
				}
				if (Option.isNone(entry) || resolution._tag !== "Resolved" || entry.value.references.size === 0) {
					yield* Ref.set(handle.references, Option.none());
					return Option.none();
				}
				const loaded = yield* Effect.result(loadSet(resolution.set).pipe(Effect.provideContext(platform)));
				if (Result.isFailure(loaded)) {
					yield* warn(
						`okfit-lsp: a bundle of the set for ${folder} failed to load, so its references are not checked: ${ErrorText.describe(loaded.failure)}`,
					);
					return yield* Ref.get(handle.references);
				}
				const context = Option.some(referenceContextFor(entry.value, loaded.success));
				yield* Ref.set(handle.references, context);
				return context;
			});

		// Bundle roots whose last revalidate was refused: their root `index.md` carries the refusal finding.
		const refusedRoots = new Set<string>();

		/**
		 * Sends one file's whole set (already in the editor's coordinates) and remembers it. Uninterruptible as one unit:
		 * the send must land before `remember` is updated, or a `Scope.close` (a rebuild/dispose) interrupting this fiber
		 * between the two could delete a URI from the remembered set without the client ever having received the `[]` that
		 * justified the deletion -- `clear` would then never re-send it, leaving the client with a stale diagnostic forever.
		 */
		const sendDiagnostics = (
			root: string,
			target: string,
			diagnostics: ReadonlyArray<LspDiagnostic>,
			bom: boolean,
		): Effect.Effect<void> => {
			const uri = LspUri.fromPath(target, URI_OPTIONS);
			return Effect.uninterruptible(
				Effect.gen(function* () {
					yield* transport.sendNotification("textDocument/publishDiagnostics", { uri, diagnostics });
					remember(root, uri, diagnostics.length === 0);
					sentWithBom.set(uri, bom);
				}),
			);
		};

		const publish: RevalidatePublisher = (handle, tier) =>
			Effect.gen(function* () {
				const references = yield* referencesFor(handle, tier);
				if (references === undefined) return;
				const now = yield* DateTime.now;
				const result = yield* Effect.result(
					handle.session.revalidate({
						now,
						tier,
						...(Option.isSome(references) ? { references: references.value } : {}),
					}),
				);
				if (Result.isFailure(result)) {
					const failure = result.failure;
					// A checkout whose own git config is refused is that bundle's finding on its root `index.md`, not a failed
					// revalidate: the next successful one clears it through the normal diff. The session stays.
					if (failure._tag === "RepositoryConfigRefusedError" && Option.isSome(handle.entry.checkout)) {
						const target = path.join(handle.bundleRoot, "index.md");
						const finding = refusedCheckoutFinding({ bundle: handle.name, refused: failure });
						const lsp = toLspDiagnostic(
							{ ...finding, source: "core.lint", message: untrustedLine(finding.message) },
							undefined,
						);
						const bom = yield* bomAt(documents, target);
						yield* sendDiagnostics(
							handle.bundleRoot,
							target,
							[bom ? { ...lsp, range: toBufferRange(lsp.range, bom) } : lsp],
							bom,
						);
						refusedRoots.add(handle.bundleRoot);
						return;
					}
					yield* warn(`okfit-lsp: revalidate failed for ${handle.bundleRoot}: ${ErrorText.describe(result.failure)}`);
					return;
				}
				const { changed, current, bundle } = result.success;
				// publishDiagnostics replaces a URI's whole set, so each URI is sent once with the union of
				// every engine key that lands on it: a bundle-level diagnostic ("") shares the root
				// index.md's URI with that file's own, and either one changing must resend both.
				const rootIndex = path.join(handle.bundleRoot, "index.md");
				const targets = new Map<string, { readonly keys: ReadonlyArray<string> }>();
				const addTarget = (file: string): void => {
					const target = file === "" ? rootIndex : path.join(handle.bundleRoot, file);
					targets.set(target, {
						keys: target === rootIndex ? ["index.md", ""] : [file],
					});
				};
				for (const file of changed.keys()) addTarget(file);
				// The refusal finding is still on the root `index.md` until this revalidate resends it.
				if (refusedRoots.delete(handle.bundleRoot)) addTarget("");
				// A file whose buffer gained or lost a BOM since it was last sent: its ranges moved though its set did not.
				for (const [file, entries] of current) {
					if (entries.length === 0) continue;
					const target = file === "" ? rootIndex : path.join(handle.bundleRoot, file);
					if (targets.has(target)) continue;
					const uri = LspUri.fromPath(target, URI_OPTIONS);
					if ((yield* bomAt(documents, target)) !== (sentWithBom.get(uri) ?? false)) addTarget(file);
				}
				yield* Effect.forEach(
					targets.entries(),
					([target, { keys }]) =>
						Effect.gen(function* () {
							const bom = yield* bomAt(documents, target);
							const diagnostics = keys.flatMap((key) => {
								const text = sourceTextOf(bundle, key);
								return (current.get(key) ?? []).map((diagnostic) => {
									// Another repository's text: one plain line, never a client's Markdown or a bidi override.
									const lsp = toLspDiagnostic(
										handle.own ? diagnostic : { ...diagnostic, message: untrustedLine(diagnostic.message) },
										text,
									);
									return bom ? { ...lsp, range: toBufferRange(lsp.range, bom) } : lsp;
								});
							});
							yield* sendDiagnostics(handle.bundleRoot, target, diagnostics, bom);
						}),
					{ discard: true },
				);
			});

		const clear = (root: string): Effect.Effect<void> => {
			const uris = remembered.get(root);
			remembered.delete(root);
			refusedRoots.delete(root);
			for (const uri of uris ?? []) sentWithBom.delete(uri);
			// URIs last sent as [] are not in `remembered`; drop every entry under the root so none leak.
			for (const uri of [...sentWithBom.keys()]) {
				const path = LspUri.toPath(uri, URI_OPTIONS);
				if (Option.isSome(path) && isUnder(root, path.value)) sentWithBom.delete(uri);
			}
			if (uris === undefined || uris.size === 0) return Effect.void;
			return Effect.forEach(
				[...uris],
				(uri) => transport.sendNotification("textDocument/publishDiagnostics", { uri, diagnostics: [] }),
				{ discard: true },
			);
		};

		// The set report per folder: the JSON last sent for each URI, so only a changed set is resent.
		const setSent = new Map<string, Map<string, string>>();

		const publishSet = (folder: string, resolution: SetResolution): Effect.Effect<void> =>
			Effect.gen(function* () {
				const report = setReportFor(folder, resolution, path);
				const unplaced = report.get(UNPLACED);
				if (unplaced !== undefined) {
					yield* warn(
						`okfit-lsp: ${unplaced.length} finding(s) of the bundle set for ${folder} name no file to publish on: ${unplaced.map((finding) => finding.message).join("; ")}`,
					);
				}
				const before = setSent.get(folder) ?? new Map<string, string>();
				const after = new Map<string, string>();
				const sends: Array<{ readonly uri: string; readonly diagnostics: ReadonlyArray<LspDiagnostic> }> = [];
				for (const [target, findings] of report) {
					if (target === UNPLACED) continue;
					const uri = LspUri.fromPath(target, URI_OPTIONS);
					const diagnostics = findings.map((finding) => toLspDiagnostic(finding, undefined));
					const signature = JSON.stringify(diagnostics);
					after.set(uri, signature);
					if (before.get(uri) !== signature) sends.push({ uri, diagnostics });
				}
				for (const uri of before.keys()) if (!after.has(uri)) sends.push({ uri, diagnostics: [] });
				// Remember what was sent in the same uninterruptible step as the send, as the bundle publish does.
				yield* Effect.uninterruptible(
					Effect.gen(function* () {
						yield* Effect.forEach(
							sends,
							(send) => transport.sendNotification("textDocument/publishDiagnostics", send),
							{ discard: true },
						);
						if (after.size === 0) setSent.delete(folder);
						else setSent.set(folder, after);
					}),
				);
			});

		const clearSet = (folder: string): Effect.Effect<void> => {
			const before = setSent.get(folder);
			setSent.delete(folder);
			if (before === undefined) return Effect.void;
			return Effect.forEach(
				[...before.keys()],
				(uri) => transport.sendNotification("textDocument/publishDiagnostics", { uri, diagnostics: [] }),
				{ discard: true },
			);
		};

		return { publish, clear, publishSet, clearSet };
	});

/**
 * Builds a {@link DiagnosticsFeature} over `registry`. Open and save
 * schedule the `full` tier, change and close the `edit` tier. Open and save
 * also retry a folder whose config failed to load. Open-document memory
 * (`session/documents.ts`) is registry-wide, not per-folder: ownership of a
 * path shifts with the workspace folder set, and `onWatchedFiles` filters it
 * by the rebuilt session's bundle root at the moment it needs it.
 *
 * @public
 */
export const makeDiagnosticsFeature = (
	registry: SessionRegistryShape,
): Effect.Effect<DiagnosticsFeature, never, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const documents = yield* makeDocumentMemory();
		/** Paths under a workspace folder that no served bundle contains, as of the last resolve; cleared by a watched change. */
		const unserved = new Set<string>();

		/** Carries every open document under a rebuilt session's root into it, then schedules its full revalidate. */
		const adopt = (handle: SessionHandle): Effect.Effect<void> =>
			Effect.gen(function* () {
				const overlays = yield* documents.openUnder(handle.bundleRoot);
				yield* Effect.forEach(
					overlays,
					([documentPath, document]) => handle.session.open(documentPath, document.text, document.version),
					{ discard: true },
				);
				yield* handle.scheduler.schedule("full");
			});

		const onDocumentEvent = (event: DocumentEvent): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (event.kind === "open" || event.kind === "save") {
					// The full-tier triggers resolve the folder's bundle set afresh, so a fixed config recovers on the next one.
					unserved.delete(event.path);
					const found = yield* registry.sessionFor(event.path, { resolve: true });
					if (Option.isNone(found.handle)) return;
					const { session, scheduler } = found.handle.value;
					// One file, one key: a document reached through a link is kept under the bundle root's spelling.
					const path = found.choice?._tag === "Chosen" ? found.choice.path : event.path;
					if (event.kind === "save") return yield* scheduler.schedule("full");
					yield* session.open(path, event.text, event.version);
					yield* documents.record(path, event.text, event.version);
					return yield* scheduler.schedule("full");
				}
				let owner = yield* registry.sessionAt(event.path);
				if (Option.isNone(owner) && !unserved.has(event.path)) {
					// A document the folder set gained after it was opened, or a first edit of a file nothing resolved yet:
					// resolve once. A document no bundle serves is remembered, so a keystroke burst in one resolves no set.
					const found = yield* registry.sessionFor(event.path, { resolve: true });
					owner = found.handle;
					if (Option.isNone(owner) && found.resolution !== undefined) unserved.add(event.path);
				}
				if (Option.isNone(owner)) return;
				const { session, scheduler } = owner.value;
				const path = respellUnder(owner.value.bundleRoot, owner.value.entry.realRoot, event.path);
				if (event.kind === "change") {
					yield* session.change(path, event.text, event.version);
					yield* documents.record(path, event.text, event.version);
					return yield* scheduler.schedule("edit");
				}
				yield* session.close(path);
				yield* documents.forget(path);
				return yield* scheduler.schedule("edit");
			});

		const onWatchedFiles = (paths: ReadonlyArray<string>): Effect.Effect<void> =>
			Effect.gen(function* () {
				// One handle per bundle root, however many workspace folders share it, so a config change
				// rebuilds each root exactly once.
				const before = yield* registry.sessions;
				const changedRoots: Array<string> = [];
				for (const handle of before) {
					const { configChanged } = yield* handle.session.watchedFilesChanged(paths);
					if (configChanged) changedRoots.push(handle.bundleRoot);
				}
				const rebuiltRoots = new Set<string>();
				unserved.clear();
				const failed = yield* registry.failed;
				// A set can change without any session's own config changing: a config file anywhere under the folder (a
				// checkout's or the consumer's), or a bundle root that is gone. Those re-resolve the folder too.
				const configLike = paths.some((changed) => CONFIG_FILE.test(path.basename(changed)));
				const vanished = new Set<string>();
				for (const handle of before) {
					if (!paths.some((changed) => isUnder(handle.bundleRoot, changed))) continue;
					if (!(yield* Effect.orElseSucceed(fs.exists(handle.bundleRoot), () => true))) vanished.add(handle.folder);
				}
				if (changedRoots.length > 0 || failed.length > 0 || configLike || vanished.size > 0) {
					// A config change can change the set itself: re-resolve each folder over a changed path, rebuilding
					// the roots whose own config changed or whose entry differs and releasing roots no longer served.
					// A folder whose set failed to resolve is retried, so fixing its config recovers it.
					const folders = (yield* registry.folders).filter(
						(folder) =>
							(changedRoots.length > 0 || configLike || failed.includes(folder) || vanished.has(folder)) &&
							paths.some((changed) => isUnder(folder, changed)),
					);
					for (const folder of folders) {
						const { rebuilt } = yield* registry.refreshFolder(folder, {
							force: changedRoots.filter((root) => !rebuiltRoots.has(root)),
						});
						for (const handle of rebuilt) rebuiltRoots.add(handle.bundleRoot);
					}
				}
				const live = yield* registry.sessions;
				yield* Effect.forEach(
					live.filter((handle) => !rebuiltRoots.has(handle.bundleRoot)),
					(handle) => handle.scheduler.schedule("full"),
					{ discard: true },
				);
			});

		const resyncFolder = (folder: string): Effect.Effect<void> => Effect.asVoid(registry.refreshFolder(folder));

		return { onDocumentEvent, onWatchedFiles, resyncFolder, adopt, documents };
	});
