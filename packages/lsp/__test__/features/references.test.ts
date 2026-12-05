import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { LspUri } from "@effected/lsp";
import { Effect } from "effect";
import { URI_OPTIONS } from "../../src/convert/platform.js";
import type { InitializeResult } from "../../src/protocol/types.js";
import { serve } from "../../src/server.js";
import type { Published } from "../utils/harness.js";
import { makeHarness, notify, request } from "../utils/harness.js";
import { testPlatform } from "../utils/platform.js";
import { copyMountedSet } from "../utils/sets.js";

/** The named-reference lints of a mounted bundle, published through the whole server over a copied bundle set. */

const ORDERS = "mounts/notes/api/endpoints/orders.md";
const REFERENCE_CODES = ["reference-missing", "reference-not-mounted", "reference-undeclared"];

const referenceCodes = (published: Published): ReadonlyArray<string> =>
	published.diagnostics
		.map((diagnostic) => String(diagnostic.code))
		.filter((code) => code.startsWith("reference-"))
		.sort();

describe("reference lints through the server", () => {
	it.live("a mounted bundle's named references are checked against the whole set", () =>
		Effect.gen(function* () {
			const { root } = yield* copyMountedSet();
			const harness = yield* makeHarness;
			yield* Effect.forkScoped(serve(harness.transport, { delay: "10 millis" }).pipe(Effect.provide(testPlatform())));
			const folder = LspUri.fromPath(root, URI_OPTIONS);
			yield* request<InitializeResult>(harness.client, "initialize", {
				processId: null,
				rootUri: folder,
				capabilities: {},
				workspaceFolders: [{ uri: folder, name: "set" }],
			});
			yield* notify(harness.client, "initialized", {});
			const uri = LspUri.fromPath(join(root, ORDERS), URI_OPTIONS);
			yield* notify(harness.client, "textDocument/didOpen", {
				textDocument: { uri, languageId: "markdown", version: 1, text: yield* readText(join(root, ORDERS)) },
			});
			const published = yield* harness.drainUntil(
				(candidate) => candidate.uri === uri && referenceCodes(candidate).length > 0,
				"20 seconds",
			);
			const codes = referenceCodes(published);
			assert.isTrue(codes.length > 0);
			assert.isTrue(codes.every((code) => REFERENCE_CODES.includes(code)));
			assert.include(codes, "reference-missing");
		}).pipe(Effect.scoped),
	);
});

const readText = (path: string): Effect.Effect<string> =>
	Effect.promise(async () => (await import("node:fs/promises")).readFile(path, "utf8"));
