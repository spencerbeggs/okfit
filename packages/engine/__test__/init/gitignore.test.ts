import { chmod } from "node:fs/promises";
import { assert, describe, it } from "@effect/vitest";
import { MemoryFileSystem } from "@effected/memfs";
import { Effect, FileSystem, Layer, Path } from "effect";
import {
	LOCAL_CONFIG_IGNORE_COMMENT,
	LOCAL_CONFIG_IGNORE_PATTERNS,
	ensureLocalConfigIgnored,
} from "../../src/init/gitignore.js";
import { TestPlatform } from "../utils/platform.js";

const ROOT = "/repo";
const IGNORE = `${ROOT}/.gitignore`;
const BLOCK = [LOCAL_CONFIG_IGNORE_COMMENT, ...LOCAL_CONFIG_IGNORE_PATTERNS];

const platform = (seed: Record<string, string | ReturnType<typeof MemoryFileSystem.symlink>>) =>
	Layer.mergeAll(MemoryFileSystem.layerWith(seed), Path.layer);

/** Runs the step, then returns what it reported and the `.gitignore` text afterwards. */
const run = (seed: Record<string, string | ReturnType<typeof MemoryFileSystem.symlink>>) =>
	Effect.gen(function* () {
		const step = yield* ensureLocalConfigIgnored(ROOT);
		const fs = yield* FileSystem.FileSystem;
		// Raw bytes: `readFileString` drops a leading BOM, and a test about bytes must see it.
		const text = yield* fs.readFile(IGNORE).pipe(
			Effect.map((bytes) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)),
			Effect.orElseSucceed(() => undefined),
		);
		return { step, text };
	}).pipe(Effect.provide(platform(seed)));

describe("local config patterns", () => {
	it("are the three root-anchored local names, one per line", () => {
		assert.deepStrictEqual(LOCAL_CONFIG_IGNORE_PATTERNS, [
			"/.okfit.local.toml",
			"/okfit.local.toml",
			"/.config/okfit.local.toml",
		]);
	});
});

describe("ensureLocalConfigIgnored", () => {
	it.effect("creates .gitignore when absent", () =>
		Effect.gen(function* () {
			const { step, text } = yield* run({ [`${ROOT}/keep`]: "" });
			assert.strictEqual(text, `${BLOCK.join("\n")}\n`);
			assert.strictEqual(step.outcome, "created");
			assert.strictEqual(step.path, IGNORE);
			assert.deepStrictEqual(step.added, LOCAL_CONFIG_IGNORE_PATTERNS);
		}),
	);

	it.effect("appends to an existing file, keeping its content byte for byte", () =>
		Effect.gen(function* () {
			const before = "node_modules\n\n# build\ndist/\n";
			const { step, text } = yield* run({ [IGNORE]: before });
			assert.isTrue((text ?? "").startsWith(before));
			assert.strictEqual(text, `${before}\n${BLOCK.join("\n")}\n`);
			assert.strictEqual(step.outcome, "updated");
		}),
	);

	it.effect("does not duplicate on a second run", () =>
		Effect.gen(function* () {
			const first = yield* run({ [IGNORE]: "dist\n" });
			const second = yield* run({ [IGNORE]: first.text ?? "" });
			assert.strictEqual(second.text, first.text);
			assert.strictEqual(second.step.outcome, "unchanged");
			assert.deepStrictEqual(second.step.added, []);
		}),
	);

	it.effect("treats okfit.local.toml and /okfit.local.toml as already ignored", () =>
		Effect.gen(function* () {
			const withBare = yield* run({ [IGNORE]: "okfit.local.toml\n" });
			assert.deepStrictEqual(withBare.step.added, ["/.okfit.local.toml", "/.config/okfit.local.toml"]);
			assert.notInclude((withBare.text ?? "").split("\n"), "/okfit.local.toml");
			const withSlash = yield* run({ [IGNORE]: "/okfit.local.toml\n" });
			assert.deepStrictEqual(withSlash.step.added, ["/.okfit.local.toml", "/.config/okfit.local.toml"]);
		}),
	);

	it.effect("treats a name with surrounding whitespace as already ignored", () =>
		Effect.gen(function* () {
			const { step } = yield* run({ [IGNORE]: "  /.okfit.local.toml  \n\t.config/okfit.local.toml\n" });
			assert.deepStrictEqual(step.added, ["/okfit.local.toml"]);
		}),
	);

	it.effect("adds only the missing names, with the comment", () =>
		Effect.gen(function* () {
			const before = "/.okfit.local.toml\n/okfit.local.toml\n";
			const { step, text } = yield* run({ [IGNORE]: before });
			assert.deepStrictEqual(step.added, ["/.config/okfit.local.toml"]);
			assert.strictEqual(text, `${before}\n${LOCAL_CONFIG_IGNORE_COMMENT}\n/.config/okfit.local.toml\n`);
		}),
	);

	it.effect("adds no comment when every name is already ignored", () =>
		Effect.gen(function* () {
			const before = `${LOCAL_CONFIG_IGNORE_PATTERNS.join("\n")}\n`;
			const { step, text } = yield* run({ [IGNORE]: before });
			assert.strictEqual(text, before);
			assert.strictEqual(step.outcome, "unchanged");
		}),
	);

	it.effect("does not count a comment or a negation as ignoring a name", () =>
		Effect.gen(function* () {
			const { step } = yield* run({ [IGNORE]: "# /okfit.local.toml\n!/.okfit.local.toml\n" });
			assert.strictEqual(step.added.length, 3);
		}),
	);

	it.effect("keeps CRLF line endings", () =>
		Effect.gen(function* () {
			const before = "dist\r\nnode_modules\r\n";
			const { text } = yield* run({ [IGNORE]: before });
			assert.strictEqual(text, `${before}\r\n${BLOCK.join("\r\n")}\r\n`);
			assert.notMatch(text ?? "", /[^\r]\n/);
		}),
	);

	it.effect("handles a file with no final newline without rewriting its last line", () =>
		Effect.gen(function* () {
			const { text } = yield* run({ [IGNORE]: "dist" });
			assert.strictEqual(text, `dist\n\n${BLOCK.join("\n")}\n`);
		}),
	);

	it.effect("appends to an empty file with no blank separator", () =>
		Effect.gen(function* () {
			const { text } = yield* run({ [IGNORE]: "" });
			assert.strictEqual(text, `${BLOCK.join("\n")}\n`);
		}),
	);

	it.effect("skips a symlinked .gitignore with a reason and writes nothing through it", () =>
		Effect.gen(function* () {
			const step = yield* ensureLocalConfigIgnored(ROOT);
			assert.strictEqual(step.outcome, "skipped");
			assert.deepStrictEqual(step.added, []);
			assert.include(step.reason ?? "", "symbolic link");
			const fs = yield* FileSystem.FileSystem;
			assert.strictEqual(yield* fs.readFileString(`${ROOT}/shared-ignore`), "dist\n");
			assert.strictEqual((yield* fs.lstat(IGNORE)).type, "SymbolicLink");
		}).pipe(
			Effect.provide(
				platform({
					[`${ROOT}/shared-ignore`]: "dist\n",
					[IGNORE]: MemoryFileSystem.symlink(`${ROOT}/shared-ignore`),
				}),
			),
		),
	);

	it.effect("skips a dangling symlinked .gitignore", () =>
		Effect.gen(function* () {
			const { step } = yield* run({ [IGNORE]: MemoryFileSystem.symlink(`${ROOT}/nowhere`) });
			assert.strictEqual(step.outcome, "skipped");
			assert.include(step.reason ?? "", "symbolic link");
		}),
	);

	it.effect("skips a directory at .gitignore", () =>
		Effect.gen(function* () {
			const { step } = yield* run({ [`${IGNORE}/inner`]: "x\n" });
			assert.strictEqual(step.outcome, "skipped");
			assert.include(step.reason ?? "", "directory");
		}),
	);
});

describe("ensureLocalConfigIgnored: negation, BOM and file-system failures", () => {
	it.effect("appends after a negation line, which does not count as ignoring", () =>
		Effect.gen(function* () {
			const before = "*.toml\n!okfit.local.toml\n";
			const { step, text } = yield* run({ [IGNORE]: before });
			assert.deepStrictEqual(step.added, LOCAL_CONFIG_IGNORE_PATTERNS);
			assert.strictEqual(text, `${before}\n${BLOCK.join("\n")}\n`);
		}),
	);

	it.effect("matches a name on the first line behind a BOM and keeps the BOM", () =>
		Effect.gen(function* () {
			const before = "\uFEFF/.okfit.local.toml\n";
			const { step, text } = yield* run({ [IGNORE]: before });
			assert.deepStrictEqual(step.added, ["/okfit.local.toml", "/.config/okfit.local.toml"]);
			assert.isTrue((text ?? "").startsWith(before));
		}),
	);

	const unprivileged = process.platform === "win32" || process.getuid?.() === 0;

	it.effect.skipIf(unprivileged)("skips an unreadable .gitignore with a reason, writing nothing", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: "okfit-gi-" });
			yield* fs.writeFileString(`${dir}/.gitignore`, "dist\n");
			yield* Effect.promise(() => chmod(`${dir}/.gitignore`, 0));
			const step = yield* ensureLocalConfigIgnored(dir).pipe(
				Effect.ensuring(Effect.promise(() => chmod(`${dir}/.gitignore`, 0o644))),
			);
			assert.strictEqual(step.outcome, "skipped");
			assert.strictEqual(step.reason, ".gitignore could not be read");
			assert.strictEqual(yield* fs.readFileString(`${dir}/.gitignore`), "dist\n");
		}).pipe(Effect.scoped, Effect.provide(TestPlatform)),
	);

	it.effect.skipIf(unprivileged)("skips when the project directory is read-only, with a reason", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: "okfit-gi-" });
			yield* Effect.promise(() => chmod(dir, 0o555));
			const step = yield* ensureLocalConfigIgnored(dir).pipe(Effect.ensuring(Effect.promise(() => chmod(dir, 0o755))));
			assert.strictEqual(step.outcome, "skipped");
			assert.strictEqual(step.reason, ".gitignore could not be written");
			assert.isFalse(yield* fs.exists(`${dir}/.gitignore`));
		}).pipe(Effect.scoped, Effect.provide(TestPlatform)),
	);
});
