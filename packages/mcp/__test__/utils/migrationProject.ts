import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem } from "effect";
import { copyFixtureProject, copyMountedSetProject } from "./fixtureProject.js";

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

/** The concept `copyMigratableSetProject` seeds in each mounted bundle (`api` and `infra`). */
export const MOUNTED_ROOTED = { api: "endpoints/rooted.md", infra: "metrics/rooted.md" } as const;

/**
 * `copyMountedSetProject()` plus one migratable concept in `api` (read-write) and one in `infra` (read): each links to
 * `decisions/shared.md`, which resolves only from the bundle root. Built at test time so the shared fixture, and the
 * expectations that count its concepts, stay as they are.
 */
export const copyMigratableSetProject = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem;
	const root = yield* copyMountedSetProject();
	const concept = (type: string) =>
		`---\ntype: ${type}\ntitle: Rooted\ndescription: Links to a decision.\n---\n\n# Rooted\n\nSee [shared](decisions/shared.md).\n`;
	yield* fs.writeFileString(`${root}/mounts/notes/api/${MOUNTED_ROOTED.api}`, concept("Endpoint"));
	yield* fs.writeFileString(`${root}/mounts/knowledge/infra/${MOUNTED_ROOTED.infra}`, concept("Metric"));
	return root;
}).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
