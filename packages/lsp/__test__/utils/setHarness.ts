import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LspUri } from "@effected/lsp";
import type { Scope } from "effect";
import { Effect, Logger } from "effect";
import { URI_OPTIONS } from "../../src/convert/platform.js";
import type { InitializeResult } from "../../src/protocol/types.js";
import { serve } from "../../src/server.js";
import type { Harness } from "./harness.js";
import { makeHarness, notify, request } from "./harness.js";
import { testPlatform } from "./platform.js";
import { copyMountedSet } from "./sets.js";

/** A running server over a copied `mounted-set` fixture, the one workspace folder being `root`. */
export interface SetHarness extends Harness {
	readonly root: string;
	/** The `file:` URI of `relative` under `root`. */
	readonly uriOf: (relative: string) => string;
	/** `textDocument/didOpen` of `relative`, read from disk. */
	readonly open: (relative: string) => Effect.Effect<void>;
	/** `workspace/didChangeWatchedFiles` for `relative` paths (type 2, changed). */
	readonly watch: (...relative: ReadonlyArray<string>) => Effect.Effect<void>;
	/** `workspace/didChangeWorkspaceFolders` removing the one folder. */
	readonly removeFolder: Effect.Effect<void>;
}

/** Copies the mounted-set fixture, forks `serve` over it and initializes with `root` as the one workspace folder. */
export const makeSetHarness: Effect.Effect<SetHarness, never, Scope.Scope> = Effect.gen(function* () {
	const { root } = yield* copyMountedSet();
	const harness = yield* makeHarness;
	yield* Effect.forkScoped(
		serve(harness.transport, { delay: "10 millis" }).pipe(
			Effect.provide(testPlatform()),
			Effect.provide(Logger.layer([])),
		),
	);
	const folder = LspUri.fromPath(root, URI_OPTIONS);
	yield* request<InitializeResult>(harness.client, "initialize", {
		processId: null,
		rootUri: folder,
		capabilities: {},
		workspaceFolders: [{ uri: folder, name: "set" }],
	});
	yield* notify(harness.client, "initialized", {});
	const uriOf = (relative: string): string => LspUri.fromPath(join(root, relative), URI_OPTIONS);
	const open = (relative: string) =>
		Effect.gen(function* () {
			const text = yield* Effect.promise(() => readFile(join(root, relative), "utf8"));
			yield* notify(harness.client, "textDocument/didOpen", {
				textDocument: { uri: uriOf(relative), languageId: "markdown", version: 1, text },
			});
		});
	const watch = (...relative: ReadonlyArray<string>) =>
		notify(harness.client, "workspace/didChangeWatchedFiles", {
			changes: relative.map((entry) => ({ uri: uriOf(entry), type: 2 })),
		});
	const removeFolder = notify(harness.client, "workspace/didChangeWorkspaceFolders", {
		event: { added: [], removed: [{ uri: folder, name: "set" }] },
	});
	return { ...harness, root, uriOf, open, watch, removeFolder };
});
