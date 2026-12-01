import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const bundle = fileURLToPath(new URL("../../hooks/pre-tool-use/guard.mjs", import.meta.url));
const pluginDir = fileURLToPath(new URL("../..", import.meta.url));

describe("the guard bundle", () => {
	beforeAll(() => {
		execFileSync("pnpm", ["--filter", "@okfit/ai-plugins", "build:hooks"], {
			cwd: pluginDir,
			env: { ...process.env, NODE_OPTIONS: "" },
			stdio: "pipe",
		});
	}, 120_000);

	it("is one file of at most 512000 bytes", () => {
		expect(statSync(bundle).size).toBeLessThanOrEqual(512000);
	});
	it("answers allow for a request it has nothing to say about", () => {
		const out = execFileSync("node", [bundle], {
			input: JSON.stringify({ tool: "Read", cwd: "/", project_dir: "/" }),
			env: { ...process.env, NODE_OPTIONS: "" },
		});
		expect(JSON.parse(out.toString())).toEqual({ decision: "allow" });
	});

	describe("with a stubbed CLI", () => {
		const work = realpathSync(mkdtempSync(join(tmpdir(), "okfit-guard-build-")));
		const project = join(work, "project");
		const shared = join(work, "shared");
		mkdirSync(project);
		mkdirSync(shared);
		const good = join(work, "good.mjs");
		const bad = join(work, "bad.mjs");
		writeFileSync(
			good,
			`process.stdout.write(${JSON.stringify(
				JSON.stringify({
					project_root: project,
					cli_version: "1",
					config_sources: [],
					checkouts: [{ name: "shared", path: shared, access: "read" }],
					bundles: [],
				}),
			)});`,
		);
		writeFileSync(bad, "process.exit(1);");

		const run = (stub: string, input: string, tmp: string) => {
			mkdirSync(tmp);
			const result = spawnSync("node", [bundle], {
				input,
				encoding: "utf8",
				env: { ...process.env, NODE_OPTIONS: "", OKFIT_CLI_CMD: `node ${stub}`, TMPDIR: tmp },
			});
			return { status: result.status, stdout: result.stdout, stderr: result.stderr };
		};
		const write = JSON.stringify({
			tool: "Write",
			file_path: join(shared, "a.md"),
			cwd: project,
			project_dir: project,
		});

		it("denies a write into a read-only root", () => {
			const result = run(good, write, join(work, "tmp1"));
			expect(result.status).toBe(0);
			const verdict = JSON.parse(result.stdout) as { decision: string; reason: string };
			expect(verdict.decision).toBe("deny");
			expect(verdict.reason).toContain(`okfit: refusing to write ${join(shared, "a.md")}.`);
		});
		it("allows and says so on stderr when the CLI fails", () => {
			const result = run(bad, write, join(work, "tmp2"));
			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout)).toEqual({ decision: "allow" });
			expect(result.stderr).toMatch(/^okfit: .*\n$/);
		});
		it("stays quiet on a second run that reads the cached failure", () => {
			const tmp = join(work, "tmp4");
			const first = run(bad, write, tmp);
			expect(first.stderr).toMatch(/^okfit: /);
			const again = spawnSync("node", [bundle], {
				input: write,
				encoding: "utf8",
				env: { ...process.env, NODE_OPTIONS: "", OKFIT_CLI_CMD: `node ${bad}`, TMPDIR: tmp },
			});
			expect(again.status).toBe(0);
			expect(again.stderr).toBe("");
			expect(JSON.parse(again.stdout)).toEqual({ decision: "allow" });
		});
		it("allows input that is not JSON", () => {
			const result = run(good, "not json", join(work, "tmp3"));
			expect(result.status).toBe(0);
			expect(JSON.parse(result.stdout)).toEqual({ decision: "allow" });
		});
	});
});
