import { assert, describe, it } from "@effect/vitest";
import { escapeMarkdown } from "../../src/convert/markdown.js";

describe("escapeMarkdown", () => {
	it("escapes an image so it renders as literal characters", () => {
		assert.strictEqual(escapeMarkdown("![x](u)"), "\\!\\[x\\]\\(u\\)");
	});

	it("backslash-escapes every markdown-significant character", () => {
		const specials = "\\`*_{}[]()#+-.!|<>";
		const expected = [...specials].map((character) => `\\${character}`).join("");
		assert.strictEqual(escapeMarkdown(specials), expected);
	});

	it("leaves plain text alone", () => {
		assert.strictEqual(escapeMarkdown("Plain words 123"), "Plain words 123");
	});
});
