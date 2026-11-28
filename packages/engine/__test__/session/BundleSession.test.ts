import { assert, describe, it } from "@effect/vitest";
import type { MemoryFileSystemFaults } from "@effected/memfs";
import { OkfitConfig } from "@okfit/core";
import { DateTime, Deferred, Effect, Exit, Fiber, FileSystem, Option } from "effect";
import { TestClock } from "effect/testing";
import type { RenderedDiagnostic } from "../../src/render/sort.js";
import type { RevalidateOptions } from "../../src/session/BundleSession.js";
import { BundleSession } from "../../src/session/BundleSession.js";
import { UNDECLARED_PROJECT, V02_PROJECT, V03_PROJECT } from "../fixtures/bundles.js";
import { ROOT, SEED, moduleConcept, mountProject, sessionConfig, sessionPlatform, sourceOf } from "../utils/bundle.js";

const now = DateTime.makeUnsafe("2026-09-22T00:00:00Z");
const edit: RevalidateOptions = { now, tier: "edit" };
const full: RevalidateOptions = { now, tier: "full" };
const make = (config = sessionConfig()) =>
	BundleSession.make({ root: ROOT, projectRoot: "/repo", config, profile: Option.none() });
const codesOf = (changed: ReadonlyMap<string, ReadonlyArray<{ readonly code: string }>>, file: string) =>
	changed.get(file)?.map((d) => d.code);

describe("BundleSession", () => {
	it.effect("signals() is None before a revalidate and holds every concept after", () =>
		Effect.gen(function* () {
			const session = yield* make();
			assert.isTrue(Option.isNone(yield* session.signals()));
			const { bundle } = yield* session.revalidate(edit);
			const signals = Option.getOrThrow(yield* session.signals());
			assert.deepStrictEqual([...signals.keys()].sort(), [...bundle.concepts.keys()].sort());
			assert.strictEqual(signals.size, 2);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("the first revalidate of a clean bundle reports nothing; bundle() and graph() fill in", () =>
		Effect.gen(function* () {
			const session = yield* make();
			assert.isTrue(Option.isNone(yield* session.bundle()));
			const first = yield* session.revalidate(edit);
			assert.deepStrictEqual([...first.changed.keys()], []);
			assert.strictEqual(first.bundle.concepts.size, 2);
			assert.isTrue(Option.isSome(yield* session.bundle()));
			assert.isTrue(Option.isSome(yield* session.graph()));
			assert.isDefined(session.config().types?.Module);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("a broken link introduced in A reports A; fixing it reports A -> []", () =>
		Effect.gen(function* () {
			const session = yield* make();
			yield* session.revalidate(edit);
			yield* session.open(`${ROOT}/a.md`, moduleConcept("A", "See [C](c.md)."));
			const broken = yield* session.revalidate(edit);
			assert.deepStrictEqual([...broken.changed.keys()], ["a.md"]);
			assert.deepStrictEqual(codesOf(broken.changed, "a.md"), ["broken-links"]);
			yield* session.change(`${ROOT}/a.md`, moduleConcept("A", "See [B](b.md)."));
			const fixed = yield* session.revalidate(edit);
			assert.deepStrictEqual([...fixed.changed.entries()], [["a.md", []]]);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("revalidate returns current alongside changed", () =>
		Effect.gen(function* () {
			const session = yield* make();
			yield* session.revalidate(edit);
			yield* session.open(`${ROOT}/a.md`, moduleConcept("A", "See [C](c.md)."));
			yield* session.revalidate(edit);
			yield* session.open(`${ROOT}/b.md`, moduleConcept("B", "See [Z](z.md)."));
			const second = yield* session.revalidate(edit);
			// Only b.md changed this time, but current holds every file's list, a.md's unchanged one included.
			assert.deepStrictEqual([...second.changed.keys()], ["b.md"]);
			assert.deepStrictEqual(codesOf(second.current, "a.md"), ["broken-links"]);
			assert.deepStrictEqual(codesOf(second.current, "b.md"), ["broken-links"]);
			assert.isFalse(second.current.has("c.md"));
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("a harmless change to B reports nothing, while a breaking change to B reports B (positive control)", () =>
		Effect.gen(function* () {
			const session = yield* make();
			yield* session.revalidate(edit);
			yield* session.open(`${ROOT}/b.md`, moduleConcept("B", "Reworded body, no links."));
			const harmless = yield* session.revalidate(edit);
			assert.strictEqual(harmless.changed.size, 0);
			yield* session.change(`${ROOT}/b.md`, moduleConcept("B", "See [Z](z.md)."));
			const breaking = yield* session.revalidate(edit);
			assert.deepStrictEqual([...breaking.changed.keys()], ["b.md"]);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("closing an unsaved broken document reverts to disk: A -> []", () =>
		Effect.gen(function* () {
			const session = yield* make();
			yield* session.revalidate(edit);
			yield* session.open(`${ROOT}/a.md`, moduleConcept("A", "See [C](c.md)."));
			assert.deepStrictEqual([...(yield* session.revalidate(edit)).changed.keys()], ["a.md"]);
			yield* session.close(`${ROOT}/a.md`);
			const reverted = yield* session.revalidate(edit);
			assert.deepStrictEqual([...reverted.changed.entries()], [["a.md", []]]);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("a not-open file whose link target is deleted on disk is reported", () =>
		Effect.gen(function* () {
			const session = yield* make();
			yield* session.revalidate(edit);
			const fs = yield* FileSystem.FileSystem;
			yield* fs.remove(`${ROOT}/b.md`);
			const outcome = yield* session.watchedFilesChanged([`${ROOT}/b.md`]);
			assert.isFalse(outcome.configChanged);
			const after = yield* session.revalidate(edit);
			assert.deepStrictEqual([...after.changed.keys()], ["a.md"]);
			assert.deepStrictEqual(codesOf(after.changed, "a.md"), ["broken-links"]);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("watchedFilesChanged flags each config discovery name and nothing else", () =>
		Effect.gen(function* () {
			const session = yield* make();
			assert.isTrue((yield* session.watchedFilesChanged(["/repo/.config/okfit.toml"])).configChanged);
			assert.isTrue((yield* session.watchedFilesChanged(["/repo/.okfit.toml"])).configChanged);
			assert.isTrue((yield* session.watchedFilesChanged(["/repo/okfit.toml"])).configChanged);
			assert.isFalse((yield* session.watchedFilesChanged([`${ROOT}/a.md`, "/repo/okfit.toml.bak"])).configChanged);
		}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("a slower revalidate that started on older text cannot land after a newer one", () => {
		// The first underlying `realPath` of b.md (the confined read of a file that is not open resolves it, so it
		// reaches memfs) signals `stalled` and then sleeps on the TestClock. a.md is open, so the overlay serves it
		// without touching memfs: the older run has already read a.md's older text when it stalls on b.md.
		const stalled = Deferred.makeUnsafe<void>();
		let bReads = 0;
		const faults: MemoryFileSystemFaults = {
			realPath: (file) =>
				file !== `${ROOT}/b.md` || bReads++ > 0
					? undefined
					: Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.sleep("1 second")), Effect.as(file)),
		};
		return Effect.gen(function* () {
			const session = yield* make();
			yield* session.open(`${ROOT}/a.md`, moduleConcept("A", "See [B](b.md)."));
			const older = yield* Effect.forkChild(session.revalidate(edit));
			yield* Deferred.await(stalled);
			yield* session.change(`${ROOT}/a.md`, moduleConcept("A", "NEWER See [C](c.md)."));
			const newer = yield* Effect.forkChild(session.revalidate(edit));
			// Give the newer run every chance to finish first if nothing holds it back.
			for (let i = 0; i < 100; i++) yield* Effect.yieldNow;
			yield* TestClock.adjust("1 second");
			const results = [yield* Fiber.join(older), yield* Fiber.join(newer)];
			const latest = Option.getOrThrow(yield* session.bundle());
			assert.include(sourceOf(latest, "a.md") ?? "", "NEWER");
			assert.strictEqual(results.filter((result) => result.changed.has("a.md")).length, 1);
		}).pipe(Effect.provide(sessionPlatform(SEED, faults)));
	});

	describe("provenance tier", () => {
		const legacy = `---\ntype: Module\ntitle: L\ngenerated:\n  by: human:okfit-test\n  at: 2020-01-01T00:00:00Z\n---\n\n# L\n\nBody.\n`;
		const seed = { ...SEED, [`${ROOT}/legacy.md`]: legacy };
		const driftOn = sessionConfig({ generated_at_drift: "info" });

		it.effect("tier edit skips the git walk: succeeds with Git/GitHistory doubles that die on any call", () =>
			Effect.gen(function* () {
				const session = yield* make(driftOn);
				const result = yield* session.revalidate(edit);
				assert.strictEqual(result.bundle.concepts.size, 3);
			}).pipe(Effect.provide(sessionPlatform(seed))),
		);

		it.effect("tier full reaches the git walk (positive control: the same doubles fail it)", () =>
			Effect.gen(function* () {
				const session = yield* make(driftOn);
				const exit = yield* Effect.exit(session.revalidate(full));
				assert.isTrue(Exit.isFailure(exit));
			}).pipe(Effect.provide(sessionPlatform(seed))),
		);
	});
});

describe("BundleSession configPath (#499)", () => {
	const staleSeed = {
		...SEED,
		[`${ROOT}/index.md`]: '---\nokf_version: "0.3"\n---\n\n# Index\n\n- [A](a.md)\n- [B](b.md)\n',
	};
	const staleMessage = (session: BundleSession["Service"]) =>
		session
			.revalidate(edit)
			.pipe(
				Effect.map((result) => result.current.get("")?.find((d) => d.code === "config-okf-version-stale")?.message),
			);

	it.effect("names the config file the session was given", () =>
		Effect.gen(function* () {
			const session = yield* BundleSession.make({
				root: ROOT,
				projectRoot: "/repo",
				config: { ...sessionConfig(), okf_version: "0.2" },
				profile: Option.none(),
				configPath: "/repo/okfit.toml",
			});
			const message = yield* staleMessage(session);
			assert.include(message, 'okf_version in /repo/okfit.toml is "0.2"');
		}).pipe(Effect.provide(sessionPlatform(staleSeed))),
	);

	it.effect("without a configPath the message reads 'in the config' (control)", () =>
		Effect.gen(function* () {
			const session = yield* BundleSession.make({
				root: ROOT,
				projectRoot: "/repo",
				config: { ...sessionConfig(), okf_version: "0.2" },
				profile: Option.none(),
			});
			assert.include(yield* staleMessage(session), 'okf_version in the config is "0.2"');
		}).pipe(Effect.provide(sessionPlatform(staleSeed))),
	);
});

describe("BundleSession migration report (#489)", () => {
	const migrating = (...target: readonly [] | readonly [undefined]) =>
		BundleSession.make({
			root: ROOT,
			projectRoot: "/repo",
			config: OkfitConfig.DEFAULTS,
			profile: Option.none(),
			...(target.length === 0 ? { migrationTarget: "0.3" } : {}),
		});
	type Entries = ReadonlyMap<string, ReadonlyArray<RenderedDiagnostic>>;
	const migrateOf = (current: Entries, file: string) => (current.get(file) ?? []).filter((d) => d.source === "migrate");
	const anyMigrate = (current: Entries) => [...current.keys()].filter((file) => migrateOf(current, file).length > 0);
	const FIXTURE = mountProject(V02_PROJECT);
	const WIDGET = `${ROOT}/modules/widget.md`;
	const V03_INDEX = '---\nokf_version: "0.3"\ntitle: Acme\ndescription: Acme.\nlicense: CC-BY-4.0\n---\n\n# Acme\n';
	const V02_INDEX = V03_INDEX.replace('"0.3"', '"0.2"');

	it.effect("a session with a migrationTarget reports migrate findings for an older bundle (#489)", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const { current } = yield* session.revalidate(edit);
			const version = migrateOf(current, "index.md");
			assert.deepStrictEqual(
				version.map((d) => d.code),
				["okf-version-older"],
			);
			assert.strictEqual(version[0]?.fix, "okf-version");
			const paths = migrateOf(current, "computations/revenue-ytd.md").filter((d) => d.code === "root-relative-path");
			assert.isAbove(paths.length, 0);
			assert.isTrue(paths.every((d) => d.fix === "root-relative-path"));
		}).pipe(Effect.provide(sessionPlatform(FIXTURE))),
	);

	it.effect("never for a current bundle", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const { current } = yield* session.revalidate(edit);
			assert.deepStrictEqual(anyMigrate(current), []);
		}).pipe(Effect.provide(sessionPlatform(mountProject(V03_PROJECT)))),
	);

	it.effect("a root-only link in a current bundle shows as broken-links, never as migrate", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const { current } = yield* session.revalidate(edit);
			assert.deepStrictEqual(anyMigrate(current), []);
			assert.isTrue((current.get("modules/widget.md") ?? []).some((d) => d.code === "broken-links"));
		}).pipe(
			Effect.provide(
				sessionPlatform(
					mountProject({
						...V03_PROJECT,
						"okf/modules/widget.md": (V03_PROJECT["okf/modules/widget.md"] as string).replace(
							"# Widget\n\nThe widget package.\n",
							"# Widget\n\nThe widget package. See [revenue](metrics/revenue.md).\n",
						),
					}),
				),
			),
		),
	);

	it.effect("an unparsable okf_version reads as current: no migrate entry, but core flags it", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const { current } = yield* session.revalidate(edit);
			assert.deepStrictEqual(anyMigrate(current), []);
			assert.isTrue((current.get("index.md") ?? []).some((d) => d.code === "index-metadata-invalid"));
		}).pipe(
			Effect.provide(
				sessionPlatform(
					mountProject({
						...V03_PROJECT,
						"okf/index.md": V03_PROJECT["okf/index.md"]?.replace('"0.3"', '"x.y"') as string,
					}),
				),
			),
		),
	);

	it.effect("an older bundle with nothing else to fix still shows the version finding", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const { current } = yield* session.revalidate(edit);
			const all = [...current.values()].flat().filter((d) => d.source === "migrate");
			assert.deepStrictEqual(
				all.map((d) => [d.code, d.file, d.fix]),
				[["okf-version-undeclared", "index.md", "okf-version"]],
			);
		}).pipe(
			Effect.provide(
				sessionPlatform(
					mountProject(
						Object.fromEntries(
							Object.entries(UNDECLARED_PROJECT).filter(([file]) => file !== "okf/computations/revenue-ytd.md"),
						),
					),
				),
			),
		),
	);

	it.effect("declaring 0.3 in the index.md buffer clears every migrate finding, and removing it brings them back", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const first = yield* session.revalidate(edit);
			const before = anyMigrate(first.current);
			assert.deepStrictEqual(before, ["computations/revenue-ytd.md", "index.md"]);
			yield* session.open(`${ROOT}/index.md`, V03_INDEX);
			const cleared = yield* session.revalidate(edit);
			for (const file of before) {
				const entry = cleared.changed.get(file);
				assert.isDefined(entry, file);
				assert.deepStrictEqual(
					(entry ?? []).filter((d) => d.source === "migrate"),
					[],
				);
			}
			assert.deepStrictEqual(cleared.changed.get("index.md"), []);
			assert.deepStrictEqual(anyMigrate(cleared.current), []);
			yield* session.change(`${ROOT}/index.md`, V02_INDEX);
			const back = yield* session.revalidate(edit);
			assert.deepStrictEqual(anyMigrate(back.current), before);
		}).pipe(Effect.provide(sessionPlatform(FIXTURE))),
	);

	it.effect("without migrationTarget the session reports no migrate findings and reads no extra Markdown", () => {
		const readme = `${ROOT}/README.md`;
		const reads = { count: 0 };
		const faults: MemoryFileSystemFaults = {
			readFileString: (file) => {
				if (file === readme) reads.count++;
				return undefined;
			},
			readFile: (file) => {
				if (file === readme) reads.count++;
				return undefined;
			},
			// The confined reads (`readConfinedBytes`) open the file.
			open: (file) => {
				if (file === readme) reads.count++;
				return undefined;
			},
		};
		return Effect.gen(function* () {
			const plain = yield* migrating(undefined);
			const none = yield* plain.revalidate(edit);
			assert.deepStrictEqual(anyMigrate(none.current), []);
			const loadReads = reads.count;
			const on = yield* migrating();
			const some = yield* on.revalidate(edit);
			assert.isAbove(anyMigrate(some.current).length, 0);
			// The older bundle's report reads the typeless README; the plain session's load did not (or read it fewer times).
			assert.isAbove(reads.count - loadReads, loadReads);
		}).pipe(Effect.provide(sessionPlatform(FIXTURE, faults)));
	});

	it.effect("planMigration plans over the editor's buffer, not disk", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const fs = yield* FileSystem.FileSystem;
			const disk = yield* fs.readFileString(WIDGET);
			yield* session.revalidate(edit);
			yield* session.open(WIDGET, `${disk.trimEnd()}\n\nSee [revenue](metrics/revenue.md).\n`);
			yield* session.revalidate(edit);
			const plan = Option.getOrThrow(
				yield* session.planMigration({ files: ["modules/widget.md"], only: ["root-relative-path"], now }),
			);
			assert.strictEqual(plan.edits.length, 1);
			assert.isTrue(plan.edits[0]?.text.includes("](/metrics/revenue.md)"));
			assert.strictEqual(yield* fs.readFileString(WIDGET), disk);
		}).pipe(Effect.provide(sessionPlatform(FIXTURE))),
	);

	it.effect("planMigration is None with no migrationTarget, nothing loaded, or a current bundle", () =>
		Effect.gen(function* () {
			const without = yield* migrating(undefined);
			yield* without.revalidate(edit);
			assert.isTrue(Option.isNone(yield* without.planMigration({ now })));
			const fresh = yield* migrating();
			assert.isTrue(Option.isNone(yield* fresh.planMigration({ now })));
			yield* fresh.revalidate(edit);
			assert.isTrue(Option.isSome(yield* fresh.planMigration({ now })));
			yield* fresh.open(`${ROOT}/index.md`, V03_INDEX);
			yield* fresh.revalidate(edit);
			assert.isTrue(Option.isNone(yield* fresh.planMigration({ now })));
		}).pipe(Effect.provide(sessionPlatform(FIXTURE))),
	);
});
