import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { LspUri } from "@effected/lsp";
import { DateTime, Effect, Option } from "effect";
import { URI_OPTIONS } from "../../src/convert/platform.js";
import { registerCommands } from "../../src/features/commands.js";
import type { LspTransportShape } from "../../src/protocol/LspTransport.js";
import { makeDocumentMemory } from "../../src/session/documents.js";
import { makeSessionRegistry } from "../../src/session/registry.js";
import { die } from "../utils/fakeTransport.js";
import { testPlatform } from "../utils/platform.js";
import { copyMountedSet } from "../utils/sets.js";

const API = "mounts/notes/api/decisions/shared.md";

describe("a command run on a session that was just built", () => {
	it.live("waits for the session's first load instead of failing as not a concept", () =>
		Effect.gen(function* () {
			const { root } = yield* copyMountedSet();
			// The registry builds sessions but nothing revalidates them (no `onRebuilt`, no document event): the state a
			// command meets right after a rebuild, before the new session's first full revalidate has run.
			const registry = yield* makeSessionRegistry({
				delay: "10 millis",
				maxWait: "10 seconds",
				onRevalidate: (handle, tier) =>
					Effect.gen(function* () {
						const now = yield* DateTime.now;
						yield* Effect.ignore(handle.session.revalidate({ now, tier }));
					}),
				onDispose: () => Effect.void,
			});
			yield* registry.setFolders([root]);
			const file = join(root, API);
			const built = yield* registry.sessionFor(file, { resolve: true });
			const handle = Option.getOrThrow(built.handle);
			assert.isTrue(Option.isNone(yield* handle.session.bundle()), "control: the new session has not loaded");

			const handlers = new Map<string, (params: unknown) => Effect.Effect<unknown, unknown>>();
			const applied: Array<unknown> = [];
			const transport = {
				onInitialize: die("onInitialize"),
				onInitialized: die("onInitialized"),
				onShutdown: die("onShutdown"),
				onNotification: die("onNotification"),
				sendNotification: die("sendNotification"),
				listen: Effect.die("not used"),
				onRequest: (method: string, handler: (params: unknown) => Effect.Effect<unknown, unknown>) =>
					Effect.sync(() => void handlers.set(method, handler)),
				sendRequest: (_method: string, params: unknown) =>
					Effect.sync(() => {
						applied.push(params);
						return { applied: true };
					}),
			} as unknown as LspTransportShape;
			yield* registerCommands(transport, registry, yield* makeDocumentMemory());

			const uri = LspUri.fromPath(file, URI_OPTIONS);
			const answer = yield* handlers.get("workspace/executeCommand")?.({
				command: "okfit.lsp.setStatus",
				arguments: [uri, "draft"],
			}) ?? Effect.die("no handler");
			assert.deepStrictEqual(answer, { applied: true });
			assert.strictEqual(applied.length, 1);
		}).pipe(Effect.scoped, Effect.provide(testPlatform())),
	);
});
