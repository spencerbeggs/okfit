// A name the kit's `ConfigMerge.deep` drops (`constructor`, `prototype`, `__proto__`) is refused when it keys an entry of
// a name-keyed table, in a project file alone and in a project file beside a local one, so a config never loses an entry
// only when a local file appears.

import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { TomlCodec } from "@effected/config-file/toml";
import { Effect, Runtime } from "effect";
import { RESERVED_CONFIG_NAMES, reservedNames } from "../../src/config/reserved.js";
import { withDir } from "../utils/git.js";
import { tryResolvedAt, writeTree } from "../utils/set.js";

/** One name-keyed table, as a TOML snippet holding an entry called `name`, and what its entries are called. */
const TABLES: ReadonlyArray<{
	readonly kind: string;
	readonly table: string;
	readonly toml: (name: string) => string;
}> = [
	{ kind: "checkout", table: "checkouts", toml: (n) => `[checkouts.${n}]\nrepo = "o/r"\npath = "x"\n` },
	{ kind: "bundle", table: "bundles", toml: (n) => `[bundles.${n}]\npath = "x"\n` },
	{ kind: "reference", table: "references", toml: (n) => `[references.${n}]\nrepo = "o/r"\n` },
	{ kind: "type", table: "types", toml: (n) => `[types.${n}]\ndescription = "d"\n` },
	{ kind: "tag", table: "tags", toml: (n) => `[tags.${n}]\ndescription = "d"\n` },
	{
		kind: "field",
		table: "types.Note.fields",
		toml: (n) => `[types.Note]\ndescription = "d"\n[types.Note.fields.${n}]\ndescription = "d"\n`,
	},
	{
		kind: "value",
		table: "types.Note.fields.f.values",
		toml: (n) =>
			`[types.Note]\ndescription = "d"\n[types.Note.fields.f]\ndescription = "d"\n[types.Note.fields.f.values]\n${n} = "d"\n`,
	},
];

const BASE = '[bundle]\npath = "okf"\nprofile = "none"\n';

describe("reservedNames", () => {
	it.effect("pins the three names, and that the TOML parser keeps `__proto__` as an own key, so it is found", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual([...RESERVED_CONFIG_NAMES], ["constructor", "prototype", "__proto__"]);
			const parsed = yield* TomlCodec.parse('[tags.__proto__]\ndescription = "d"\n[tags.fine]\ndescription = "d"\n');
			const tags = (parsed as { tags: object }).tags;
			assert.deepStrictEqual(Object.getOwnPropertyNames(tags), ["__proto__", "fine"]);
			assert.deepStrictEqual(reservedNames(parsed), [{ table: "tags", name: "__proto__", kind: "tag" }]);
		}),
	);

	it("finds each table kind and nothing in a clean document", () => {
		for (const { table, kind } of TABLES) {
			const path = table.split(".");
			const doc: Record<string, unknown> = {};
			let cursor = doc;
			for (const key of path) {
				const next: Record<string, unknown> = {};
				cursor[key] = next;
				cursor = next;
			}
			Object.defineProperty(cursor, "constructor", { value: {}, enumerable: true });
			assert.deepStrictEqual(reservedNames(doc), [{ table, name: "constructor", kind }], table);
		}
		assert.deepStrictEqual(
			reservedNames({ checkouts: { shared: {} }, lint: { constructor: "off" }, extensions: { constructor: 1 } }),
			[],
		);
		assert.deepStrictEqual(reservedNames("not a table"), []);
	});
});

describe("config loading refuses a reserved name", () => {
	for (const reserved of RESERVED_CONFIG_NAMES) {
		for (const { kind, table, toml } of TABLES) {
			it.effect(`${reserved} as a ${kind} (${table}): refused in the project file, alone and beside a local file`, () =>
				withDir("okfit-reserved-", (dir) =>
					Effect.gen(function* () {
						// control: the same table with an ordinary name resolves, alone and with a local file
						yield* writeTree(dir, { "okfit.toml": BASE + toml("fine") });
						yield* tryResolvedAt(dir);
						yield* writeTree(dir, { "okfit.local.toml": "" });
						yield* tryResolvedAt(dir);
						yield* Effect.promise(() => import("node:fs/promises").then((fs) => fs.rm(join(dir, "okfit.local.toml"))));

						// `__proto__` does not even reach the check in a table whose names have a pattern (checkouts, bundles,
						// references: lower-case letters, digits, hyphens): the schema refuses it first, as a malformed config
						if (reserved === "__proto__" && ["checkout", "bundle", "reference"].includes(kind)) {
							yield* writeTree(dir, { "okfit.toml": BASE + toml(reserved) });
							const refused = yield* Effect.flip(tryResolvedAt(dir));
							assert.strictEqual((refused as { _tag: string })._tag, "ConfigValidationError");
							return;
						}

						// alone
						yield* writeTree(dir, { "okfit.toml": BASE + toml(reserved) });
						yield* Effect.promise(() =>
							import("node:fs/promises").then((fs) => fs.rm(join(dir, "okfit.local.toml"), { force: true })),
						);
						const alone = yield* Effect.flip(tryResolvedAt(dir));
						assert.strictEqual((alone as { _tag: string })._tag, "BundleSetConfigError");
						assert.include(
							alone.message,
							`${join(dir, "okfit.toml")}: the name "${reserved}" cannot be used for a ${kind} (config merging drops keys with this name); rename it`,
						);
						assert.strictEqual((alone as { [Runtime.errorExitCode]?: number })[Runtime.errorExitCode], 64);

						// beside a local file
						yield* writeTree(dir, { "okfit.local.toml": "" });
						const beside = yield* Effect.flip(tryResolvedAt(dir));
						assert.include(
							beside.message,
							`the name "${reserved}" cannot be used for a ${kind} (config merging drops keys with this name); rename it`,
						);

						// in the local file, the project file clean
						yield* writeTree(dir, { "okfit.toml": BASE + toml("fine"), "okfit.local.toml": toml(reserved) });
						const local = yield* Effect.flip(tryResolvedAt(dir));
						assert.include(
							local.message,
							`${join(dir, "okfit.local.toml")}: the name "${reserved}" cannot be used for a ${kind} (config merging drops keys with this name); rename it`,
						);
					}),
				),
			);
		}
	}
});

describe("config loading names every reserved name in the file", () => {
	it.effect("a checkout, a tag and a type so named are all reported in one error, with the reason", () =>
		withDir("okfit-reserved-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": `${BASE}[checkouts.constructor]\nrepo = "o/r"\npath = "x"\n[tags.prototype]\ndescription = "d"\n[types.__proto__]\ndescription = "d"\n`,
				});
				const error = yield* Effect.flip(tryResolvedAt(dir));
				assert.strictEqual((error as { _tag: string })._tag, "BundleSetConfigError");
				const { message } = error;
				for (const part of [
					'the name "constructor" cannot be used for a checkout',
					'the name "prototype" cannot be used for a tag',
					'the name "__proto__" cannot be used for a type',
					"(config merging drops keys with this name); rename each",
					"[checkouts.constructor]",
					"[tags.prototype]",
					"[types.__proto__]",
				]) {
					assert.include(message, part);
				}
			}),
		),
	);
});
