// What a submit may carry and what it must keep, over the index as well as the work tree: a staged rename across a
// bundle root, a staged new file outside every root, a staged gitlink, a symbolic link out of a bundle and a generated
// file in a read-only bundle. Submit carries only files under a bundle root the consumer may write, and never
// destroys a byte outside them. Real git over a local bare remote, the same world as run.int.test.ts.
import { readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { assert, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { Effect } from "effect";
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
			assert.deepStrictEqual(outcome, { _tag: "NothingToSubmit", checkout: "kb", notCarried: [] });
			assert.deepStrictEqual(
				github.pulls.calls.filter((call) => call === "upsert"),
				[],
			);
			assert.deepStrictEqual(yield* world.remoteHeads, ["main"]);
		}).pipe(Effect.provide(github.layer));
	});
});
