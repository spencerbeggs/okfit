import { assert, describe, it } from "@effect/vitest";
import type { MemoryFileSystemFaults } from "@effected/memfs";
import { MemoryFileSystem } from "@effected/memfs";
import { Bundle, OkfitConfig } from "@okfit/core";
import { DateTime, Deferred, Effect, Exit, Fiber, FileSystem, Option } from "effect";
import { TestClock } from "effect/testing";
import type { RenderedDiagnostic } from "../../src/render/sort.js";
import type { RevalidateOptions } from "../../src/session/BundleSession.js";
import { BundleSession } from "../../src/session/BundleSession.js";
import type { ReferenceContext } from "../../src/validate/references.js";
import { UNDECLARED_PROJECT, V02_PROJECT, V03_PROJECT } from "../fixtures/bundles.js";
import {
	ROOT,
	SEED,
	linkOutOnSecondOpen,
	moduleConcept,
	mountProject,
	sessionConfig,
	sessionPlatform,
	sourceOf,
} from "../utils/bundle.js";
import { heldRealPath } from "../utils/engine.js";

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
			// the git-ignored local overlay beside each name reloads the config too
			assert.isTrue((yield* session.watchedFilesChanged(["/repo/.okfit.local.toml"])).configChanged);
			assert.isTrue((yield* session.watchedFilesChanged(["/repo/okfit.local.toml"])).configChanged);
			assert.isTrue((yield* session.watchedFilesChanged(["/repo/.config/okfit.local.toml"])).configChanged);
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

	it.effect(
		"a bundle that cannot load fails the revalidate with a typed BundleLoadError and keeps the last result",
		() =>
			Effect.gen(function* () {
				const session = yield* make();
				const first = yield* session.revalidate(edit);
				const fs = yield* FileSystem.FileSystem;
				yield* fs.remove(ROOT, { recursive: true });
				const error = yield* Effect.flip(session.revalidate(edit));
				// One member of the `BundleLoadError` union: a typed failure on the error channel, never a defect.
				assert.strictEqual(error._tag, "BundleRootNotFoundError");
				// The failure leaves what the session last published: the bundle, its signals and its graph are still there.
				assert.strictEqual(Option.getOrThrow(yield* session.bundle()), first.bundle);
				assert.strictEqual(Option.getOrThrow(yield* session.signals()).size, first.bundle.concepts.size);
				assert.isTrue(Option.isSome(yield* session.graph()));
			}).pipe(Effect.provide(sessionPlatform(SEED))),
	);

	it.effect("a revalidate interrupted mid-step publishes nothing: the next one reports the change exactly once", () => {
		const { faults, arrived, gate } = heldRealPath(`${ROOT}/b.md`);
		return Effect.gen(function* () {
			gate.armed = false;
			const session = yield* make();
			yield* session.revalidate(edit);
			yield* session.open(`${ROOT}/a.md`, moduleConcept("A", "See [C](c.md)."));
			gate.armed = true;
			// The step is held on b.md's first read, after it has read a.md's broken link.
			const held = yield* Effect.forkChild(session.revalidate(edit));
			yield* Deferred.await(arrived);
			yield* Fiber.interrupt(held);
			const again = yield* session.revalidate(edit);
			assert.deepStrictEqual([...again.changed.keys()], ["a.md"]);
			assert.deepStrictEqual(codesOf(again.changed, "a.md"), ["broken-links"]);
			// Non-vacuity: a revalidate that follows reports nothing new, so the first report was the only one.
			assert.deepStrictEqual([...(yield* session.revalidate(edit)).changed.keys()], []);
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

describe("BundleSession references", () => {
	const referring = {
		[`${ROOT}/a.md`]: "---\ntype: Module\ntitle: A\nresource: shared:x.md\n---\n\n# A\n\nBody.\n",
	};
	const context: ReferenceContext = {
		references: new Map([
			["shared", { name: "shared", repo: "acme/knowledge", path: "", local: Option.none(), missing: false }],
		]),
		loaded: new Map(),
		localOnly: new Set(),
		declaredIn: "project",
	};
	const referenceCodes = (result: {
		readonly current: ReadonlyMap<string, ReadonlyArray<{ readonly code: string }>>;
	}) =>
		[...result.current.values()]
			.flat()
			.filter((d) => d.code.startsWith("reference-"))
			.map((d) => d.code);

	it.effect("a revalidate given a reference context reports the reference lints", () =>
		Effect.gen(function* () {
			const session = yield* make();
			const result = yield* session.revalidate({ ...full, references: context });
			assert.deepStrictEqual(referenceCodes(result), ["reference-not-mounted"]);
		}).pipe(Effect.provide(sessionPlatform(referring))),
	);

	it.effect("a revalidate without one reports none (control)", () =>
		Effect.gen(function* () {
			const session = yield* make();
			assert.deepStrictEqual(referenceCodes(yield* session.revalidate(full)), []);
		}).pipe(Effect.provide(sessionPlatform(referring))),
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

	it.effect("a Markdown file that links out after the load is reported, not skipped", () =>
		Effect.gen(function* () {
			const seed = { ...mountProject(V02_PROJECT), "/outside/x.md": "# Outside\n" };
			const swap = linkOutOnSecondOpen("/repo/okf/README.md");
			const out = (faults: Parameters<typeof sessionPlatform>[1]) =>
				Effect.gen(function* () {
					swap.arm(yield* FileSystem.FileSystem);
					const session = yield* migrating();
					const { current } = yield* session.revalidate(edit);
					return migrateOf(current, "README.md").map((d) => d.code);
				}).pipe(Effect.provide(sessionPlatform(seed, faults)));
			assert.deepStrictEqual(yield* out(swap.faults), ["markdown-links-out"]);
			assert.deepStrictEqual(yield* out(undefined), []);
		}),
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

	/** README reads (the typeless non-concept file) one run of `program` makes over `seed`. */
	const readmeReads = <A, E, R>(seed: typeof V02_PROJECT, program: Effect.Effect<A, E, R>) => {
		const readme = `${ROOT}/README.md`;
		const reads = { count: 0 };
		const count = (file: string) => {
			if (file === readme) reads.count++;
			return undefined;
		};
		// The confined reads (`readConfinedBytes`) open the file.
		const faults: MemoryFileSystemFaults = { readFileString: count, readFile: count, open: count };
		return program.pipe(
			Effect.provide(sessionPlatform(mountProject(seed), faults)),
			Effect.map((value) => ({ value, count: reads.count })),
		);
	};

	it.effect("without migrationTarget, or for a current bundle, the session reads no extra Markdown", () =>
		Effect.gen(function* () {
			const load = yield* readmeReads(V02_PROJECT, Bundle.load({ root: ROOT }).pipe(Effect.flatMap(() => Effect.void)));
			const plain = yield* readmeReads(
				V02_PROJECT,
				Effect.gen(function* () {
					const session = yield* migrating(undefined);
					return anyMigrate((yield* session.revalidate(edit)).current);
				}),
			);
			assert.deepStrictEqual(plain.value, []);
			assert.strictEqual(plain.count, load.count);
			const current = yield* readmeReads(
				V03_PROJECT,
				Effect.gen(function* () {
					const session = yield* migrating();
					return anyMigrate((yield* session.revalidate(edit)).current);
				}),
			);
			assert.deepStrictEqual(current.value, []);
			assert.strictEqual(current.count, load.count);
			// Control: an older bundle with a target does read it again.
			const older = yield* readmeReads(
				V02_PROJECT,
				Effect.gen(function* () {
					const session = yield* migrating();
					return anyMigrate((yield* session.revalidate(edit)).current);
				}),
			);
			assert.isAbove(older.count, load.count);
		}),
	);

	it.effect("a root index that appears or goes changes the version finding's fix, and the diff republishes it", () =>
		Effect.gen(function* () {
			// missing-index off, so the version finding is the only entry on index.md and only its fix differs.
			const session = yield* BundleSession.make({
				root: ROOT,
				projectRoot: "/repo",
				config: sessionConfig(),
				profile: Option.none(),
				migrationTarget: "0.3",
			});
			const first = yield* session.revalidate(edit);
			assert.strictEqual(migrateOf(first.current, "index.md")[0]?.fix, undefined);
			yield* session.open(`${ROOT}/index.md`, "# Acme\n");
			const withIndex = yield* session.revalidate(edit);
			assert.strictEqual(migrateOf(withIndex.changed, "index.md")[0]?.fix, "okf-version");
			yield* session.close(`${ROOT}/index.md`);
			const back = yield* session.revalidate(edit);
			assert.strictEqual(migrateOf(back.changed, "index.md")[0]?.fix, undefined);
			assert.strictEqual(migrateOf(back.changed, "index.md")[0]?.code, "okf-version-undeclared");
		}).pipe(
			Effect.provide(
				sessionPlatform(
					mountProject(Object.fromEntries(Object.entries(UNDECLARED_PROJECT).filter(([f]) => f !== "okf/index.md"))),
				),
			),
		),
	);

	it.effect(
		"a non-string okf_version is declared as its JSON text, which is unparsable: no report, core flags it",
		() =>
			Effect.gen(function* () {
				const session = yield* migrating();
				const { current } = yield* session.revalidate(edit);
				assert.deepStrictEqual(anyMigrate(current), []);
				assert.isTrue((current.get("index.md") ?? []).some((d) => d.code === "index-metadata-invalid"));
			}).pipe(
				Effect.provide(
					sessionPlatform(
						mountProject({
							...UNDECLARED_PROJECT,
							"okf/index.md": "---\nokf_version: [0, 3]\ntitle: Acme\n---\n\n# Acme\n",
						}),
					),
				),
			),
	);

	it.effect("a root index symlinked out of the bundle is not read: the version finding has no usable index", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const { current } = yield* session.revalidate(edit);
			assert.deepStrictEqual(
				migrateOf(current, "index.md").map((d) => [d.code, d.fix]),
				[["okf-version-undeclared", undefined]],
			);
		}).pipe(
			Effect.provide(
				sessionPlatform({
					...mountProject(Object.fromEntries(Object.entries(UNDECLARED_PROJECT).filter(([f]) => f !== "okf/index.md"))),
					"/elsewhere/index.md": '---\nokf_version: "0.2"\n---\n\n# Out\n',
					[`${ROOT}/index.md`]: MemoryFileSystem.symlink("/elsewhere/index.md"),
				}),
			),
		),
	);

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

	it.effect("a root-only link typed into another open buffer after the settle holds the version fix", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			const fs = yield* FileSystem.FileSystem;
			yield* fs.writeFileString(`${ROOT}/modules/notes.md`, "# Notes\n");
			const widget = yield* fs.readFileString(WIDGET);
			const version = { files: ["index.md"], only: ["okf-version" as const], now };
			yield* session.revalidate(edit);
			// Control: nothing root-only anywhere, so the narrowed plan declares the version.
			const before = Option.getOrThrow(yield* session.planMigration(version));
			assert.deepStrictEqual(
				before.edits.map((e) => e.path),
				["index.md"],
			);
			// Two other open buffers gain a root-only link after the revalidate has settled: a concept and a non-concept.
			yield* session.open(WIDGET, `${widget.trimEnd()}\n\nSee [revenue](metrics/revenue.md).\n`);
			const concept = Option.getOrThrow(yield* session.planMigration(version));
			assert.deepStrictEqual(concept.edits, []);
			yield* session.close(WIDGET);
			yield* session.open(`${ROOT}/modules/notes.md`, "# Notes\n\nSee [revenue](metrics/revenue.md).\n");
			const plan = Option.getOrThrow(yield* session.planMigration(version));
			assert.deepStrictEqual(plan.edits, []);
			assert.isTrue(plan.refused.some((r) => r.file === "index.md" && r.reason.includes("still resolve only")));
		}).pipe(Effect.provide(sessionPlatform(mountProject({ ...V03_PROJECT, "okf/index.md": V02_INDEX })))),
	);

	it.effect("planMigration gives one edit for the root index even when it holds a link", () =>
		Effect.gen(function* () {
			const session = yield* migrating();
			yield* session.revalidate(edit);
			const plan = Option.getOrThrow(yield* session.planMigration({ now }));
			const forIndex = plan.edits.filter((e) => e.path === "index.md");
			assert.strictEqual(forIndex.length, 1);
			assert.include(forIndex[0]?.text ?? "", "okf_version: '0.3'");
			assert.include(forIndex[0]?.text ?? "", "* [Revenue](metrics/revenue.md)");
		}).pipe(Effect.provide(sessionPlatform(FIXTURE))),
	);

	it.effect("planMigration is None with no migrationTarget or a current bundle, and needs no revalidate first", () =>
		Effect.gen(function* () {
			const without = yield* migrating(undefined);
			yield* without.revalidate(edit);
			assert.isTrue(Option.isNone(yield* without.planMigration({ now })));
			const fresh = yield* migrating();
			assert.isTrue(Option.isSome(yield* fresh.planMigration({ now })));
			yield* fresh.revalidate(edit);
			assert.isTrue(Option.isSome(yield* fresh.planMigration({ now })));
			yield* fresh.open(`${ROOT}/index.md`, V03_INDEX);
			yield* fresh.revalidate(edit);
			assert.isTrue(Option.isNone(yield* fresh.planMigration({ now })));
		}).pipe(Effect.provide(sessionPlatform(FIXTURE))),
	);
});
