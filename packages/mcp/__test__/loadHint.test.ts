import { chmodSync } from "node:fs";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { copyFixtureProject } from "./utils/fixtureProject.js";
import { makeHarness } from "./utils/harness.js";

// The loader's failures that name a root, by what validate_bundle tells the agent to do about each. Missing-root and
// too-deep are covered with the mounted bundles (bundleParam, hostileNames); an unreadable root has no content-based
// trigger (the walker reports an unreadable subdirectory as a finding, never a failure), so it takes a permission.

const isRoot = process.getuid?.() === 0;

describe("validate_bundle when the bundle root cannot be read", () => {
	it.effect.skipIf(isRoot)("hints at the permissions of what the error names, and names the root", () =>
		Effect.gen(function* () {
			const project = yield* copyFixtureProject("project");
			const bundle = `${project}/bundle`;
			chmodSync(bundle, 0o000);
			// Give the permission back before the temp directory is removed.
			yield* Effect.addFinalizer(() => Effect.sync(() => chmodSync(bundle, 0o755)));
			const harness = yield* makeHarness(project);
			yield* harness.initialize;
			const result = yield* harness.callTool("validate_bundle", {});
			const text = result.content[0]?.text ?? "";
			assert.isTrue(result.isError, text);
			assert.include(text, `Something under the bundle root "${bundle}" could not be read`);
			assert.include(text, "check the permissions of the file the error names");
			assert.notInclude(text, "does not exist");
		}).pipe(Effect.scoped),
	);
});
