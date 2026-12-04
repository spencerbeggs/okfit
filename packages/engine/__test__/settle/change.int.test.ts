/**
 * @module-tag int
 */

// entryPatch reads one in-flight entry's change as a patch against its own parent, generated files left out.
import { assert, layer } from "@effect/vitest";
import { GitFixture } from "@effected/git/testing";
import { Effect, Option } from "effect";
import { entryPatch } from "../../src/settle/change.js";
import { jobFor, submittedEntry } from "../utils/settleWorld.js";
import { fakeGitHub, makeWorld, submitPlatform } from "../utils/submitWorld.js";

const text = (patch: Uint8Array): string => new TextDecoder().decode(patch);

layer(submitPlatform)("entryPatch", (it) => {
	it.effect("an entry with a local commit: that commit's diff against its parent, no index.md or log.md", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			assert.notStrictEqual(entry.localCommit, "");
			// Control: the commit itself does change the generated files, so leaving them out is the patch's doing.
			const changed = yield* GitFixture.git(world.checkout, [
				"diff",
				"--name-only",
				`${entry.localCommit}^1`,
				entry.localCommit,
			]);
			assert.include(changed, "alpha/index.md");
			const patch = text(yield* entryPatch(yield* jobFor(world), entry));
			assert.include(patch, "alpha/idea.md");
			assert.include(patch, "More.");
			assert.notInclude(patch, "index.md");
			assert.notInclude(patch, "log.md");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an entry without a local commit: its pushed commit's diff, after fetching the branch", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const withLocal = text(yield* entryPatch(yield* jobFor(world), entry));
			// Forget the pushed commit locally: only the branch fetch can bring it back.
			yield* GitFixture.git(world.checkout, ["update-ref", "-d", `refs/remotes/origin/${entry.branch}`]);
			const patch = text(yield* entryPatch(yield* jobFor(world), { ...entry, localCommit: "" }));
			assert.include(patch, "alpha/idea.md");
			assert.notInclude(patch, "index.md");
			assert.notInclude(patch, "log.md");
			// Both read the same change; the blob ids differ (the pushed commit sits on another parent), so compare the added line.
			assert.include(patch, "+More.");
			assert.include(withLocal, "+More.");
		}).pipe(Effect.provide(github.layer));
	});

	it.effect("an entry with no commit at all fails, naming that it has no recorded commit", () => {
		const github = fakeGitHub();
		return Effect.gen(function* () {
			const world = yield* makeWorld();
			const entry = yield* submittedEntry(world, github);
			const error = yield* Effect.flip(
				entryPatch(yield* jobFor(world), { ...entry, localCommit: "", pushedCommit: Option.none() }),
			);
			assert.strictEqual(error._tag, "MountGitError");
			assert.include(error.message, "no recorded commit");
		}).pipe(Effect.provide(github.layer));
	});
});
