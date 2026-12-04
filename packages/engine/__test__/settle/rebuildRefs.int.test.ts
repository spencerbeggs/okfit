/**
 * @module-tag int
 */

// The base a tree is built on is the followed branch's tip as just fetched, named by its full ref: a ref the checkout
// plants under a name git's short-name lookup ranks higher (`refs/tags/origin/main`, `refs/heads/origin/main`,
// `refs/origin/main`) must not become the base of a rebuild or of a submit.
import { assert, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { Effect } from "effect";
import { submitCheckouts } from "../../src/submit/index.js";
import { jobFor, plantShortName, rebuild, submittedEntry } from "../utils/settleWorld.js";
import { NOTE, fakeGitHub, makeWorld, optionsFor, submitPlatform, upstreamAdds } from "../utils/submitWorld.js";

const MOVE = { "alpha/index.md": "# changed upstream\n" };
const PLANTED = ["refs/tags/origin/main", "refs/heads/origin/main", "refs/origin/main"] as const;

layer(submitPlatform)("the base of a temporary tree, by its full ref", (it) => {
	for (const ref of PLANTED) {
		it.effect(`a planted ${ref} is not the base of a rebuild (control: plain git picks it)`, () => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				const world = yield* makeWorld();
				const entry = yield* submittedEntry(world, github);
				yield* upstreamAdds(world, MOVE);
				const job = yield* jobFor(world);
				const planted = yield* plantShortName(world, ref);
				const picked = (yield* GitFixture.git(world.checkout, ["rev-parse", "origin/main"])).trim();
				assert.strictEqual(picked, planted, "control: git's short-name lookup picks the planted ref");
				const result = yield* rebuild(github, job, entry);
				assert.strictEqual(result._tag, "Pushed", JSON.stringify(result));
				const main = yield* world.remote.head("main");
				const parent = (yield* GitFixture.git(world.remote.path, ["rev-parse", `${entry.branch}^1`])).trim();
				assert.strictEqual(parent, main, "the rebuilt commit's parent is the remote's tip");
				const files = yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", entry.branch]);
				assert.notInclude(files, "NOTES.txt", "the rebuilt tree holds the planted file");
			}).pipe(Effect.provide(github.layer));
		});

		it.effect(`a planted ${ref} is not the base of a submit (control: plain git picks it)`, () => {
			const github = fakeGitHub();
			return Effect.gen(function* () {
				// The branch is declared: undeclared, git's `--short` names `origin/HEAD`'s target `remotes/origin/main`
				// beside the planted ref, and submit refuses before it builds anything.
				const world = yield* makeWorld("", { consumerExtra: 'branch = "main"\n' });
				const planted = yield* plantShortName(world, ref);
				const picked = (yield* GitFixture.git(world.checkout, ["rev-parse", "origin/main"])).trim();
				assert.strictEqual(picked, planted, "control: git's short-name lookup picks the planted ref");
				yield* world.write("alpha/idea.md", NOTE("\n\nMore."));
				const outcomes = yield* submitCheckouts(yield* world.set, optionsFor("fix-b"));
				assert.strictEqual(outcomes[0]?._tag, "Submitted", JSON.stringify(outcomes));
				const main = yield* world.remote.head("main");
				const parent = (yield* GitFixture.git(world.remote.path, ["rev-parse", "okf/fix-b^1"])).trim();
				assert.strictEqual(parent, main, "the submitted commit's parent is the remote's tip");
				const files = yield* GitFixture.git(world.remote.path, ["ls-tree", "-r", "--name-only", "okf/fix-b"]);
				assert.notInclude(files, "NOTES.txt", "the submitted tree holds the planted file");
			}).pipe(Effect.provide(github.layer));
		});
	}
});
