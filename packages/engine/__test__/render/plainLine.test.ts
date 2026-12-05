import { assert, describe, it } from "@effect/vitest";
import { UNTRUSTED_LINE_CAP, plainLine, untrustedLine } from "../../src/render/plainLine.js";

describe("plainLine", () => {
	it("removes zero-width, bidi, TAG, variation and filler characters", () => {
		assert.strictEqual(plainLine("a​b"), "ab");
		assert.strictEqual(plainLine("a‮b"), "ab");
		assert.strictEqual(plainLine("a\u{E0041}b"), "ab");
		assert.strictEqual(plainLine("a️b⠀c﻿d"), "ab cd"); // the braille blank is a space in the kit
	});

	it("turns every C0 and C1 control character into a space", () => {
		assert.strictEqual(plainLine("a\u0000b"), "a b");
		assert.strictEqual(plainLine("a\u007Fb"), "a b");
		assert.strictEqual(plainLine("a\u0085b"), "a b");
		assert.strictEqual(plainLine("a\u009Fb"), "a b");
		assert.strictEqual(plainLine("a\tb"), "a b");
	});

	it("turns line breaks and the Unicode line and paragraph separators into one space", () => {
		assert.strictEqual(plainLine("a\nb\r\nc"), "a b c");
		assert.strictEqual(plainLine("a b c"), "a b c");
	});

	it("leaves the visible text of an escape sequence", () => {
		assert.strictEqual(plainLine("a\u001b[31mb"), "a [31mb");
	});

	it("collapses runs of whitespace and trims", () => {
		assert.strictEqual(plainLine("  a   b \n\n c  "), "a b c");
	});

	it("answers an empty string when nothing visible is left", () => {
		assert.strictEqual(plainLine("​ \n\u0000"), "");
		assert.strictEqual(plainLine(""), "");
	});
});

// Where the kit's `UntrustedText.line` differs from what okfit hand-rolled before, okfit accepts the kit's behaviour.
describe("plainLine and untrustedLine follow the kit's UntrustedText.line", () => {
	it("keeps a joiner between pictographs, so a family emoji stays one", () => {
		const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
		assert.strictEqual(plainLine(family), family);
	});

	it("still removes a joiner beside a space, an ASCII letter or at an edge", () => {
		assert.strictEqual(plainLine("a\u200Db"), "ab");
		assert.strictEqual(plainLine("\u200D a"), "a");
	});

	it("turns a lone surrogate into U+FFFD", () => {
		assert.strictEqual(plainLine("a\uD800b"), "a\uFFFDb");
	});

	it("turns the blank fillers into a space", () => {
		assert.strictEqual(plainLine("a\u3164b"), "a b");
		assert.strictEqual(plainLine("a\u115Fb"), "a b");
		assert.strictEqual(plainLine("a\u2800b"), "a b");
	});

	it("keeps an unassigned code point", () => {
		assert.strictEqual(plainLine("a\u0378b"), "a\u0378b");
	});

	it("is one plain line cut at the cap, the ellipsis counted", () => {
		assert.strictEqual(UNTRUSTED_LINE_CAP, 500);
		const flat = untrustedLine(`one\ntwo ${"y".repeat(800)}`);
		assert.notInclude(flat, "\n");
		assert.strictEqual(flat.length, 500);
		assert.isTrue(flat.endsWith("…"));
		assert.strictEqual(untrustedLine("short"), "short");
	});

	it("never ends on half a surrogate pair", () => {
		const cut = untrustedLine(`${"a".repeat(498)}\u{1F600}\u{1F600}`);
		assert.isFalse(/[\uD800-\uDBFF]…$/.test(cut));
	});
});
