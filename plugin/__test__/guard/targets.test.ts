import { describe, expect, it } from "vitest";
import { MAX_COMMAND_LENGTH, writeTargets } from "../../src/guard/targets.js";

const paths = (command: string): ReadonlyArray<string> => writeTargets(command, "/p").map((t) => t.path);

const table: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
	["echo hi > a.md", ["a.md"]],
	["echo hi >> a.md", ["a.md"]],
	["echo hi >| a.md", ["a.md"]],
	["cmd &> a.md", ["a.md"]],
	["cmd 2> a.md", ["a.md"]],
	['echo hi > "my file.md"', ["my file.md"]],
	["cat a.md", []],
	["cat <<EOF\n> a.md\nrm b.md\nEOF", []],
	['echo "rm a.md"', []],
	['echo hi > "$DIR/a.md"', []],
	["echo hi > /dev/null", ["/dev/null"]],
	["cmd 2>&1", []],
	["ls && echo hi > a.md", ["a.md"]],
	["echo $(echo hi > a.md)", ["a.md"]],
	["sudo tee a.md b.md", ["a.md", "b.md"]],
	["tee -a a.md", ["a.md"]],
	["cp x.md a.md", ["a.md"]],
	["cp x.md y.md dir/", ["dir/"]],
	["cp -t dir x.md", ["dir"]],
	["mv a.md b.md", ["a.md", "b.md"]],
	["install -m 644 x a.md", ["a.md"]],
	["ln -s x a.md", ["a.md"]],
	["touch a.md b.md", ["a.md", "b.md"]],
	["mkdir -p d/e", ["d/e"]],
	["truncate -s 0 a.md", ["a.md"]],
	["dd if=x of=a.md", ["a.md"]],
	["sed -i 's/a/b/' a.md b.md", ["a.md", "b.md"]],
	["sed -i '' 's/a/b/' a.md", ["a.md"]],
	["sed 's/a/b/' a.md", []],
	["perl -pi -e 's/a/b/' a.md", ["a.md"]],
	["rm -rf d", ["d"]],
	["rmdir d", ["d"]],
	["unlink a.md", ["a.md"]],
	["/bin/rm a.md", ["a.md"]],
	["bash -c 'echo hi > a.md'", ["a.md"]],
	['sh -c "rm a.md"', ["a.md"]],
	["eval 'rm a.md'", ["a.md"]],
	['bash -c "$CMD"', []],
	["git -C d checkout .", []],
	["git rm a.md", []],
	["okfit bundles update", []],
	["$TOOL a.md", []],
	['echo hi > a.md; echo "unterminated', []],
];

describe("writeTargets", () => {
	it.each(table)("%j", (command, expected) => {
		expect(paths(command)).toEqual(expected);
	});

	it("resolves against cd", () => {
		expect(writeTargets("cd d && echo hi > a.md", "/p")).toEqual([{ path: "a.md", cwd: "/p/d" }]);
		expect(writeTargets("cd d; cd ..; rm a.md", "/p")).toEqual([{ path: "a.md", cwd: "/p" }]);
		expect(writeTargets("(cd d && rm a.md); rm b.md", "/p")).toEqual([
			{ path: "a.md", cwd: "/p/d" },
			{ path: "b.md", cwd: "/p" },
		]);
		expect(writeTargets("(cd d); (cd e; rm a.md)", "/p")).toEqual([{ path: "a.md", cwd: "/p/e" }]);
		expect(writeTargets("cd d && echo $(rm a.md)", "/p")).toEqual([{ path: "a.md", cwd: "/p/d" }]);
		expect(writeTargets("echo $(cd d && rm a.md); rm b.md", "/p")).toEqual([
			{ path: "b.md", cwd: "/p" },
			{ path: "a.md", cwd: "/p/d" },
		]);
	});

	it("drops relative paths when the directory is unknown", () => {
		expect(paths('cd "$X" && rm a.md')).toEqual([]);
		expect(paths('cd "$X" && rm /abs/a.md')).toEqual(["/abs/a.md"]);
		expect(paths("cd d | rm a.md")).toEqual(["a.md"]);
	});

	it("does not parse an over-long command", () => {
		expect(writeTargets(`rm a.md ${"x".repeat(MAX_COMMAND_LENGTH)}`, "/p")).toEqual([]);
	});

	it("never throws on random input", () => {
		const alphabet = [..."`>|&;$()'\"\\< \na./"];
		let seed = 12345;
		const next = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed;
		};
		for (let n = 0; n < 200; n++) {
			let s = "";
			for (let i = 0; i < 1 + (next() % 40); i++) s += alphabet[next() % alphabet.length];
			expect(() => writeTargets(s, "/p")).not.toThrow();
		}
	});
});
