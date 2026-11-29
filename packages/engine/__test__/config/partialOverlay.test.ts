import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option } from "effect";
import { buildConfigLayer } from "../../src/config/layer.js";
import { resolveProjectConfig } from "../../src/config/resolve.js";
import { resolveBundleSet } from "../../src/config/set.js";
import { testEnv } from "../utils/configEnv.js";
import { withDir } from "../utils/git.js";
import { TestPlatform } from "../utils/platform.js";
import { entryNamed, gitAnswering, writeTree } from "../utils/set.js";

/** `resolveProjectConfig` over `<dir>/okfit.toml`, keeping its failure typed, optionally skipping the local file. */
const resolveAt = (dir: string, noLocal = false) => {
	const explicit = Option.some(join(dir, "okfit.toml"));
	return resolveProjectConfig({
		pathArg: Option.some(dir),
		explicitConfigPath: explicit,
		cwd: dir,
		...(noLocal ? { noLocal: true } : {}),
	}).pipe(
		Effect.provide(buildConfigLayer({ explicitConfigPath: explicit, discoveryCwd: dir })),
		Effect.provide(testEnv),
	);
};

const PROJECT = '[checkouts.shared]\nrepo = "savvy-web/okf-sandbox"\npath = "bundles/shared"\naccess = "read-write"\n';

describe("a local config entry may override part of a project entry", () => {
	it.effect("a checkout overriding only access keeps the project's repo and path, declared in the project", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": PROJECT,
					"okfit.local.toml": '[checkouts.shared]\naccess = "read"\n',
				});
				const resolved = yield* resolveAt(dir);
				assert.strictEqual(resolved.config.checkouts?.shared?.repo, "savvy-web/okf-sandbox");
				assert.strictEqual(resolved.config.checkouts?.shared?.access, "read");
				// the local overlay's own content is the partial entry, decoded
				assert.deepStrictEqual<unknown>(Option.getOrThrow(resolved.localConfig).checkouts, {
					shared: { access: "read" },
				});
				const set = yield* resolveBundleSet(resolved).pipe(
					Effect.provide(Layer.merge(TestPlatform, gitAnswering(undefined))),
				);
				const checkout = set.checkouts.find((c) => c.name === "shared");
				assert.strictEqual(checkout?.access, "read");
				assert.strictEqual(checkout?.declaredIn, "project");
				assert.strictEqual(checkout?.path, join(dir, "bundles/shared"));
				assert.strictEqual(checkout?.repoRaw, "savvy-web/okf-sandbox");
				assert.deepStrictEqual(
					set.sources.map((s) => [s.tier, s.path]),
					[
						["project", join(dir, "okfit.toml")],
						["local", join(dir, "okfit.local.toml")],
					],
				);
			}),
		),
	);

	it.effect("--no-local behaves as if the local file were absent: the project's access", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": PROJECT,
					"okfit.local.toml": '[checkouts.shared]\naccess = "read"\n',
				});
				const resolved = yield* resolveAt(dir, true);
				assert.strictEqual(resolved.config.checkouts?.shared?.access, "read-write");
				assert.isTrue(Option.isNone(resolved.localConfig));
				assert.deepStrictEqual(
					resolved.sources.map((s) => s.tier),
					["project"],
				);
			}),
		),
	);

	it.effect("a [bundles.<n>] entry overriding only access resolves with the project's path", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": '[bundle]\npath = "okf"\n[bundles.shared]\npath = "shared"\naccess = "read-write"\n',
					"okfit.local.toml": '[bundles.shared]\naccess = "read"\n',
				});
				const resolved = yield* resolveAt(dir);
				const set = yield* resolveBundleSet(resolved).pipe(
					Effect.provide(Layer.merge(TestPlatform, gitAnswering(undefined))),
				);
				const entry = entryNamed(set, "shared");
				assert.strictEqual(entry.access, "read");
				assert.strictEqual(entry.declaredIn, "project");
				assert.strictEqual(entry.root, join(dir, "shared"));
			}),
		),
	);

	it.effect("a [references.<n>] entry overriding only path keeps the project's repo", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": '[references.kit]\nrepo = "o/sandbox"\npath = "kit"\n',
					"okfit.local.toml": '[references.kit]\npath = "other"\n',
				});
				const resolved = yield* resolveAt(dir);
				assert.deepStrictEqual(resolved.config.references?.kit, { repo: "o/sandbox", path: "other" });
			}),
		),
	);

	it.effect("arrays replace: a local bundles list over a project list", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": '[checkouts.shared]\nrepo = "o/n"\npath = "p"\nbundles = ["aa", "bb"]\n',
					"okfit.local.toml": '[checkouts.shared]\nbundles = ["aa"]\n',
				});
				const resolved = yield* resolveAt(dir);
				assert.deepStrictEqual<unknown>(resolved.config.checkouts?.shared?.bundles, ["aa"]);
			}),
		),
	);

	it.effect("a local-only entry must be complete: the error names the local file and the key", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": PROJECT,
					"okfit.local.toml": '[checkouts.private]\npath = "p"\n',
				});
				const local = join(dir, "okfit.local.toml");
				const error = yield* Effect.flip(resolveAt(dir));
				assert.strictEqual(error._tag, "ConfigMalformedError");
				assert.include(error.message, local);
				assert.include(error.message, "checkouts.private.repo");
				assert.notInclude(error.message, join(dir, "okfit.toml"));
			}),
		),
	);

	it.effect("a wrong-typed or check-failing local value on a project entry names the local file", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				const local = join(dir, "okfit.local.toml");
				for (const [toml, key] of [
					['[checkouts.shared]\naccess = "rw"\n', "checkouts.shared.access"],
					['[checkouts.shared]\nbranch = "a..b"\n', "checkouts.shared.branch"],
					["[checkouts.shared]\nrepo = 5\n", "checkouts.shared.repo"],
				] as const) {
					yield* writeTree(dir, { "okfit.toml": PROJECT, "okfit.local.toml": toml });
					const error = yield* Effect.flip(resolveAt(dir));
					assert.strictEqual(error._tag, "ConfigMalformedError");
					assert.include(error.message, local);
					assert.include(error.message, key);
				}
			}),
		),
	);

	it.effect(
		"a project file invalid on its own stays an error naming the project file, with or without the overlay",
		() =>
			withDir("okfit-partial-", (dir) =>
				Effect.gen(function* () {
					const project = join(dir, "okfit.toml");
					yield* writeTree(dir, {
						"okfit.toml": '[checkouts.shared]\npath = "p"\n',
						"okfit.local.toml": '[checkouts.shared]\nrepo = "o/n"\n',
					});
					for (const noLocal of [false, true]) {
						const error = yield* Effect.flip(resolveAt(dir, noLocal));
						assert.include(error.message, project);
						assert.notInclude(error.message, join(dir, "okfit.local.toml"));
					}
				}),
			),
	);

	it.effect("the local file must still parse", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": PROJECT, "okfit.local.toml": "this is = = not toml\n" });
				const error = yield* Effect.flip(resolveAt(dir));
				assert.strictEqual(error._tag, "ConfigMalformedError");
				assert.include(error.message, join(dir, "okfit.local.toml"));
			}),
		),
	);

	it.effect("an unknown top-level key in the local file lands in extensions as it does in the project file", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": PROJECT,
					"okfit.local.toml": '[mystery]\nkey = "v"\n',
				});
				const resolved = yield* resolveAt(dir);
				assert.deepStrictEqual(Option.getOrThrow(resolved.localConfig).extensions, { mystery: { key: "v" } });
				assert.deepStrictEqual(resolved.config.extensions, { mystery: { key: "v" } });
			}),
		),
	);
});
