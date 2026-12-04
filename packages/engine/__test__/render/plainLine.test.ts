import { assert, describe, it } from "@effect/vitest";
import { plainLine, stripHidden } from "../../src/render/plainLine.js";

describe("plainLine", () => {
	it("removes zero-width, bidi, TAG, variation and filler characters", () => {
		assert.strictEqual(plainLine("a​b"), "ab");
		assert.strictEqual(plainLine("a‮b"), "ab");
		assert.strictEqual(plainLine("a\u{E0041}b"), "ab");
		assert.strictEqual(plainLine("a️b⠀c﻿d"), "abcd");
		assert.strictEqual(stripHidden("x​y"), "xy");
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
