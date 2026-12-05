import { assert, describe, it } from "@effect/vitest";
import { escapeMarkdown } from "../../src/convert/markdown.js";

describe("escapeMarkdown", () => {
	it("escapes an image so it renders as literal characters", () => {
		assert.strictEqual(escapeMarkdown("![x](u)"), "\\!\\[x\\]\\(u\\)");
	});

	it("backslash-escapes every markdown-significant character", () => {
		const specials = "\\`*_{}[]()#+-.!|<>:";
		const expected = [...specials].map((character) => `\\${character}`).join("");
		assert.strictEqual(escapeMarkdown(specials), expected);
	});

	it("breaks a bare URL so a client cannot autolink it", () => {
		const escaped = escapeMarkdown("see https://evil.example/login and www.evil.example");
		assert.notMatch(escaped, /(?<!\\):\/\//u);
		assert.notInclude(escaped, "www.");
		assert.include(escaped, "https\\://");
	});

	it("leaves plain text alone", () => {
		assert.strictEqual(escapeMarkdown("Plain words 123"), "Plain words 123");
	});
});
