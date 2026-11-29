import { appendFileSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, PlatformError } from "effect";
import { makeHarness } from "./utils/harness.js";
import { ROOTED, copyRootOnlyProject } from "./utils/migrationProject.js";

interface Fixes {
	readonly root: string;
	readonly target: string;
	readonly applied: ReadonlyArray<{ readonly path: string; readonly fixes: ReadonlyArray<string> }>;
	readonly refused: ReadonlyArray<{ readonly file: string; readonly code: string; readonly reason: string }>;
	readonly drifts: ReadonlyArray<string>;
	readonly dry_run: boolean;
}

const setup = Effect.gen(function* () {
	const root = yield* copyRootOnlyProject;
	const harness = yield* makeHarness(root);
	yield* harness.initialize;
	return { root, harness };
});

const read = (file: string) => readFileSync(file, "utf8");

describe("apply_migration_fixes", () => {
	it.effect("dry_run plans both fixes and writes nothing (#489)", () =>
		Effect.gen(function* () {
			const { root, harness } = yield* setup;
			const before = [read(`${root}/bundle/${ROOTED}`), read(`${root}/bundle/index.md`)];
			const result = yield* harness.callTool("apply_migration_fixes", { target: "0.3", dry_run: true });
			assert.notOk(result.isError);
			const data = result.structuredContent as Fixes;
			assert.isTrue(data.dry_run);
			assert.deepStrictEqual(data.applied.find((a) => a.path === ROOTED)?.fixes, ["root-relative-path"]);
			assert.deepStrictEqual(data.applied.find((a) => a.path === "index.md")?.fixes, ["okf-version"]);
			assert.deepStrictEqual([read(`${root}/bundle/${ROOTED}`), read(`${root}/bundle/index.md`)], before);
		}).pipe(Effect.scoped),
	);

	it.effect(
		"without dry_run the fixes are written, and validate_bundle with target then reports no fixable finding",
		() =>
			Effect.gen(function* () {
				const { root, harness } = yield* setup;
				const result = yield* harness.callTool("apply_migration_fixes", { target: "0.3" });
				assert.notOk(result.isError);
				assert.isFalse((result.structuredContent as Fixes).dry_run);
				assert.include(read(`${root}/bundle/${ROOTED}`), "](/");
				assert.include(read(`${root}/bundle/index.md`), 'okf_version: "0.3"');
				const after = yield* harness.callTool("validate_bundle", { target: "0.3", now: "2026-10-01T00:00:00Z" });
				const diagnostics = (
					after.structuredContent as { diagnostics: ReadonlyArray<{ source: string; fix?: string }> }
				).diagnostics;
				assert.notOk(diagnostics.some((d) => d.source === "migrate" && d.fix !== undefined));
			}).pipe(Effect.scoped),
	);

	it.effect("a second call plans nothing", () =>
		Effect.gen(function* () {
			const { harness } = yield* setup;
			yield* harness.callTool("apply_migration_fixes", { target: "0.3" });
			const again = yield* harness.callTool("apply_migration_fixes", { target: "0.3" });
			assert.notOk(again.isError);
			assert.deepStrictEqual((again.structuredContent as Fixes).applied, []);
		}).pipe(Effect.scoped),
	);

	it.effect("a refused fix is data, not an error", () =>
		Effect.gen(function* () {
			const { root, harness } = yield* setup;
			const before = read(`${root}/bundle/index.md`);
			const result = yield* harness.callTool("apply_migration_fixes", { target: "0.3", only: ["okf-version"] });
			assert.notOk(result.isError);
			const data = result.structuredContent as Fixes;
			const refusal = data.refused.find((r) => r.file === "index.md");
			assert.isDefined(refusal);
			assert.include(refusal?.reason ?? "", "root");
			assert.deepStrictEqual(data.applied, []);
			assert.strictEqual(read(`${root}/bundle/index.md`), before);
		}).pipe(Effect.scoped),
	);

	it.effect("files narrows the fixes; an unknown target is refused naming it", () =>
		Effect.gen(function* () {
			const { root, harness } = yield* setup;
			const bad = yield* harness.callTool("apply_migration_fixes", { target: "0.3", files: ["no/such"] });
			assert.ok(bad.isError);
			const text = bad.content[0]?.text ?? "";
			assert.include(text, "no/such");
			assert.include(text, "list_concepts");
			const index = read(`${root}/bundle/index.md`);
			const narrowed = yield* harness.callTool("apply_migration_fixes", {
				target: "0.3",
				files: ["metrics/rooted"],
			});
			assert.notOk(narrowed.isError);
			assert.deepStrictEqual(
				(narrowed.structuredContent as Fixes).applied.map((a) => a.path),
				[ROOTED],
			);
			assert.strictEqual(read(`${root}/bundle/index.md`), index);
		}).pipe(Effect.scoped),
	);

	it.effect("the tool never writes generated.at, verified or the config", () =>
		Effect.gen(function* () {
			const { root, harness } = yield* setup;
			const fs = yield* FileSystem.FileSystem;
			const files = (yield* fs.readDirectory(`${root}/bundle`, { recursive: true }))
				.filter((f) => f.endsWith(".md"))
				.map((f) => `${root}/bundle/${f}`);
			// Only the lines a fix must never touch: a fix legitimately rewrites links and declares the version.
			const trust = (file: string) =>
				read(file)
					.split("\n")
					.filter((line) => /verified|generated|integrity|^\s+(at|by|body)\b/.test(line));
			const config = `${root}/.config/okfit.toml`;
			const before = files.map((f) => [f, trust(f)] as const);
			const configBefore = read(config);
			const result = yield* harness.callTool("apply_migration_fixes", { target: "0.3" });
			assert.notOk(result.isError);
			assert.isAbove((result.structuredContent as Fixes).applied.length, 0);
			for (const [file, lines] of before) assert.deepStrictEqual(trust(file), lines, file);
			assert.strictEqual(read(config), configBefore);
		}).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
	);

	it.effect("a write that fails on the third file is an error naming the files already written", () =>
		Effect.gen(function* () {
			const root = yield* copyRootOnlyProject;
			let renames = 0;
			const harness = yield* makeHarness(root, {
				wrapFileSystem: (fs) => ({
					...fs,
					rename: (from, to) =>
						++renames >= 3
							? Effect.fail(
									PlatformError.systemError({
										_tag: "PermissionDenied",
										module: "FileSystem",
										method: "rename",
										pathOrDescriptor: String(to),
									}),
								)
							: fs.rename(from, to),
				}),
			});
			yield* harness.initialize;
			const preview = yield* harness.callTool("apply_migration_fixes", { target: "0.3", dry_run: true });
			const order = (preview.structuredContent as Fixes).applied
				.map((a) => a.path)
				.filter((path) => path !== "index.md");
			assert.isAtLeast(order.length, 3);
			const index = read(`${root}/bundle/index.md`);
			const result = yield* harness.callTool("apply_migration_fixes", { target: "0.3" });
			assert.ok(result.isError);
			const text = result.content[0]?.text ?? "";
			assert.include(text, `already written: ${order[0]}, ${order[1]}`);
			assert.include(text, `could not write ${order[2]}`);
			assert.notInclude(text, "no file was written");
			assert.match(text, /already written: [^\n]*\. Fix the cause/);
			assert.strictEqual(read(`${root}/bundle/index.md`), index);
		}).pipe(Effect.scoped),
	);

	it.effect("a symlink inside the bundle is refused as data and nothing is written through it", () =>
		Effect.gen(function* () {
			const { root, harness } = yield* setup;
			mkdirSync(`${root}/bundle/alias`, { recursive: true });
			symlinkSync(`../${ROOTED}`, `${root}/bundle/alias/rooted.md`);
			const result = yield* harness.callTool("apply_migration_fixes", { target: "0.3", files: ["alias/rooted"] });
			assert.notOk(result.isError);
			const data = result.structuredContent as Fixes;
			assert.deepStrictEqual(data.applied, []);
			assert.isTrue(
				data.refused.some((r) => r.file === "alias/rooted.md" && r.reason.includes(`is a link to ${ROOTED}`)),
			);
			assert.notInclude(read(`${root}/bundle/${ROOTED}`), "](/");
		}).pipe(Effect.scoped),
	);

	it.effect(
		"a file that is not valid UTF-8 is refused in the tool's failure form, naming the file, and nothing is written",
		() =>
			Effect.gen(function* () {
				const { root, harness } = yield* setup;
				const file = `${root}/bundle/${ROOTED}`;
				appendFileSync(file, Buffer.from([0xff, 0xfe, 0x20, 0x62, 0x61, 0x64]));
				const before = [readFileSync(file), readFileSync(`${root}/bundle/index.md`)];
				const result = yield* harness.callTool("apply_migration_fixes", { target: "0.3" });
				assert.ok(result.isError);
				const text = result.content[0]?.text ?? "";
				assert.include(text, ROOTED);
				assert.include(text, "not valid UTF-8");
				assert.include(text, "no file was written");
				assert.deepStrictEqual([readFileSync(file), readFileSync(`${root}/bundle/index.md`)], before);
			}).pipe(Effect.scoped),
	);

	it.effect("documents is not an input", () =>
		Effect.gen(function* () {
			const { harness } = yield* setup;
			const result = yield* harness.callTool("apply_migration_fixes", { target: "0.3", documents: [] });
			assert.ok(result.isError);
			assert.include(result.content[0]?.text ?? "", "documents");
		}).pipe(Effect.scoped),
	);
});
