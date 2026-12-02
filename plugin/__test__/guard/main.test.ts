import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Snapshot } from "../../src/guard/cache.js";
import { WRITE_TOOLS, decide, denyReason } from "../../src/guard/main.js";
import { nodeRealPath } from "../../src/guard/path.js";
import type { ReadOnlyRoot } from "../../src/guard/roots.js";
import { writeTargets } from "../../src/guard/targets.js";

const base = realpathSync(mkdtempSync(join(tmpdir(), "okfit-main-")));
const rootPath = join(base, "shared");
mkdirSync(rootPath);
const where = "the project config (/p/okfit.toml)";

const snapshotWith = (roots: ReadonlyArray<ReadOnlyRoot>): Snapshot => ({
	version: 1,
	envelope: { projectRoot: base, cliVersion: "1", roots, configFiles: [] },
	stamps: [],
});
const checkout: ReadOnlyRoot = { path: rootPath, kind: "checkout", name: "shared", where };
const deps = { snapshot: () => snapshotWith([checkout]), real: nodeRealPath };
const request = (extra: Record<string, unknown>) => ({ cwd: base, project_dir: base, ...extra });

const message = (path: string, kind: string) =>
	[
		`okfit: refusing to write ${path}.`,
		`It is inside ${kind} "shared", which this project mounts read-only (access = "read" in ${where}).`,
		'Make the change in that repository itself, or ask the user to set access = "read-write" for it if this project should write there.',
	].join("\n");

describe("decide", () => {
	it.each(["Write", "Edit", "MultiEdit", "NotebookEdit"])("denies a %s into a read-only root", (tool) => {
		const path = join(rootPath, "a.md");
		expect(decide(request({ tool, file_path: path }), deps)).toEqual({
			decision: "deny",
			reason: message(path, "checkout"),
		});
	});
	it("names a bundle root", () => {
		const bundle: ReadOnlyRoot = { ...checkout, kind: "bundle" };
		const path = join(rootPath, "a.md");
		const verdict = decide(request({ tool: "Write", file_path: path }), {
			...deps,
			snapshot: () => snapshotWith([bundle]),
		});
		expect(verdict).toEqual({ decision: "deny", reason: message(path, "bundle") });
	});
	it("resolves a relative file_path against cwd", () => {
		const verdict = decide(request({ tool: "Write", file_path: "shared/a.md" }), deps);
		expect(verdict).toEqual({ decision: "deny", reason: message(join(base, "shared", "a.md"), "checkout") });
	});
	it("shows the resolved path, not a bare dot, for `cd <root> && rm -rf .`", () => {
		const verdict = decide(request({ tool: "Bash", command: `cd ${rootPath} && rm -rf .` }), deps);
		expect(verdict).toEqual({ decision: "deny", reason: message(rootPath, "checkout") });
	});
	it("denies an apply_patch (Patch) that adds, updates or moves a file into the root", () => {
		const path = join(rootPath, "a.md");
		for (const header of [
			`*** Add File: ${path}`,
			`*** Update File: ${path}`,
			"*** Update File: x.md\n*** Move to: shared/a.md",
		]) {
			const patch = `*** Begin Patch\n${header}\n+x\n*** End Patch`;
			const verdict = decide(request({ tool: "Patch", patch }), deps);
			expect(verdict, header).toEqual({ decision: "deny", reason: message(path, "checkout") });
		}
		expect(
			decide(request({ tool: "Patch", patch: "*** Begin Patch\n*** Add File: mine.md\n*** End Patch" }), deps),
		).toEqual({
			decision: "allow",
		});
		expect(decide(request({ tool: "Patch" }), deps)).toEqual({ decision: "allow" });
		const wrapped = `apply_patch <<'EOF'\n\n*** Begin Patch\n  *** Add File: ${path}\n+x\n*** End Patch\nEOF`;
		expect(decide(request({ tool: "Patch", patch: wrapped }), deps)).toEqual({
			decision: "deny",
			reason: message(path, "checkout"),
		});
	});
	it("denies a command the parser cannot read when it names a path in the root", () => {
		const path = join(rootPath, "a.md");
		for (const command of [
			`(echo hi\n) && echo x > ${path}`,
			`(\n  cd okf\n  ls\n); echo x > ${path}`,
			`( cd /tmp # )\n); echo x > ${path}`,
			"(echo hi\n) && echo x > shared/a.md",
			`(echo hi\n) && cp x '${path}'`,
		]) {
			const verdict = decide(request({ tool: "Bash", command }), deps);
			expect(verdict.decision, command).toBe("deny");
		}
		// an unreadable command that names nothing in the root is still allowed
		expect(decide(request({ tool: "Bash", command: "(echo hi\n) && echo x > mine.md" }), deps)).toEqual({
			decision: "allow",
		});
	});
	it("checks the worst unreadable command within the hook's budget, denying what it cannot check", () => {
		// 500 cd words: far past the pair budget, so it denies at once instead of running past the 10 s timeout
		const many = `(x\n) && ${Array.from({ length: 500 }, (_, i) => `cd d${i}`).join("; ")}; rm a.md`;
		let started = performance.now();
		const verdict = decide(request({ tool: "Bash", command: many }), deps);
		expect(performance.now() - started).toBeLessThan(2000);
		expect(verdict.decision).toBe("deny");
		expect(verdict.decision === "deny" && verdict.reason).toContain("too long or too complex");
		// just under the budget, every pair is still judged, and quickly
		const under = `(x\n) && ${Array.from({ length: 40 }, (_, i) => `cd d${i}`).join("; ")}; rm a.md`;
		started = performance.now();
		expect(decide(request({ tool: "Bash", command: under }), deps)).toEqual({ decision: "allow" });
		expect(performance.now() - started).toBeLessThan(2000);
		// a readable command is never cut short by the budget
		const readable = Array.from({ length: 500 }, (_, i) => `cd d${i}`).join("; ");
		expect(decide(request({ tool: "Bash", command: readable }), deps)).toEqual({ decision: "allow" });
	});
	it("joins a backslash-newline before reading an unreadable command's words, as bash does", () => {
		const command = `(x\n) && cd ${base}/sha\\\nred && rm a.md`;
		expect(decide(request({ tool: "Bash", command }), deps).decision).toBe("deny");
	});
	it("judges a glob by what it could match, so one that can reach the root denies", () => {
		const deny = [
			"rm shared/*.md",
			"rm share?/a.md",
			"cd share? && rm a.md",
			"rm -rf sh*",
			"rm -rf *",
			"rm {shared,x}/a.md",
			"echo x > shared/[ab].md",
			`rm ${base}/s[a-z]ared/a.md`,
			"rm shared/{a,b}.md",
			"(x\n) && cd shar? && rm a.md",
		];
		for (const command of deny) expect(decide(request({ tool: "Bash", command }), deps).decision, command).toBe("deny");
		// a glob that cannot match the root, or anything on the way to it, is allowed
		// `shar?` matches "share", never "shared"
		for (const command of ["rm *.md", "rm s*.txt", "rm other/*", "rm shared.*", "rm [!s]*", "rm shar?/a.md"]) {
			expect(decide(request({ tool: "Bash", command }), deps), command).toEqual({ decision: "allow" });
		}
	});
	it("denies a target too long to resolve, within the timeout", () => {
		const command = `rm ${"a/".repeat(20000)}z shared/a.md`;
		const started = performance.now();
		const verdict = decide(request({ tool: "Bash", command }), deps);
		expect(performance.now() - started).toBeLessThan(2000);
		expect(verdict.decision).toBe("deny");
		expect(decide(request({ tool: "Write", file_path: `${"b/".repeat(3000)}x.md` }), deps).decision).toBe("deny");
	});
	it("denies a command too long to read, even one that names nothing read-only", () => {
		const body = "x".repeat(270_000);
		for (const target of [join(rootPath, "a.md"), "mine.md"]) {
			const command = `cat > ${target} <<'EOF'\n${body}\nEOF`;
			const verdict = decide(request({ tool: "Bash", command }), deps);
			expect(verdict.decision, target).toBe("deny");
		}
	});
	it("denies a Bash redirect into the root, naming the target as written", () => {
		const path = join(rootPath, "a.md");
		const verdict = decide(request({ tool: "Bash", command: `echo hi > ${path}` }), deps);
		expect(verdict).toEqual({ decision: "deny", reason: message(path, "checkout") });
	});
	it("names the second target when only it is under the root", () => {
		const path = join(rootPath, "b.md");
		const verdict = decide(request({ tool: "Bash", command: `touch ${join(base, "ok.md")} ${path}` }), deps);
		expect(verdict).toEqual({ decision: "deny", reason: message(path, "checkout") });
	});
	it("allows a read and a write outside the root", () => {
		expect(decide(request({ tool: "Bash", command: `cat ${join(rootPath, "a.md")}` }), deps)).toEqual({
			decision: "allow",
		});
		expect(decide(request({ tool: "Write", file_path: join(base, "elsewhere.md") }), deps)).toEqual({
			decision: "allow",
		});
	});
	it("allows, without parsing the command, when the snapshot has no roots", () => {
		const targets = vi.fn(writeTargets);
		const verdict = decide(request({ tool: "Bash", command: `echo hi > ${join(rootPath, "a.md")}` }), {
			...deps,
			snapshot: () => snapshotWith([]),
			targets,
		});
		expect(verdict).toEqual({ decision: "allow" });
		expect(targets).not.toHaveBeenCalled();
	});
	it("allows when there is no snapshot", () => {
		expect(
			decide(request({ tool: "Write", file_path: join(rootPath, "a.md") }), { ...deps, snapshot: () => undefined }),
		).toEqual({
			decision: "allow",
		});
	});
	it.each(["snapshot", "real"])("allows and reports once to onError when %s throws", (which) => {
		const input = request({ tool: "Write", file_path: join(rootPath, "a.md") });
		const boom = () => {
			throw new Error("boom");
		};
		const onError = vi.fn();
		expect(decide(input, { ...deps, [which]: boom, onError })).toEqual({ decision: "allow" });
		expect(onError).toHaveBeenCalledTimes(1);
	});
	it.each(["Read", "Glob", "Grep", "SomethingElse"])(
		"allows %s with a file_path without loading the snapshot",
		(tool) => {
			const snapshot = vi.fn(() => snapshotWith([checkout]));
			expect(decide(request({ tool, file_path: join(rootPath, "a.md") }), { ...deps, snapshot })).toEqual({
				decision: "allow",
			});
			expect(snapshot).not.toHaveBeenCalled();
		},
	);
	it("denies a NotebookEdit carrying notebook_path", () => {
		const path = join(rootPath, "n.ipynb");
		expect(decide(request({ tool: "NotebookEdit", notebook_path: path }), deps)).toEqual({
			decision: "deny",
			reason: message(path, "checkout"),
		});
	});
	it("lists the write tools", () => {
		expect([...WRITE_TOOLS]).toEqual(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
	});
	it.each([null, "x", {}, { tool: "Write", file_path: "/x/a.md", project_dir: base }, request({ tool: "Bash" })])(
		"allows a malformed request %#",
		(input) => {
			expect(decide(input, deps)).toEqual({ decision: "allow" });
		},
	);
});

describe("denyReason", () => {
	it("is the three exact lines with no trailing newline", () => {
		expect(denyReason("/x/a.md", checkout)).toBe(message("/x/a.md", "checkout"));
	});
});
