import { assert, describe, it } from "@effect/vitest";
import type { BundleEntry } from "@okfit/engine";
import { Effect, Option, Path } from "effect";
import type { ProjectSet } from "../../src/internal/bundle-set.js";
import { actingBundles, bundleHeading, documentBundle, publicationHolder } from "../../src/internal/bundle-set.js";
import { ValidateUsageError } from "../../src/internal/validate-usage.js";
import { entryOf } from "../utils/entry.js";
import { withBundle } from "../utils/picker.js";
import { TestPlatform } from "../utils/platform.js";

/** The slice of a project these helpers read: the set's bundles, the selection and whether `--bundle` was given. */
/** No control character, bidi override or line break survives in `text`. */
const isClean = (text: string): boolean =>
	[...text].every((char) => {
		const code = char.codePointAt(0) ?? 0;
		return code > 0x1f && code !== 0x7f && code !== 0x202e;
	});

const projectOf = (
	bundles: ReadonlyArray<BundleEntry>,
	options: { readonly named?: string; readonly empty?: boolean } = {},
): ProjectSet => {
	const named = options.named === undefined ? undefined : bundles.find((entry) => entry.name === options.named);
	return {
		set: {
			bundles,
			checkouts: [],
			projectRoot: "/work",
			config: { extensions: {} },
		},
		resolved: { configPath: "/work/okfit.toml" },
		selected: named === undefined ? bundles : [named],
		named: named !== undefined,
		own: Option.none(),
	} as unknown as ProjectSet;
};

const publication = (title: string): string => `---\ntype: Publication\ntitle: ${title}\n---\n\n# ${title}\n`;
const module = (title: string): string => `---\ntype: Module\ntitle: ${title}\n---\n\n# ${title}\n`;

const reasonOf = <A, R>(effect: Effect.Effect<A, ValidateUsageError, R>) =>
	Effect.map(Effect.flip(effect), (error) => {
		assert.instanceOf(error, ValidateUsageError);
		return error.reason;
	});

describe("bundleHeading", () => {
	const set = projectOf([]).set;

	it.effect("prints an ordinary bundle as it always did", () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const entry = entryOf("/work/okf", "read-write", { name: "kb" });
			assert.strictEqual(bundleHeading(set, entry, path), "bundle kb (okf)");
		}).pipe(Effect.provide(Path.layer)),
	);

	it.effect("prints a hostile name and path on one clean line", () =>
		Effect.gen(function* () {
			const path = yield* Path.Path;
			const hostile = `evil${String.fromCharCode(0x1b)}[31m${String.fromCodePoint(0x202e)}\nforged\u2028second`;
			const entry = entryOf(`/work/${hostile}`, "read-write", { name: hostile });
			const heading = bundleHeading(set, entry, path);
			assert.isTrue(isClean(heading));
			assert.notInclude(heading, "\u2028");
			assert.include(heading, "forged");
			assert.isTrue(heading.startsWith("bundle evil"));
		}).pipe(Effect.provide(Path.layer)),
	);
});

describe("actingBundles", () => {
	const a = entryOf("/work/a", "read-write", { name: "a" });
	const b = entryOf("/work/b", "read", { name: "b" });
	const gone = entryOf("/work/gone", "read-write", { name: "gone", state: "not-mounted" });

	it.effect("with --bundle gives that bundle alone", () =>
		Effect.gen(function* () {
			const entries = yield* actingBundles(projectOf([a, b], { named: "b" }), "/work");
			assert.deepStrictEqual(
				entries.map((entry) => entry.name),
				["b"],
			);
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("with --bundle naming a bundle that is not present is a usage error", () =>
		Effect.gen(function* () {
			assert.strictEqual(
				yield* reasonOf(actingBundles(projectOf([a, gone], { named: "gone" }), "/work")),
				'bundle "gone" is not mounted here (not-mounted)',
			);
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("without --bundle gives every present bundle in set order and leaves out one that is not mounted", () =>
		Effect.gen(function* () {
			const entries = yield* actingBundles(projectOf([a, gone, b]), "/work");
			assert.deepStrictEqual(
				entries.map((entry) => entry.name),
				["a", "b"],
			);
		}).pipe(Effect.provide(TestPlatform)),
	);

	it.effect("with no present bundle is the usage error of a command that has nothing to act on", () =>
		Effect.gen(function* () {
			assert.strictEqual(
				yield* reasonOf(actingBundles(projectOf([gone]), "/work")),
				"no bundle of this project is mounted",
			);
		}).pipe(Effect.provide(TestPlatform)),
	);
});

describe("publicationHolder", () => {
	it.effect("finds the one bundle whose concept at the id is a Publication", () =>
		withBundle([["publications/readme.md", publication("Readme")]], (rootA) =>
			withBundle([["publications/other.md", publication("Other")]], (rootB) =>
				Effect.gen(function* () {
					const a = entryOf(rootA, "read-write", { name: "a" });
					const b = entryOf(rootB, "read-write", { name: "b" });
					const holder = yield* publicationHolder(projectOf([a, b]), "publications/other", "/work");
					assert.strictEqual(holder.name, "b");
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);

	it.effect("ignores a same-named concept of another type", () =>
		withBundle([["publications/readme.md", module("Readme")]], (rootA) =>
			withBundle([["publications/readme.md", publication("Readme")]], (rootB) =>
				Effect.gen(function* () {
					const a = entryOf(rootA, "read-write", { name: "a" });
					const b = entryOf(rootB, "read-write", { name: "b" });
					const holder = yield* publicationHolder(projectOf([a, b]), "publications/readme", "/work");
					assert.strictEqual(holder.name, "b");
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);

	it.effect("is held by no bundle when the only concept at the id is not a Publication", () =>
		withBundle([["publications/readme.md", module("Readme")]], (rootA) =>
			withBundle([["other.md", module("Other")]], (rootB) =>
				Effect.gen(function* () {
					const a = entryOf(rootA, "read-write", { name: "a" });
					const b = entryOf(rootB, "read-write", { name: "b" });
					assert.strictEqual(
						yield* reasonOf(publicationHolder(projectOf([a, b]), "publications/readme", "/work")),
						"publications/readme is held by no bundle",
					);
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);

	it.effect("refuses an id two bundles hold as Publications, naming both", () =>
		withBundle([["publications/readme.md", publication("Readme")]], (rootA) =>
			withBundle([["publications/readme.md", publication("Readme")]], (rootB) =>
				Effect.gen(function* () {
					const a = entryOf(rootA, "read-write", { name: "a" });
					const b = entryOf(rootB, "read-write", { name: "b" });
					assert.strictEqual(
						yield* reasonOf(publicationHolder(projectOf([a, b]), "publications/readme", "/work")),
						"publications/readme is held by bundles a, b; name one with --bundle",
					);
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);

	it.effect("with --bundle gives that bundle and reads no other", () =>
		withBundle([["publications/readme.md", publication("Readme")]], (rootA) =>
			Effect.gen(function* () {
				const a = entryOf(rootA, "read-write", { name: "a" });
				const b = entryOf("/nowhere/at/all", "read-write", { name: "b" });
				const holder = yield* publicationHolder(projectOf([a, b], { named: "a" }), "publications/readme", "/work");
				assert.strictEqual(holder.name, "a");
			}).pipe(Effect.provide(TestPlatform)),
		),
	);

	it.effect("prints a hostile bundle name on one clean line", () =>
		withBundle([["publications/readme.md", publication("Readme")]], (rootA) =>
			withBundle([["publications/readme.md", publication("Readme")]], (rootB) =>
				Effect.gen(function* () {
					const hostile = `evil\u001b[31m${String.fromCodePoint(0x202e)}\nforged`;
					const a = entryOf(rootA, "read-write", { name: hostile });
					const b = entryOf(rootB, "read-write", { name: "b" });
					const reason = yield* reasonOf(publicationHolder(projectOf([a, b]), "publications/readme", "/work"));
					assert.isTrue(isClean(reason));
					assert.include(reason, "forged");
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);
});

describe("documentBundle", () => {
	it.effect("resolves to the one bundle that has the file", () =>
		withBundle([["decisions/a.md", module("A")]], (rootA) =>
			withBundle([["decisions/b.md", module("B")]], (rootB) =>
				Effect.gen(function* () {
					const a = entryOf(rootA, "read-write", { name: "a" });
					const b = entryOf(rootB, "read-write", { name: "b" });
					const found = yield* documentBundle(projectOf([a, b]), "decisions/b.md", "/work");
					assert.strictEqual(found.name, "b");
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);

	it.effect("refuses a path no bundle holds", () =>
		withBundle([["decisions/a.md", module("A")]], (rootA) =>
			withBundle([["decisions/b.md", module("B")]], (rootB) =>
				Effect.gen(function* () {
					const a = entryOf(rootA, "read-write", { name: "a" });
					const b = entryOf(rootB, "read-write", { name: "b" });
					assert.strictEqual(
						yield* reasonOf(documentBundle(projectOf([a, b]), "decisions/z.md", "/work")),
						"--document decisions/z.md matches no bundle; name one with --bundle",
					);
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);

	it.effect("refuses a path two bundles hold", () =>
		withBundle([["decisions/x.md", module("X")]], (rootA) =>
			withBundle([["decisions/x.md", module("X")]], (rootB) =>
				Effect.gen(function* () {
					const a = entryOf(rootA, "read-write", { name: "a" });
					const b = entryOf(rootB, "read", { name: "b" });
					assert.strictEqual(
						yield* reasonOf(documentBundle(projectOf([a, b]), "decisions/x.md", "/work")),
						"--document decisions/x.md matches bundles a, b; name one with --bundle",
					);
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);

	it.effect("refuses a path that leaves the bundle", () =>
		withBundle([["decisions/x.md", module("X")]], (rootA) =>
			Effect.gen(function* () {
				const a = entryOf(rootA, "read-write", { name: "a" });
				assert.strictEqual(
					yield* reasonOf(documentBundle(projectOf([a]), "../escape.md", "/work")),
					"--document ../escape.md matches no bundle; name one with --bundle",
				);
			}).pipe(Effect.provide(TestPlatform)),
		),
	);

	it.effect("with --bundle uses that bundle even when the file is in the other", () =>
		withBundle([["decisions/a.md", module("A")]], (rootA) =>
			withBundle([["decisions/b.md", module("B")]], (rootB) =>
				Effect.gen(function* () {
					const a = entryOf(rootA, "read-write", { name: "a" });
					const b = entryOf(rootB, "read-write", { name: "b" });
					const found = yield* documentBundle(projectOf([a, b], { named: "a" }), "decisions/b.md", "/work");
					assert.strictEqual(found.name, "a");
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);

	it.effect("prints hostile bundle names on one clean line", () =>
		withBundle([["decisions/x.md", module("X")]], (rootA) =>
			withBundle([["decisions/x.md", module("X")]], (rootB) =>
				Effect.gen(function* () {
					const hostile = `evil\u001b[31m${String.fromCodePoint(0x202e)}\nforged`;
					const a = entryOf(rootA, "read-write", { name: hostile });
					const b = entryOf(rootB, "read-write", { name: "b" });
					const reason = yield* reasonOf(documentBundle(projectOf([a, b]), "decisions/x.md", "/work"));
					assert.isTrue(isClean(reason));
					assert.include(reason, "forged");
				}).pipe(Effect.provide(TestPlatform)),
			),
		),
	);
});
