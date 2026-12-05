import { posix, win32 } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { isUnderWith } from "../../src/internal/paths.js";

describe("isUnderWith over posix rules", () => {
	it("holds for the root itself and for a path under it", () => {
		assert.isTrue(isUnderWith(posix, "/a/okf", "/a/okf"));
		assert.isTrue(isUnderWith(posix, "/a/okf", "/a/okf/x.md"));
	});

	it("does not hold for a sibling that shares the prefix or a parent", () => {
		assert.isFalse(isUnderWith(posix, "/a/okf", "/a/okf2/x.md"));
		assert.isFalse(isUnderWith(posix, "/a/okf", "/a"));
	});
});

describe("isUnderWith over win32 rules", () => {
	it("ignores the case of the drive letter", () => {
		assert.isTrue(isUnderWith(win32, "C:\\work\\okf", "c:\\work\\okf\\a.md"));
	});

	it("does not hold for a sibling that shares the prefix or another drive", () => {
		assert.isFalse(isUnderWith(win32, "C:\\work\\okf", "C:\\work\\okf2\\b.md"));
		assert.isFalse(isUnderWith(win32, "C:\\work\\okf", "D:\\work\\okf\\a.md"));
	});

	it("holds under a UNC root", () => {
		assert.isTrue(isUnderWith(win32, "\\\\server\\share\\okf", "\\\\server\\share\\okf\\a.md"));
	});
});
