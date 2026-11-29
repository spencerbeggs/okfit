import { Git } from "@effected/git";
import type { Option } from "effect";
import { Effect, Option as O } from "effect";
import { selectBundles } from "../../src/config/set.js";
import { runSetGraph } from "../../src/graph/runSet.js";
import { TestPlatform } from "./platform.js";
import { setAt } from "./set.js";

/** A concept file with the fields the default profile needs, and `body` below the heading. */
export const concept = (body = "Body.\n", extra = ""): string =>
	`---\ntype: Note\ntitle: Idea\ndescription: An idea.\nstatus: stable\n${extra}---\n\n# Idea\n\n${body}`;

/** `[bundle]` at its own directory, with no profile, followed by `extra`. */
export const own = (extra = ""): string => `[bundle]\npath = "."\nprofile = "none"\n${extra}`;

/** A consumer repository whose `origin` is `o/n`, so a reference root named for that repository resolves inside it. */
export const gitOrigin = Git.layerTest({ remoteUrl: () => Effect.succeed(O.some("o/n")) });

/** Resolves the set of the project at `dir` and builds its graph for the bundles `names` (all when absent). */
export const graphAt = (dir: string, names: Option.Option<string> = O.none()) =>
	Effect.gen(function* () {
		const set = yield* setAt(dir, gitOrigin);
		const bundles = yield* selectBundles(set, names);
		return { set, ...(yield* runSetGraph({ set, bundles })) };
	}).pipe(Effect.provide(TestPlatform));
