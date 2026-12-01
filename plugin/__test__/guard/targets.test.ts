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
		expect(writeTargets("cd d && echo $(rm a.md)", "/p")).toEqual([{ path: "a.md", cwd: "/p/d" }]);
		expect(writeTargets("echo $(cd d && rm a.md); rm b.md", "/p")).toEqual([
			{ path: "b.md", cwd: "/p" },
			{ path: "a.md", cwd: "/p/d" },
		]);
	});

	it("never reports a confident wrong directory", () => {
		const wrong = (command: string, path: string, cwd: string) =>
			writeTargets(command, "/p").some((t) => t.path === path && t.cwd === cwd);
		// a `)` from a case pattern is not a group close
		expect(wrong("(cd d; case x in a) true;; esac; rm a.md); rm b.md", "a.md", "/p")).toBe(false);
		// a case in a nested substitution skews the outer script's groupDepth too
		for (const command of [
			"(cd d; f=$(case x in a) echo;; esac); rm a.md); rm b.md",
			"(cd d; f=`case x in a) echo;; esac`; rm a.md); rm b.md",
			"(cd d; rm a.md); echo $(case x in a) echo;; esac)",
			"(cd d; time case x in a) echo;; esac; rm a.md); rm b.md",
			"(cd d; ! case x in a) echo;; esac; rm a.md); rm b.md",
		]) {
			expect(
				writeTargets(command, "/p").some((t) => t.path === "a.md" && t.cwd === "/p"),
				command,
			).toBe(false);
		}
		// conditional or deferred cd
		for (const command of [
			"if true; then cd d; fi; rm a.md",
			"for f in a; do cd d; done; rm a.md",
			"f() { cd d; }; rm a.md",
			"case x in a) cd d;; esac; rm a.md",
			"case x in a) true;; b) cd d;; esac; rm a.md",
			"while true; do cd d; done; rm a.md",
			"{ cd d; }; rm a.md",
		]) {
			expect(writeTargets(command, "/p"), command).toEqual([]);
		}
		// two groups at one depth
		expect(writeTargets("(cd a); (cd b; rm x)", "/p")).toEqual([]);
		expect(writeTargets("(cd a); (rm x)", "/p")).toEqual([]);
		expect(writeTargets("(cd a); ((rm x))", "/p")).toEqual([]);
		// absolute targets are unaffected
		expect(paths("if true; then cd d; fi; rm /abs/a.md")).toEqual(["/abs/a.md"]);
	});

	it("keeps what is certain", () => {
		expect(writeTargets("cat <<E\n( )\nE\nrm a.md", "/p")).toEqual([{ path: "a.md", cwd: "/p" }]);
		expect(writeTargets("cd d && case x in a) rm a.md;; esac", "/p")).toEqual([{ path: "a.md", cwd: "/p/d" }]);
		expect(writeTargets("cd d && if true; then rm a.md; fi", "/p")).toEqual([{ path: "a.md", cwd: "/p/d" }]);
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

describe("cd tracking and test brackets", () => {
	it("does not trust a cd that follows ||", () => {
		expect(writeTargets("a || cd d && rm x", "/p")).toEqual([]);
		expect(writeTargets("a && cd d && rm x", "/p")).toEqual([{ path: "x", cwd: "/p/d" }]);
		expect(paths("a || cd d; rm /abs/x")).toEqual(["/abs/x"]);
	});

	it("does not let a cd behind coproc change the directory", () => {
		expect(writeTargets("coproc cd d; rm x", "/p")).toEqual([{ path: "x", cwd: "/p" }]);
	});

	it("reads no redirection from inside [[ ... ]]", () => {
		expect(paths("[[ $x > y ]]")).toEqual([]);
		expect(paths("[[ -f a && a > /ro/b ]]")).toEqual([]);
		expect(paths("[[ -f a ]] && echo hi > b.md")).toEqual(["b.md"]);
		expect(paths("echo hi > b.md")).toEqual(["b.md"]);
	});
});
