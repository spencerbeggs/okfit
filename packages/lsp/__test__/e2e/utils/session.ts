import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LspUri } from "@effected/lsp";
import type { LspProcess } from "@effected/lsp/testing";
import { Effect } from "effect";
import { URI_OPTIONS } from "../../../src/convert/platform.js";
import type { Sandbox } from "./sandbox.js";

/** The workspace folder name the client announces; a test that hunts for a leaked name passes its own. */
const DEFAULT_FOLDER_NAME = "p";

/** The concept the session opens: a document of the fixture project. */
const OPENED_FILE = ["okf", "modules", "alpha.md"] as const;

/** A link in that concept, replaced by a broken one so the server publishes a diagnostic for the open document. */
const WORKING_LINK = "See [Beta](beta.md).";
const BROKEN_LINK = "See [Gamma](gamma.md).";

/** A document the client has open: its URI, the buffer it last sent and the version it sent it as. */
export interface OpenDocument {
	readonly file: string;
	readonly uri: string;
	readonly text: string;
	readonly version: number;
}

/** The server's exit code, or a failure when it has not exited in ten seconds. */
export const exitedWithin = (server: LspProcess) =>
	server.exitCode.pipe(
		Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail("did not exit" as const) }),
	);

/** Waits for the next `publishDiagnostics` for `uri`, and fails if none arrives. */
const nextDiagnosticsFor = (server: LspProcess, uri: string) =>
	Effect.gen(function* () {
		while (true) {
			const frame = yield* server.nextMessage;
			if (frame.method === "textDocument/publishDiagnostics" && (frame.params as { uri: string }).uri === uri) return;
		}
	}).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail("no diagnostics" as const) }));

/** `initialize` params: the sandbox as root and as the one workspace folder. */
const initializeParams = (cwd: string, folderName: string = DEFAULT_FOLDER_NAME) => ({
	processId: null,
	rootUri: LspUri.fromPath(cwd, URI_OPTIONS),
	capabilities: {},
	workspaceFolders: [{ uri: LspUri.fromPath(cwd, URI_OPTIONS), name: folderName }],
});

/** `initialize` (answered) and `initialized`. */
export const start = (server: LspProcess, sandbox: Sandbox, folderName: string = DEFAULT_FOLDER_NAME) =>
	Effect.gen(function* () {
		yield* server.send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: initializeParams(sandbox.cwd, folderName),
		});
		yield* server.readUntilResponse(1);
		yield* server.send({ jsonrpc: "2.0", method: "initialized", params: {} });
	});

/**
 * Opens one document of the fixture project with a broken link, optionally with `trailer` appended to the buffer, and
 * waits for its diagnostics: the session has revalidated, so the span it opened has ended.
 */
export const openAndWaitForDiagnostics = (server: LspProcess, sandbox: Sandbox, trailer = "") =>
	Effect.gen(function* () {
		const file = join(sandbox.cwd, ...OPENED_FILE);
		const uri = LspUri.fromPath(file, URI_OPTIONS);
		const source = yield* Effect.promise(() => readFile(file, "utf8"));
		const text = `${source.replace(WORKING_LINK, BROKEN_LINK)}${trailer}`;
		yield* server.send({
			jsonrpc: "2.0",
			method: "textDocument/didOpen",
			params: { textDocument: { uri, languageId: "markdown", version: 1, text } },
		});
		yield* nextDiagnosticsFor(server, uri);
		return { file, uri, text, version: 1 } satisfies OpenDocument;
	});

/** Sends a full-text `didChange` that appends `trailer` to the buffer, and waits for the diagnostics it produces. */
export const changeAndWaitForDiagnostics = (server: LspProcess, document: OpenDocument, trailer: string) =>
	Effect.gen(function* () {
		const version = document.version + 1;
		const text = `${document.text}${trailer}`;
		yield* server.send({
			jsonrpc: "2.0",
			method: "textDocument/didChange",
			params: { textDocument: { uri: document.uri, version }, contentChanges: [{ text }] },
		});
		yield* nextDiagnosticsFor(server, document.uri);
		return { ...document, text, version } satisfies OpenDocument;
	});

/** `shutdown`, then `exit`; the exit code. */
export const shutDown = (server: LspProcess) =>
	Effect.gen(function* () {
		yield* server.send({ jsonrpc: "2.0", id: 2, method: "shutdown", params: null });
		yield* server.readUntilResponse(2);
		yield* server.send({ jsonrpc: "2.0", method: "exit", params: null });
		return yield* exitedWithin(server);
	});

/** One full session: start, one opened document, a clean shutdown. Returns the exit code. */
export const runOneSession = (server: LspProcess, sandbox: Sandbox) =>
	Effect.gen(function* () {
		yield* start(server, sandbox);
		yield* openAndWaitForDiagnostics(server, sandbox);
		return yield* shutDown(server);
	});
