/**
 * Diagnostics publishing: document events and watched-file changes schedule a
 * debounced whole-bundle revalidate, and each revalidate publishes one
 * `textDocument/publishDiagnostics` per document URI whose diagnostics changed, carrying that URI's whole current set.
 *
 * @packageDocumentation
 */

import { ErrorText } from "@effected/kit";
import { LspUri } from "@effected/lsp";
import type { RevalidateTier } from "@okfit/engine";
import { DateTime, Effect, Option, Path, Result } from "effect";
import { bomAt, toBufferRange } from "../convert/bom.js";
import { sourceTextOf, toLspDiagnostic } from "../convert/diagnostic.js";
import { URI_OPTIONS } from "../convert/platform.js";
import { isUnder } from "../internal/paths.js";
import type { LspTransportShape } from "../protocol/LspTransport.js";
import type { OpenDocuments } from "../session/documents.js";
import { makeDocumentMemory } from "../session/documents.js";
import type { SessionHandle, SessionRegistryShape } from "../session/registry.js";
import type { DocumentEvent } from "./documentSync.js";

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
): Effect.Effect<DiagnosticsPublisher, never, Path.Path> =>
	Effect.gen(function* () {
		const path = yield* Path.Path;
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

		const publish: RevalidatePublisher = (handle, tier) =>
			Effect.gen(function* () {
				const now = yield* DateTime.now;
				const result = yield* Effect.result(handle.session.revalidate({ now, tier }));
				if (Result.isFailure(result)) {
					yield* Effect.logWarning(
						`okfit-lsp: revalidate failed for ${handle.bundleRoot}: ${ErrorText.describe(result.failure)}`,
					);
					return;
				}
				const { changed, current, bundle } = result.success;
				// publishDiagnostics replaces a URI's whole set, so each URI is sent once with the union of
				// every engine key that lands on it: a bundle-level diagnostic ("") shares the root
				// index.md's URI with that file's own, and either one changing must resend both.
				const rootIndex = path.join(handle.bundleRoot, "index.md");
				const targets = new Map<string, { readonly uri: string; readonly keys: ReadonlyArray<string> }>();
				const addTarget = (file: string): void => {
					const target = file === "" ? rootIndex : path.join(handle.bundleRoot, file);
					targets.set(target, {
						uri: LspUri.fromPath(target, URI_OPTIONS),
						keys: target === rootIndex ? ["index.md", ""] : [file],
					});
				};
				for (const file of changed.keys()) addTarget(file);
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
					([target, { uri, keys }]) =>
						Effect.gen(function* () {
							const bom = yield* bomAt(documents, target);
							const diagnostics = keys.flatMap((key) => {
								const text = sourceTextOf(bundle, key);
								return (current.get(key) ?? []).map((diagnostic) => {
									const lsp = toLspDiagnostic(diagnostic, text);
									return bom ? { ...lsp, range: toBufferRange(lsp.range, bom) } : lsp;
								});
							});
							const isEmpty = diagnostics.length === 0;
							// Uninterruptible as one unit: the send must land before `remember` is updated, or a
							// `Scope.close` (a rebuild/dispose) interrupting this fiber between the two could delete a
							// URI from the remembered set without the client ever having received the `[]` that
							// justified the deletion -- `clear` would then never re-send it, leaving the client with a
							// stale diagnostic forever. `Effect.uninterruptible` defers that interrupt until this
							// per-URI step (send, then remember) has completed.
							yield* Effect.uninterruptible(
								Effect.gen(function* () {
									yield* transport.sendNotification("textDocument/publishDiagnostics", { uri, diagnostics });
									remember(handle.bundleRoot, uri, isEmpty);
									sentWithBom.set(uri, bom);
								}),
							);
						}),
					{ discard: true },
				);
			});

		const clear = (root: string): Effect.Effect<void> => {
			const uris = remembered.get(root);
			remembered.delete(root);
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

		return { publish, clear };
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
export const makeDiagnosticsFeature = (registry: SessionRegistryShape): Effect.Effect<DiagnosticsFeature> =>
	Effect.gen(function* () {
		const documents = yield* makeDocumentMemory();

		const onDocumentEvent = (event: DocumentEvent): Effect.Effect<void> =>
			Effect.gen(function* () {
				// The full-tier triggers retry a folder whose config failed, so fixing the config and saving recovers it.
				const retryFailed = event.kind === "open" || event.kind === "save";
				const owner = yield* registry.sessionFor(event.path, { retryFailed });
				if (Option.isNone(owner)) return;
				const { session, scheduler } = owner.value;
				switch (event.kind) {
					case "open":
						yield* session.open(event.path, event.text, event.version);
						yield* documents.record(event.path, event.text, event.version);
						return yield* scheduler.schedule("full");
					case "change":
						yield* session.change(event.path, event.text, event.version);
						yield* documents.record(event.path, event.text, event.version);
						return yield* scheduler.schedule("edit");
					case "save":
						return yield* scheduler.schedule("full");
					case "close":
						yield* session.close(event.path);
						yield* documents.forget(event.path);
						return yield* scheduler.schedule("edit");
				}
			});

		const onWatchedFiles = (paths: ReadonlyArray<string>): Effect.Effect<void> =>
			Effect.gen(function* () {
				// One handle per bundle root, however many workspace folders share it, so a config change
				// rebuilds each root exactly once; distinct roots are independent (their own entry, scheduler
				// and publisher memory), so one root's rebuild (I/O) never waits behind another's.
				const handles = yield* registry.sessions;
				yield* Effect.forEach(
					handles,
					(handle) =>
						Effect.gen(function* () {
							const { configChanged } = yield* handle.session.watchedFilesChanged(paths);
							if (!configChanged) {
								yield* handle.scheduler.schedule("full");
								return;
							}
							const rebuilt = yield* registry.rebuild(handle.bundleRoot);
							yield* Effect.forEach(
								rebuilt,
								(newHandle) =>
									Effect.gen(function* () {
										const overlays = yield* documents.openUnder(newHandle.bundleRoot);
										yield* Effect.forEach(
											overlays,
											([documentPath, document]) =>
												newHandle.session.open(documentPath, document.text, document.version),
											{ discard: true },
										);
										yield* newHandle.scheduler.schedule("full");
									}),
								{ discard: true },
							);
						}),
					{ concurrency: "unbounded", discard: true },
				);
				const recovered = yield* registry.retryFailed(paths);
				yield* Effect.forEach(recovered, (handle) => handle.scheduler.schedule("full"), { discard: true });
			});

		return { onDocumentEvent, onWatchedFiles, documents };
	});
