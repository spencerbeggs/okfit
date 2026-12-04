import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_HASHED_BYTES, fingerprint, readContained } from "../../src/stop/fingerprint.js";

const project = realpathSync(mkdtempSync(join(tmpdir(), "okfit-fp-")));
const kb = join(project, "kb");
mkdirSync(kb);
writeFileSync(join(kb, "a.md"), "one");
writeFileSync(join(kb, "b.md"), "two");

const fp = (items: ReadonlyArray<{ checkout: string; path?: string; paths: ReadonlyArray<string> }>) =>
	fingerprint(items, project);
const one = (paths: ReadonlyArray<string>) => fp([{ checkout: "kb", path: "kb", paths }]);

describe("fingerprint", () => {
	it("is a sha256 hex digest, stable for the same edits", () => {
		const a = one(["a.md", "b.md"]);
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(one(["a.md", "b.md"])).toBe(a);
	});
	it("does not depend on the order of the paths", () => {
		expect(one(["b.md", "a.md"])).toBe(one(["a.md", "b.md"]));
	});
	it("changes when a path is added", () => {
		expect(one(["a.md"])).not.toBe(one(["a.md", "b.md"]));
	});
	it("changes when a file's content changes", () => {
		writeFileSync(join(kb, "c.md"), "v1");
		const before = one(["c.md"]);
		writeFileSync(join(kb, "c.md"), "v2");
		expect(one(["c.md"])).not.toBe(before);
	});
	it("counts an unreadable path without a hash", () => {
		const gone = one(["gone.md"]);
		expect(gone).toMatch(/^[0-9a-f]{64}$/);
		expect(gone).not.toBe(one([]));
	});
	it("still fingerprints a row with no directory", () => {
		expect(fp([{ checkout: "kb", paths: ["a.md"] }])).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("readContained", () => {
	it("reads a regular file in the checkout, including a name that starts with two dots", () => {
		writeFileSync(join(kb, "..foo.md"), "dots");
		expect(readContained(kb, "..foo.md")?.toString()).toBe("dots");
		expect(readContained(kb, "a.md")?.toString()).toBe("one");
	});
	it("declines a path that leaves the checkout", () => {
		writeFileSync(join(project, "outside.md"), "secret");
		expect(readContained(kb, "../outside.md")).toBeUndefined();
	});
	it("declines a symlink, whether it points out of the checkout or into it", () => {
		writeFileSync(join(project, "target.md"), "secret");
		symlinkSync(join(project, "target.md"), join(kb, "out-link.md"));
		symlinkSync(join(kb, "a.md"), join(kb, "in-link.md"));
		expect(readContained(kb, "out-link.md")).toBeUndefined();
		expect(readContained(kb, "in-link.md")).toBeUndefined();
	});
	it("declines a file under a directory that is a link out of the checkout", () => {
		mkdirSync(join(project, "elsewhere"));
		writeFileSync(join(project, "elsewhere", "x.md"), "secret");
		symlinkSync(join(project, "elsewhere"), join(kb, "dir-link"));
		expect(readContained(kb, "dir-link/x.md")).toBeUndefined();
	});
	it.skipIf(process.platform === "win32")("declines a FIFO without blocking on it", () => {
		execFileSync("mkfifo", [join(kb, "pipe.md")]);
		expect(readContained(kb, "pipe.md")).toBeUndefined();
	});
	it("declines a file over the cap and reads one at it", () => {
		writeFileSync(join(kb, "big.md"), Buffer.alloc(MAX_HASHED_BYTES + 1));
		writeFileSync(join(kb, "edge.md"), Buffer.alloc(MAX_HASHED_BYTES));
		expect(readContained(kb, "big.md")).toBeUndefined();
		expect(readContained(kb, "edge.md")?.length).toBe(MAX_HASHED_BYTES);
	});
});

describe("fingerprint extras", () => {
	it("changes with an extra line, and ignores their order", () => {
		const base = fingerprint([{ checkout: "kb", path: "kb", paths: ["a.md"] }], project, undefined, []);
		const withExtra = fingerprint([{ checkout: "kb", path: "kb", paths: ["a.md"] }], project, undefined, ["x"]);
		expect(withExtra).not.toBe(base);
		expect(fingerprint([], project, undefined, ["x", "y"])).toBe(fingerprint([], project, undefined, ["y", "x"]));
	});
});
