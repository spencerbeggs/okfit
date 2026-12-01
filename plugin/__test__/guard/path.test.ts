import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeRealPath, rootOf } from "../../src/guard/path.js";
import type { ReadOnlyRoot } from "../../src/guard/roots.js";

const rootAt = (path: string, name = "r"): ReadOnlyRoot => ({
	path,
	kind: "checkout",
	name,
	where: "the project config",
});

let tmp: string;
let cwd: string;
let root: string;
let outside: string;

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "okfit-path-"));
	cwd = join(tmp, "project");
	root = join(tmp, "project", "mounts", "ref");
	outside = join(tmp, "project", "src");
	mkdirSync(root, { recursive: true });
	mkdirSync(outside, { recursive: true });
	writeFileSync(join(root, "a.md"), "a");
	writeFileSync(join(outside, "b.md"), "b");
});

afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
});

const match = (target: string, roots: ReadonlyArray<ReadOnlyRoot> = [rootAt(root)], from = cwd) =>
	rootOf(target, from, roots, nodeRealPath);

describe("rootOf", () => {
	it("matches an existing file under the root", () => {
		expect(match(join(root, "a.md"))).toEqual(rootAt(root));
	});

	it("matches a new file in an existing directory and in a new subdirectory", () => {
		expect(match(join(root, "new.md"))).toBeDefined();
		expect(match(join(root, "x", "y", "new.md"))).toBeDefined();
	});

	it("matches the root directory itself", () => {
		expect(match(root)).toBeDefined();
	});

	it("does not match siblings sharing a name prefix", () => {
		mkdirSync(`${root}-2`);
		expect(match(join(`${root}-2`, "x.md"))).toBeUndefined();
		expect(match(`${root}x`)).toBeUndefined();
	});

	it("does not match a file outside the root", () => {
		expect(match(join(outside, "b.md"))).toBeUndefined();
	});

	it("resolves a relative target against cwd", () => {
		expect(match("mounts/ref/a.md")).toBeDefined();
		expect(match("src/b.md")).toBeUndefined();
	});

	it("does not match a relative target that climbs out of the root", () => {
		expect(match("../b.md", [rootAt(root)], root)).toBeUndefined();
		expect(match("../ref/a.md", [rootAt(root)], root)).toBeDefined();
	});

	it("matches a symbolic link outside the root that points inside it", () => {
		const link = join(outside, "link.md");
		symlinkSync(join(root, "a.md"), link);
		expect(match(link)).toBeDefined();
	});

	it("matches a symbolic link inside the root that points outside it", () => {
		const link = join(root, "escape.md");
		symlinkSync(join(outside, "b.md"), link);
		expect(match(link)).toBeDefined();
	});

	it("matches a new file under a directory symlink that points into the root", () => {
		const link = join(outside, "dirlink");
		symlinkSync(root, link);
		expect(match(join(link, "new.md"))).toBeDefined();
	});

	it("matches through a symlinked parent, by either spelling", () => {
		const alias = join(tmp, "alias");
		symlinkSync(join(tmp, "project"), alias);
		const viaAlias = join(alias, "mounts", "ref");
		// Root declared through the link, target written through the link and through the real path.
		expect(match(join(viaAlias, "new.md"), [rootAt(viaAlias)])).toBeDefined();
		expect(match(join(root, "new.md"), [rootAt(viaAlias)])).toBeDefined();
		// Root declared by its real path, target written through the link.
		expect(match(join(viaAlias, "a.md"), [rootAt(root)])).toBeDefined();
		expect(match(join(alias, "src", "b.md"), [rootAt(viaAlias)])).toBeUndefined();
	});

	it("matches nothing for a root that does not exist", () => {
		const missing = join(tmp, "nope");
		expect(match(join(missing, "x.md"), [rootAt(missing)])).toBeUndefined();
		expect(match(missing, [rootAt(missing)])).toBeUndefined();
	});

	it("returns the root a target falls under when there are several", () => {
		const second = join(tmp, "other");
		mkdirSync(second);
		const roots = [rootAt(root, "first"), rootAt(second, "second")];
		expect(match(join(second, "x.md"), roots)?.name).toBe("second");
		expect(match(join(root, "x.md"), roots)?.name).toBe("first");
	});
});

describe("rootOf with dangling symbolic links", () => {
	it("matches a dangling link outside the root that points to a not-yet-existing file inside it", () => {
		const link = join(outside, "dangling.md");
		symlinkSync(join(root, "not-yet.md"), link);
		expect(match(link)).toBeDefined();
	});

	it("resolves a relative link target against the link's own directory", () => {
		const link = join(outside, "rel.md");
		symlinkSync(join("..", "mounts", "ref", "not-yet.md"), link);
		expect(match(link)).toBeDefined();
	});

	it("follows a chain of dangling links and a dangling link in a parent component", () => {
		symlinkSync(join(root, "deep", "x.md"), join(outside, "hop2.md"));
		symlinkSync(join(outside, "hop2.md"), join(outside, "hop1.md"));
		expect(match(join(outside, "hop1.md"))).toBeDefined();
		symlinkSync(join(root, "newdir"), join(outside, "dirlink2"));
		expect(match(join(outside, "dirlink2", "f.md"))).toBeDefined();
	});

	it("does not match a dangling link that points outside the root", () => {
		const link = join(outside, "away.md");
		symlinkSync(join(outside, "nowhere.md"), link);
		expect(match(link)).toBeUndefined();
	});

	it("returns without hanging and matches nothing for a link loop", () => {
		symlinkSync(join(outside, "loop-b"), join(outside, "loop-a"));
		symlinkSync(join(outside, "loop-a"), join(outside, "loop-b"));
		expect(match(join(outside, "loop-a"))).toBeUndefined();
		expect(match(join(outside, "loop-a", "f.md"))).toBeUndefined();
	});

	it("uses an injected readlink", () => {
		const read = (path: string): string | undefined => (path === "/virtual/link" ? join(root, "z.md") : undefined);
		expect(rootOf("/virtual/link", "/", [rootAt(root)], nodeRealPath, read)).toBeDefined();
	});
});

describe("nodeRealPath", () => {
	it("returns undefined for a path that does not exist", () => {
		expect(nodeRealPath(join(tmp, "missing"))).toBeUndefined();
	});
});

describe("rootOf at the filesystem root", () => {
	// Only "/" and /oo exist, so no test writes at "/".
	const real = (path: string): string | undefined => (path === "/" || path === "/oo" ? path : undefined);

	it("keeps the whole first component when the deepest existing ancestor is /", () => {
		expect(rootOf("/foo", "/", [rootAt("/oo")], real)).toBeUndefined();
		expect(rootOf("/oo/x", "/", [rootAt("/oo")], real)).toBeDefined();
	});
});
