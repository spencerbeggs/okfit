import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultCacheDir, loadSnapshot, runContext } from "../../src/guard/cache.js";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const isWin = process.platform === "win32";

let tmp: string;
let project: string;
let cacheDir: string;

const contextFor = (root: string) => ({
	project_root: root,
	cli_version: "1.0.0",
	config_sources: [{ path: join(root, "okfit.toml"), tier: "project" }],
	checkouts: [{ name: "up", path: "vendor/up", access: "read", state: "present", declared_in: "project" }],
	bundles: [],
});

const counting = (root: string) => {
	const state = { calls: 0 };
	return {
		state,
		context: (): unknown => {
			state.calls++;
			return contextFor(root);
		},
	};
};

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "okfit-cache-test-"));
	project = join(tmp, "project");
	mkdirSync(project);
	writeFileSync(join(project, "okfit.toml"), "x = 1\n");
	cacheDir = join(tmp, "cache");
});
afterEach(() => {
	try {
		chmodSync(cacheDir, 0o700);
	} catch {}
	rmSync(tmp, { recursive: true, force: true });
});

const cacheFile = (dir: string) =>
	join(cacheDir, `${createHash("sha256").update(dir).digest("hex").slice(0, 32)}.json`);

describe("loadSnapshot", () => {
	it("calls context once on a cold cache and zero more times after", () => {
		const { state, context } = counting(project);
		const first = loadSnapshot(project, { cacheDir, context });
		expect(first?.envelope.roots[0]?.name).toBe("up");
		loadSnapshot(project, { cacheDir, context });
		expect(state.calls).toBe(1);
		expect(existsSync(cacheFile(project))).toBe(true);
	});

	it("refreshes when a config file's mtime changes", () => {
		const { state, context } = counting(project);
		loadSnapshot(project, { cacheDir, context });
		const future = new Date(Date.now() + 60_000);
		utimesSync(join(project, "okfit.toml"), future, future);
		loadSnapshot(project, { cacheDir, context });
		expect(state.calls).toBe(2);
	});

	it("refreshes when a sibling file appears in the config's directory", () => {
		const { state, context } = counting(project);
		loadSnapshot(project, { cacheDir, context });
		writeFileSync(join(project, "okfit.local.toml"), "y = 1\n");
		const future = new Date(Date.now() + 60_000);
		utimesSync(project, future, future);
		loadSnapshot(project, { cacheDir, context });
		expect(state.calls).toBe(2);
	});

	it("refreshes when a recorded config file is deleted", () => {
		const { state, context } = counting(project);
		loadSnapshot(project, { cacheDir, context });
		rmSync(join(project, "okfit.toml"));
		loadSnapshot(project, { cacheDir, context });
		expect(state.calls).toBe(2);
	});

	it.each(["not json", "{}", '{ "version": 2 }', '{ "version": 1, "envelope": 5, "stamps": [] }'])(
		"ignores and rewrites a bad cache file (%s)",
		(content) => {
			const { state, context } = counting(project);
			mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
			writeFileSync(cacheFile(project), content);
			const snapshot = loadSnapshot(project, { cacheDir, context });
			expect(snapshot).toBeDefined();
			expect(state.calls).toBe(1);
			expect(JSON.parse(readFileSync(cacheFile(project), "utf8")).version).toBe(1);
		},
	);

	it("returns undefined and writes nothing when context gives nothing", () => {
		expect(loadSnapshot(project, { cacheDir, context: () => undefined })).toBeUndefined();
		expect(loadSnapshot(project, { cacheDir, context: () => ({ nope: true }) })).toBeUndefined();
		expect(existsSync(cacheFile(project))).toBe(false);
	});

	it.skipIf(isWin)("creates the directory 0700 and the file 0600", () => {
		loadSnapshot(project, { cacheDir, context: counting(project).context });
		expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
		expect(statSync(cacheFile(project)).mode & 0o777).toBe(0o600);
	});

	it("keeps one file per project directory", () => {
		const other = join(tmp, "other");
		mkdirSync(other);
		writeFileSync(join(other, "okfit.toml"), "x = 1\n");
		loadSnapshot(project, { cacheDir, context: counting(project).context });
		loadSnapshot(other, { cacheDir, context: counting(other).context });
		expect(readdirSync(cacheDir).filter((f) => f.endsWith(".json"))).toHaveLength(2);
	});

	it.skipIf(isWin)("still returns the snapshot when the cache directory is unwritable", () => {
		mkdirSync(cacheDir, { mode: 0o500 });
		chmodSync(cacheDir, 0o500);
		const snapshot = loadSnapshot(project, { cacheDir, context: counting(project).context });
		expect(snapshot?.envelope.roots).toHaveLength(1);
	});

	it("agrees across twenty concurrent processes on a cold cache", async () => {
		const worker = join(here, "fixtures", "load-snapshot-worker.mjs");
		const json = JSON.stringify(contextFor(project));
		const results = await Promise.all(
			Array.from({ length: 20 }, () =>
				run(process.execPath, ["--import", "tsx", worker, project, cacheDir, json], {
					env: { ...process.env, NODE_OPTIONS: "" },
				}),
			),
		);
		const expected = join(project, "vendor/up");
		for (const { stdout } of results) expect(JSON.parse(stdout)).toEqual([expected]);
		expect(() => JSON.parse(readFileSync(cacheFile(project), "utf8"))).not.toThrow();
	});
});

describe("defaultCacheDir", () => {
	it("lives under the temp directory", () => {
		expect(defaultCacheDir().startsWith(join(tmpdir(), "okfit-guard-"))).toBe(true);
	});
});

describe.skipIf(isWin)("runContext", () => {
	const stub = (name: string, body: string) => {
		const path = join(tmp, name);
		writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		return path;
	};

	it("returns the parsed JSON a stub prints", () => {
		const path = stub("ok.sh", `echo '{"project_root":"/p"}'`);
		expect(runContext(project, { OKFIT_CLI_CMD: path })).toEqual({ project_root: "/p" });
	});

	it("word-splits OKFIT_CLI_CMD", () => {
		const path = stub("args.sh", `printf '{"argc":%s}' "$#"`);
		expect(runContext(project, { OKFIT_CLI_CMD: `${path} a b` })).toEqual({ argc: 5 });
	});

	it("runs in the project directory", () => {
		const path = stub("pwd.sh", `printf '{"cwd":"%s"}' "$(pwd -P)"`);
		const out = runContext(project, { OKFIT_CLI_CMD: path }) as { cwd: string };
		expect(out.cwd).toBe(statSyncReal(project));
	});

	it("gives undefined on exit 1, bad JSON or a missing command", () => {
		expect(runContext(project, { OKFIT_CLI_CMD: stub("fail.sh", "exit 1") })).toBeUndefined();
		expect(runContext(project, { OKFIT_CLI_CMD: stub("bad.sh", "echo not json") })).toBeUndefined();
		expect(runContext(project, { OKFIT_CLI_CMD: join(tmp, "missing") })).toBeUndefined();
	});

	it("falls through an empty OKFIT_CLI_CMD to the project's node_modules/.bin/okfit", () => {
		const bin = join(project, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "okfit"), `#!/bin/sh\necho '{"from":"bin"}'\n`, { mode: 0o755 });
		expect(runContext(project, { OKFIT_CLI_CMD: "" })).toEqual({ from: "bin" });
	});
});

import { realpathSync } from "node:fs";

function statSyncReal(p: string): string {
	return realpathSync(p);
}
