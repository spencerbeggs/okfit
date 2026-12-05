import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hasInFlight, markerState, readInFlight } from "../../src/stop/record.js";

const sandbox = () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "okfit-rec-")));
	mkdirSync(join(dir, ".git"));
	return dir;
};
const record = (dir: string, body: unknown) =>
	writeFileSync(join(dir, ".git", "okfit-submit.json"), JSON.stringify(body));
const entry = (over: Record<string, unknown> = {}) => ({
	topic: "fix-a",
	branch: "okf/fix-a",
	pr: 3,
	localCommit: "",
	paths: ["a.md"],
	submittedAt: "2026-01-01T00:00:00Z",
	pushedCommit: null,
	state: "needs-resolution",
	reason: "free text",
	conflictPaths: ["a.md"],
	repairs: 0,
	requeues: 0,
	...over,
});

describe("readInFlight", () => {
	it("is undefined when there is no record, and for anything that is not one", () => {
		const dir = sandbox();
		expect(readInFlight(dir)).toBeUndefined();
		writeFileSync(join(dir, ".git", "okfit-submit.json"), "{not json");
		expect(readInFlight(dir)).toBeUndefined();
		record(dir, [1, 2]);
		expect(readInFlight(dir)).toBeUndefined();
	});
	it("keeps only needs-resolution entries with a topic, never their reason", () => {
		const dir = sandbox();
		record(dir, {
			version: 2,
			entries: [
				entry(),
				entry({ topic: "open-one", state: "open" }),
				entry({ topic: "Bad Topic\n$(x)" }),
				entry({ topic: "x".repeat(5000) }),
				entry({ topic: "fix-b\n" }),
				entry({ topic: "no-paths", conflictPaths: [] }),
				entry({ topic: "bad-paths", conflictPaths: [1] }),
			],
			conflicted: [{ path: "a.md", baseline: 2 }, "b.md", { path: 4, baseline: 1 }],
			retired: [],
		});
		const view = readInFlight(dir);
		expect(view?.entries).toEqual([
			{ topic: "fix-a", conflictPaths: ["a.md"] },
			{ topic: "no-paths", conflictPaths: [] },
		]);
		expect(JSON.stringify(view)).not.toContain("free text");
		expect(view?.baselines.get("a.md")).toBe(2);
		expect(view?.baselines.get("b.md")).toBe(0);
		expect(view?.baselines.size).toBe(2);
		expect(view?.retired).toBe(false);
	});
	it("reports a non-empty retired list", () => {
		const dir = sandbox();
		record(dir, { version: 2, entries: [], conflicted: [], retired: [{ topic: "t", commit: "a".repeat(40) }] });
		expect(readInFlight(dir)?.retired).toBe(true);
	});
	it("follows a .git file to the git directory", () => {
		const dir = sandbox();
		const real = join(dir, "..", `${dir.split("/").pop()}-modules`);
		mkdirSync(real);
		const checkout = realpathSync(mkdtempSync(join(tmpdir(), "okfit-rec-sm-")));
		writeFileSync(join(checkout, ".git"), `gitdir: ${real}\n`);
		writeFileSync(join(real, "okfit-submit.json"), JSON.stringify({ version: 2, entries: [entry()] }));
		expect(readInFlight(checkout)?.entries).toHaveLength(1);
	});
	it("never reads a record that is a link or larger than 1 MiB", () => {
		const dir = sandbox();
		const other = join(dir, "elsewhere.json");
		writeFileSync(other, JSON.stringify({ version: 2, entries: [entry()] }));
		symlinkSync(other, join(dir, ".git", "okfit-submit.json"));
		expect(readInFlight(dir)).toBeUndefined();
		const big = sandbox();
		record(big, { version: 2, entries: [entry()] });
		truncateSync(join(big, ".git", "okfit-submit.json"), 1024 * 1024 + 1);
		expect(readInFlight(big)).toBeUndefined();
	});
});

describe("hasInFlight", () => {
	it("is false when there is no record, and for anything that is not one", () => {
		const dir = sandbox();
		expect(hasInFlight(dir)).toBe(false);
		writeFileSync(join(dir, ".git", "okfit-submit.json"), "{not json");
		expect(hasInFlight(dir)).toBe(false);
		record(dir, [1, 2]);
		expect(hasInFlight(dir)).toBe(false);
		record(dir, { version: 2, entries: "no", retired: "no" });
		expect(hasInFlight(dir)).toBe(false);
		expect(hasInFlight(join(dir, "missing"))).toBe(false);
	});
	it("is false for a record with no entry and no retired item", () => {
		const dir = sandbox();
		record(dir, { version: 2, entries: [], conflicted: [], retired: [] });
		expect(hasInFlight(dir)).toBe(false);
	});
	it("is true for an entry in any state, whatever it holds", () => {
		const dir = sandbox();
		record(dir, { version: 2, entries: [entry({ state: "open", topic: "Not\na topic", reason: "\u001b[31m" })] });
		expect(hasInFlight(dir)).toBe(true);
	});
	it("is true for a retired item", () => {
		const dir = sandbox();
		record(dir, { version: 2, entries: [], retired: [{ topic: "t", commit: "a".repeat(40) }] });
		expect(hasInFlight(dir)).toBe(true);
	});
	it("never reads a record that is a link or larger than 1 MiB", () => {
		const dir = sandbox();
		const other = join(dir, "elsewhere.json");
		writeFileSync(other, JSON.stringify({ version: 2, entries: [entry()] }));
		symlinkSync(other, join(dir, ".git", "okfit-submit.json"));
		expect(hasInFlight(dir)).toBe(false);
		const big = sandbox();
		record(big, { version: 2, entries: [entry()] });
		truncateSync(join(big, ".git", "okfit-submit.json"), 1024 * 1024 + 1);
		expect(hasInFlight(big)).toBe(false);
	});
});

describe("markerState", () => {
	const put = (dir: string, name: string, text: string) => {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), text);
	};
	it("counts marker lines, and calls a missing file gone", () => {
		const dir = sandbox();
		put(dir, "a.md", "x\n<<<<<<< ours\ny\n=======\nz\n>>>>>>> theirs\n");
		put(dir, "b.md", "a <<<<<<< not a marker\n<<<<<<<<\n");
		expect(markerState(dir, "a.md")).toBe(2);
		expect(markerState(dir, "b.md")).toBe(0);
		expect(markerState(dir, "nope.md")).toBe("gone");
	});
	it("counts a marker the way git does: a tab or a CRLF after it, not a line of eight, not the separator or the base", () => {
		const dir = sandbox();
		put(dir, "tab.md", "<<<<<<<\tours\n||||||| base\n=======\n>>>>>>>\ttheirs\n");
		put(dir, "crlf.md", "<<<<<<< ours\r\n=======\r\n>>>>>>> theirs\r\n");
		put(dir, "eight.md", "<<<<<<<< x\n>>>>>>>>\n=======x\n");
		expect(markerState(dir, "tab.md")).toBe(2);
		expect(markerState(dir, "crlf.md")).toBe(2);
		expect(markerState(dir, "eight.md")).toBe(0);
	});
	it("is unreadable for a path that is not plain, a link, a directory or a file over 5 MiB", () => {
		const dir = sandbox();
		put(dir, "a.md", "<<<<<<< x\n");
		symlinkSync(join(dir, "a.md"), join(dir, "link.md"));
		mkdirSync(join(dir, "d.md"));
		put(dir, "big.md", "");
		truncateSync(join(dir, "big.md"), 5 * 1024 * 1024 + 1);
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "okfit-rec-out-")));
		writeFileSync(join(outside, "o.md"), "ok");
		symlinkSync(outside, join(dir, "dirlink"));
		for (const path of [
			"/etc/passwd",
			"../x.md",
			"a/../a.md",
			"",
			"a//b.md",
			"a\0.md",
			"link.md",
			"d.md",
			"big.md",
			"dirlink/o.md",
		]) {
			expect(markerState(dir, path), path).toBe("unreadable");
		}
	});
});
