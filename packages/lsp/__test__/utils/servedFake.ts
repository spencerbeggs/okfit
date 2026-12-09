import { join } from "node:path";
import { LspUri } from "@effected/lsp";
import type { Duration, Layer } from "effect";
import { Effect, Logger } from "effect";
import { URI_OPTIONS } from "../../src/convert/platform.js";
import { serve } from "../../src/server.js";
import { makeServingTransport } from "./fakeTransport.js";
import { copyFixtureProject } from "./fixture.js";
import { testPlatform } from "./platform.js";

/** The concept every opened document in these tests is. */
export const OPENED = "okf/modules/alpha.md";

const silentLogger = Logger.layer([]);

/**
 * `serve` over {@link makeServingTransport} and a fresh copy of the fixture project: the server's handlers are run
 * by the test's own fiber, so a span in a capture comes from `serve` or below, never from a transport's runtime.
 * `settle` is the `shutdown` handler: it drains the notification queue and waits for every debounced revalidate, so
 * everything sent before it has run when it returns (it is a request, so it opens its own request span).
 */
export const makeServedFake = (
	options: { readonly delay?: Duration.Input; readonly logger?: Layer.Layer<never> } = {},
) =>
	Effect.gen(function* () {
		const { root } = yield* copyFixtureProject({ okfVersion: "0.3" });
		const fake = makeServingTransport();
		yield* Effect.forkScoped(
			serve(fake.transport, { delay: options.delay ?? "10 millis" }).pipe(
				Effect.provide(testPlatform()),
				Effect.provide(options.logger ?? silentLogger),
			),
		);
		yield* fake.ready;
		const uriOf = (relative: string): string => LspUri.fromPath(join(root, relative), URI_OPTIONS);
		const initialize = fake.request("initialize", {
			processId: null,
			rootUri: LspUri.fromPath(root, URI_OPTIONS),
			capabilities: {},
			workspaceFolders: [{ uri: LspUri.fromPath(root, URI_OPTIONS), name: "project" }],
		});
		const open = (relative: string = OPENED, text = "# Alpha\n") =>
			fake.notify("textDocument/didOpen", {
				textDocument: { uri: uriOf(relative), languageId: "markdown", version: 1, text },
			});
		const change = (relative: string = OPENED, text = "# Alpha\n\nmore\n", version = 2) =>
			fake.notify("textDocument/didChange", {
				textDocument: { uri: uriOf(relative), version },
				contentChanges: [{ text }],
			});
		const save = (relative: string = OPENED) =>
			fake.notify("textDocument/didSave", { textDocument: { uri: uriOf(relative) } });
		const close = (relative: string = OPENED) =>
			fake.notify("textDocument/didClose", { textDocument: { uri: uriOf(relative) } });
		const settle = fake.request("shutdown");
		return { ...fake, root, uriOf, initialize, open, change, save, close, settle };
	});
