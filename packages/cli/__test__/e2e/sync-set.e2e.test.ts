/**
 * @module-tag e2e
 */

// `okfit sync` over a bundle set (multi-bundle slice 1, task 10): per-bundle runs, the read-only guard and the JSON
// envelope's `by_bundle`. Spawns the built bin over the scenario of `utils/set.ts` in a git repository.

import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeSandbox, writeSeedInto } from "./utils/fixtures.js";
import { runOkfit } from "./utils/okfit.js";
import { TestPlatform } from "./utils/platform.js";
import { commit, initRepo } from "./utils/repo.js";
import { note, setProject } from "./utils/set.js";

interface Mode {
	readonly selected: boolean;
	readonly written: ReadonlyArray<string>;
	readonly unchanged?: ReadonlyArray<string>;
	readonly migrated?: ReadonlyArray<string>;
	readonly skipped?: ReadonlyArray<unknown>;
}
interface SyncJson {
	readonly index: Mode;
	readonly generated: Mode;
	readonly bundles: ReadonlyArray<{ readonly name: string }>;
	readonly by_bundle: ReadonlyArray<{ readonly bundle: string; readonly index: Mode }>;
}

const withOwnSubdir = { "okf/sub/other.md": note() };

const repoWith = (seed: Record<string, string>) =>
	Effect.gen(function* () {
		const sandbox = yield* Effect.promise(() => makeSandbox());
		yield* Effect.promise(() => writeSeedInto(sandbox.cwd, seed));
		yield* Effect.promise(async () => {
			await initRepo(sandbox.cwd, sandbox.env);
			await commit(sandbox.cwd, { message: "seed", authoredAt: "2026-09-02T00:00:00+00:00" }, sandbox.env);
		});
		return sandbox;
	});

const read = (sandbox: { readonly cwd: string }, file: string) =>
	Effect.promise(() => readFile(join(sandbox.cwd, file), "utf8"));

describe("okfit sync over a bundle set", () => {
	it.effect("skips a read-only bundle with a note and writes the others", () =>
		Effect.gen(function* () {
			const sandbox = yield* repoWith(setProject({ sharedAccess: "read" }));
			const result = yield* runOkfit(["sync", "--only", "index"], sandbox);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			assert.include(result.stderr, 'note: skipped bundle "kit": read-only (checkout "shared")');
			assert.include(result.stderr, 'note: skipped bundle "patterns": read-only (checkout "shared")');
			// the writable bundles were regenerated, the read-only ones left as they were
			assert.notStrictEqual(yield* read(sandbox, "okf/index.md"), "# Index\n");
			assert.notStrictEqual(yield* read(sandbox, "private/index.md"), "# Index\n");
			assert.strictEqual(yield* read(sandbox, "bundles/shared/kit/index.md"), "# Index\n");
			assert.strictEqual(yield* read(sandbox, "bundles/shared/patterns/index.md"), "# Index\n");
			assert.include(result.stdout, "bundle okf (okf)");
			assert.notInclude(result.stdout, "bundle kit");

			// control: when the checkout is read-write the same run writes kit too
			const open = yield* repoWith(setProject());
			const wrote = yield* runOkfit(["sync", "--only", "index"], open);
			assert.notInclude(wrote.stderr, "skipped");
			assert.notStrictEqual(yield* read(open, "bundles/shared/kit/index.md"), "# Index\n");
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("--bundle <read-only> is refused and writes nothing", () =>
		Effect.gen(function* () {
			const sandbox = yield* repoWith(setProject({ sharedAccess: "read" }));
			const result = yield* runOkfit(["sync", "--only", "index", "--bundle", "kit"], sandbox);
			assert.strictEqual(result.exitCode, 64);
			assert.include(result.stderr, 'Bundle "kit" is read-only');
			assert.strictEqual(result.stdout, "");
			assert.strictEqual(yield* read(sandbox, "bundles/shared/kit/index.md"), "# Index\n");
			assert.strictEqual(yield* read(sandbox, "okf/index.md"), "# Index\n");

			const json = yield* runOkfit(["sync", "--bundle", "kit", "--format", "json"], sandbox);
			assert.strictEqual(json.exitCode, 64);
			const envelope = JSON.parse(json.stdout) as {
				readonly exit_code: number;
				readonly error: { readonly tag: string };
			};
			assert.strictEqual(envelope.exit_code, 64);
			assert.strictEqual(envelope.error.tag, "BundleReadOnlyError");

			// a dry run writes nothing, so it is not refused
			const dry = yield* runOkfit(["sync", "--only", "index", "--bundle", "kit", "--dry-run"], sandbox);
			assert.strictEqual(dry.exitCode, 0, dry.stderr);
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("--format json: the top level is the own bundle's, by_bundle carries every bundle that ran", () =>
		Effect.gen(function* () {
			const sandbox = yield* repoWith({ ...setProject(), ...withOwnSubdir });
			const result = yield* runOkfit(["sync", "--only", "index", "--dry-run", "--format", "json"], sandbox);
			const envelope = JSON.parse(result.stdout) as SyncJson;
			assert.deepStrictEqual(
				envelope.by_bundle.map((b) => b.bundle),
				["okf", "private", "kit", "patterns"],
			);
			// okf has a second directory, so its own result (not kit's) is what the top level holds
			assert.deepStrictEqual(envelope.index.written, ["index.md", "sub/index.md"]);
			assert.deepStrictEqual(envelope.by_bundle[0]?.index.written, ["index.md", "sub/index.md"]);
			assert.deepStrictEqual(envelope.by_bundle[2]?.index.written, ["index.md"]);

			// with exactly one bundle in the run they are that bundle's
			const one = yield* runOkfit(
				["sync", "--only", "index", "--dry-run", "--bundle", "kit", "--format", "json"],
				sandbox,
			);
			const single = JSON.parse(one.stdout) as SyncJson;
			assert.deepStrictEqual(single.index.written, ["index.md"]);
			assert.deepStrictEqual(
				single.by_bundle.map((b) => b.bundle),
				["kit"],
			);
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("--format json: with no own bundle in the run the top level is the not-selected value", () =>
		Effect.gen(function* () {
			const noOwn = {
				...setProject(),
				"okfit.toml": [
					'repo = "acme/app"',
					"[checkouts.shared]",
					'repo = "acme/shared"',
					'path = "bundles/shared"',
					'access = "read-write"',
					"",
				].join("\n"),
			};
			const sandbox = yield* repoWith(noOwn);
			const result = yield* runOkfit(["sync", "--only", "index", "--dry-run", "--format", "json"], sandbox);
			const envelope = JSON.parse(result.stdout) as SyncJson;
			assert.deepStrictEqual(
				envelope.bundles.map((b) => b.name),
				["private", "kit", "patterns"],
			);
			assert.deepStrictEqual(envelope.index, {
				selected: false,
				written: [],
				unchanged: [],
				migrated: [],
				skipped: [],
			});
			assert.deepStrictEqual(
				envelope.by_bundle.map((b) => [b.bundle, b.index.selected]),
				[
					["private", true],
					["kit", true],
					["patterns", true],
				],
			);
		}).pipe(Effect.provide(TestPlatform)),
	);
	it.effect("a declared bundle that is not mounted is a note on stderr, so --format json is one document", () =>
		Effect.gen(function* () {
			const sandbox = yield* repoWith(setProject());
			yield* Effect.promise(() => rm(join(sandbox.cwd, "private"), { recursive: true }));
			const result = yield* runOkfit(["sync", "--only", "index", "--dry-run", "--format", "json"], sandbox);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			const envelope = JSON.parse(result.stdout) as SyncJson;
			assert.deepStrictEqual(
				envelope.by_bundle.map((b) => b.bundle),
				["okf", "kit", "patterns"],
			);
			assert.include(result.stderr, "bundle private (private): not mounted");
			// control: in text the same line is still there, on stderr
			const text = yield* runOkfit(["sync", "--only", "index", "--dry-run"], sandbox);
			assert.include(text.stderr, "bundle private (private): not mounted");
			assert.notInclude(text.stdout, "not mounted");
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("the top level is the own bundle's even when the other bundles were skipped as read-only", () =>
		Effect.gen(function* () {
			const sandbox = yield* repoWith({ ...setProject({ sharedAccess: "read" }), ...withOwnSubdir });
			const result = yield* runOkfit(["sync", "--only", "index", "--dry-run", "--format", "json"], sandbox);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			const envelope = JSON.parse(result.stdout) as SyncJson;
			// okf and private ran; kit and patterns were skipped
			assert.deepStrictEqual(
				envelope.by_bundle.map((b) => b.bundle),
				["okf", "private"],
			);
			assert.deepStrictEqual(envelope.index.written, ["index.md", "sub/index.md"]);
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("with no own bundle all three top-level keys are the not-selected value, even with bundles skipped", () =>
		Effect.gen(function* () {
			const noOwn = {
				...setProject({ sharedAccess: "read" }),
				"okfit.toml": [
					'repo = "acme/app"',
					"[checkouts.shared]",
					'repo = "acme/shared"',
					'path = "bundles/shared"',
					'access = "read"',
					"",
				].join("\n"),
			};
			const sandbox = yield* repoWith(noOwn);
			const result = yield* runOkfit(["sync", "--dry-run", "--format", "json"], sandbox);
			assert.strictEqual(result.exitCode, 0, result.stderr);
			const envelope = JSON.parse(result.stdout) as SyncJson;
			const notSelected = { selected: false, written: [], unchanged: [], migrated: [], skipped: [] };
			for (const mode of [envelope.generated, envelope.index, (envelope as unknown as { log: Mode }).log]) {
				assert.deepStrictEqual(mode, notSelected);
			}
			// only the local bundle ran, and it is not the project's own
			assert.deepStrictEqual(
				envelope.by_bundle.map((b) => b.bundle),
				["private"],
			);
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("one writable bundle running beside skipped read-only ones prints no heading", () =>
		Effect.gen(function* () {
			const sandbox = yield* repoWith(setProject({ sharedAccess: "read" }));
			const one = yield* runOkfit(["sync", "--only", "index", "--dry-run", "--no-local"], sandbox);
			assert.strictEqual(one.exitCode, 0, one.stderr);
			assert.notInclude(one.stdout, "bundle okf");
			assert.include(one.stdout, "index:");
			assert.include(one.stderr, 'note: skipped bundle "kit"');
			// control: with two writable bundles the headings are there
			const two = yield* runOkfit(["sync", "--only", "index", "--dry-run"], sandbox);
			assert.include(two.stdout, "bundle okf (okf)");
			assert.include(two.stdout, "bundle private (private)");
		}).pipe(Effect.provide(TestPlatform)),
	);
	it.effect("--publication acts on one bundle: with several present it names them and asks for --bundle", () =>
		Effect.gen(function* () {
			const sandbox = yield* repoWith(setProject());
			const result = yield* runOkfit(["sync", "--publication", "publications/p"], sandbox);
			assert.strictEqual(result.exitCode, 64, result.stderr);
			assert.include(
				result.stderr,
				"--publication acts on one bundle; name it with --bundle (okf, private, kit, patterns)",
			);
			const closed = yield* repoWith(setProject({ sharedAccess: "read" }));
			const refused = yield* runOkfit(["sync", "--publication", "publications/p", "--bundle", "kit"], closed);
			assert.strictEqual(refused.exitCode, 64, refused.stderr);
			assert.include(refused.stderr, 'Bundle "kit" is read-only');
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("names an invalid bundle on stderr and exits with its finding's code instead of doing nothing", () =>
		Effect.gen(function* () {
			const sandbox = yield* repoWith({
				"okfit.toml": '[bundles.mm]\npath = "mm"\n',
				"mm/okfit.toml": "this is = = not toml\n",
				"mm/index.md": "# Index\n",
			});
			const result = yield* runOkfit(["sync", "--bundle", "mm"], sandbox);
			assert.strictEqual(result.exitCode, 1, result.stderr);
			assert.include(result.stderr, "bundle-config-invalid");
			assert.include(result.stderr, "mm/okfit.toml");
			assert.strictEqual(yield* read(sandbox, "mm/index.md"), "# Index\n");
		}).pipe(Effect.provide(TestPlatform)),
	);
});
