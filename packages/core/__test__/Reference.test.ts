import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";
import { Reference } from "../src/Reference.js";

const names = new Set(["kit", "company"]);

describe("Reference", () => {
	it("parses name:path when the name is declared", () => {
		assert.deepStrictEqual(
			Reference.parse("kit:decisions/x.md", names),
			Option.some({ name: "kit", path: "decisions/x.md" }),
		);
		assert.deepStrictEqual(Reference.parse("company:a:b.md", names), Option.some({ name: "company", path: "a:b.md" }));
	});

	it("leaves URLs, drive paths, undeclared names, authority forms and plain paths alone", () => {
		for (const v of ["https://x.dev/a", "C:\\notes\\x.md", "mailto:a@b.c", "foo:bar", "kit://x", "decisions/x.md"]) {
			assert.isTrue(Option.isNone(Reference.parse(v, names)), v);
		}
	});

	it("validates names: pattern and reserved schemes", () => {
		assert.isFalse(Reference.isValidName("http"));
		assert.isFalse(Reference.isValidName("c"));
		assert.isFalse(Reference.isValidName("Kit"));
		assert.isFalse(Reference.isValidName("1kit"));
		assert.isFalse(Reference.isValidName("a".repeat(33)));
		assert.isTrue(Reference.isValidName("kit"));
		assert.isTrue(Reference.isValidName("a".repeat(32)));
	});

	it("reserves the URL schemes", () => {
		for (const s of ["http", "https", "ftp", "file", "mailto", "git", "ssh", "data", "urn", "tel", "ws", "wss"]) {
			assert.isTrue(Reference.RESERVED_SCHEMES.has(s), s);
		}
	});

	it("reserves the scheme-only forms that would otherwise read as undeclared references", () => {
		const added = [
			"about",
			"javascript",
			"magnet",
			"sms",
			"geo",
			"npm",
			"doi",
			"blob",
			"chrome",
			"vscode",
			"slack",
			"irc",
			"xmpp",
			"sip",
			"news",
			"ldap",
			"s3",
			"gs",
			"jar",
			"view-source",
		];
		for (const s of added) {
			assert.isTrue(Reference.RESERVED_SCHEMES.has(s), s);
			assert.isTrue(Reference.NAME_PATTERN.test(s), `${s} has the shape of a name, so only the list keeps it out`);
			assert.isFalse(Reference.isValidName(s), s);
		}
	});

	it("exposes the name shape as a Unicode-mode pattern that isValidName agrees with", () => {
		assert.isTrue(Reference.NAME_PATTERN.unicode);
		for (const v of ["kit", "company", "a-b", "ab"]) {
			assert.isTrue(Reference.NAME_PATTERN.test(v) && Reference.isValidName(v), v);
		}
		for (const v of ["a", "Kit", "1kit", "k_t", "x".repeat(33)]) {
			assert.isFalse(Reference.NAME_PATTERN.test(v) || Reference.isValidName(v), v);
		}
		// the shape admits a reserved scheme; isValidName is what rejects it
		assert.isTrue(Reference.NAME_PATTERN.test("http"));
		assert.isFalse(Reference.isValidName("http"));
	});
});
