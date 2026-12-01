import { mkdtempSync, realpathSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { StopDeps } from "../../src/stop/main.js";
import { decideStop, fileState, readOutcomes, safeSessionFile } from "../../src/stop/main.js";

const request = { stop_hook_active: false, session_id: "s1", project_dir: "/p" };

const memory = (initial: string | undefined = undefined) => {
	const state = { last: initial, writes: 0 };
	const notes: Array<string> = [];
	const deps = (check: StopDeps["check"]): StopDeps => ({
		check,
		read: () => undefined,
		state: {
			read: () => state.last,
			write: (_id, value) => {
				state.last = value;
				state.writes += 1;
			},
		},
		note: (text) => notes.push(text),
	});
	return { state, notes, deps };
};

const one = [{ checkout: "kb", path: "kb", paths: ["a.md"] }];

describe("decideStop", () => {
	it("allows when a stop hook is already active, without asking the CLI", () => {
		const m = memory();
		let asked = 0;
		const verdict = decideStop(
			{ ...request, stop_hook_active: true },
			m.deps(() => {
				asked += 1;
				return one;
			}),
		);
		expect(verdict).toEqual({ decision: "allow" });
		expect(asked).toBe(0);
	});
	it("allows when nothing would be submitted", () => {
		const m = memory();
		expect(
			decideStop(
				request,
				m.deps(() => []),
			),
		).toEqual({ decision: "allow" });
		expect(m.state.writes).toBe(0);
	});
	it("blocks once for a new fingerprint, with the exact reason, and remembers it", () => {
		const m = memory();
		const verdict = decideStop(
			request,
			m.deps(() => one),
		);
		expect(verdict).toEqual({
			decision: "block",
			reason:
				"okfit: kb has valid knowledge edits that are not submitted. Finish the okf-finalize sweep and run `okfit bundles submit --topic <slug> --title <text>`.",
		});
		expect(m.state.writes).toBe(1);
		expect(
			decideStop(
				request,
				m.deps(() => one),
			),
		).toEqual({ decision: "allow" });
		expect(m.state.writes).toBe(1);
	});
	it("blocks again when the edits change", () => {
		const m = memory();
		const dirs = (content: string): StopDeps => ({
			...m.deps(() => one),
			read: () => Buffer.from(content),
		});
		expect(decideStop(request, dirs("v1")).decision).toBe("block");
		expect(decideStop(request, dirs("v1")).decision).toBe("allow");
		expect(decideStop(request, dirs("v2")).decision).toBe("block");
	});
	it("names every checkout, one line each", () => {
		const m = memory();
		const verdict = decideStop(
			request,
			m.deps(() => [
				{ checkout: "kb", paths: ["a.md"] },
				{ checkout: "other", paths: ["b.md"] },
			]),
		);
		if (verdict.decision !== "block") throw new Error("expected a block");
		const lines = verdict.reason.split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^okfit: kb has valid/);
		expect(lines[1]).toMatch(/^okfit: other has valid/);
	});
	it("fails open with a note when the CLI gives no answer", () => {
		const m = memory();
		expect(
			decideStop(
				request,
				m.deps(() => undefined),
			),
		).toEqual({ decision: "allow" });
		expect(m.notes.join("\n")).toContain("okfit:");
	});
	it("fails open and reports when anything throws", () => {
		const m = memory();
		const verdict = decideStop(
			request,
			m.deps(() => {
				throw new Error("boom");
			}),
		);
		expect(verdict).toEqual({ decision: "allow" });
		expect(m.notes.join("\n")).toContain("failed unexpectedly");
	});
	it("allows with a note when the state cannot be written, since the reminder would repeat", () => {
		const m = memory();
		const deps: StopDeps = {
			...m.deps(() => one),
			state: {
				read: () => undefined,
				write: () => {
					throw new Error("read-only");
				},
			},
		};
		expect(decideStop(request, deps)).toEqual({ decision: "allow" });
		expect(m.notes.join("\n")).toContain("could not record");
	});
	it("allows without asking the CLI when the project is known to have no writable checkout", () => {
		const m = memory();
		let asked = 0;
		const verdict = decideStop(request, {
			...m.deps(() => {
				asked += 1;
				return one;
			}),
			mayHaveEdits: () => false,
		});
		expect(verdict).toEqual({ decision: "allow" });
		expect(asked).toBe(0);
		expect(m.notes).toEqual([]);
	});
	it("asks the CLI when the project may have edits", () => {
		const m = memory();
		expect(decideStop(request, { ...m.deps(() => one), mayHaveEdits: () => true }).decision).toBe("block");
	});
	it("allows, with a note, when there is no session id to key the state on", () => {
		const m = memory();
		expect(
			decideStop(
				{ ...request, session_id: "" },
				m.deps(() => one),
			),
		).toEqual({ decision: "allow" });
		expect(m.notes.length).toBeGreaterThan(0);
	});
});

describe("readOutcomes", () => {
	const doc = (outcomes: ReadonlyArray<unknown>) => ({ schema: "okfit.bundles.submit/1", outcomes });
	it("keeps only check-mode would-submit rows (submitted, no pr, no branch)", () => {
		const notes: Array<string> = [];
		const rows = readOutcomes(
			doc([
				{ checkout: "a", outcome: "submitted", paths: ["x.md"] },
				{ checkout: "b", outcome: "submitted", branch: "okf/x", paths: ["y.md"] },
				{ checkout: "c", outcome: "submitted", pr: { number: 1 }, paths: [] },
				{ checkout: "d", outcome: "held", pr: { number: 2 } },
				{ checkout: "e", outcome: "already-open", pr: { number: 3 } },
				{ checkout: "f", outcome: "nothing-to-submit" },
			]),
			(t) => notes.push(t),
		);
		expect(rows).toEqual([{ checkout: "a", paths: ["x.md"] }]);
		expect(notes).toEqual([]);
	});
	it("is silent for an empty list and for refusals that only mean this is not a candidate", () => {
		const notes: Array<string> = [];
		expect(readOutcomes(doc([]), (t) => notes.push(t))).toEqual([]);
		readOutcomes(
			doc([
				{ checkout: "a", outcome: "refused", code: "no-contribute", message: "x" },
				{ checkout: "b", outcome: "refused", code: "read-only", message: "x" },
			]),
			(t) => notes.push(t),
		);
		expect(notes).toEqual([]);
	});
	it("carries the row's checkout path", () => {
		expect(
			readOutcomes(doc([{ checkout: "a", path: "vendor/kb", outcome: "submitted", paths: ["x.md"] }]), () => {}),
		).toEqual([{ checkout: "a", path: "vendor/kb", paths: ["x.md"] }]);
	});
	it("notes a refusal or failure and carries on with the other rows", () => {
		const notes: Array<string> = [];
		const rows = readOutcomes(
			doc([
				{ checkout: "a", outcome: "refused", code: "no-token", message: "no token" },
				{ checkout: "b", outcome: "failed", code: "git", message: "x" },
				{ checkout: "c", outcome: "invalid", message: "bad" },
				{ checkout: "d", outcome: "conflict", paths: ["p.md"] },
				{ checkout: "e", outcome: "submitted", paths: ["z.md"] },
			]),
			(t) => notes.push(t),
		);
		expect(rows).toEqual([{ checkout: "e", paths: ["z.md"] }]);
		expect(notes).toHaveLength(4);
	});
	it("answers undefined for an error envelope or anything else", () => {
		expect(readOutcomes({ error: { _tag: "X" } }, () => {})).toBeUndefined();
		expect(readOutcomes(null, () => {})).toBeUndefined();
		expect(readOutcomes({ schema: "other/1", outcomes: [] }, () => {})).toBeUndefined();
	});
});

describe("safeSessionFile", () => {
	it("flattens anything that could leave the directory and tells distinct ids apart", () => {
		const base = realpathSync(mkdtempSync(join(tmpdir(), "okfit-stop-")));
		const files = new Set<string>();
		for (const id of ["abc-123_x", "a/b", "a_b", "../../etc/passwd", "..", ".", "a\0b", "x".repeat(500), ""]) {
			const file = safeSessionFile(base, id);
			expect(file.startsWith(`${base}/`)).toBe(true);
			expect(file.slice(base.length + 1)).not.toContain("/");
			expect(file.endsWith(".json")).toBe(true);
			expect(file.length).toBeLessThan(base.length + 100);
			files.add(file);
		}
		expect(files.size).toBe(9);
	});
});

describe("fileState", () => {
	it("round-trips the last fingerprint per session, creating its directory owner-only", () => {
		const base = join(realpathSync(mkdtempSync(join(tmpdir(), "okfit-state-"))), "nested", "stop-remind");
		const state = fileState(base);
		expect(state.read("s1")).toBeUndefined();
		state.write("s1", "abc");
		expect(state.read("s1")).toBe("abc");
		expect(state.read("s2")).toBeUndefined();
		state.write("s1", "def");
		expect(state.read("s1")).toBe("def");
		if (process.platform !== "win32") expect(statSync(base).mode & 0o077).toBe(0);
	});
	it("prunes state files untouched for 30 days, and only those", () => {
		const base = join(realpathSync(mkdtempSync(join(tmpdir(), "okfit-prune-"))), "stop-remind");
		const state = fileState(base);
		state.write("old", "x");
		state.write("fresh", "y");
		const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
		utimesSync(safeSessionFile(base, "old"), old, old);
		state.write("trigger", "z");
		expect(state.read("old")).toBeUndefined();
		expect(state.read("fresh")).toBe("y");
		expect(state.read("trigger")).toBe("z");
	});
});
