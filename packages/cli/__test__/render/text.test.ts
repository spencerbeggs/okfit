import { assert, describe, it } from "@effect/vitest";
import { oneLine } from "../../src/render/text.js";

describe("oneLine", () => {
	it("prints a run of line breaks of every kind as one space", () => {
		assert.strictEqual(oneLine("a\r\nb"), "a b");
		assert.strictEqual(oneLine("a\n\n\r\u2028\u2029b"), "a b");
	});

	it("turns a vertical tab, a form feed and a next line into one space each", () => {
		assert.strictEqual(oneLine("a\u000bb\u000cc\u0085d"), "a b c d");
	});

	it("keeps the spaces of a padded column, and neither end is trimmed", () => {
		assert.strictEqual(oneLine("id   name  "), "id   name  ");
		assert.strictEqual(oneLine("  lead"), "  lead");
	});

	it("turns a tab and a no-break space into one space each", () => {
		assert.strictEqual(oneLine("a \t b"), "a   b");
		assert.strictEqual(oneLine("a\u00a0b\u3000c"), "a b c");
	});

	it("drops a complete ANSI sequence, escape and printable tail alike", () => {
		assert.strictEqual(oneLine("a\u001b[31mred\u001b[0m b"), "ared b");
		assert.strictEqual(oneLine("\u001b[2K\u001b]0;title\u0007x"), "x");
	});

	it("removes invisible, bidi and tag characters, and leaves no second line", () => {
		assert.strictEqual(oneLine("a\u200bb\u202ec\u{e0041}d"), "abcd");
		assert.notInclude(oneLine("a\nb\u2028c"), "\n");
	});

	it("is not capped", () => {
		const long = "x".repeat(5000);
		assert.strictEqual(oneLine(long), long);
	});
});
