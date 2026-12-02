import { describe, expect, it } from "vitest";
import { patchTargets } from "../../src/guard/patch.js";

const paths = (patch: string) => patchTargets(patch, "/p").map((t) => t.path);

describe("patchTargets", () => {
	it("reads every file an apply_patch body adds, updates, deletes or moves to", () => {
		const patch = [
			"*** Begin Patch",
			"*** Add File: new.md",
			"+hello",
			"*** Update File: /abs/old.md",
			"*** Move to: moved/old.md",
			"@@",
			"-a",
			"+b",
			"*** Delete File: gone.md",
			"*** End Patch",
		].join("\n");
		expect(patchTargets(patch, "/p")).toEqual([
			{ path: "new.md", cwd: "/p" },
			{ path: "/abs/old.md", cwd: "/p" },
			{ path: "moved/old.md", cwd: "/p" },
			{ path: "gone.md", cwd: "/p" },
		]);
	});

	it("reads CRLF line ends and leaves a path's inner spaces alone", () => {
		expect(paths("*** Begin Patch\r\n*** Add File: my file.md \r\n+x\r\n*** End Patch\r\n")).toEqual(["my file.md"]);
	});

	it("never reads a header from an added or removed line", () => {
		const patch = [
			"*** Begin Patch",
			"*** Add File: a.md",
			"+*** Delete File: b.md",
			"-*** Update File: c.md",
			"*** End Patch",
		].join("\n");
		expect(paths(patch)).toEqual(["a.md"]);
	});

	it("reads as loosely as the reference parser: padding, indentation and a heredoc wrapper", () => {
		const body = "*** Begin Patch\n*** Add File: a.md\n+x\n*** End Patch";
		expect(paths(`\n\n${body}\n`)).toEqual(["a.md"]);
		expect(paths("*** Begin Patch\n  *** Add File: a.md  \n+x\n*** End Patch")).toEqual(["a.md"]);
		expect(paths(`<<'EOF'\n${body}\nEOF`)).toEqual(["a.md"]);
		expect(paths(`apply_patch <<'EOF'\n${body}\nEOF\n`)).toEqual(["a.md"]);
		// with no Begin Patch at all, a header still counts: reading too much costs only a false deny
		expect(paths("*** Update File: b.md\n@@\n-a\n+b")).toEqual(["b.md"]);
		// a context line is read too (a false deny, accepted)
		expect(paths(`${body}\n *** Update File: c.md`)).toEqual(["a.md", "c.md"]);
	});

	it("reads a header whatever its case and its spacing after *** and around the colon", () => {
		expect(paths("*** add file: a.md")).toEqual(["a.md"]);
		expect(paths("***  Update File: b.md")).toEqual(["b.md"]);
		expect(paths("*** Delete File:\tc.md")).toEqual(["c.md"]);
		expect(paths("***\tMOVE TO :  d.md")).toEqual(["d.md"]);
		expect(paths("*** Add  File: e.md")).toEqual(["e.md"]);
	});

	it("reads nothing from text with no header", () => {
		expect(paths("")).toEqual([]);
		expect(paths("just some text\nAdd File: a.md")).toEqual([]);
	});
});
