import type { Git } from "@effected/git";
import type { AppDirs, Xdg } from "@effected/xdg";
import type { ConceptId, LoadedBundle } from "@okfit/core";
import { Derive } from "@okfit/core";
import type { FileSystem } from "effect";
import { Cause, Context, Effect, Layer, Option, Path, Semaphore } from "effect";
import { McpSchema, McpServer } from "effect/ai";
import { readResourceText } from "./confinedText.js";
import { loadOwnContext } from "./servedSet.js";

/**
 * The `okf://concept/<id>` resources the server has registered so far, and the one way to add more.
 *
 * Effect's server can add a resource to a running server, never remove one, so the registry only grows: a concept
 * deleted from the bundle stays listed and answers `no readable concept file at <id>.md` when read. A concept whose
 * title changed is registered again under the same URI, which replaces the listed entry.
 *
 * @public
 */
export class ConceptRegistry extends Context.Service<
	ConceptRegistry,
	{
		/**
		 * Registers a resource for every id of the own bundle not yet registered, and again for one whose title changed
		 * (the new title replaces the listed one). Never fails: a problem is logged to
		 * stderr (the server's logger, never the protocol wire) and swallowed, so a reconcile never changes a call's answer.
		 */
		readonly reconcile: (bundle: LoadedBundle) => Effect.Effect<void>;
	}
>()("@okfit/mcp/ConceptRegistry") {}

/**
 * The registry for one project. Each resource's `content` resolves the own bundle at read time and reads
 * `<own root>/<id>.md` confined to that root: no root or path is captured at registration, so a config edit that moves
 * the own bundle moves every concept resource with it.
 *
 * The toolkit (`ToolsLayer`, which reconciles after a call that loaded the own bundle) and `ConceptResources` (which
 * registers the boot-time concepts) must share ONE instance of this layer, or each would keep its own set of
 * registered ids and register a concept twice. `ServerLayer` already builds it once and wires both to it; build it
 * yourself only to assemble the pieces without `ServerLayer`, and bind the result to a `const` so it memoizes.
 *
 * @public
 */
export const conceptRegistryLayer = (
	projectRoot: string,
): Layer.Layer<ConceptRegistry, never, FileSystem.FileSystem | Path.Path | AppDirs | Xdg | Git | McpServer.McpServer> =>
	Layer.effect(ConceptRegistry)(
		Effect.gen(function* () {
			const server = yield* McpServer.McpServer;
			const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | AppDirs | Xdg | Git>();
			// One reconcile at a time: two tool calls that finish together never interleave their check and register.
			const lock = yield* Semaphore.make(1);
			// Each registered id with the title it is listed under.
			const registered = new Map<string, string>();

			const content = (id: string, uri: string) =>
				Effect.gen(function* () {
					const unreadable = `no readable concept file at ${id}.md`;
					const own = yield* loadOwnContext(projectRoot).pipe(
						Effect.mapError((refusal) => new McpSchema.InternalError({ message: refusal.message })),
					);
					if (Option.isNone(own)) {
						return yield* new McpSchema.InternalError({ message: unreadable });
					}
					const path = yield* Path.Path;
					// Opened, resolved and identity-compared in one step (OKF 0.3 section 3.2), so a file, or a directory
					// above it, swapped for a link out of the bundle at any moment is refused, never read. That runs first, so a
					// link, a dangling link and a changed file keep their own messages.
					const text = yield* readResourceText(
						own.value.bundleRoot,
						path.join(own.value.bundleRoot, `${id}.md`),
						`${id}.md`,
						unreadable,
					);
					// A file that is still there but no longer a concept of the own bundle is not served.
					if (!own.value.bundle.concepts.has(id as ConceptId)) {
						return yield* new McpSchema.InternalError({ message: unreadable });
					}
					return { contents: [{ uri, mimeType: "text/markdown", text }] };
				}).pipe(Effect.provide(services));

			const reconcile = (bundle: LoadedBundle): Effect.Effect<void> =>
				lock
					.withPermits(1)(
						// Suspended: the check of what is registered runs when the permit is held, not when `reconcile` is called.
						Effect.suspend(() =>
							Effect.forEach(
								// A new id, or a registered one whose title changed: the same URI registered again replaces its entry.
								[...bundle.concepts.entries()]
									.map(([id, concept]) => [id, Derive.title(concept)] as const)
									.filter(([id, title]) => registered.get(id) !== title),
								([id, title]) => {
									const uri = `okf://concept/${id}`;
									return McpServer.registerResource({
										uri,
										name: id,
										description: title,
										mimeType: "text/markdown",
										content: content(id, uri),
									}).pipe(
										Effect.provideService(McpServer.McpServer, server),
										Effect.andThen(Effect.sync(() => registered.set(id, title))),
									);
								},
								{ discard: true },
							),
						),
					)
					.pipe(
						Effect.catchCause((cause) =>
							Effect.logError(`okfit-mcp: could not register concept resources: ${Cause.pretty(cause)}`),
						),
					);

			return ConceptRegistry.of({ reconcile });
		}),
	);
