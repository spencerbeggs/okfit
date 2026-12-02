import { describe, expect, it } from "vitest";
import { readTargets } from "../../src/validate/write-targets.js";

describe("readTargets", () => {
	it("prints each authoring and edit-like target as an absolute path, after cd", () => {
		expect(readTargets({ command: "cd okf && echo hi > a.md; sed -i s/a/b/ b.md; rm c.md", cwd: "/p" })).toBe(
			"write\t/p/okf/a.md\nedit\t/p/okf/b.md\n",
		);
	});

	it("expands only the variables it is given", () => {
		const command = 'echo hi > "$CLAUDE_PROJECT_DIR/okf/a b.md"';
		expect(readTargets({ command, cwd: "/p", vars: { CLAUDE_PROJECT_DIR: "/proj" } })).toBe(
			"write\t/proj/okf/a b.md\n",
		);
		expect(readTargets({ command, cwd: "/p" })).toBe("");
	});

	it("leaves out a path that would break the hook's lines", () => {
		expect(readTargets({ command: "echo hi > 'a\tb.md'; echo hi > c.md", cwd: "/p" })).toBe("write\t/p/c.md\n");
	});

	it.each([[undefined], ["x"], [{}], [{ command: "echo > a.md" }], [{ command: "echo > a.md", cwd: "rel" }]])(
		"prints nothing for input it cannot read (%j)",
		(input) => {
			expect(readTargets(input)).toBe("");
		},
	);
});
