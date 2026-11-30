// A config key named like a member of `Object.prototype` is ordinary data: the kit's config merge keeps own
// `__proto__`, `constructor` and `prototype` keys, so a checkout, bundle, reference, type, tag, field or enum value so
// named resolves from the project file, the local file and both, and no prototype is touched on the way.

import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { resolveBundleSet } from "../../src/config/set.js";
import { withDir } from "../utils/git.js";
import { TestPlatform } from "../utils/platform.js";
import { gitAnswering, resolvedAt, writeTree } from "../utils/set.js";

const BASE = '[bundle]\npath = "okf"\nprofile = "none"\n\n';

const entries = (name: string) =>
	`[checkouts.${name}]\nrepo = "o/${name}"\npath = "c-${name}"\nkind = "clone"\n\n` +
	`[bundles.${name}]\npath = "b-${name}"\n\n` +
	`[references.${name}]\nrepo = "o/${name}"\n\n` +
	`[types.${name}]\ndescription = "t"\n\n[types.${name}.fields.${name}]\ndescription = "f"\n\n[types.${name}.fields.${name}.values]\n${name} = "v"\n\n` +
	`[tags.${name}]\ndescription = "g"\n`;

const NAMES = ["constructor", "prototype"] as const;

const own = (table: object | undefined, key: string) => table !== undefined && Object.hasOwn(table, key);

/** `Object.prototype` and the prototype of every table of the resolved config are what they were. */
const assertClean = (resolved: { readonly config: object }, where: string) => {
	assert.isUndefined(({} as Record<string, unknown>).polluted, where);
	assert.strictEqual(Object.getPrototypeOf(resolved.config), Object.prototype, where);
	const config = resolved.config as Record<string, unknown>;
	for (const table of [
		config.checkouts,
		config.bundles,
		config.references,
		config.types,
		config.tags,
		config.extensions,
	]) {
		if (table === undefined) continue;
		const prototype = Object.getPrototypeOf(table);
		assert.isTrue(prototype === Object.prototype || prototype === null, where);
	}
};

describe("prototype-named keys resolve like any other name", () => {
	for (const name of NAMES) {
		for (const layout of ["project", "local", "both"] as const) {
			it.effect(
				`${name}: declared in the ${layout === "both" ? "project file with a local file beside it" : `${layout} file`}`,
				() =>
					withDir("okfit-proto-", (dir) =>
						Effect.gen(function* () {
							const files: Record<string, string> =
								layout === "project"
									? { "okfit.toml": `${BASE}${entries(name)}` }
									: layout === "local"
										? { "okfit.toml": BASE, "okfit.local.toml": entries(name) }
										: {
												"okfit.toml": `${BASE}${entries(name)}`,
												"okfit.local.toml": `[checkouts.${name}]\naccess = "read"\n\n[tags.mine]\ndescription = "x"\n`,
											};
							yield* writeTree(dir, files);
							const resolved = yield* resolvedAt(dir);
							const config = resolved.config;
							assertClean(resolved, `${name}/${layout}`);
							for (const table of [config.checkouts, config.bundles, config.references, config.types, config.tags]) {
								assert.isTrue(own(table, name), `${name}/${layout}: own key`);
							}
							assert.isTrue(own(config.types?.[name]?.fields, name));
							assert.isTrue(own(config.types?.[name]?.fields?.[name]?.values, name));
							const set = yield* resolveBundleSet(resolved).pipe(
								Effect.provide(Layer.merge(TestPlatform, gitAnswering(undefined))),
							);
							const checkout = set.checkouts.find((c) => c.name === name);
							assert.isDefined(checkout, "the checkout is in the set");
							assert.strictEqual(checkout?.path, join(dir, `c-${name}`));
							assert.strictEqual(checkout?.declaredIn, layout === "local" ? "local" : "project");
							if (layout === "both") assert.strictEqual(checkout?.access, "read");
							assert.isDefined(
								set.bundles.find((b) => b.name === name),
								"the bundle is in the set",
							);
						}),
					),
			);
		}
	}

	it.effect("a name that is not declared reads as absent, never as an Object member", () =>
		withDir("okfit-proto-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": `${BASE}[checkouts.other]\nrepo = "o/other"\npath = "c"\nkind = "clone"\n`,
					"okfit.local.toml": '[checkouts.other]\naccess = "read"\n',
				});
				const resolved = yield* resolvedAt(dir);
				const set = yield* resolveBundleSet(resolved).pipe(
					Effect.provide(Layer.merge(TestPlatform, gitAnswering(undefined))),
				);
				assert.deepStrictEqual(
					set.checkouts.map((c) => c.name),
					["other"],
				);
				assert.isFalse(own(resolved.config.checkouts, "constructor"));
				assert.isFalse(own(resolved.config.types, "prototype"));
			}),
		),
	);

	it.effect(
		"a top-level [__proto__] or [constructor] table lands in extensions from either file, touching nothing",
		() =>
			withDir("okfit-proto-", (dir) =>
				Effect.gen(function* () {
					const table = (name: string) => `["${name}"]\npolluted = true\n`;
					for (const name of ["__proto__", "constructor", "prototype"]) {
						for (const files of [
							{ "okfit.toml": `${BASE}${table(name)}` },
							{ "okfit.toml": BASE, "okfit.local.toml": table(name) },
							{ "okfit.toml": `${BASE}${table(name)}`, "okfit.local.toml": table(name) },
						] as ReadonlyArray<Record<string, string>>) {
							yield* writeTree(dir, { "okfit.local.toml": "", ...files });
							const resolved = yield* resolvedAt(dir);
							assertClean(resolved, name);
							assert.isTrue(own(resolved.config.extensions, name), `${name}: kept in extensions`);
							assert.deepStrictEqual(
								Object.getOwnPropertyDescriptor(resolved.config.extensions, name)?.value,
								{ polluted: true },
								name,
							);
							yield* resolveBundleSet(resolved).pipe(
								Effect.provide(Layer.merge(TestPlatform, gitAnswering(undefined))),
							);
						}
					}
				}),
			),
	);
});
