import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { copyMountedSetProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";
import { RLO, TAG_A, UNSAFE } from "./utils/unsafeText.js";

// A mounted bundle is another repository's content: the names of its files and directories reach an agent only with
// the characters an agent must not read (line breaks, controls, bidi controls, TAG characters) removed.

/** A near miss of `endpoints/orders`, so a target error names it. */
const HOSTILE = `endpoints/zebra${RLO}${TAG_A}\nx.md`;

describe("apply_migration_fixes on a mounted bundle whose file names hold hostile characters", () => {
	it.effect("answers a target error with none of them", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const api = `${root}/mounts/notes/api`;
			copyFileSync(`${api}/endpoints/orders.md`, `${api}/${HOSTILE}`);
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			const result = yield* harness.callTool("apply_migration_fixes", {
				bundle: "api",
				target: "0.3",
				dry_run: true,
				files: ["endpoints/zebrax"],
			});
			const text = result.content[0]?.text ?? "";
			// control: the suggestion names the file, so what is missing below is what was removed
			assert.include(text, "did you mean endpoints/zebra");
			assert.notMatch(text, UNSAFE);
		}).pipe(Effect.scoped),
	);
});

describe("a hint that names the root of a mounted bundle", () => {
	it.effect("names the root without the hostile characters of a directory above it", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			// The checkout's directory has a bidi override and a TAG character in its name (the project's config says so).
			const hostile = `notes${RLO}${TAG_A}`;
			renameSync(`${root}/mounts/notes`, `${root}/mounts/${hostile}`);
			const config = `${root}/.config/okfit.toml`;
			writeFileSync(
				config,
				readFileSync(config, "utf8").replace('path = "mounts/notes"', `path = "mounts/${hostile}"`),
			);
			// Too deep to load (256 levels), so the run fails naming the bundle's root.
			mkdirSync(`${root}/mounts/${hostile}/api/${"d/".repeat(260)}`, { recursive: true });
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			const result = yield* harness.callTool("validate_bundle", { bundle: "api" });
			assert.isTrue(result.isError);
			const text = result.content[0]?.text ?? "";
			// control: the run failed on the hostile root, and the hint names the directory
			assert.include(text, "nests directories deeper than the reader follows");
			assert.match(text, /The bundle at "[^"]*\/mounts\/notes\/api" nests/);
			assert.notMatch(text, UNSAFE);
		}).pipe(Effect.scoped),
	);
});
