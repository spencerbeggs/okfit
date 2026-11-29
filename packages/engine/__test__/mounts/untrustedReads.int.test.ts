// The engine's read-only git calls inside a bundle's repository run in untrusted mode (`Git.withRunOptions`); the write
// path (the restage `git add` of sync --staged) runs under the repository's own config. Where a call refreshes the
// working tree, the repository's `.git/config` names a marker-writing `core.fsmonitor` program, the marker must stay
// absent, and a control shows the marker appears without the mode. `core.fsmonitor` fires only on a call that compares
// the working tree, so the argv of every spawn is also read back from git's trace2 log: a read that ran in the mode
// carries `-c core.fsmonitor=false`, and a control call without the mode does not. Real git in temp directories outside
// the repository, under the kit's `GitFixture` environment.

import { assert, describe, layer } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import type { ConceptId } from "@okfit/core";
import { Bundle, OkfitConfig } from "@okfit/core";
import { GitHistory } from "@okfit/profiles";
import { DateTime, Effect, FileSystem, Layer, Path } from "effect";
import { runSync } from "../../src/sync/run.js";
import { committedView } from "../../src/sync/staged.js";
import { lintUntrackedResources } from "../../src/validate/untracked.js";
import { GitFixtureLayer, hookedRepo, isUntrusted, subcommand, traced } from "../utils/gitTrace.js";

const CONCEPT = "---\ntype: Module\ntitle: A\n---\n\n# A\n";
const EDITED = CONCEPT.replace("# A", "# A2");
const STAMP = DateTime.makeUnsafe("2026-09-16T10:00:00Z");
const SyncLayer = Layer.mergeAll(GitHistory.layer).pipe(Layer.provideMerge(GitFixtureLayer));

layer(SyncLayer)("untrusted mode on the engine's read-only git calls", (it) => {
	/** A repository with a committed bundle `okf/` and an unstaged edit to `okf/a.md`, a staged edit when `stage`. */
	const bundleRepo = (stage: boolean) =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: "okfit-untrusted-" });
			const made = yield* hookedRepo(dir, "bundle", {
				"okf/index.md": "# Index\n",
				"okf/log.md": "# Log\n",
				"okf/a.md": CONCEPT,
			});
			yield* fs.writeFileString(path.join(made.repo, "okf", "a.md"), EDITED);
			if (stage) yield* GitFixture.git(made.repo, ["add", "okf/a.md"]);
			return { dir, ...made };
		});

	it.effect("committedView: the unstaged and blob reads run in the mode, the marker stays absent", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const git = yield* Git;
			const made = yield* bundleRepo(false);
			const { dir, marker, arm } = made;
			// git answers physical paths (macOS /var is a link to /private/var), which is what the sync caller passes.
			const repo = yield* fs.realPath(made.repo);
			const bundle = yield* Bundle.load({ root: path.join(repo, "okf") });
			const rels = new Map<ConceptId, string>();
			for (const [id, concept] of bundle.concepts) rels.set(id, `okf/${concept.path}`);
			yield* arm;
			// The control: the same unstaged read without the mode runs the repository's program.
			yield* git.unstagedChanges(repo);
			assert.isTrue(yield* fs.exists(marker), "the control must run the fsmonitor program, or the test proves nothing");
			yield* fs.remove(marker);
			const { result, spawns } = yield* traced(dir, committedView(bundle, repo, rels, new Set()));
			assert.isFalse(yield* fs.exists(marker), "the fsmonitor program ran");
			assert.isAbove(result.concepts.size, 0);
			const subs = new Set(spawns.map(subcommand));
			for (const expected of ["ls-files", "diff", "show"]) assert.isTrue(subs.has(expected), `no ${expected} spawn`);
			assert.deepStrictEqual(
				spawns.filter((argv) => !isUntrusted(argv)).map(subcommand),
				[],
				"a read ran outside the mode",
			);
		}),
	);

	it.effect("runSync --staged: every read runs in the mode and the marker stays absent (dry run)", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const git = yield* Git;
			const { dir, repo, marker, arm } = yield* bundleRepo(true);
			yield* arm;
			yield* git.unstagedChanges(repo);
			assert.isTrue(yield* fs.exists(marker), "the control must run the fsmonitor program, or the test proves nothing");
			yield* fs.remove(marker);
			const { spawns } = yield* traced(
				dir,
				runSync({
					bundleRoot: path.join(repo, "okf"),
					config: OkfitConfig.DEFAULTS,
					modes: new Set(["generated", "index", "log"]),
					dryRun: true,
					staged: { at: STAMP },
				}),
			);
			assert.isFalse(yield* fs.exists(marker), "the fsmonitor program ran");
			// repoRoot, stagedChanges, the HEAD blob, the log's unstaged read and committedView's ls-files all ran.
			const subs = spawns.map(subcommand);
			for (const expected of ["rev-parse", "diff", "show", "ls-files"]) assert.include(subs, expected);
			assert.deepStrictEqual(
				spawns.filter((argv) => !isUntrusted(argv)).map(subcommand),
				[],
				"a read ran outside the mode",
			);
		}),
	);

	it.effect("the write path is not under the mode: the restage `git add` applies the repository's clean filter", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const { dir, repo } = yield* bundleRepo(true);
			// `okf/index.md` is rewritten by the index mode and restaged; its clean filter upper-cases what is staged.
			yield* fs.writeFileString(path.join(repo, ".gitattributes"), "okf/index.md filter=up\n");
			yield* GitFixture.git(repo, ["config", "filter.up.clean", "tr a-z A-Z"]);
			const { spawns } = yield* traced(
				dir,
				runSync({
					bundleRoot: path.join(repo, "okf"),
					config: OkfitConfig.DEFAULTS,
					modes: new Set(["index"]),
					dryRun: false,
					staged: { at: STAMP },
				}),
			);
			const staged = yield* GitFixture.git(repo, ["show", ":okf/index.md"]);
			assert.strictEqual(staged, staged.toUpperCase(), "the clean filter did not run on the restage");
			assert.include(staged, "[A](A.MD)", "the index was not rewritten before it was restaged");
			// Only the restage ran outside the mode, and it ran as a plain `add`.
			const outside = spawns.filter((argv) => !isUntrusted(argv));
			assert.deepStrictEqual(outside.map(subcommand), ["add"]);
		}),
	);

	it.effect("lintUntrackedResources: every query runs in the mode", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const git = yield* Git;
			const { dir, repo } = yield* bundleRepo(false);
			yield* fs.writeFileString(path.join(repo, "notes.txt"), "x\n");
			yield* fs.writeFileString(
				path.join(repo, "okf", "a.md"),
				"---\ntype: Module\ntitle: A\nsources:\n  - resource: ../notes.txt\n---\n\n# A\n",
			);
			const bundle = yield* Bundle.load({ root: path.join(repo, "okf") });
			// The control: without the mode the same query carries no override, so the argv check can tell the two apart.
			const control = yield* traced(dir, git.lsFiles(repo, { pathspec: ["notes.txt"] }));
			assert.deepStrictEqual(control.spawns.filter(isUntrusted), []);
			const { result, spawns } = yield* traced(dir, lintUntrackedResources(bundle, OkfitConfig.DEFAULTS, repo));
			assert.isTrue(
				result.some((d) => d.code === "resource-untracked"),
				"the lint did not reach git",
			);
			const subs = spawns.map(subcommand);
			for (const expected of ["ls-files", "check-ignore"]) assert.include(subs, expected);
			assert.deepStrictEqual(
				spawns.filter((argv) => !isUntrusted(argv)).map(subcommand),
				[],
				"a query ran outside the mode",
			);
		}),
	);

	// A config section or key holding `=` (a filter named `a=b`) cannot be neutralised with `-c`, so the kit's mode fails
	// closed with a `GitCommandError` on the discovery read, for every member. okfit keeps it failing where git is a
	// requirement (running the read without the mode would hand a hostile checkout the way around it) and silent where
	// the read is best-effort.
	describe("a config key holding `=`", () => {
		const armedWithEquals = Effect.gen(function* () {
			const made = yield* bundleRepo(false);
			yield* GitFixture.git(made.repo, ["config", "filter.a=b.clean", "cat"]);
			return made;
		});

		it.effect("fails sync --staged closed, naming the key, rather than reading outside the mode", () =>
			Effect.gen(function* () {
				const path = yield* Path.Path;
				const { repo } = yield* armedWithEquals;
				const error = yield* Effect.flip(
					runSync({
						bundleRoot: path.join(repo, "okf"),
						config: OkfitConfig.DEFAULTS,
						modes: new Set(["index"]),
						dryRun: true,
						staged: { at: STAMP },
					}),
				);
				assert.strictEqual(error._tag, "GitCommandError");
				assert.include(error.message, 'untrusted mode: cannot override config key "filter.a=b.clean"');
			}),
		);

		it.effect("the untracked-resource lint stays silent, as it does for every query it cannot make", () =>
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem;
				const path = yield* Path.Path;
				const { repo } = yield* armedWithEquals;
				yield* fs.writeFileString(path.join(repo, "notes.txt"), "x\n");
				yield* fs.writeFileString(
					path.join(repo, "okf", "a.md"),
					"---\ntype: Module\ntitle: A\nsources:\n  - resource: ../notes.txt\n---\n\n# A\n",
				);
				const bundle = yield* Bundle.load({ root: path.join(repo, "okf") });
				assert.deepStrictEqual(yield* lintUntrackedResources(bundle, OkfitConfig.DEFAULTS, repo), []);
			}),
		);
	});
});
