import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type {
	DefinitionParams,
	DocumentLink,
	DocumentLinkParams,
	Hover,
	HoverParams,
	InlayHint,
	InlayHintParams,
	Location,
	ReferenceParams,
	SymbolInformation,
	WorkspaceSymbolParams,
} from "../../src/protocol/types.js";
import { EOLS, LINKS_TO_TARGET_LF, NO_HEADING_LF, PLAIN_LF, STATUSED_LF, withBom, withEol } from "../utils/bom.js";
import type { Published, ServeHarness } from "../utils/harness.js";
import { makeServeHarness, request } from "../utils/harness.js";

/**
 * A buffer that starts with a BOM is a concept, and every range the server sends is in the editor's coordinates
 * (#532): line 0 is one character further right, nothing else moves, and incoming positions map back. The sources
 * are the same file with and without the BOM, opened side by side, so each assertion compares like with like.
 */

const writeConcept = (h: ServeHarness, relative: string, text: string) =>
	Effect.promise(() => writeFile(join(h.root, relative), text, "utf8"));

/** The next publish for `relative`, discarding publishes for other URIs on the way. */
const publishFor = (h: ServeHarness, relative: string): Effect.Effect<Published> =>
	h.drainUntil((published) => published.uri === h.uriOf(relative)).pipe(Effect.orDie);

/** The latest publish for each of `relatives`, taken in whatever order they arrive (a publish for one never hides another). */
const publishesFor = (h: ServeHarness, relatives: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const seen = new Map<string, Published>();
		yield* h
			.drainUntil((published) => {
				const relative = relatives.find((entry) => h.uriOf(entry) === published.uri);
				if (relative !== undefined) seen.set(relative, published);
				return seen.size === relatives.length;
			})
			.pipe(Effect.orDie);
		return seen;
	});

const rangeOf = (published: Published, code: string) => {
	const found = published.diagnostics.find((diagnostic) => diagnostic.code === code);
	if (found === undefined) throw new Error(`no ${code} diagnostic`);
	return found.range;
};

describe("a BOM buffer is a concept: diagnostics in editor coordinates", () => {
	for (const [name, eol] of EOLS) {
		it.live(`${name}: no frontmatter-missing, its line-0 range starts after the BOM, later lines are unchanged`, () =>
			Effect.gen(function* () {
				const h = yield* makeServeHarness();
				const text = withEol(PLAIN_LF, eol);
				yield* writeConcept(h, "okf/modules/plain.md", text);
				yield* writeConcept(h, "okf/modules/bom.md", text);
				yield* h.initialize;
				yield* h.open("okf/modules/plain.md", text);
				yield* h.open("okf/modules/bom.md", withBom(text));
				const seen = yield* publishesFor(h, ["okf/modules/plain.md", "okf/modules/bom.md"]);
				const plain = seen.get("okf/modules/plain.md") as Published;
				const bom = seen.get("okf/modules/bom.md") as Published;
				assert.isFalse(bom.diagnostics.some((diagnostic) => diagnostic.code === "frontmatter-missing"));
				// range-less lint, falling back to the frontmatter block: starts on line 0.
				const plainBlock = rangeOf(plain, "required-key-missing");
				const bomBlock = rangeOf(bom, "required-key-missing");
				assert.deepStrictEqual(plainBlock.start, { line: 0, character: 0 });
				assert.deepStrictEqual(bomBlock.start, { line: 0, character: 1 });
				assert.deepStrictEqual(bomBlock.end, plainBlock.end);
				// a diagnostic on a later line is identical to the BOM-less file's.
				assert.deepStrictEqual(rangeOf(bom, "broken-links"), rangeOf(plain, "broken-links"));
				assert.isAbove(rangeOf(bom, "broken-links").start.line, 0);
			}).pipe(Effect.scoped),
		);
	}

	it.live("a file published from disk and then opened with a BOM is republished with buffer ranges", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness();
			yield* writeConcept(h, "okf/modules/plain.md", PLAIN_LF);
			yield* writeConcept(h, "okf/modules/bom.md", PLAIN_LF);
			yield* h.initialize;
			yield* h.open("okf/modules/plain.md", PLAIN_LF);
			const fromDisk = yield* publishFor(h, "okf/modules/bom.md");
			assert.deepStrictEqual(rangeOf(fromDisk, "required-key-missing").start, { line: 0, character: 0 });
			yield* h.open("okf/modules/bom.md", withBom(PLAIN_LF));
			const opened = yield* publishFor(h, "okf/modules/bom.md");
			assert.deepStrictEqual(rangeOf(opened, "required-key-missing").start, { line: 0, character: 1 });
			// closing it goes back to disk coordinates, again with the engine's set unchanged.
			yield* h.close("okf/modules/bom.md");
			const closed = yield* publishFor(h, "okf/modules/bom.md");
			assert.deepStrictEqual(rangeOf(closed, "required-key-missing").start, { line: 0, character: 0 });
		}).pipe(Effect.scoped),
	);
});

describe("a BOM buffer: inlay hints, hover and links answer at the editor's position", () => {
	for (const [name, eol] of EOLS) {
		it.live(`${name}: the trust hint is where the BOM-less file's is, and it exists`, () =>
			Effect.gen(function* () {
				const h = yield* makeServeHarness();
				const text = withEol(STATUSED_LF, eol);
				yield* writeConcept(h, "okf/modules/plain.md", text);
				yield* writeConcept(h, "okf/modules/bom.md", text);
				yield* h.initialize;
				yield* h.open("okf/modules/plain.md", text);
				yield* h.open("okf/modules/bom.md", withBom(text));
				yield* publishFor(h, "okf/modules/bom.md");
				const hintsOf = (relative: string) =>
					request<ReadonlyArray<InlayHint>>(h.client, "textDocument/inlayHint", {
						textDocument: { uri: h.uriOf(relative) },
						range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
					} satisfies InlayHintParams);
				const plain = yield* hintsOf("okf/modules/plain.md");
				const bom = yield* hintsOf("okf/modules/bom.md");
				assert.isAbove(bom.length, 0);
				assert.deepStrictEqual(
					bom.map((hint) => hint.position),
					plain.map((hint) => hint.position),
				);
			}).pipe(Effect.scoped),
		);

		it.live(`${name}: hover, documentLink and definition on a later-line link match the BOM-less file`, () =>
			Effect.gen(function* () {
				const h = yield* makeServeHarness();
				const text = withEol(PLAIN_LF, eol);
				yield* writeConcept(h, "okf/modules/plain.md", text);
				yield* writeConcept(h, "okf/modules/bom.md", text);
				yield* h.initialize;
				yield* h.open("okf/modules/plain.md", text);
				yield* h.open("okf/modules/bom.md", withBom(text));
				yield* publishFor(h, "okf/modules/bom.md");
				const lines = text.split(eol);
				const line = lines.findIndex((entry) => entry.includes("[Beta]"));
				const character = (lines[line] ?? "").indexOf("[Beta]") + 1;
				const at = (relative: string) => ({ textDocument: { uri: h.uriOf(relative) }, position: { line, character } });
				const plainHover = yield* request<Hover | null>(
					h.client,
					"textDocument/hover",
					at("okf/modules/plain.md") satisfies HoverParams,
				);
				const bomHover = yield* request<Hover | null>(
					h.client,
					"textDocument/hover",
					at("okf/modules/bom.md") satisfies HoverParams,
				);
				assert.isNotNull(bomHover);
				assert.deepStrictEqual(bomHover, plainHover);
				const linksOf = (relative: string) =>
					request<ReadonlyArray<DocumentLink>>(h.client, "textDocument/documentLink", {
						textDocument: { uri: h.uriOf(relative) },
					} satisfies DocumentLinkParams);
				const plainLinks = (yield* linksOf("okf/modules/plain.md")).map((link) => link.range);
				const bomLinks = (yield* linksOf("okf/modules/bom.md")).map((link) => link.range);
				assert.isAbove(bomLinks.length, 0);
				assert.deepStrictEqual(bomLinks, plainLinks);
				const definition = (relative: string) =>
					request<Location | null>(h.client, "textDocument/definition", at(relative) satisfies DefinitionParams);
				const bomDefinition = yield* definition("okf/modules/bom.md");
				assert.isNotNull(bomDefinition);
				assert.deepStrictEqual(bomDefinition, yield* definition("okf/modules/plain.md"));
			}).pipe(Effect.scoped),
		);
	}

	it.live("a position on the BOM itself maps to the source's start, not before it", () =>
		Effect.gen(function* () {
			const h = yield* makeServeHarness();
			yield* writeConcept(h, "okf/modules/bom.md", PLAIN_LF);
			yield* h.initialize;
			yield* h.open("okf/modules/bom.md", withBom(PLAIN_LF));
			yield* publishFor(h, "okf/modules/bom.md");
			const hover = yield* request<Hover | null>(h.client, "textDocument/hover", {
				textDocument: { uri: h.uriOf("okf/modules/bom.md") },
				position: { line: 0, character: 0 },
			} satisfies HoverParams);
			assert.isNull(hover);
		}).pipe(Effect.scoped),
	);
});

describe("a BOM target: definition, references and symbols answer in the target file's coordinates", () => {
	const setup = (h: ServeHarness, eol: "\n" | "\r\n") =>
		Effect.gen(function* () {
			yield* writeConcept(h, "okf/modules/source.md", withEol(LINKS_TO_TARGET_LF, eol));
			yield* writeConcept(h, "okf/modules/target.md", withEol(NO_HEADING_LF, eol));
			yield* h.initialize;
			yield* h.open("okf/modules/source.md", withEol(LINKS_TO_TARGET_LF, eol));
			yield* publishFor(h, "okf/modules/target.md");
		});

	const linkPosition = (eol: "\n" | "\r\n") => {
		const lines = withEol(LINKS_TO_TARGET_LF, eol).split(eol);
		const line = lines.findIndex((entry) => entry.includes("[Target]"));
		return { line, character: (lines[line] ?? "").indexOf("[Target]") + 1 };
	};

	for (const [name, eol] of EOLS) {
		it.live(`${name}: the fallback location is 0:0 while the target is closed and 0:1 once it is open with a BOM`, () =>
			Effect.gen(function* () {
				const h = yield* makeServeHarness();
				yield* setup(h, eol);
				const definition = () =>
					request<Location | null>(h.client, "textDocument/definition", {
						textDocument: { uri: h.uriOf("okf/modules/source.md") },
						position: linkPosition(eol),
					} satisfies DefinitionParams);
				const symbols = () =>
					request<ReadonlyArray<SymbolInformation>>(h.client, "workspace/symbol", {
						query: "Headless",
					} satisfies WorkspaceSymbolParams);
				const references = () =>
					request<ReadonlyArray<Location>>(h.client, "textDocument/references", {
						textDocument: { uri: h.uriOf("okf/modules/target.md") },
						position: { line: 0, character: 0 },
						context: { includeDeclaration: true },
					} satisfies ReferenceParams);

				// Control: closed, so disk coordinates.
				assert.deepStrictEqual((yield* definition())?.range.start, { line: 0, character: 0 });
				assert.deepStrictEqual((yield* symbols())[0]?.location.range.start, { line: 0, character: 0 });

				yield* h.open("okf/modules/target.md", withBom(withEol(NO_HEADING_LF, eol)));
				yield* publishFor(h, "okf/modules/target.md");
				assert.deepStrictEqual((yield* definition())?.range.start, { line: 0, character: 1 });
				assert.deepStrictEqual((yield* symbols())[0]?.location.range.start, { line: 0, character: 1 });
				// the declaration is the target's own location; the reference is in the (BOM-less) source file.
				const found = yield* references();
				const declaration = found.find((location) => location.uri === h.uriOf("okf/modules/target.md"));
				const reference = found.find((location) => location.uri === h.uriOf("okf/modules/source.md"));
				assert.deepStrictEqual(declaration?.range.start, { line: 0, character: 1 });
				assert.isAbove(reference?.range.start.line ?? 0, 0);
			}).pipe(Effect.scoped),
		);
	}
});
