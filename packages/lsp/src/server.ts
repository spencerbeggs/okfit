/**
 * `serve`: the okfit language server program over an {@link LspTransportShape}.
 *
 * @packageDocumentation
 */

import { LspUri } from "@effected/lsp";
import type { Distribution } from "@okfit/engine";
import type { Duration, Scope } from "effect";
import { Cause, Deferred, Effect, Exit, Option, Queue } from "effect";
import { URI_OPTIONS } from "./convert/platform.js";
import { registerCodeActions } from "./features/actions.js";
import { registerCommands } from "./features/commands.js";
import { notifyBundleChanged, registerConcepts } from "./features/concepts.js";
import { makeDiagnosticsFeature, makeRevalidatePublisher } from "./features/diagnostics.js";
import { registerDocumentSync } from "./features/documentSync.js";
import { registerHover } from "./features/hover.js";
import { registerInlayHints } from "./features/inlayHints.js";
import { OKFIT_CODE_ACTION_KINDS, OKFIT_COMMANDS } from "./features/names.js";
import { registerNavigation } from "./features/navigation.js";
import { registerWorkspaceSymbols } from "./features/symbols.js";
import type { ListenOutcome, LspTransportShape } from "./protocol/LspTransport.js";
import type {
	DidChangeWatchedFilesParams,
	DidChangeWorkspaceFoldersParams,
	InitializeParams,
	InitializeResult,
} from "./protocol/types.js";
import type { OpenDocuments } from "./session/documents.js";
import type { SessionHandle, SessionRegistryServices, SessionRegistryShape } from "./session/registry.js";
import { makeSessionRegistry } from "./session/registry.js";
import { LSP_VERSION } from "./version.js";

/**
 * Options for {@link serve}.
 *
 * @public
 */
export interface ServeOptions {
	/** The revalidate debounce; default `"150 millis"`. */
	readonly delay?: Duration.Input;
	/**
	 * Upper bound on how long a steady stream of edits can defer a
	 * revalidate; default `"1 second"`. See `SchedulerOptions.maxWait`
	 * (`session/scheduler.ts`).
	 */
	readonly maxWait?: Duration.Input;
	/** The distribution embedding this server, named in the startup log line. */
	readonly distribution?: Distribution;
}

/**
 * Every service {@link serve} needs: exactly the session registry's.
 *
 * @public
 */
export type ServeServices = SessionRegistryServices;

/** Absolute paths of the `file:` URIs in `uris`; any other URI is dropped. */
const pathsOf = (uris: ReadonlyArray<string>): ReadonlyArray<string> =>
	uris.flatMap((uri) => Option.toArray(LspUri.toPath(uri, URI_OPTIONS)));

/** The workspace folders `initialize` names: `workspaceFolders` when the client sent it, else `rootUri`. */
const initialFolders = (params: InitializeParams): ReadonlyArray<string> => {
	if (params.workspaceFolders !== null && params.workspaceFolders !== undefined) {
		return pathsOf(params.workspaceFolders.map((folder) => folder.uri));
	}
	return params.rootUri === null ? [] : pathsOf([params.rootUri]);
};

const INITIALIZE_RESULT: InitializeResult = {
	capabilities: {
		// TextDocumentSyncKind.Full is 1; the enum lives in the library, which features never import.
		textDocumentSync: { openClose: true, change: 1, save: true },
		workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
		documentLinkProvider: { resolveProvider: false },
		definitionProvider: true,
		referencesProvider: true,
		hoverProvider: true,
		workspaceSymbolProvider: true,
		codeActionProvider: { codeActionKinds: [...OKFIT_CODE_ACTION_KINDS] },
		executeCommandProvider: { commands: [...OKFIT_COMMANDS] },
		inlayHintProvider: true,
		experimental: { okfitConcepts: true },
	},
	serverInfo: { name: "okfit-lsp", version: LSP_VERSION },
};

/**
 * Wires lifecycle, sync and diagnostics onto the transport, then listens.
 *
 * Every notification handler enqueues its work on one queue that a single
 * fiber drains in order, so document events and workspace-folder changes
 * apply in the order the client sent them even though the transport runs
 * each handler on its own fiber. A defect in one unit of work is logged and
 * the queue keeps draining. `shutdown` first waits for the queue to drain
 * up to its own arrival, then for every session's scheduler to settle, so
 * work the client sent before `shutdown` is revalidated and published
 * before the response.
 *
 * @public
 */
export const serve = (
	transport: LspTransportShape,
	options?: ServeOptions,
): Effect.Effect<ListenOutcome, never, ServeServices | Scope.Scope> =>
	Effect.gen(function* () {
		const delay = options?.delay ?? "150 millis";
		const maxWait = options?.maxWait ?? "1 second";
		const distribution = options?.distribution;

		// The publisher reads each URI's BOM state from the open-document memory `makeDiagnosticsFeature` builds below,
		// after the registry the publisher is a constructor option of (the same forward reference as `conceptsBox`).
		// Until it is set nothing is open, so no URI has a BOM.
		const memoryBox: { documents: OpenDocuments | undefined } = { documents: undefined };
		// Built after the registry and the diagnostics feature the publisher reads from, like `memoryBox`.
		const linksBox: {
			registry: SessionRegistryShape | undefined;
			resync: ((folder: string) => Effect.Effect<void>) | undefined;
		} = { registry: undefined, resync: undefined };
		// A rebuilt session is adopted by the diagnostics feature, built after the registry: until then nothing rebuilds.
		const adoptBox: { adopt: ((handle: SessionHandle) => Effect.Effect<void>) | undefined } = { adopt: undefined };
		const publisher = yield* makeRevalidatePublisher(
			transport,
			{ get: (path) => memoryBox.documents?.get(path) ?? Effect.succeed(Option.none()) },
			{
				registry: () => linksBox.registry,
				resync: (folder) => linksBox.resync?.(folder) ?? Effect.void,
			},
		);
		// `registerConcepts` (built below, after `registry`) needs `registry`
		// to exist first, but `onDispose` here needs `registerConcepts`'s
		// `forgetWarmup` -- the same box-a-forward-reference pattern
		// `session/registry.ts`'s `buildSession` uses for its own scheduler
		// callback. `forgetWarmup` is set once, right after `registerConcepts`
		// resolves, before any dispose can observe it unset.
		const conceptsBox: { forgetWarmup: ((root: string) => Effect.Effect<void>) | undefined } = {
			forgetWarmup: undefined,
		};
		const registry = yield* makeSessionRegistry({
			delay,
			maxWait,
			onResolve: publisher.publishSet,
			onFolderDropped: publisher.clearSet,
			onRebuilt: (handle) => Effect.suspend(() => adoptBox.adopt?.(handle) ?? Effect.void),
			onRevalidate: (handle, tier) =>
				Effect.andThen(
					publisher.publish(handle, tier),
					notifyBundleChanged(transport, handle.bundleRoot, "revalidated"),
				),
			onDispose: (handle) =>
				Effect.andThen(
					Effect.andThen(
						publisher.clear(handle.bundleRoot),
						notifyBundleChanged(transport, handle.bundleRoot, "dropped"),
					),
					Effect.suspend(() => conceptsBox.forgetWarmup?.(handle.bundleRoot) ?? Effect.void),
				),
		});
		const feature = yield* makeDiagnosticsFeature(registry);
		memoryBox.documents = feature.documents;
		linksBox.registry = registry;
		linksBox.resync = feature.resyncFolder;
		adoptBox.adopt = feature.adopt;

		const work = yield* Queue.unbounded<Effect.Effect<void>>();
		yield* Effect.forkScoped(
			Effect.forever(
				Effect.gen(function* () {
					const next = yield* Queue.take(work);
					const exit = yield* Effect.exit(next);
					if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
						yield* Effect.logWarning(`okfit-lsp: a notification handler failed: ${Cause.pretty(exit.cause)}`);
					}
				}),
			),
		);
		const enqueue = (effect: Effect.Effect<void>): Effect.Effect<void> => Effect.asVoid(Queue.offer(work, effect));

		// Whether the client declared `textDocument.codeAction.disabledSupport`; set in `onInitialize`, read per request.
		const capabilityBox = { disabledSupport: false };
		yield* transport.onInitialize((params) =>
			Effect.suspend(() => {
				capabilityBox.disabledSupport = params.capabilities.textDocument?.codeAction?.disabledSupport === true;
				return Effect.as(registry.setFolders(initialFolders(params)), INITIALIZE_RESULT);
			}),
		);
		yield* transport.onInitialized(() =>
			Effect.logInfo(
				distribution === undefined
					? `okfit-lsp ${LSP_VERSION}`
					: `okfit-lsp ${LSP_VERSION} via ${distribution.name} ${distribution.version}`,
			),
		);
		yield* transport.onNotification<DidChangeWorkspaceFoldersParams>(
			"workspace/didChangeWorkspaceFolders",
			({ event }) =>
				enqueue(
					Effect.gen(function* () {
						yield* registry.removeFolders(pathsOf(event.removed.map((folder) => folder.uri)));
						yield* registry.addFolders(pathsOf(event.added.map((folder) => folder.uri)));
					}),
				),
		);
		yield* transport.onNotification<DidChangeWatchedFilesParams>("workspace/didChangeWatchedFiles", ({ changes }) =>
			enqueue(feature.onWatchedFiles(pathsOf(changes.map((change) => change.uri)))),
		);
		yield* registerDocumentSync(transport, (event) => enqueue(feature.onDocumentEvent(event)));
		yield* registerNavigation(transport, registry, feature.documents);
		yield* registerHover(transport, registry, feature.documents);
		yield* registerWorkspaceSymbols(transport, registry, feature.documents);
		const conceptsFeature = yield* registerConcepts(transport, registry);
		conceptsBox.forgetWarmup = conceptsFeature.forgetWarmup;
		yield* registerCodeActions(transport, registry, feature.documents, {
			disabledSupport: () => capabilityBox.disabledSupport,
		});
		yield* registerCommands(transport, registry, feature.documents);
		yield* registerInlayHints(transport, registry, feature.documents);
		yield* transport.onShutdown(() =>
			Effect.gen(function* () {
				// A marker unit: once it runs, every unit queued before shutdown has run and scheduled its revalidate.
				const drained = yield* Deferred.make<void>();
				yield* enqueue(Deferred.succeed(drained, undefined));
				yield* Deferred.await(drained);
				const handles = yield* registry.sessions;
				yield* Effect.forEach(handles, (handle) => handle.scheduler.settle, { discard: true });
			}),
		);

		return yield* transport.listen;
	});
