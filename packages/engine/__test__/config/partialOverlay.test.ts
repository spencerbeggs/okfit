import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { buildConfigLayer } from "../../src/config/layer.js";
import { resolveProjectConfig } from "../../src/config/resolve.js";
import { describesOwnBundle, resolveBundleSet } from "../../src/config/set.js";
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

	it.effect(
		"the local file's own content is exactly what it wrote: tables in both files, an empty table, a new key",
		() =>
			withDir("okfit-partial-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, {
						"okfit.toml": [
							'[actors]\nhumans = ["human:spencer"]',
							'[checkouts.aa]\nrepo = "savvy-web/aa"\npath = "pa"\naccess = "read-write"',
						].join("\n"),
						"okfit.local.toml": [
							"[actors]",
							'[checkouts.aa]\naccess = "read"',
							'[checkouts.bb]\nrepo = "savvy-web/bb"\npath = "pb"',
							'[mystery]\nupper = "2"',
						].join("\n"),
					});
					const local = Option.getOrThrow((yield* resolveAt(dir)).localConfig);
					assert.deepStrictEqual<unknown>(local.checkouts, {
						aa: { access: "read" },
						bb: { repo: "savvy-web/bb", path: "pb" },
					});
					// A table the local file holds empty is still its own; the project's keys under it are not.
					assert.deepStrictEqual<unknown>(local.actors, {});
					assert.deepStrictEqual(local.extensions, { mystery: { upper: "2" } });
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

/** What resolving the config and its bundle set did: `ok`, a typed error's tag, or `DEFECT` for a crash. */
const outcomeAt = (dir: string, noLocal = false) =>
	Effect.gen(function* () {
		const exit = yield* Effect.exit(
			Effect.gen(function* () {
				const resolved = yield* resolveAt(dir, noLocal);
				yield* resolveBundleSet(resolved).pipe(Effect.provide(Layer.merge(TestPlatform, gitAnswering(undefined))));
				return resolved;
			}),
		);
		if (Exit.isSuccess(exit)) return { tag: "ok", resolved: exit.value } as const;
		const reason = exit.cause.reasons.find(Cause.isFailReason);
		const tag = reason === undefined ? "DEFECT" : (reason.error as { readonly _tag?: string })._tag;
		return { tag: tag ?? "DEFECT", resolved: undefined } as const;
	});

describe("hostile table names in the local file", () => {
	const ENTRY = 'repo = "o/n"\npath = "p"\n';
	const NAMES = ["__proto__", "constructor", "toString", "hasOwnProperty"];
	const documents: ReadonlyArray<readonly [string, (name: string) => string]> = [
		["a top-level table", (n) => `["${n}"]\nk = "v"\n`],
		["a checkouts entry", (n) => `[checkouts."${n}"]\n${ENTRY}`],
		["a bundles entry", (n) => `[bundles."${n}"]\npath = "p"\n`],
		["a references entry", (n) => `[references."${n}"]\nrepo = "o/n"\n`],
		["a table inside a valid entry", (n) => `[checkouts.shared."${n}"]\nk = "v"\n`],
	];

	it.effect("never crashes, never touches a prototype, and treats the project file the same way", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				for (const name of NAMES) {
					for (const [label, build] of documents) {
						const where = `${label} named ${name}`;
						yield* writeTree(dir, { "okfit.toml": PROJECT, "okfit.local.toml": build(name) });
						const local = yield* outcomeAt(dir);
						assert.notStrictEqual(local.tag, "DEFECT", `local: ${where}`);
						assert.isUndefined(({} as Record<string, unknown>).k, where);
						assert.isUndefined(({} as Record<string, unknown>).repo, where);
						if (local.resolved !== undefined && Option.isSome(local.resolved.localConfig)) {
							const overlay = Option.getOrThrow(local.resolved.localConfig);
							assert.strictEqual(Object.getPrototypeOf(overlay), Object.prototype, where);
							assert.isFalse(Object.hasOwn(overlay, "__proto__"), where);
							for (const table of [overlay.checkouts, overlay.bundles, overlay.references, overlay.extensions]) {
								if (table !== undefined) assert.strictEqual(Object.getPrototypeOf(table), Object.prototype, where);
							}
							assert.strictEqual(typeof (overlay as Record<string, unknown>).constructor, "function", where);
							assert.isFalse(Object.hasOwn(overlay, "constructor"), where);
							assert.isFalse(Object.hasOwn(overlay, "toString"), where);
						}
						// parity: the same text in the PROJECT file is no crash either
						yield* writeTree(dir, { "okfit.toml": `${PROJECT}\n${build(name)}`, "okfit.local.toml": "" });
						const project = yield* outcomeAt(dir);
						assert.notStrictEqual(project.tag, "DEFECT", `project: ${where}`);
						assert.isUndefined(({} as Record<string, unknown>).k, where);
					}
				}
			}),
		),
	);
});

describe("the local overlay, further", () => {
	it.effect("a local file that does not parse is not read under --no-local", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, { "okfit.toml": PROJECT, "okfit.local.toml": "this is = = not toml\n" });
				const skipped = yield* outcomeAt(dir, true);
				assert.strictEqual(skipped.tag, "ok");
			}),
		),
	);

	it.effect("an entry only the local file declares is declaredIn local", () =>
		withDir("okfit-partial-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": PROJECT,
					"okfit.local.toml": '[checkouts.mine]\nrepo = "o/mine"\npath = "mine"\n',
				});
				const resolved = yield* resolveAt(dir);
				const set = yield* resolveBundleSet(resolved).pipe(
					Effect.provide(Layer.merge(TestPlatform, gitAnswering(undefined))),
				);
				assert.strictEqual(set.checkouts.find((c) => c.name === "mine")?.declaredIn, "local");
				assert.strictEqual(set.checkouts.find((c) => c.name === "shared")?.declaredIn, "project");
			}),
		),
	);

	it.effect(
		"describesOwnBundle reads a partial local file: a lone [bundle] name counts, a lone [bundle_set] does not",
		() =>
			withDir("okfit-partial-", (dir) =>
				Effect.gen(function* () {
					// a partial [bundle] over the project's own [bundle]
					yield* writeTree(dir, {
						"okfit.toml": '[bundle]\npath = "okf"\nprofile = "none"\n',
						"okfit.local.toml": '[bundle]\nname = "xx"\n',
					});
					const named = yield* resolveAt(dir);
					assert.isTrue(describesOwnBundle(named));
					assert.strictEqual(named.config.bundle?.name, "xx");
					assert.strictEqual(named.config.bundle?.path, "okf");
					// a [bundle] only the local file declares, holding just a name, is complete (path has a default)
					yield* writeTree(dir, { "okfit.toml": 'profile = "none"\n', "okfit.local.toml": '[bundle]\nname = "xx"\n' });
					assert.isTrue(describesOwnBundle(yield* resolveAt(dir)));
					// a lone [bundle_set] describes no bundle of its own
					yield* writeTree(dir, {
						"okfit.toml": 'profile = "none"\n',
						"okfit.local.toml": '[bundle_set]\ndiscover = ["*/okfit.toml"]\n',
					});
					assert.isFalse(describesOwnBundle(yield* resolveAt(dir)));
				}),
			),
	);
});
