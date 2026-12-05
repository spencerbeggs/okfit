import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { ConceptsResult } from "../../src/features/concepts.js";
import type { Hover, SymbolInformation } from "../../src/protocol/types.js";
import { request } from "../utils/harness.js";
import type { SetHarness } from "../utils/setHarness.js";
import { makeSetHarnessWith } from "../utils/setHarness.js";

/** Another repository's text, rendered: no image, no link, no line break, no bidi override, no tag character. */

const MINE = "okf/notes/mine.md";
const EVIL = "mounts/hostile/evil/concepts/evil.md";
const EVIL_ROOT = "mounts/hostile/evil";
const OWN_ROOT = "okf";
const BIDI = "‮";
const TAG = "\u{E0041}";

const loaded = (h: SetHarness, relativeRoot: string) =>
	h.nextNotification(
		(n) =>
			n.method === "okfit/bundleChanged" &&
			(n.params as { rootUri: string; reason: string }).rootUri === h.uriOf(relativeRoot) &&
			(n.params as { reason: string }).reason === "revalidated",
		"20 seconds",
	);

const readText = (h: SetHarness, relative: string) =>
	Effect.promise(() => import("node:fs/promises").then((fs) => fs.readFile(`${h.root}/${relative}`, "utf8")));

/** The markdown of a hover answer, or the empty string. */
const hoverText = (hover: Hover | null): string => {
	const contents = hover?.contents;
	return typeof contents === "object" && contents !== null && "value" in contents ? String(contents.value) : "";
};

const hoverAt = (h: SetHarness, relative: string, position: { line: number; character: number }) =>
	request<Hover | null>(h.client, "textDocument/hover", { textDocument: { uri: h.uriOf(relative) }, position });

const positionOf = (text: string, needle: string) => {
	const lines = text.slice(0, text.indexOf(needle)).split("\n");
	return { line: lines.length - 1, character: (lines.at(-1) ?? "").length + 1 };
};

/** A plain-text label (a symbol name, a title): one line with no bidi override and no tag character. */
const assertPlainLine = (text: string) => {
	assert.notInclude(text, BIDI);
	assert.notInclude(text, TAG);
	assert.notInclude(text, "\n");
};

const assertClean = (text: string) => {
	assert.notInclude(text, "![");
	assert.notInclude(text, "](");
	assert.notInclude(text, BIDI);
	assert.notInclude(text, TAG);
};

describe("a mounted bundle's text", () => {
	it.live(
		"is rendered as plain text in a hover over a reference to it",
		() =>
			Effect.gen(function* () {
				const h = yield* makeSetHarnessWith({ fixture: "hostile-mount" });
				yield* h.open(EVIL);
				yield* h.open(MINE);
				yield* loaded(h, OWN_ROOT);
				const text = yield* readText(h, MINE);
				const hover = yield* hoverAt(h, MINE, positionOf(text, "evil:concepts/evil.md"));
				const value = hoverText(hover);
				assertClean(value);
				assert.notInclude(value.split("\n")[0] ?? "", "\n");
				assert.include(value, "Evil");
			}).pipe(Effect.scoped),
		30_000,
	);

	it.live(
		"is one clean line in workspace symbols and in okfit/concepts",
		() =>
			Effect.gen(function* () {
				const h = yield* makeSetHarnessWith({ fixture: "hostile-mount" });
				yield* h.open(EVIL);
				yield* loaded(h, EVIL_ROOT);
				const symbols = yield* request<ReadonlyArray<SymbolInformation>>(h.client, "workspace/symbol", {
					query: "evil",
				});
				assert.isTrue(symbols.length > 0);
				for (const symbol of symbols) {
					assertPlainLine(symbol.name);
					assert.notInclude(symbol.name, "\n");
				}
				const concepts = yield* request<ConceptsResult>(h.client, "okfit/concepts", {});
				const summaries = concepts.bundles.flatMap((bundle) => bundle.concepts);
				assert.isTrue(summaries.some((summary) => summary.title.startsWith("Evil")));
				for (const summary of summaries) {
					assertPlainLine(summary.title);
					assert.notInclude(summary.title, "\n");
				}
			}).pipe(Effect.scoped),
		30_000,
	);

	it.live(
		"has its type description escaped in the type hover",
		() =>
			Effect.gen(function* () {
				const h = yield* makeSetHarnessWith({ fixture: "hostile-mount" });
				yield* h.open(EVIL);
				yield* loaded(h, EVIL_ROOT);
				const text = yield* readText(h, EVIL);
				const hover = yield* hoverAt(h, EVIL, positionOf(text, "Decision"));
				const value = hoverText(hover);
				assertClean(value);
				assert.include(value, "Type text");
			}).pipe(Effect.scoped),
		30_000,
	);
});
