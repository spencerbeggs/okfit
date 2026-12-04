/**
 * @module-tag int
 */

// inCheckout is the run options every submit git call in a checkout runs under: the kit's untrusted mode plus
// GIT_NO_LAZY_FETCH=1, so a read over a missing object never fetches it through a promisor remote. The spawner here
// records each git command's environment and delegates to the real one; the control shows a plain call lacks it.
import { NodeServices } from "@effect/platform-node";
import { assert, layer } from "@effect/vitest";
import { Git } from "@effected/git";
import { GitFixture } from "@effected/git/testing";
import { Effect, FileSystem, Layer, Path } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { inCheckout } from "../../src/submit/edits.js";
import { GitFixtureRewrite } from "../utils/network.js";

const seen: Array<Readonly<Record<string, unknown>>> = [];

/** The live spawner, recording the environment of every git command it starts. */
const recording = Layer.effect(ChildProcessSpawner.ChildProcessSpawner)(
	Effect.gen(function* () {
		const live = yield* ChildProcessSpawner.ChildProcessSpawner;
		return ChildProcessSpawner.make((command) => {
			if (command._tag === "StandardCommand" && command.command === "git") seen.push({ ...command.options.env });
			return live.spawn(command);
		});
	}),
).pipe(Layer.provide(NodeServices.layer));

const TestLayer = Layer.mergeAll(Git.layer, GitFixtureRewrite).pipe(
	Layer.provide(recording),
	Layer.provideMerge(NodeServices.layer),
);

layer(TestLayer)("inCheckout", (it) => {
	it.effect("every git spawn under it carries GIT_NO_LAZY_FETCH=1; a plain call does not", () =>
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const git = yield* Git;
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: "okfit-in-checkout-" });
			const repo = path.join(dir, "repo");
			yield* GitFixture.git(dir, ["init", "-q", repo]);

			seen.length = 0;
			yield* git.workingChanges(repo);
			assert.isAbove(seen.length, 0, "control: the recorder sees git spawns");
			assert.isTrue(
				seen.every((env) => env.GIT_NO_LAZY_FETCH === undefined),
				"control: a plain call sets nothing",
			);

			seen.length = 0;
			yield* git.workingChanges(repo).pipe(inCheckout);
			assert.isAbove(seen.length, 1, "the untrusted mode's discovery reads ran too");
			assert.deepStrictEqual(
				seen.map((env) => env.GIT_NO_LAZY_FETCH),
				seen.map(() => "1"),
			);
		}),
	);
});
