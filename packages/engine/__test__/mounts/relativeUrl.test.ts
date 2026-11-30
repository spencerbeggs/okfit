import { assert, describe, it } from "@effect/vitest";
import { GitRemote } from "@effected/git";
import { Option } from "effect";
import { resolveRelativeUrl } from "../../src/mounts/relativeUrl.js";

const resolved = (base: string, relative: string): string | undefined =>
	Option.getOrUndefined(resolveRelativeUrl(base, relative));

describe("resolveRelativeUrl: the way git submodule resolves it", () => {
	const cases: ReadonlyArray<readonly [string, string, string, string | undefined]> = [
		["sibling, https", "https://github.com/o/super.git", "../sub.git", "https://github.com/o/sub.git"],
		["two up, https", "https://github.com/o/super.git", "../../org/sub.git", "https://github.com/org/sub.git"],
		[
			"same dir, https (./ keeps the base)",
			"https://github.com/o/super.git",
			"./sub.git",
			"https://github.com/o/super.git/sub.git",
		],
		["trailing slash on the base", "https://github.com/o/super.git/", "../sub.git", "https://github.com/o/sub.git"],
		["scp form", "git@h:o/super.git", "../sub.git", "git@h:o/sub.git"],
		["scp form, one component", "git@h:super.git", "../sub.git", "git@h:sub.git"],
		["scp form, absolute path", "git@h:/o/super.git", "../sub.git", "git@h:/o/sub.git"],
		["file:// url", "file:///tmp/rel/super.git", "../sub.git", "file:///tmp/rel/sub.git"],
		["a local path base", "/tmp/rel/super", "../sub.git", "/tmp/rel/sub.git"],
		["ssh url with a port", "ssh://git@h:2222/o/super.git", "../sub.git", "ssh://git@h:2222/o/sub.git"],
		[
			"a trailing slash on the relative part is dropped, as git does",
			"https://github.com/o/super.git",
			"../sub/",
			"https://github.com/o/sub",
		],
		["a trailing slash on a scp result too", "git@h:o/super.git", "../x.git/", "git@h:o/x.git"],
		["not relative: returned as it is", "https://h/o/super.git", "https://other/x.git", "https://other/x.git"],
		["not relative: absolute path", "https://h/o/super.git", "/srv/sub.git", "/srv/sub.git"],
		["too many ..: the host cannot be left", "https://h/o/super.git", "../../../sub.git", undefined],
		["too many ..: the root cannot be left", "/super", "../../sub.git", undefined],
		["too many ..: an scp path", "git@h:super.git", "../../sub.git", undefined],
	];
	for (const [label, base, relative, expected] of cases) {
		it(label, () => {
			assert.strictEqual(resolved(base, relative), expected);
		});
	}
});

describe("the comparison the plumbing makes after resolving", () => {
	it("treats a trailing slash as the same repository", () => {
		assert.isTrue(GitRemote.sameRepository("https://h/o/x/", "https://h/o/x"));
		assert.isTrue(GitRemote.sameRepository("https://h/o/x.git/", "https://h/o/x.git"));
	});
});
