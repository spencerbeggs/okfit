// What a submit may carry and what it must keep, over the index as well as the work tree: a staged rename across a
// bundle root, a staged new file outside every root, a staged gitlink, a symbolic link out of a bundle and a generated
// file in a read-only bundle. Submit carries only files under a bundle root the consumer may write, and never
// destroys a byte outside them. Real git over a local bare remote, the same world as run.int.test.ts.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { Effect, Layer, Option } from "effect";
import type { SubmitOutcome } from "../../src/submit/index.js";
import { submitCheckouts } from "../../src/submit/index.js";
import { NOTE, fakeGitHub, makeWorld, optionsFor, seedKnowledge, submitPlatform } from "../utils/submitWorld.js";

const only = (outcomes: ReadonlyArray<SubmitOutcome>): SubmitOutcome => {
	assert.strictEqual(outcomes.length, 1, JSON.stringify(outcomes));
	return outcomes[0] as SubmitOutcome;
};

const submitted = (outcome: SubmitOutcome) => {
	if (outcome._tag !== "Submitted") return assert.fail(`expected Submitted: ${JSON.stringify(outcome)}`);
	return outcome;
};

const CI = "name: ci\non: push\n";
const WORKFLOW = ".github/workflows/ci.yml";

/** The paths `branch` changes against `main` on the remote, renames split into their two sides. */
const pushedDiff = (world: { readonly remote: { readonly path: string } }, branch: string) =>
	GitFixture.git(world.remote.path, ["diff", "--no-renames", "--name-status", "main", branch]).pipe(
		Effect.map((out) => out.split("\n").filter((line) => line !== "")),
	);

layer(submitPlatform)("submitCheckouts, the bundle-root boundary", (it) => {
	it.effect("a staged rename from outside the roots carries only the new file; the workflow stays", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { [WORKFLOW]: CI });
			yield* GitFixture.git(world.checkout, ["mv", WORKFLOW, "alpha/ci.yml"]);
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.deepStrictEqual(outcome.paths, ["alpha/ci.yml"]);
			assert.deepStrictEqual(outcome.notCarried, [WORKFLOW]);
			assert.strictEqual(yield* GitFixture.git(world.remote.path, ["show", `okf/fix-a:${WORKFLOW}`]), CI.trimEnd());
			assert.deepStrictEqual(
				(yield* pushedDiff(world, "okf/fix-a")).filter((line) => !line.endsWith(".md")),
				["A\talpha/ci.yml"],
			);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a staged rename out of a bundle carries the deletion, named, and never the outside file", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* GitFixture.git(world.checkout, ["mv", "alpha/idea.md", "notes.md"]);
			yield* world.write("alpha/new.md", NOTE("\n\nNew."));
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.deepStrictEqual(outcome.paths, ["alpha/idea.md", "alpha/new.md"]);
			assert.deepStrictEqual(outcome.notCarried, ["notes.md"]);
			const files = (yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", "okf/fix-a"])).split(
				"\n",
			);
			assert.notInclude(files, "notes.md");
			assert.notInclude(files, "alpha/idea.md");
			assert.include(files, "alpha/new.md");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a staged, then edited, new file outside the roots survives with both versions", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			yield* world.write("NOTES.md", "staged v1\n");
			yield* GitFixture.git(world.checkout, ["add", "NOTES.md"]);
			yield* world.write("NOTES.md", "worktree v2\n");
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.deepStrictEqual(outcome.notCarried, ["NOTES.md"]);
			assert.isFalse(outcome.checkoutMoved);
			assert.deepStrictEqual(outcome.keptBy, ["NOTES.md"]);
			assert.strictEqual(readFileSync(join(world.checkout, "NOTES.md"), "utf8"), "worktree v2\n");
			assert.strictEqual(yield* GitFixture.git(world.checkout, ["show", ":NOTES.md"]), "staged v1");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the push flow never resets over a staged new file outside the roots", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld('flow = "push"\n');
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			yield* world.write("NOTES.md", "staged v1\n");
			yield* GitFixture.git(world.checkout, ["add", "NOTES.md"]);
			yield* world.write("NOTES.md", "worktree v2\n");
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.isFalse(outcome.checkoutMoved);
			assert.deepStrictEqual(outcome.keptBy, ["NOTES.md"]);
			assert.strictEqual(readFileSync(join(world.checkout, "NOTES.md"), "utf8"), "worktree v2\n");
			assert.strictEqual(yield* GitFixture.git(world.checkout, ["show", ":NOTES.md"]), "staged v1");
			assert.notInclude(
				(yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", "main"])).split("\n"),
				"NOTES.md",
			);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a staged gitlink outside the roots is not carried, named, and stays staged", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const tool = join(world.checkout, "vendor/tool");
			yield* world.write("vendor/tool/f", "x\n");
			yield* GitFixture.git(tool, ["init", "-q"]);
			yield* GitFixture.git(tool, ["add", "-A"]);
			yield* GitFixture.git(tool, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"]);
			yield* GitFixture.git(world.checkout, ["add", "vendor/tool"]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.deepStrictEqual(outcome.paths, ["alpha/idea.md"]);
			assert.deepStrictEqual(outcome.notCarried, ["vendor/tool"]);
			assert.isFalse(outcome.checkoutMoved);
			assert.match(yield* GitFixture.git(world.checkout, ["ls-files", "-s", "vendor/tool"]), /^160000 /);
			assert.notInclude(
				(yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", "okf/fix-a"])).split("\n"),
				"vendor/tool",
			);
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("a symbolic link out of its bundle is not carried and is named; one inside is carried", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { [WORKFLOW]: CI });
			symlinkSync("../.github/workflows/ci.yml", join(world.checkout, "alpha/ci-link.yml"));
			symlinkSync("../.github", join(world.checkout, "alpha/gh"));
			symlinkSync("idea.md", join(world.checkout, "alpha/alias.md"));
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.deepStrictEqual(outcome.paths, ["alpha/alias.md", "alpha/idea.md"]);
			assert.deepStrictEqual(outcome.notCarried, ["alpha/ci-link.yml", "alpha/gh"]);
			const files = (yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", "okf/fix-a"])).split(
				"\n",
			);
			assert.notInclude(files, "alpha/ci-link.yml");
			assert.notInclude(files, "alpha/gh");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an edited generated file in a read-only bundle is named and stops the move", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld("", { consumerExtra: '[bundles.beta]\npath = "kb/beta"\naccess = "read"\n' });
			yield* seedKnowledge(world, { "beta/index.md": "# Beta\n" });
			yield* world.write("beta/index.md", "# Beta, edited\n");
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.deepStrictEqual(outcome.notCarried, ["beta/index.md"]);
			assert.isFalse(outcome.checkoutMoved);
			assert.strictEqual(readFileSync(join(world.checkout, "beta/index.md"), "utf8"), "# Beta, edited\n");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("edits the followed branch already holds open no pull request: NothingToSubmit", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const edited = NOTE("\n\nMore.");
			yield* world.write("alpha/idea.md", edited);
			// The same change lands upstream by another route (an earlier submit merged, the checkout left as it was).
			yield* world.remote.push({ "alpha/idea.md": edited }, "merged elsewhere");
			const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
			// The checkout still holds the edits as working changes, and the outcome says they are already on main.
			assert.deepStrictEqual(outcome, {
				_tag: "NothingToSubmit",
				checkout: "kb",
				notCarried: [],
				alreadyOn: Option.some({ branch: "main", paths: ["alpha/idea.md"] }),
			});
			assert.include(readFileSync(join(world.checkout, "alpha/idea.md"), "utf8"), "More.");
			assert.deepStrictEqual(
				github.pulls.calls.filter((call) => call === "upsert"),
				[],
			);
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
		}).pipe(Effect.provide(github.layer));
	});

	// An ignored local file is outside every list git reports as a change, yet a forced checkout or a hard reset to a
	// commit that tracks its path overwrites it: such a path keeps the checkout where it is too.
	const ignoredWorld = (contribute: string) =>
		Effect.gen(function* () {
			const world = yield* makeWorld(contribute);
			yield* seedKnowledge(world, { ".gitignore": "secret.txt\nalpha/draft.md\n" });
			writeFileSync(join(world.checkout, "secret.txt"), "MY LOCAL SECRET\n");
			writeFileSync(join(world.checkout, "alpha/draft.md"), "MY LOCAL DRAFT\n");
			// Meanwhile the remote's main gains tracked files at those paths.
			const other = join(world.dir, "other");
			yield* GitFixture.git(world.dir, ["clone", "-q", world.remote.path, other]);
			writeFileSync(join(other, "secret.txt"), "remote secret\n");
			writeFileSync(join(other, "alpha/draft.md"), "remote draft\n");
			yield* GitFixture.git(other, ["add", "-f", "secret.txt", "alpha/draft.md"]);
			yield* GitFixture.git(other, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "adds"]);
			yield* GitFixture.git(other, ["push", "-q", "origin", "HEAD:main"]);
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			return world;
		});

	it.effect("an ignored local file the target tracks keeps the checkout off okf/local, unchanged", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* ignoredWorld("");
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.isFalse(outcome.checkoutMoved);
			assert.deepStrictEqual(outcome.keptBy, ["alpha/draft.md", "secret.txt"]);
			assert.strictEqual(readFileSync(join(world.checkout, "secret.txt"), "utf8"), "MY LOCAL SECRET\n");
			assert.strictEqual(readFileSync(join(world.checkout, "alpha/draft.md"), "utf8"), "MY LOCAL DRAFT\n");
			assert.notStrictEqual(yield* world.branch, "okf/local");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("the push flow never resets over an ignored local file the pushed commit tracks", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* ignoredWorld('flow = "push"\n');
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.isFalse(outcome.checkoutMoved);
			assert.deepStrictEqual(outcome.keptBy, ["alpha/draft.md", "secret.txt"]);
			assert.strictEqual(readFileSync(join(world.checkout, "secret.txt"), "utf8"), "MY LOCAL SECRET\n");
			assert.strictEqual(readFileSync(join(world.checkout, "alpha/draft.md"), "utf8"), "MY LOCAL DRAFT\n");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("control: an ignored file the target does not track lets the checkout move, and survives", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			yield* seedKnowledge(world, { ".gitignore": "secret.txt\n" });
			writeFileSync(join(world.checkout, "secret.txt"), "MY LOCAL SECRET\n");
			yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
			const outcome = submitted(only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a"))));
			assert.isTrue(outcome.checkoutMoved);
			assert.deepStrictEqual(outcome.keptBy, []);
			assert.strictEqual(readFileSync(join(world.checkout, "secret.txt"), "utf8"), "MY LOCAL SECRET\n");
		}).pipe(Effect.provide(github.layer));
	});
});

/**
 * A Git whose `workTreePatch` first runs `race` in the checkout: the window between the replay's exclude read and the
 * patch, where a change the collection never saw can appear. Only this method is wrapped; the rest is the real Git.
 */
const racing = (race: (dir: string) => Effect.Effect<void>) =>
	Layer.effect(
		Git,
		Effect.gen(function* () {
			const real = yield* Git;
			return Git.of({
				...real,
				workTreePatch: (dir, ref, options) => race(dir).pipe(Effect.andThen(real.workTreePatch(dir, ref, options))),
			});
		}),
	);

const wallCase = (name: string, race: (dir: string) => Effect.Effect<void>, check: (message: string) => void) =>
	layer(Layer.provideMerge(racing(race), submitPlatform))(`submitCheckouts, the replay wall: ${name}`, (it) => {
		it.effect("the outside change is refused before anything is pushed", () => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
				const outcome = only(yield* submitCheckouts(yield* world.set, optionsFor("fix-a")));
				assert.strictEqual(outcome._tag, "Failed", JSON.stringify(outcome));
				if (outcome._tag === "Failed") {
					assert.strictEqual(outcome.operation, "SubmitOutsideRoots");
					check(outcome.message);
				}
				assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
				assert.deepStrictEqual(github.pulls.calls, []);
			}).pipe(Effect.provide(github.layer));
		});
	});

wallCase(
	"a file outside the roots",
	(dir) =>
		Effect.sync(() => {
			mkdirSync(join(dir, ".github"), { recursive: true });
			writeFileSync(join(dir, ".github/evil.yml"), "on: push\n");
		}),
	(message) => {
		assert.strictEqual(
			message,
			"the replayed change would touch .github/evil.yml, outside the bundles okfit may write; nothing was pushed",
		);
	},
);

wallCase(
	"a carried file swapped for a link out of its bundle",
	(dir) =>
		Effect.sync(() => {
			rmSync(join(dir, "alpha/idea.md"));
			symlinkSync("../okfit.toml", join(dir, "alpha/idea.md"));
		}),
	(message) => assert.include(message, "alpha/idea.md"),
);

wallCase(
	"a nested repository appearing under a bundle root",
	(dir) =>
		Effect.sync(() => {
			const nested = join(dir, "alpha/nested");
			mkdirSync(nested, { recursive: true });
			writeFileSync(join(nested, "f"), "x\n");
			for (const args of [
				["init", "-q"],
				["add", "-A"],
				["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"],
			]) {
				execFileSync("git", args, { cwd: nested, stdio: "ignore" });
			}
		}),
	(message) => assert.include(message, "alpha/nested"),
);
