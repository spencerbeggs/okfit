import { describe, expect, it } from "vitest";
import { MAX_COMMAND_LENGTH, classifiedWriteTargets, writeTargets } from "../../src/guard/targets.js";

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
	['echo hi > a.md; echo "unterminated', ["echo", "hi", "a.md", "unterminated"]],
];

describe("writeTargets", () => {
	it.each(table)("%j", (command, expected) => {
		expect(paths(command)).toEqual(expected);
	});

	it("resolves against cd", () => {
		expect(writeTargets("cd d && echo hi > a.md", "/p")).toEqual([{ path: "a.md", cwd: "/p/d" }]);
		// a cd joined by `;` may have failed: what follows is judged against the old directory as well
		expect(writeTargets("cd d; cd ..; rm a.md", "/p")).toEqual([
			{ path: "a.md", cwd: "/p" },
			{ path: "a.md", cwd: "/p/d" },
			{ path: "a.md", cwd: "/" },
		]);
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

	it("reads random input without throwing, and reports only paths the input holds", () => {
		const alphabet = [..."`>|&;$()'\"\\< \na./"];
		let seed = 12345;
		const next = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed;
		};
		const unquoted = (text: string) => text.replace(/[\\'"]/g, "");
		let reported = 0;
		for (let n = 0; n < 2000; n++) {
			let s = "";
			for (let i = 0; i < 1 + (next() % 40); i++) s += alphabet[next() % alphabet.length];
			const targets = classifiedWriteTargets(s, "/p");
			reported += targets.length;
			for (const target of targets) {
				// Nothing is invented: every reported path is spelled somewhere in the command (quoting and escapes
				// aside), and every target says what kind of write it is and where it resolves.
				expect(target.path, s).not.toBe("");
				expect(unquoted(s).includes(unquoted(target.path)), s).toBe(true);
				expect(["write", "edit", "other"]).toContain(target.kind);
				expect(target.cwd.startsWith("/p"), s).toBe(true);
			}
		}
		// The input does reach the reader: some commands are read as writes.
		expect(reported).toBeGreaterThan(0);
		// A plain write appended to random noise after a newline is still found when the noise parses.
		expect(paths("echo a\necho hi > z.md")).toEqual(["z.md"]);
	});

	it("follows nested command strings eight levels deep and no further", () => {
		const nest = (levels: number): string => {
			let command = "rm deep.md";
			for (let i = 0; i < levels; i++) command = `eval ${JSON.stringify(command).replaceAll("$", "\\$")}`;
			return command;
		};
		const nestC = (levels: number): string => {
			let command = "rm deep.md";
			for (let i = 0; i < levels; i++) command = `bash -c ${JSON.stringify(command).replaceAll("$", "\\$")}`;
			return command;
		};
		expect(paths(nest(8))).toEqual(["deep.md"]);
		expect(paths(nest(9))).toEqual([]);
		expect(paths(nestC(8))).toEqual(["deep.md"]);
		expect(paths(nestC(9))).toEqual([]);
	});
});

describe("cd tracking and test brackets", () => {
	it("judges what follows a cd after || against both directories", () => {
		expect(writeTargets("a || cd d && rm x", "/p")).toEqual([
			{ path: "x", cwd: "/p" },
			{ path: "x", cwd: "/p/d" },
		]);
		expect(writeTargets("a && cd d && rm x", "/p")).toEqual([{ path: "x", cwd: "/p/d" }]);
		expect(paths("a || cd d; rm /abs/x")).toEqual(["/abs/x"]);
	});

	it("does not let a cd behind coproc change the directory", () => {
		expect(writeTargets("coproc cd d; rm x", "/p")).toEqual([{ path: "x", cwd: "/p" }]);
		// `coproc` counts only before the command word: here it is `cd`'s operand, so the cd runs.
		expect(writeTargets("cd coproc; rm x", "/p")).toEqual([
			{ path: "x", cwd: "/p" },
			{ path: "x", cwd: "/p/coproc" },
		]);
		expect(writeTargets("cd d coproc; rm /abs/x", "/p")).toEqual([{ path: "/abs/x", cwd: "/p" }]);
	});

	it("keeps a group's targets when a comment inside it holds a )", () => {
		// b.md follows the && chain, so it may run where the group started if the cd failed
		expect(writeTargets("(cd d && rm a.md # )\nrm b.md)", "/p")).toEqual([
			{ path: "a.md", cwd: "/p/d" },
			{ path: "b.md", cwd: "/p" },
			{ path: "b.md", cwd: "/p/d" },
		]);
		// a real ) between the groups still makes the second group's directory unknown
		expect(writeTargets("(cd a) # x\n(rm x)", "/p")).toEqual([]);
	});

	it("reads no redirection from inside [[ ... ]]", () => {
		expect(paths("[[ $x > y ]]")).toEqual([]);
		expect(paths("[[ -f a && a > /ro/b ]]")).toEqual([]);
		// a quoted ]] is an operand, not the close
		expect(paths('[[ a == "]]" && a > /ro/b ]]')).toEqual([]);
		expect(paths("[[ a == ']]' && a > /ro/b ]]")).toEqual([]);
		expect(paths('[[ a == "]]" ]] && echo hi > c.md')).toEqual(["c.md"]);
		// a quoted [[ is a command name, not the keyword, so it opens no test
		expect(paths('"[[" x; echo hi > c.md')).toEqual(["c.md"]);
		expect(paths("'[[' x; echo hi > c.md")).toEqual(["c.md"]);
		expect(paths("\\[\\[ x; echo hi > c.md")).toEqual(["c.md"]);
		// a redirection after the closing ]] is the test command's own
		expect(paths("[[ -n x ]] > c.md")).toEqual(["c.md"]);
		expect(paths("[[ a > b ]] > c.md")).toEqual(["c.md"]);
		expect(paths("[[ -f a ]] && echo hi > b.md")).toEqual(["b.md"]);
		expect(paths("echo hi > b.md")).toEqual(["b.md"]);
	});
});

describe("classifiedWriteTargets", () => {
	const kinds = (command: string) => classifiedWriteTargets(command, "/p").map((t) => [t.kind, t.path] as const);

	it("says which writes author a file and which edit one", () => {
		expect(kinds("echo hi > a.md")).toEqual([["write", "a.md"]]);
		expect(kinds("echo hi >| a.md")).toEqual([["write", "a.md"]]);
		expect(kinds("echo hi &> a.md")).toEqual([["write", "a.md"]]);
		expect(kinds("echo hi >> a.md")).toEqual([["edit", "a.md"]]);
		expect(kinds("echo hi &>> a.md")).toEqual([["edit", "a.md"]]);
		expect(kinds("tee a.md")).toEqual([["write", "a.md"]]);
		expect(kinds("tee -a a.md")).toEqual([["edit", "a.md"]]);
		expect(kinds("tee --append a.md")).toEqual([["edit", "a.md"]]);
		expect(kinds("cp x a.md")).toEqual([["write", "a.md"]]);
		expect(kinds("install -m 644 x a.md")).toEqual([["write", "a.md"]]);
		expect(kinds("dd if=x of=a.md")).toEqual([["write", "a.md"]]);
		expect(kinds("mv x a.md")).toEqual([
			["edit", "x"],
			["edit", "a.md"],
		]);
		expect(kinds("sed -i s/a/b/ a.md")).toEqual([["edit", "a.md"]]);
		expect(kinds("perl -pi -e s/a/b/ a.md")).toEqual([["edit", "a.md"]]);
		expect(kinds("truncate -s 0 a.md")).toEqual([["edit", "a.md"]]);
		expect(kinds("rm a.md")).toEqual([["other", "a.md"]]);
		expect(kinds("touch a.md")).toEqual([["other", "a.md"]]);
		expect(kinds("ln -s x a.md")).toEqual([["other", "a.md"]]);
		expect(kinds("mkdir d")).toEqual([["other", "d"]]);
	});

	it("expands only the variables it is given", () => {
		const vars = { CLAUDE_PROJECT_DIR: "/proj dir" };
		const read = (command: string) => classifiedWriteTargets(command, "/p", { vars }).map((t) => t.path);
		expect(read('echo hi > "$CLAUDE_PROJECT_DIR/okf/a.md"')).toEqual(["/proj dir/okf/a.md"]);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template
		expect(read("tee ${CLAUDE_PROJECT_DIR}/okf/a.md")).toEqual(["/proj dir/okf/a.md"]);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template
		expect(read('tee "${CLAUDE_PROJECT_DIR}"/okf/a.md')).toEqual(["/proj dir/okf/a.md"]);
		expect(read('echo hi > "$OTHER/a.md"')).toEqual([]);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a template
		expect(read('echo hi > "${CLAUDE_PROJECT_DIR:-/x}/a.md"')).toEqual([]);
		expect(read("echo hi > $CLAUDE_PROJECT_DIRX/a.md")).toEqual([]);
		// an escaped \$ is text, not an expansion: decline rather than substitute the wrong one
		expect(read('echo > "\\$CLAUDE_PROJECT_DIR/$CLAUDE_PROJECT_DIR/a.md"')).toEqual([]);
		// writeTargets, the guard's reader, is given none
		expect(paths('echo hi > "$CLAUDE_PROJECT_DIR/okf/a.md"')).toEqual([]);
	});
});

describe("an unreadable command", () => {
	it("falls back to every literal word, so a named path is still judged", () => {
		for (const command of [
			"(echo hi\n) && echo x > /ro/a.md",
			"(\n  cd okf\n  ls\n); echo x > /ro/a.md",
			"( cd /tmp # )\n); echo x > /ro/a.md",
		]) {
			expect(paths(command), command).toContain("/ro/a.md");
		}
		// quotes and an option's = are stripped, and a glob or expansion is cut where it starts
		expect(paths("(x\n) && cp a '/ro/my file.md'")).toContain("/ro/my file.md");
		expect(paths("(x\n) && dd of=/ro/a.md")).toContain("/ro/a.md");
		expect(paths("(x\n) && rm /ro/*.md")).toContain("/ro/");
	});

	it("resolves relative words against the directories its cd words name too", () => {
		const targets = writeTargets("(\n  cd okf\n); echo x > ro/a.md", "/p");
		expect(targets).toContainEqual({ path: "ro/a.md", cwd: "/p" });
		expect(targets).toContainEqual({ path: "ro/a.md", cwd: "/p/okf" });
	});

	it("gives the validate hook nothing, since it cannot tell a write's kind", () => {
		expect(classifiedWriteTargets("(echo hi\n) && echo x > a.md", "/p")).toEqual([]);
	});
});
