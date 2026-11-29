// A checkout is another repository's content (final review C1): a bundle directory in it that is a link out of the
// checkout must not be read, listed, queried, validated, graphed, summarised or written by any command. The built bin
// runs the reviewer's reproduction and the outside directory is compared byte for byte before and after.

import { lstat, readFile, readdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeSandbox, writeSeedInto } from "./utils/fixtures.js";
import { runOkfit } from "./utils/okfit.js";
import { TestPlatform } from "./utils/platform.js";
import { commit, initRepo } from "./utils/repo.js";
import { OWN_CONFIG, note } from "./utils/set.js";

const LEAK = "SECRET-DESCRIPTION-DO-NOT-PRINT";

/** Every entry under `dir` with its kind and, for a file, its bytes: what "nothing changed" means. */
const snapshot = async (dir: string): Promise<Record<string, string>> => {
	const out: Record<string, string> = {};
	const walk = async (current: string, prefix: string): Promise<void> => {
		for (const name of (await readdir(current)).sort()) {
			const full = join(current, name);
			const info = await lstat(full);
			const key = `${prefix}${name}`;
			if (info.isDirectory()) {
				out[`${key}/`] = "dir";
				await walk(full, `${key}/`);
			} else out[key] = `${info.size}:${await readFile(full, "utf8")}`;
		}
	};
	await walk(dir, "");
	return out;
};

/**
 * The reviewer's reproduction: the checkout's `kit` is a link to a directory beside the project, read-write. With
 * `own: false` the project has no `[bundle]` of its own, so the escaping bundle is the only one it declares.
 */
const scenario = (options?: { readonly own?: boolean; readonly narrowing?: boolean }) =>
	Effect.gen(function* () {
		const sandbox = yield* Effect.promise(() => makeSandbox());
		const outside = join(dirname(sandbox.cwd), "secret");
		yield* Effect.promise(async () => {
			await writeSeedInto(sandbox.cwd, {
				"okfit.toml": [
					'repo = "acme/app"',
					...(options?.own === false ? ['profile = "none"'] : ["", "[bundle]", 'path = "okf"', 'profile = "none"']),
					"",
					"[checkouts.shared]",
					'repo = "acme/shared"',
					'path = "bundles/shared"',
					'access = "read-write"',
					...(options?.narrowing === true
						? ["", "[bundles.kit]", 'path = "bundles/shared/kit"']
						: ['bundles = ["kit"]']),
					"",
				].join("\n"),
				...(options?.own === false ? {} : { "okf/index.md": "# Index\n", "okf/idea.md": note() }),
				"bundles/shared/README.md": "# A checkout\n",
				// the narrowing entry's checkout has a root config that does not parse, so nothing consumes the entry
				...(options?.narrowing === true ? { "bundles/shared/okfit.toml": "[bundle_set\n" } : {}),
			});
			await writeSeedInto(outside, {
				"okfit.toml": OWN_CONFIG,
				"index.md": "# Index\n",
				"leak.md": note(`description: ${LEAK}\n`),
			});
			await symlink("../../../secret", join(sandbox.cwd, "bundles", "shared", "kit"));
			await initRepo(sandbox.cwd, sandbox.env);
			await commit(sandbox.cwd, { message: "seed", authoredAt: "2026-09-02T00:00:00+00:00" }, sandbox.env);
		});
		return {
			sandbox,
			outside,
			run: (args: ReadonlyArray<string>) => runOkfit(args, sandbox).pipe(Effect.provide(TestPlatform)),
		};
	}).pipe(Effect.provide(TestPlatform));

describe("a checkout's bundle directory that links out of the checkout", () => {
	it.effect("is never read, listed, queried, validated, graphed or written, and shows as invalid", () =>
		Effect.gen(function* () {
			const { outside, run } = yield* scenario();
			const before = yield* Effect.promise(() => snapshot(outside));

			const runs = {
				list: yield* run(["query", "list", "--format", "json"]),
				listKit: yield* run(["query", "list", "--bundle", "kit", "--format", "json"]),
				validate: yield* run(["validate"]),
				validateJson: yield* run(["validate", "--format", "json"]),
				graph: yield* run(["graph", "--format", "json"]),
				context: yield* run(["context", "--format", "json"]),
				sync: yield* run(["sync"]),
				syncKit: yield* run(["sync", "--bundle", "kit"]),
				syncJson: yield* run(["sync", "--format", "json"]),
			};

			for (const [name, result] of Object.entries(runs)) {
				assert.notInclude(result.stdout, LEAK, `${name} stdout`);
				assert.notInclude(result.stderr, LEAK, `${name} stderr`);
				assert.notInclude(result.stdout, "leak.md", `${name} stdout names the outside file`);
			}
			// not one byte under the outside directory changed, and nothing was added to it
			assert.deepStrictEqual(yield* Effect.promise(() => snapshot(outside)), before);

			// the bundle is invalid and carries exactly one finding, whose severity (error) gives validate's exit code
			const validate = JSON.parse(runs.validateJson.stdout) as {
				readonly bundles: ReadonlyArray<{ readonly name: string; readonly state: string }>;
				readonly diagnostics: ReadonlyArray<{
					readonly code: string;
					readonly severity: string;
					readonly message: string;
				}>;
			};
			assert.deepStrictEqual(
				validate.bundles.map((b) => [b.name, b.state]),
				[
					["okf", "present"],
					["kit", "invalid"],
				],
			);
			const escapes = validate.diagnostics.filter((d) => d.code === "bundle-config-invalid");
			assert.strictEqual(escapes.length, 1);
			assert.strictEqual(escapes[0]?.severity, "error");
			assert.include(escapes[0]?.message, 'bundle "kit" of checkout "shared"');
			assert.include(escapes[0]?.message, "leaves the checkout");
			assert.strictEqual(runs.validateJson.exitCode, 1, runs.validateJson.stderr);
			assert.strictEqual(runs.validate.exitCode, 1, runs.validate.stderr);
			assert.include(runs.validate.stdout, "leaves the checkout");

			// sync says why it skipped the invalid bundle, on stderr, and exits with the finding's code (error: 1)
			for (const name of ["syncKit", "sync", "syncJson"] as const) {
				assert.strictEqual(runs[name].exitCode, 1, `${name}: ${runs[name].stderr}`);
				assert.include(runs[name].stderr, "bundle-config-invalid", name);
				assert.include(runs[name].stderr, 'bundle "kit" of checkout "shared"', name);
			}
			assert.doesNotThrow(() => JSON.parse(runs.syncJson.stdout));

			// the own bundle still answers, and the invalid one lists no concepts
			const list = JSON.parse(runs.list.stdout) as { readonly items: ReadonlyArray<{ readonly id: string }> };
			assert.deepStrictEqual(
				list.items.map((c) => c.id),
				["idea"],
			);
			// naming the invalid bundle lists nothing from it
			const kitList = JSON.parse(runs.listKit.stdout) as { readonly items?: ReadonlyArray<unknown> };
			assert.deepStrictEqual(kitList.items ?? [], []);
			const context = JSON.parse(runs.context.stdout) as {
				readonly bundles: ReadonlyArray<{ readonly name: string; readonly state: string }>;
			};
			assert.strictEqual(context.bundles.find((b) => b.name === "kit")?.state, "invalid");
		}),
	);

	it.effect("context never stats or loads it: no index, no trust, nothing from the outside, named or not", () =>
		Effect.gen(function* () {
			const { outside, run } = yield* scenario();
			const before = yield* Effect.promise(() => snapshot(outside));
			for (const args of [
				["context", "--bundle", "kit"],
				["context", "--bundle", "kit", "--trust"],
			]) {
				const json = yield* run([...args, "--format", "json"]);
				assert.strictEqual(json.exitCode, 0, `${args.join(" ")}: ${json.stderr}`);
				const envelope = JSON.parse(json.stdout) as {
					readonly index_exists: boolean;
					readonly trust?: unknown;
					readonly bundles: ReadonlyArray<{ readonly name: string; readonly state: string }>;
					readonly types: ReadonlyArray<unknown>;
				};
				assert.isFalse(envelope.index_exists, args.join(" "));
				assert.isTrue(envelope.trust === undefined || envelope.trust === null, args.join(" "));
				assert.deepStrictEqual(envelope.types, []);
				assert.strictEqual(envelope.bundles.find((b) => b.name === "kit")?.state, "invalid");
				const text = yield* run(args);
				assert.strictEqual(text.exitCode, 0, `${args.join(" ")}: ${text.stderr}`);
				assert.include(text.stdout, "invalid");
				for (const out of [json, text]) {
					assert.notInclude(out.stdout, LEAK);
					assert.notInclude(out.stdout, "leak");
					assert.notInclude(out.stderr, LEAK);
				}
			}
			assert.deepStrictEqual(yield* Effect.promise(() => snapshot(outside)), before);
		}),
	);

	it.effect("context in a project whose only bundle is the escaping one reports no bundle and reads nothing", () =>
		Effect.gen(function* () {
			const { outside, run } = yield* scenario({ own: false });
			const before = yield* Effect.promise(() => snapshot(outside));
			for (const args of [
				["context"],
				["context", "--trust"],
				["context", "--format", "json"],
				["context", "--trust", "--format", "json"],
			]) {
				const result = yield* run(args);
				assert.strictEqual(result.exitCode, 0, `${args.join(" ")}: ${result.stderr}`);
				assert.notInclude(result.stdout, LEAK);
				assert.notInclude(result.stdout, "leak");
				if (args.includes("json")) {
					const envelope = JSON.parse(result.stdout) as {
						readonly index_exists: boolean;
						readonly bundle_root: unknown;
						readonly trust?: unknown;
					};
					assert.isFalse(envelope.index_exists);
					assert.isNull(envelope.bundle_root);
					assert.isTrue(envelope.trust === undefined || envelope.trust === null);
				}
			}
			assert.deepStrictEqual(yield* Effect.promise(() => snapshot(outside)), before);
		}),
	);

	it.effect("stale, graph, query get, verify and mv on it are a not-loaded report or a refusal, never a read", () =>
		Effect.gen(function* () {
			const { outside, run } = yield* scenario();
			const before = yield* Effect.promise(() => snapshot(outside));
			const reports = {
				stale: yield* run(["stale", "--bundle", "kit"]),
				graph: yield* run(["graph", "--bundle", "kit"]),
				listText: yield* run(["query", "list"]),
			};
			for (const name of ["stale", "graph", "listText"] as const) {
				assert.strictEqual(reports[name].exitCode, 0, `${name}: ${reports[name].stderr}`);
				assert.include(reports[name].stdout, "invalid", name);
				assert.include(reports[name].stdout, "leaves the checkout", name);
			}
			const refusals = {
				get: yield* run(["query", "get", "leak", "--bundle", "kit"]),
				verify: yield* run(["verify", "--bundle", "kit", "leak"]),
				mv: yield* run(["mv", "--bundle", "kit", "leak", "moved"]),
			};
			for (const [name, result] of Object.entries(refusals)) {
				assert.strictEqual(result.exitCode, 64, `${name}: ${result.stderr}`);
				assert.include(result.stderr, 'bundle "kit" is not mounted here (invalid)', name);
			}
			for (const result of [...Object.values(reports), ...Object.values(refusals)]) {
				assert.notInclude(result.stdout, LEAK);
				assert.notInclude(result.stderr, LEAK);
			}
			assert.deepStrictEqual(yield* Effect.promise(() => snapshot(outside)), before);
		}),
	);

	it.effect(
		"a [bundles.<n>] naming it inside a read-write checkout, with no access, is not loaded or written either",
		() =>
			Effect.gen(function* () {
				const { outside, run } = yield* scenario({ narrowing: true });
				const before = yield* Effect.promise(() => snapshot(outside));
				const runs = [
					yield* run(["sync"]),
					yield* run(["sync", "--bundle", "kit"]),
					yield* run(["validate"]),
					yield* run(["query", "list", "--format", "json"]),
				];
				for (const result of runs) {
					assert.notInclude(result.stdout, LEAK);
					assert.notInclude(result.stdout, "leak.md");
					assert.notInclude(result.stderr, LEAK);
				}
				assert.include(runs[1]?.stderr ?? "", 'bundle "kit" of checkout "shared"');
				assert.strictEqual(runs[1]?.exitCode, 1);
				assert.deepStrictEqual(yield* Effect.promise(() => snapshot(outside)), before);
			}),
	);
});
