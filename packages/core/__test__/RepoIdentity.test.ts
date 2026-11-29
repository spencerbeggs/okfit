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
			["ssh://git@[::1]/a/b", "[::1]/a/b"],
			["git@[::1]:a/b.git", "[::1]/a/b"],
			["https://github.com/a/b.git/", "github.com/a/b"],
			["git@github.com:/a/b", "github.com/a/b"],
		];
		for (const [input, expected] of cases) {
			assert.deepStrictEqual(RepoIdentity.normalize(input), Option.some(expected), input);
		}
	});

	it("is idempotent: normalizing a normalized identity returns it unchanged", () => {
		for (const input of [
			"savvy-web/okf",
			"https://github.com/Savvy-Web/okf.git",
			"git@github.com:savvy-web/okf.git",
			"ssh://git@github.com/savvy-web/okf",
			"https://gitlab.com/a/b/",
			"https://gitlab.com/group/sub/repo.git",
			"ssh://git@host.example:2222/a/b.git",
			"ssh://git@[::1]/a/b",
			"git@[::1]:a/b.git",
			"https://github.com/a/b.git/",
			"git@github.com:/a/b",
		]) {
			const once = RepoIdentity.normalize(input);
			assert.isTrue(Option.isSome(once), input);
			if (Option.isSome(once)) assert.deepStrictEqual(RepoIdentity.normalize(once.value), once, input);
		}
		assert.deepStrictEqual(RepoIdentity.normalize("GitHub.com/A/B.git/"), Option.some("github.com/a/b"));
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
			"git@host:",
			"git@host:onlyowner",
			"./foo",
			"../x",
			"a/..",
			"https://github.com/a/../b",
			"/abs/path",
			"./a/b",
			"../a/b",
			"a/b/c",
			"file:///srv/repo.git",
			"https://github.com/a/b?x=1",
			"https://github.com/a/b#frag",
			"a/b?x=1",
		]) {
			assert.isTrue(Option.isNone(RepoIdentity.normalize(input)), input);
		}
	});

	it("drops every trailing slash, then one .git suffix", () => {
		assert.deepStrictEqual(
			RepoIdentity.normalize(`https://github.com/a/b${"/".repeat(50)}`),
			Option.some("github.com/a/b"),
		);
		assert.deepStrictEqual(
			RepoIdentity.normalize(`https://github.com/a/b.git${"/".repeat(50)}`),
			Option.some("github.com/a/b"),
		);
	});

	it("handles a very long run of slashes inside the address promptly", () => {
		const run = "/".repeat(200000);
		assert.isTrue(Option.isNone(RepoIdentity.normalize(`a/${run}b`)));
		assert.isTrue(Option.isNone(RepoIdentity.normalize(`https://github.com/a/${run}b`)));
	});

	it("equals compares normalized forms and is false when either side does not normalize", () => {
		assert.isTrue(RepoIdentity.equals("savvy-web/okf", "git@github.com:Savvy-Web/okf.git"));
		assert.isTrue(RepoIdentity.equals("github.com/a/b", "a/b"));
		assert.isFalse(RepoIdentity.equals("savvy-web/okf", "savvy-web/other"));
		assert.isFalse(RepoIdentity.equals("", ""));
		assert.isFalse(RepoIdentity.equals("not a repo", "not a repo"));
	});

	// Pinned when the hand-built normalisation was replaced by `GitRemote.parseIdentity`: the kit reads these
	// differently by default, and okfit's own rules around it keep the results below.
	describe("results held across the kit adoption", () => {
		const none = [
			"https://example.com/a",
			"owner/name/",
			"a",
			"a/b/c",
			"localhost/o/n",
			"https://./x",
			"a.b/c/",
			"git@example.com:a",
			"a/.git",
			"https://e.com/a/.git",
			"https://example.com//a/b",
			"owner/",
			// Followed from the kit by agreement: shorthand is exactly `owner/name`, so an owner holding a dot is not one, and
			// a name ending in more than one `.git` has no identity under `strict`.
			"x.y/a",
			"a.b/c",
			"a/b.git.git",
			"owner.name/repo",
			"a.git/b",
			"https://github.com/owner/name.git.git",
		];
		for (const input of none) {
			it(`${JSON.stringify(input)} does not normalize`, () => {
				assert.isTrue(Option.isNone(RepoIdentity.normalize(input)));
			});
		}
	});

	// An owner containing a dot is not shorthand (the kit reads a dotted first segment as a host), so it is named with its host.
	it("an owner containing a dot is identified once its host is spelled out, in every address form", () => {
		for (const input of [
			"gitlab.com/my.group/proj",
			"https://gitlab.com/my.group/proj",
			"https://gitlab.com/My.Group/Proj.git",
			"git@gitlab.com:my.group/proj",
			"ssh://git@gitlab.com/my.group/proj.git",
		]) {
			assert.deepStrictEqual(RepoIdentity.normalize(input), Option.some("gitlab.com/my.group/proj"), input);
		}
		assert.isTrue(Option.isNone(RepoIdentity.normalize("my.group/proj")));
	});

	// These were accepted by the hand-built normalisation and are refused since the kit took over the address: none is a
	// real remote, and the kit's host and path rules reject them. A deliberate tightening, pinned so it is not silent.
	describe("tightened by the kit adoption", () => {
		const refused: ReadonlyArray<readonly [string, string]> = [
			["a host with a leading dot", ".git/b/o"],
			["a host with a trailing dot", "localhost../a/8080"],
			["an @ in a shorthand owner", "n@n/B"],
			["an @ in a shorthand name", "8080/@"],
			["a name that is only repeated .git", "B/.GIT.GIT"],
			["a name that starts with two dots", "a/..git.git"],
		];
		for (const [name, input] of refused) {
			it(`${name} (${JSON.stringify(input)}) does not normalize`, () => {
				assert.isTrue(Option.isNone(RepoIdentity.normalize(input)));
			});
		}
	});
});
