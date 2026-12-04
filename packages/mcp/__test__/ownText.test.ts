import { writeFileSync } from "node:fs";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { copyFixtureProject, copyMountedSetProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";

// The project's own config is the project's: its errors keep every line and their full length. Only text from a
// mounted bundle (another repository's files) is one capped, plain line.

const NOW = "2026-10-01T00:00:00Z";

describe("text from the project's own config", () => {
	it.effect("keeps every schema issue of a config that fails to load, past 500 characters", () =>
		Effect.gen(function* () {
			const root = yield* copyFixtureProject("project");
			const keys = Array.from({ length: 30 }, (_, i) => `Type${String(i).padStart(2, "0")}`);
			const config = `[bundle]\npath = "bundle"\nprofile = "none"\n\n${keys.map((key) => `[types.${key}]\ndescription = 5\n`).join("\n")}`;
			writeFileSync(`${root}/.config/okfit.toml`, config);
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			for (const tool of ["list_concepts", "validate_bundle"]) {
				const result = yield* harness.callTool(tool, { now: NOW });
				const text = result.content[0]?.text ?? "";
				assert.isTrue(result.isError, tool);
				for (const key of keys) assert.include(text, key, `${tool}: ${key}`);
				assert.isAbove(text.length, 600, tool);
			}
		}).pipe(Effect.scoped),
	);
});

describe("text from a mounted bundle's files", () => {
	it.effect("is one capped line, where the same issues of the own config are not", () =>
		Effect.gen(function* () {
			const root = yield* copyMountedSetProject();
			const keys = Array.from({ length: 30 }, (_, i) => `Type${String(i).padStart(2, "0")}`);
			writeFileSync(
				`${root}/mounts/notes/broken/okfit.toml`,
				`[bundle]\npath = "."\n\n${keys.map((key) => `[types.${key}]\ndescription = 5\n`).join("\n")}`,
			);
			const harness = yield* makeHarness(root);
			yield* harness.initialize;
			const result = yield* harness.callTool("list_concepts", { bundle: "broken" });
			const error = (result.structuredContent as { error: { _tag: string; message: string } }).error;
			assert.strictEqual(error._tag, "BundleInvalid");
			// control: the cap is what cuts it, the first issue is there
			assert.include(error.message, "Type00");
			assert.notInclude(error.message, "Type29");
			assert.isAtMost(error.message.length, 600);
		}).pipe(Effect.scoped),
	);
});
