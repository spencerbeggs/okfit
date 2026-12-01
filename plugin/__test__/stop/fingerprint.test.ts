import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fingerprint, readFileBytes } from "../../src/stop/fingerprint.js";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "okfit-fp-")));
mkdirSync(join(dir, "kb"));
writeFileSync(join(dir, "kb", "a.md"), "one");
writeFileSync(join(dir, "kb", "b.md"), "two");

const dirOf = (name: string) => (name === "kb" ? join(dir, "kb") : undefined);
const fp = (items: ReadonlyArray<{ checkout: string; paths: ReadonlyArray<string> }>) =>
	fingerprint(items, dirOf, readFileBytes);

describe("fingerprint", () => {
	it("is a sha256 hex digest, stable for the same edits", () => {
		const a = fp([{ checkout: "kb", paths: ["a.md", "b.md"] }]);
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(fp([{ checkout: "kb", paths: ["a.md", "b.md"] }])).toBe(a);
	});
	it("does not depend on the order of the paths or checkouts", () => {
		expect(fp([{ checkout: "kb", paths: ["b.md", "a.md"] }])).toBe(fp([{ checkout: "kb", paths: ["a.md", "b.md"] }]));
	});
	it("changes when a path is added", () => {
		expect(fp([{ checkout: "kb", paths: ["a.md"] }])).not.toBe(fp([{ checkout: "kb", paths: ["a.md", "b.md"] }]));
	});
	it("changes when a file's content changes", () => {
		const before = fp([{ checkout: "kb", paths: ["a.md"] }]);
		writeFileSync(join(dir, "kb", "a.md"), "one, edited");
		expect(fp([{ checkout: "kb", paths: ["a.md"] }])).not.toBe(before);
	});
	it("skips an unreadable path's content but still counts the path", () => {
		const gone = fp([{ checkout: "kb", paths: ["gone.md"] }]);
		expect(gone).toMatch(/^[0-9a-f]{64}$/);
		expect(gone).not.toBe(fp([{ checkout: "kb", paths: [] }]));
	});
	it("does not read a path that leaves the checkout", () => {
		writeFileSync(join(dir, "outside.md"), "secret");
		const escaped = fp([{ checkout: "kb", paths: ["../outside.md"] }]);
		writeFileSync(join(dir, "outside.md"), "changed");
		expect(fp([{ checkout: "kb", paths: ["../outside.md"] }])).toBe(escaped);
	});
	it("still fingerprints a checkout whose directory is unknown", () => {
		expect(fp([{ checkout: "nope", paths: ["a.md"] }])).toMatch(/^[0-9a-f]{64}$/);
	});
});
