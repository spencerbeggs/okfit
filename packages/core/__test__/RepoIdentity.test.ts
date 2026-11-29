import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";
import { RepoIdentity } from "../src/RepoIdentity.js";

describe("RepoIdentity", () => {
	it("normalizes shorthand, https, scp and ssh forms to host/owner/name", () => {
		const cases: ReadonlyArray<readonly [string, string]> = [
			["savvy-web/okf", "github.com/savvy-web/okf"],
			["https://github.com/Savvy-Web/okf.git", "github.com/savvy-web/okf"],
			["git@github.com:savvy-web/okf.git", "github.com/savvy-web/okf"],
			["ssh://git@github.com/savvy-web/okf", "github.com/savvy-web/okf"],
			["https://gitlab.com/a/b/", "gitlab.com/a/b"],
			["https://gitlab.com/group/sub/repo.git", "gitlab.com/group/sub/repo"],
			["ssh://git@host.example:2222/a/b.git", "host.example/a/b"],
		];
		for (const [input, expected] of cases) {
			assert.deepStrictEqual(RepoIdentity.normalize(input), Option.some(expected), input);
		}
	});

	it("rejects empty, whitespace-bearing and too-short values", () => {
		for (const input of [
			"",
			"not a repo",
			"a/b/c/d e",
			"justname",
			"https://github.com/onlyowner",
			"https://github.com/",
			"a//b",
		]) {
			assert.isTrue(Option.isNone(RepoIdentity.normalize(input)), input);
		}
	});

	it("equals compares normalized forms and is false when either side does not normalize", () => {
		assert.isTrue(RepoIdentity.equals("savvy-web/okf", "git@github.com:Savvy-Web/okf.git"));
		assert.isFalse(RepoIdentity.equals("savvy-web/okf", "savvy-web/other"));
		assert.isFalse(RepoIdentity.equals("", ""));
		assert.isFalse(RepoIdentity.equals("not a repo", "not a repo"));
	});
});
