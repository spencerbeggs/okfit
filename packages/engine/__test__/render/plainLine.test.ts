import { assert, describe, it } from "@effect/vitest";
import {
	UNTRUSTED_LINE_CAP,
	cappedLine,
	plainLine,
	stripHidden,
	untrustedLine,
	withoutUnsafe,
} from "../../src/render/plainLine.js";

const cp = (code: number): string => String.fromCodePoint(code);
const RLO = cp(0x202e);
const TAG_A = cp(0xe0041);
const BEL = cp(0x07);
const NBSP = cp(0xa0);
const ZWNJ = cp(0x200c);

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

describe("untrusted text helpers", () => {
	it("withoutUnsafe keeps whitespace, NBSP and joiners and removes only breaks, controls, bidi and TAG characters", () => {
		const real = `a  b${NBSP}c${ZWNJ}d `;
		assert.strictEqual(withoutUnsafe(real), real);
		assert.strictEqual(withoutUnsafe(`x${RLO}\ny${TAG_A}${BEL}z`), "xyz");
	});

	it("untrustedLine is one plain line cut at the cap", () => {
		assert.strictEqual(UNTRUSTED_LINE_CAP, 500);
		const text = `one\ntwo ${"y".repeat(800)}`;
		const flat = untrustedLine(text);
		assert.notInclude(flat, "\n");
		assert.isAtMost(flat.length, 500);
		assert.isTrue(flat.endsWith("…"));
	});

	it("cappedLine leaves short text alone and cuts with an ellipsis", () => {
		assert.strictEqual(cappedLine("abc", 3), "abc");
		assert.strictEqual(cappedLine("abcd", 3), "ab…");
	});

	it("cappedLine never ends on half a surrogate pair", () => {
		const text = `ab${cp(0x1f600)}cd`;
		assert.strictEqual(cappedLine(text, 4), "ab…");
	});
});
