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

	it("never reads a header from inside a hunk or an added line", () => {
		const patch = [
			"*** Begin Patch",
			"*** Add File: a.md",
			"+*** Delete File: b.md",
			" *** Update File: c.md",
			"*** End Patch",
		].join("\n");
		expect(paths(patch)).toEqual(["a.md"]);
	});

	it("reads nothing from text that is not a patch", () => {
		expect(paths("")).toEqual([]);
		expect(paths("*** Add File: a.md")).toEqual([]);
	});
});
