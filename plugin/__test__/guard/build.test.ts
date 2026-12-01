import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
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
});
