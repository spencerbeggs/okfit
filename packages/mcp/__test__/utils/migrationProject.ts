import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { copyFixtureProject } from "./fixtureProject.js";

/** The concept `copyRootOnlyProject` seeds with a link that resolves only from the bundle root. */
export const ROOTED = "metrics/rooted.md";

/**
 * `copyFixtureProject("project")` plus `metrics/rooted.md`, a concept whose one link (`tables/index.md`) resolves only
 * through the v0.2 root fallback. The fixture's root `index.md` declares no `okf_version`, so both fixes apply.
 */
export const copyRootOnlyProject = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* copyFixtureProject("project");
	yield* fs.writeFileString(
		`${root}/bundle/${ROOTED}`,
		"---\ntype: Metric\ntitle: Rooted\ndescription: A metric.\n---\n\n# Rooted\n\nSee [tables](tables/index.md).\n",
	);
	return root;
}).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
