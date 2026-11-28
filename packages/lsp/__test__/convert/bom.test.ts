import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
	bomAt,
	fromBufferPosition,
	hasBom,
	toBufferLocation,
	toBufferPosition,
	toBufferRange,
} from "../../src/convert/bom.js";
import { makeDocumentMemory } from "../../src/session/documents.js";

describe("convert/bom", () => {
	it("hasBom is true only for a leading U+FEFF", () => {
		assert.isTrue(hasBom("﻿---\n"));
		assert.isFalse(hasBom("---\n"));
		assert.isFalse(hasBom("a﻿"));
		assert.isFalse(hasBom(""));
	});

	it("toBufferPosition moves line 0 one character right and leaves later lines alone", () => {
		assert.deepStrictEqual(toBufferPosition({ line: 0, character: 3 }, true), { line: 0, character: 4 });
		assert.deepStrictEqual(toBufferPosition({ line: 2, character: 3 }, true), { line: 2, character: 3 });
	});

	it("fromBufferPosition moves line 0 one character left, floored at 0", () => {
		assert.deepStrictEqual(fromBufferPosition({ line: 0, character: 4 }, true), { line: 0, character: 3 });
		assert.deepStrictEqual(fromBufferPosition({ line: 0, character: 0 }, true), { line: 0, character: 0 });
		assert.deepStrictEqual(fromBufferPosition({ line: 2, character: 3 }, true), { line: 2, character: 3 });
	});

	it("round-trips over line 0 and later lines", () => {
		for (const position of [
			{ line: 0, character: 0 },
			{ line: 0, character: 7 },
			{ line: 1, character: 0 },
			{ line: 5, character: 9 },
		]) {
			assert.deepStrictEqual(fromBufferPosition(toBufferPosition(position, true), true), position);
		}
	});

	it("with no BOM every mapping is the identity", () => {
		const position = { line: 0, character: 3 };
		assert.deepStrictEqual(toBufferPosition(position, false), position);
		assert.deepStrictEqual(fromBufferPosition(position, false), position);
		const range = { start: { line: 0, character: 0 }, end: { line: 1, character: 2 } };
		assert.deepStrictEqual(toBufferRange(range, false), range);
	});

	it("toBufferRange shifts only the endpoints that are on line 0", () => {
		assert.deepStrictEqual(toBufferRange({ start: { line: 0, character: 0 }, end: { line: 3, character: 3 } }, true), {
			start: { line: 0, character: 1 },
			end: { line: 3, character: 3 },
		});
		assert.deepStrictEqual(toBufferRange({ start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, true), {
			start: { line: 0, character: 1 },
			end: { line: 0, character: 4 },
		});
	});

	it.effect("bomAt reads the open buffer and is false for a file that is not open", () =>
		Effect.gen(function* () {
			const documents = yield* makeDocumentMemory();
			yield* documents.record("/b/a.md", "﻿---\n", 1);
			yield* documents.record("/b/b.md", "---\n", 1);
			assert.isTrue(yield* bomAt(documents, "/b/a.md"));
			assert.isFalse(yield* bomAt(documents, "/b/b.md"));
			assert.isFalse(yield* bomAt(documents, "/b/closed.md"));
		}),
	);

	it.effect("toBufferLocation uses the BOM state of the file the location names", () =>
		Effect.gen(function* () {
			const documents = yield* makeDocumentMemory();
			yield* documents.record("/b/a.md", "﻿---\n", 1);
			const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
			const mapped = yield* toBufferLocation(documents, { uri: "file:///b/a.md", range });
			assert.deepStrictEqual(mapped.range.start, { line: 0, character: 1 });
			const other = yield* toBufferLocation(documents, { uri: "file:///b/other.md", range });
			assert.deepStrictEqual(other.range, range);
		}),
	);
});
