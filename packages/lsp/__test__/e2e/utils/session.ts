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

/** A document the client has open: its URI, the buffer it last sent, its version and how many diagnostics it holds. */
export interface OpenDocument {
	readonly file: string;
	readonly uri: string;
	readonly text: string;
	readonly version: number;
	readonly diagnostics: number;
}

/**
 * Nanoseconds since the epoch now, to sub-millisecond resolution (`performance.timeOrigin` plus
 * `performance.now()`). The exporter stamps spans from a `Date.now()`-anchored `hrtime` clock; both read the same
 * machine wall clock and agree within about a millisecond, so a span's time and a client's mark compare directly
 * given the 20 ms slack the nesting test allows.
 */
export const nowNanos = (): bigint => BigInt(Math.round((performance.timeOrigin + performance.now()) * 1_000_000));

/** The server's exit code, or a failure when it has not exited in ten seconds. */
export const exitedWithin = (server: LspProcess) =>
	server.exitCode.pipe(
		Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail("did not exit" as const) }),
	);

/**
 * Waits for a `publishDiagnostics` for `uri` that `accept` takes (every one by default), and returns how many
 * diagnostics it carried; fails if none arrives. The server publishes no document version, so a wait that must not end
 * on a re-publish of the old set accepts only a changed count.
 */
const nextDiagnosticsFor = (server: LspProcess, uri: string, accept: (count: number) => boolean = () => true) =>
	Effect.gen(function* () {
		while (true) {
			const frame = yield* server.nextMessage;
			if (frame.method !== "textDocument/publishDiagnostics") continue;
			const params = frame.params as { readonly uri: string; readonly diagnostics: ReadonlyArray<unknown> };
			if (params.uri === uri && accept(params.diagnostics.length)) return params.diagnostics.length;
		}
	}).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.fail("no diagnostics" as const) }));

/** `initialize` params: the sandbox as root and as the one workspace folder. */
const initializeParams = (cwd: string, folderName: string = DEFAULT_FOLDER_NAME) => ({
	processId: null,
	rootUri: LspUri.fromPath(cwd, URI_OPTIONS),
	capabilities: {},
	workspaceFolders: [{ uri: LspUri.fromPath(cwd, URI_OPTIONS), name: folderName }],
});

/** `initialize` (answered) and `initialized`. Returns the instant the answer was read, by {@link nowNanos}. */
export const start = (server: LspProcess, sandbox: Sandbox, folderName: string = DEFAULT_FOLDER_NAME) =>
	Effect.gen(function* () {
		yield* server.send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: initializeParams(sandbox.cwd, folderName),
		});
		yield* server.readUntilResponse(1);
		const answered = nowNanos();
		yield* server.send({ jsonrpc: "2.0", method: "initialized", params: {} });
		return answered;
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
		const diagnostics = yield* nextDiagnosticsFor(server, uri);
		return { file, uri, text, version: 1, diagnostics } satisfies OpenDocument;
	});

/**
 * Sends a full-text `didChange` that appends `trailer` to the buffer, and waits for the diagnostics it produces: a
 * publish for the document whose count differs from the one it held, so the trailer must change the count.
 */
export const changeAndWaitForDiagnostics = (server: LspProcess, document: OpenDocument, trailer: string) =>
	Effect.gen(function* () {
		const version = document.version + 1;
		const text = `${document.text}${trailer}`;
		yield* server.send({
			jsonrpc: "2.0",
			method: "textDocument/didChange",
			params: { textDocument: { uri: document.uri, version }, contentChanges: [{ text }] },
		});
		const diagnostics = yield* nextDiagnosticsFor(server, document.uri, (count) => count !== document.diagnostics);
		return { ...document, text, version, diagnostics } satisfies OpenDocument;
	});

/** `shutdown`, then `exit`; the exit code. */
export const shutDown = (server: LspProcess) =>
	Effect.gen(function* () {
		yield* server.send({ jsonrpc: "2.0", id: 2, method: "shutdown", params: null });
		yield* server.readUntilResponse(2);
		yield* server.send({ jsonrpc: "2.0", method: "exit", params: null });
		return yield* exitedWithin(server);
	});

/** `exit` with no `shutdown` before it; the exit code, which the protocol makes `1`. */
export const exitWithoutShutdown = (server: LspProcess) =>
	Effect.gen(function* () {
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
