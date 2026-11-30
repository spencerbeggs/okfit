// `ensureConfigFileIgnored`: after `okfit bundles add --local` writes a local config file, that exact file is ignored.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { LOCAL_CONFIG_IGNORE_PATTERNS, ensureConfigFileIgnored } from "@okfit/engine";
import { Effect } from "effect";
import { initRepo, withDir } from "../utils/git.js";
import { GitAndPlatform } from "../utils/mountRun.js";

const ignored = (dir: string, file: string): boolean => {
	try {
		execFileSync("git", ["check-ignore", "-q", file], { cwd: dir, stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
};

describe("ensureConfigFileIgnored", () => {
	it.effect("a custom-named local file in a subdirectory gets its own anchored entry, once", () =>
		withDir("okfit-ign-", (dir) =>
			Effect.gen(function* () {
				initRepo(dir);
				mkdirSync(join(dir, "x"));
				writeFileSync(join(dir, "x", "custom.local.toml"), "# l\n");
				assert.isFalse(ignored(dir, "x/custom.local.toml"));
				const first = yield* ensureConfigFileIgnored(dir, join(dir, "x", "custom.local.toml"));
				assert.strictEqual(first.outcome, "created");
				assert.isTrue(ignored(dir, "x/custom.local.toml"));
				assert.include(readFileSync(join(dir, ".gitignore"), "utf8"), "/x/custom.local.toml");
				const before = readFileSync(join(dir, ".gitignore"), "utf8");
				const second = yield* ensureConfigFileIgnored(dir, join(dir, "x", "custom.local.toml"));
				assert.strictEqual(second.outcome, "unchanged");
				assert.strictEqual(readFileSync(join(dir, ".gitignore"), "utf8"), before);
			}).pipe(Effect.provide(GitAndPlatform)),
		),
	);

	it.effect("a custom file the existing ignore rules already cover is left alone", () =>
		withDir("okfit-ign-", (dir) =>
			Effect.gen(function* () {
				initRepo(dir);
				mkdirSync(join(dir, "x"));
				writeFileSync(join(dir, ".gitignore"), "*.local.toml\n");
				writeFileSync(join(dir, "x", "mine.local.toml"), "# l\n");
				const step = yield* ensureConfigFileIgnored(dir, join(dir, "x", "mine.local.toml"));
				assert.strictEqual(step.outcome, "unchanged");
				assert.strictEqual(readFileSync(join(dir, ".gitignore"), "utf8"), "*.local.toml\n");
			}).pipe(Effect.provide(GitAndPlatform)),
		),
	);

	it.effect("a standard local file name gets all three standard entries, as init does", () =>
		withDir("okfit-ign-", (dir) =>
			Effect.gen(function* () {
				initRepo(dir);
				writeFileSync(join(dir, "okfit.local.toml"), "# l\n");
				const step = yield* ensureConfigFileIgnored(dir, join(dir, "okfit.local.toml"));
				assert.strictEqual(step.outcome, "created");
				assert.deepStrictEqual(step.added, LOCAL_CONFIG_IGNORE_PATTERNS);
				const text = readFileSync(join(dir, ".gitignore"), "utf8");
				for (const entry of LOCAL_CONFIG_IGNORE_PATTERNS) assert.include(text, entry);
				assert.isTrue(ignored(dir, "okfit.local.toml"));
				const again = yield* ensureConfigFileIgnored(dir, join(dir, "okfit.local.toml"));
				assert.strictEqual(again.outcome, "unchanged");
			}).pipe(Effect.provide(GitAndPlatform)),
		),
	);

	it.effect("a standard name in a non-repository still creates nothing", () =>
		withDir("okfit-ign-", (dir) =>
			Effect.gen(function* () {
				writeFileSync(join(dir, "okfit.local.toml"), "# l\n");
				const step = yield* ensureConfigFileIgnored(dir, join(dir, "okfit.local.toml"));
				assert.strictEqual(step.outcome, "unchanged");
				assert.isFalse(existsSync(join(dir, ".gitignore")));
			}).pipe(Effect.provide(GitAndPlatform)),
		),
	);

	it.effect("outside a git repository nothing is created", () =>
		withDir("okfit-ign-", (dir) =>
			Effect.gen(function* () {
				writeFileSync(join(dir, "okfit.local.toml"), "# l\n");
				const step = yield* ensureConfigFileIgnored(dir, join(dir, "okfit.local.toml"));
				assert.strictEqual(step.outcome, "unchanged");
				assert.isFalse(existsSync(join(dir, ".gitignore")));
			}).pipe(Effect.provide(GitAndPlatform)),
		),
	);
});
