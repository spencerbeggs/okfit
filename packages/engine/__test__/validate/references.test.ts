import { execFileSync } from "node:child_process";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Git } from "@effected/git";
import type { Diagnostic } from "@okfit/core";
import { Bundle, OkfitConfig } from "@okfit/core";
import { GitHistory } from "@okfit/profiles";
import { DateTime, Effect, Layer, Option } from "effect";
import { selectBundles } from "../../src/config/set.js";
import { forDiagnostics } from "../../src/render/exit.js";
import { collect } from "../../src/render/sort.js";
import { lintReferences, resolveReference } from "../../src/validate/references.js";
import { lintResources } from "../../src/validate/resources.js";
import { run } from "../../src/validate/run.js";
import { runSet } from "../../src/validate/runSet.js";
import { lintUntrackedResources } from "../../src/validate/untracked.js";
import { withDir } from "../utils/git.js";
import { TestPlatform } from "../utils/platform.js";
import { contextOf, recordingPlatform, rootOf } from "../utils/references.js";
import { resolvedAt, setAt, writeTree } from "../utils/set.js";

const platform = Layer.mergeAll(Git.layer, GitHistory.layer).pipe(Layer.provideMerge(TestPlatform));
const now = DateTime.makeUnsafe("2026-09-05T00:00:00Z");
const config = OkfitConfig.merge(OkfitConfig.DEFAULTS, { extensions: {} });

const note = (extra = "", body = "Body.\n"): string =>
	`---\ntype: Note\ntitle: Idea\ndescription: An idea.\nstatus: stable\n${extra}---\n\n# Idea\n\n${body}`;

/** The reference tree: a kit bundle, the consumer's repository, a checkout, and a file next to the kit bundle. */
const TREE = {
	"kitb/index.md": "# Index\n",
	"kitb/decisions/x.md": note(),
	"kitb/glossary/term.md": note(),
	"kitb/notes.txt": "plain\n",
	"outside/secrets.md": "secret\n",
	"repo/packages/core/src/index.ts": "export {};\n",
	"co/packages/api/src/auth.ts": "export {};\n",
} as const;

const codesOf = (found: ReadonlyArray<Diagnostic>): Array<string> => found.map((d) => d.code);

/** Writes `TREE` and the referencing bundle `bb` with the given concept text, and loads both. */
const mount = (dir: string, concept: string) =>
	Effect.gen(function* () {
		yield* writeTree(dir, { ...TREE, "bb/index.md": "# Index\n", "bb/idea.md": concept });
		const kit = yield* Bundle.load({ root: join(dir, "kitb") });
		const bb = yield* Bundle.load({ root: join(dir, "bb") });
		const context = contextOf(
			[
				rootOf("kit", join(dir, "kitb")),
				rootOf("okfit", join(dir, "repo")),
				rootOf("company", join(dir, "co")),
				rootOf("gone", undefined),
			],
			{ loaded: [{ name: "kit", bundle: kit }] },
		);
		return { kit, bb, context };
	});

describe("resolveReference", () => {
	it.effect("resolves kit:decisions/x.md to a concept in a loaded bundle", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { context } = yield* mount(dir, note());
				const found = yield* resolveReference(context, "kit:decisions/x.md");
				assert.deepStrictEqual(found, {
					_tag: "concept",
					bundle: "kit",
					id: "decisions/x",
					absolute: join(dir, "kitb", "decisions", "x.md"),
				});
				// a leading slash, a fragment and a query do not change the target
				for (const written of ["kit:/decisions/x.md", "kit:decisions/x.md#why", "kit:decisions/x.md?v=1"]) {
					assert.strictEqual((yield* resolveReference(context, written))._tag, "concept", written);
				}
				// the .md extension is part of the written path, so a bare id is a different (absent) file
				assert.strictEqual((yield* resolveReference(context, "kit:decisions/x"))._tag, "missing");
				// a file in a loaded bundle that is not a concept is a file
				assert.strictEqual((yield* resolveReference(context, "kit:notes.txt"))._tag, "file");
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("resolves okfit:packages/core/src/index.ts to a file under the consumer's repository", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { context } = yield* mount(dir, note());
				const found = yield* resolveReference(context, "okfit:packages/core/src/index.ts");
				assert.strictEqual(found._tag, "file");
				assert.strictEqual((found as { absolute: string }).absolute, join(dir, "repo/packages/core/src/index.ts"));
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("resolves into a declared source checkout", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { context } = yield* mount(dir, note());
				const found = yield* resolveReference(context, "company:packages/api/src/auth.ts");
				assert.strictEqual(found._tag, "file");
				assert.strictEqual((found as { root: { name: string } }).root.name, "company");
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("an empty path names the root itself: a file when present, never a concept, not-mounted when absent", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { context } = yield* mount(dir, note());
				for (const written of ["kit:", "kit:/", "okfit:", "kit:./", "kit:decisions/.."]) {
					const found = yield* resolveReference(context, written);
					assert.strictEqual(found._tag, "file", written);
				}
				assert.strictEqual((yield* resolveReference(context, "gone:"))._tag, "not-mounted");
				assert.strictEqual((yield* resolveReference(context, "gone:/"))._tag, "not-mounted");
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("an absent root is not-mounted and a present root without the file is missing", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { context } = yield* mount(dir, note());
				assert.strictEqual((yield* resolveReference(context, "gone:a/b.ts"))._tag, "not-mounted");
				const missing = yield* resolveReference(context, "kit:decisions/nope.md");
				assert.strictEqual(missing._tag, "missing");
				assert.strictEqual((missing as { path: string }).path, "decisions/nope.md");
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("kit:../outside/secrets.md is missing and the escaped target is never touched", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const calls: Array<string> = [];
				const { context } = yield* mount(dir, note()).pipe(Effect.provide(platform));
				const escaped = join(dir, "outside");
				for (const written of [
					"kit:../outside/secrets.md",
					"kit:/../outside/secrets.md",
					"kit:decisions/../../outside/secrets.md",
				]) {
					const found = yield* resolveReference(context, written).pipe(Effect.provide(recordingPlatform(calls)));
					assert.strictEqual(found._tag, "missing", written);
				}
				// the control: a real in-root reference through the same recorder does record calls
				yield* resolveReference(context, "kit:decisions/x.md").pipe(Effect.provide(recordingPlatform(calls)));
				assert.isAbove(calls.length, 0);
				assert.deepStrictEqual(
					calls.filter((call) => call.includes(escaped) || call.includes("secrets.md")),
					[],
				);
			}),
		),
	);

	it.effect("a symlink out of the root is missing and its target is never read", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { context } = yield* mount(dir, note()).pipe(Effect.provide(platform));
				yield* Effect.promise(() => symlink(join(dir, "outside", "secrets.md"), join(dir, "kitb", "link.md")));
				yield* Effect.promise(() => symlink(join(dir, "outside"), join(dir, "kitb", "linkdir")));
				const calls: Array<string> = [];
				for (const written of ["kit:link.md", "kit:linkdir/secrets.md"]) {
					const found = yield* resolveReference(context, written).pipe(Effect.provide(recordingPlatform(calls)));
					assert.strictEqual(found._tag, "missing", written);
				}
				assert.isAbove(calls.length, 0);
				// resolving the link itself is permitted; nothing may reach what it points at
				const target = join(dir, "outside");
				assert.deepStrictEqual(
					calls
						.filter(
							(call) =>
								call.startsWith("stat ") ||
								call.startsWith("exists ") ||
								call.startsWith("lstat ") ||
								call.startsWith("read") ||
								call.startsWith("open "),
						)
						.filter((call) => call.includes(target)),
					[],
				);
			}),
		),
	);

	it.effect("an undeclared name is reported only when the bundle declares references", () =>
		Effect.gen(function* () {
			const declares = contextOf([rootOf("kit", undefined)]);
			const none = contextOf([]);
			assert.deepStrictEqual(yield* resolveReference(declares, "other:a/b.md"), { _tag: "undeclared", name: "other" });
			assert.deepStrictEqual(yield* resolveReference(none, "other:a/b.md"), { _tag: "none" });
			// a declared name is not undeclared
			assert.strictEqual((yield* resolveReference(declares, "kit:a.md"))._tag, "not-mounted");
		}).pipe(Effect.provide(platform)),
	);

	it.effect("C:\\notes\\x.md, https://x, mailto:a@b.c and plain paths are not references", () =>
		Effect.gen(function* () {
			const declares = contextOf([rootOf("kit", undefined)]);
			for (const value of [
				"C:\\notes\\x.md",
				"https://x",
				"mailto:a@b.c",
				"http://x/y",
				"../a.md",
				"a/b.md",
				"Kit:x",
				"x:y",
				"two words: here",
				"file:///x",
				"",
			]) {
				assert.deepStrictEqual(yield* resolveReference(declares, value), { _tag: "none" }, value);
			}
		}).pipe(Effect.provide(platform)),
	);
});

describe("lintReferences", () => {
	it.effect("an absent root is reference-not-mounted at info and the exit code does not change", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { bb, context } = yield* mount(dir, note("resource: gone:a/b.ts\n"));
				const found = yield* lintReferences(bb, config, context);
				assert.deepStrictEqual(codesOf(found), ["reference-not-mounted"]);
				assert.strictEqual(found[0]?.severity, "info");
				assert.isDefined(found[0]?.range);
				assert.strictEqual(forDiagnostics(collect([], found, [])), 0);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("a present root with no such file is reference-missing at warn, ranged at the value", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { bb, context } = yield* mount(dir, note("resource: okfit:packages/nope.ts\n"));
				const found = yield* lintReferences(bb, config, context);
				assert.deepStrictEqual(codesOf(found), ["reference-missing"]);
				assert.strictEqual(found[0]?.severity, "warning");
				const text = bb.concepts.get("idea" as never)?.document.source ?? "";
				const at = found[0]?.range?.offset ?? -1;
				assert.strictEqual(text.slice(at, at + "okfit:packages/nope.ts".length), "okfit:packages/nope.ts");
				assert.strictEqual(forDiagnostics(collect([], found, [])), 0);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("reads sources[].resource and a path field the profile declares", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { bb, context } = yield* mount(
					dir,
					note(
						"sources:\n  - resource: okfit:packages/nope.ts\n  - resource: okfit:packages/core/src/index.ts\nx-path: kit:nope.md\n",
					),
				);
				const withField = OkfitConfig.merge(config, {
					extensions: {},
					types: { Note: { fields: { "x-path": { kind: "path" } } } },
				} as never);
				const found = yield* lintReferences(bb, withField, context);
				assert.deepStrictEqual(codesOf(found), ["reference-missing", "reference-missing"]);
				assert.deepStrictEqual(
					found.map((d) => d.message.match(/"([^"]+)"/)?.[1]),
					["okfit:packages/nope.ts", "kit:nope.md"],
				);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("an undeclared name warns only when the bundle declares references", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { bb, context } = yield* mount(dir, note("resource: other:a/b.ts\n"));
				const found = yield* lintReferences(bb, config, context);
				assert.deepStrictEqual(codesOf(found), ["reference-undeclared"]);
				assert.strictEqual(found[0]?.severity, "warning");
				assert.deepStrictEqual(yield* lintReferences(bb, config, contextOf([])), []);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("C:\\notes\\x.md, https://x and mailto:a@b.c produce nothing new", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const body = "[a](https://x) [b](mailto:a@b.c) [c](C:\\notes\\x.md) [d](../up.md) [e](plain.md)\n";
				const { bb, context } = yield* mount(
					dir,
					note("resource: C:\\notes\\x.md\nsources:\n  - resource: https://x\n  - resource: mailto:a@b.c\n", body),
				);
				assert.deepStrictEqual(yield* lintReferences(bb, config, context), []);
				// the control: the same shape with a declared-name value does report
				const control = yield* mount(dir, note("resource: other:a.md\n", body));
				assert.deepStrictEqual(codesOf(yield* lintReferences(control.bb, config, control.context)), [
					"reference-undeclared",
				]);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("a body link kit:glossary/term.md is resolved like a field, ranged at its destination", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const body =
					"See [the term](kit:glossary/term.md), [gone](kit:glossary/nope.md) and [far](gone:a.md).\n\n[ref]: kit:glossary/nope2.md\n";
				const { bb, context } = yield* mount(dir, note("", body));
				const found = yield* lintReferences(bb, config, context);
				assert.deepStrictEqual(codesOf(found), ["reference-missing", "reference-not-mounted", "reference-missing"]);
				const text = bb.concepts.get("idea" as never)?.document.source ?? "";
				const at = (d: Diagnostic | undefined) =>
					text.slice(
						d?.range?.offset ?? 0,
						(d?.range?.offset ?? 0) + (d?.message.match(/"([^"]+)"/)?.[1]?.length ?? 0),
					);
				assert.strictEqual(at(found[0]), "kit:glossary/nope.md");
				assert.strictEqual(at(found[2]), "kit:glossary/nope2.md");
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("a committed bundle referencing a local-only bundle is reference-local-only", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { bb, kit, context } = yield* mount(dir, note("resource: kit:decisions/x.md\n"));
				const localOnly = contextOf(Array.from(context.references.values()), {
					loaded: [{ name: "kit", bundle: kit }],
					localOnly: ["kit"],
					declaredIn: "project",
				});
				const found = yield* lintReferences(bb, config, localOnly);
				assert.deepStrictEqual(codesOf(found), ["reference-local-only"]);
				assert.strictEqual(found[0]?.severity, "info");
				// a bundle that is itself local may name it, and a committed target is not advised about
				assert.deepStrictEqual(yield* lintReferences(bb, config, { ...localOnly, declaredIn: "local" }), []);
				assert.deepStrictEqual(yield* lintReferences(bb, config, { ...localOnly, localOnly: new Set() }), []);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("each code is gated on its own severity", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { bb, context } = yield* mount(
					dir,
					note("resource: other:a.ts\nsources:\n  - resource: gone:a.ts\n  - resource: okfit:nope.ts\n"),
				);
				const off = (code: string) => OkfitConfig.merge(config, { extensions: {}, lint: { [code]: "off" } } as never);
				assert.deepStrictEqual(codesOf(yield* lintReferences(bb, config, context)).sort(), [
					"reference-missing",
					"reference-not-mounted",
					"reference-undeclared",
				]);
				assert.deepStrictEqual(codesOf(yield* lintReferences(bb, off("reference_missing"), context)).sort(), [
					"reference-not-mounted",
					"reference-undeclared",
				]);
				assert.deepStrictEqual(codesOf(yield* lintReferences(bb, off("reference_not_mounted"), context)).sort(), [
					"reference-missing",
					"reference-undeclared",
				]);
				assert.deepStrictEqual(codesOf(yield* lintReferences(bb, off("reference_undeclared"), context)).sort(), [
					"reference-missing",
					"reference-not-mounted",
				]);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("lintResources keeps skipping a named reference, so it never produces source-resource-missing", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { bb } = yield* mount(dir, note("resource: company:nope.ts\nsources:\n  - resource: kit:nope.md\n"));
				assert.deepStrictEqual(yield* lintResources(bb, config, join(dir, "bb")), []);
			}).pipe(Effect.provide(platform)),
		),
	);
});

describe("lintUntrackedResources with references", () => {
	const sh = (cwd: string, ...args: Array<string>): void => {
		execFileSync("git", args, {
			cwd,
			stdio: "ignore",
			env: {
				...process.env,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_SYSTEM: "/dev/null",
				GIT_AUTHOR_NAME: "t",
				GIT_AUTHOR_EMAIL: "t@example.com",
				GIT_COMMITTER_NAME: "t",
				GIT_COMMITTER_EMAIL: "t@example.com",
			},
		});
	};

	it.effect("an untracked or ignored file behind a reference is judged in its own repository", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"co/tracked.ts": "x\n",
					"co/new.ts": "x\n",
					"co/secret.ts": "x\n",
					"co/.gitignore": "secret.ts\n",
					"bb/index.md": "# Index\n",
					"bb/idea.md": note(
						"sources:\n  - resource: company:tracked.ts\n  - resource: company:new.ts\n  - resource: company:secret.ts\n  - resource: company:absent.ts\n  - resource: 'company:'\n",
					),
				});
				sh(join(dir, "co"), "init", "-q");
				sh(join(dir, "co"), "add", "tracked.ts", ".gitignore");
				sh(join(dir, "co"), "commit", "-qm", "init");
				const bb = yield* Bundle.load({ root: join(dir, "bb") });
				const context = contextOf([rootOf("company", join(dir, "co"))]);
				const found = yield* lintUntrackedResources(bb, config, join(dir, "bb"), context);
				assert.deepStrictEqual(codesOf(found), ["resource-untracked", "resource-ignored"]);
				assert.deepStrictEqual(
					found.map((d) => d.message.match(/"([^"]+)"/)?.[1]),
					["company:new.ts", "company:secret.ts"],
				);
				// without a context a named reference is a descriptor again: nothing new
				assert.deepStrictEqual(yield* lintUntrackedResources(bb, config, join(dir, "bb")), []);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("an escaping reference reaches neither the filesystem nor git", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				const { bb, context } = yield* mount(
					dir,
					note(
						"sources:\n  - resource: kit:../outside/secrets.md\n  - resource: kit:decisions/../../outside/secrets.md\n",
					),
				).pipe(Effect.provide(platform));
				const fsCalls: Array<string> = [];
				const gitCalls: Array<string> = [];
				const record =
					(name: string) =>
					(...args: ReadonlyArray<unknown>) => {
						gitCalls.push(`${name} ${String(args[0])} ${JSON.stringify(args[1] ?? "")}`);
						return Effect.succeed([] as never);
					};
				const git = Git.layerTest({
					repoRoot: ((p: string) => {
						gitCalls.push(`repoRoot ${p}`);
						return Effect.succeed(p);
					}) as never,
					submoduleStatus: record("submoduleStatus") as never,
					lsFiles: record("lsFiles") as never,
					checkIgnore: record("checkIgnore") as never,
				});
				const found = yield* lintUntrackedResources(bb, config, join(dir, "bb"), context).pipe(
					Effect.provide(Layer.merge(recordingPlatform(fsCalls), git)),
				);
				assert.deepStrictEqual(found, []);
				assert.deepStrictEqual(gitCalls, []);
				assert.deepStrictEqual(
					fsCalls.filter((call) => call.includes("outside") || call.includes("secrets.md")),
					[],
				);
			}),
		),
	);
});

describe("run and runSet with references", () => {
	const SKIP = { skipProvenance: true, skipUntracked: true } as const;
	const OWN = (extra: string): string => `[bundle]\npath = "."\nprofile = "none"\n${extra}`;

	it.effect("run uses a pre-loaded bundle and behaves as before without references", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml": '[bundle]\npath = "okf"\n',
					"okf/index.md": "# Index\n",
					"okf/idea.md": note("resource: other:a.ts\n"),
				});
				const resolved = yield* resolvedAt(dir);
				const base = {
					root: resolved.bundleRoot,
					projectRoot: resolved.projectRoot,
					config: resolved.config,
					profile: resolved.profile,
					configPath: resolved.configPath,
					now,
					...SKIP,
				};
				const loaded = yield* Bundle.load({ root: resolved.bundleRoot });
				const plain = yield* run(base);
				const given = yield* run({ ...base, bundle: loaded });
				assert.strictEqual(given.bundle, loaded);
				assert.deepStrictEqual(given.report, plain.report);
				assert.notInclude(codesOf(plain.report.lint), "reference-undeclared");
				// the control: declaring a reference turns the same value into a finding
				const declared = yield* run({ ...base, references: contextOf([rootOf("kit", undefined)]) });
				assert.include(codesOf(declared.report.lint), "reference-undeclared");
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect("a standalone run and a set run differ only in not-mounted notes", () =>
		withDir("okfit-ref-", (dir) =>
			Effect.gen(function* () {
				yield* writeTree(dir, {
					"okfit.toml":
						'[bundle]\npath = "okf"\n[bundles.mm]\npath = "mm"\n[checkouts.cc]\nrepo = "o/n"\npath = "cc"\n',
					"okf/index.md": "# Index\n",
					"cc/src/a.ts": "export {};\n",
					"mm/okfit.toml": OWN('[references.co]\nrepo = "o/n"\n'),
					"mm/index.md": "# Index\n",
					"mm/idea.md": note("resource: co:src/a.ts\nsources:\n  - resource: co:src/missing.ts\n"),
				});
				const set = yield* setAt(dir);
				const bundles = yield* selectBundles(set, Option.none());
				const inSet = yield* runSet({ set, bundles, now, ...SKIP });
				const setLint = Option.getOrThrow(inSet.runs.find((r) => r.entry.name === "mm")?.result ?? Option.none()).report
					.lint;

				const alone = yield* setAt(join(dir, "mm"));
				const entry = alone.bundles[0];
				assert.isDefined(entry);
				const resolved = yield* resolvedAt(join(dir, "mm"));
				const standalone = yield* run({
					root: resolved.bundleRoot,
					projectRoot: resolved.projectRoot,
					config: resolved.config,
					profile: resolved.profile,
					configPath: resolved.configPath,
					now,
					...SKIP,
					references: {
						references: entry?.references ?? new Map(),
						loaded: new Map(),
						localOnly: new Set(),
						declaredIn: entry?.declaredIn ?? "project",
					},
				});
				const notMounted = standalone.report.lint.filter((d) => d.code === "reference-not-mounted");
				assert.strictEqual(notMounted.length, 2);
				assert.strictEqual(
					notMounted.every((d) => d.severity === "info"),
					true,
				);
				// the set run found the checkout, so it checked the second value instead of noting it
				assert.deepStrictEqual(codesOf(setLint.filter((d) => d.code.startsWith("reference-"))), ["reference-missing"]);
				assert.deepStrictEqual(
					standalone.report.lint.filter((d) => d.code !== "reference-not-mounted"),
					setLint.filter((d) => !d.code.startsWith("reference-")),
				);
			}).pipe(Effect.provide(platform)),
		),
	);

	it.effect(
		"runSet resolves a reference into another loaded bundle as a concept and advises about a local-only target",
		() =>
			withDir("okfit-ref-", (dir) =>
				Effect.gen(function* () {
					yield* writeTree(dir, {
						"okfit.toml": '[bundle]\npath = "okf"\n[bundles.aa]\npath = "aa"\n',
						"okfit.local.toml": '[bundles.pv]\npath = "pv"\n',
						"okf/index.md": "# Index\n",
						"aa/okfit.toml": OWN('[references.pvt]\nrepo = "o/n"\npath = "pv"\n'),
						"aa/index.md": "# Index\n",
						"aa/idea.md": note("resource: pvt:decisions/x.md\n"),
						"pv/okfit.toml": OWN(""),
						"pv/index.md": "# Index\n",
						"pv/decisions/x.md": note(),
						"okf/.gitkeep": "",
					});
					const set = yield* setAt(dir, Git.layerTest({ remoteUrl: () => Effect.succeed(Option.some("o/n")) }));
					const bundles = yield* selectBundles(set, Option.none());
					const out = yield* runSet({ set, bundles, now, ...SKIP });
					const lint = Option.getOrThrow(out.runs.find((r) => r.entry.name === "aa")?.result ?? Option.none()).report
						.lint;
					assert.deepStrictEqual(codesOf(lint.filter((d) => d.code.startsWith("reference-"))), [
						"reference-local-only",
					]);
				}).pipe(Effect.provide(platform)),
			),
	);
});
