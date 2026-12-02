import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BUNDLE_INPUTS, isStale } from "./build-bundle.js";

let dir: string;
const at = (path: string, seconds: number) => utimesSync(path, seconds, seconds);
const file = (path: string, seconds: number) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, "x");
	at(path, seconds);
	return path;
};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "okfit-bundle-stale-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("isStale", () => {
	it("is stale when any bundle is missing", () => {
		const input = file(join(dir, "src", "a.ts"), 100);
		const bundle = file(join(dir, "out", "a.mjs"), 200);
		expect(isStale([bundle], [input])).toBe(false);
		expect(isStale([bundle, join(dir, "out", "b.mjs")], [input])).toBe(true);
	});

	it("is stale when any input under a directory, however deep, is newer than the oldest bundle", () => {
		const nested = file(join(dir, "src", "validate", "deep", "x.ts"), 100);
		const older = file(join(dir, "out", "a.mjs"), 150);
		const newer = file(join(dir, "out", "b.mjs"), 300);
		expect(isStale([older, newer], [join(dir, "src")])).toBe(false);
		at(nested, 200);
		expect(isStale([older, newer], [join(dir, "src")])).toBe(true);
	});

	it("is stale when a single-file input changes, and ignores one that does not exist", () => {
		const config = file(join(dir, "tsdown.config.ts"), 100);
		const bundle = file(join(dir, "out", "a.mjs"), 200);
		expect(isStale([bundle], [config, join(dir, "missing.json")])).toBe(false);
		at(config, 300);
		expect(isStale([bundle], [config])).toBe(true);
	});
});

describe("BUNDLE_INPUTS", () => {
	it("covers the sources, the build config, the plugin manifest and the lockfile", () => {
		const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
		expect(BUNDLE_INPUTS.map((path) => relative(repoRoot, path))).toEqual([
			"plugin/src",
			"plugin/tsdown.config.ts",
			"plugin/package.json",
			"pnpm-lock.yaml",
		]);
	});
});
