/**
 * @module-tag e2e
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assert, describe, it } from "@effect/vitest";
import { HOOK, ROOT, probe } from "./utils/builtSiblings.js";

/**
 * The hook against the real workspace. These read the built output of `@okfit/core` and `@okfit/profiles`
 * (`packages/<name>/dist/prod/npm/pkg`), so they need those two built; a missing build fails them with the hook's own
 * build-first message, which is the behaviour under test.
 */
describe("lib/test/built-siblings.mjs against the real workspace", () => {
	it("resolves @okfit/core and @okfit/profiles to their built entries, never to source", () => {
		const answers = probe(HOOK, ["@okfit/core", "@okfit/profiles"]);
		for (const name of ["core", "profiles"]) {
			assert.strictEqual(
				answers[`@okfit/${name}`],
				pathToFileURL(join(ROOT, "packages", name, "dist", "prod", "npm", "pkg", "index.js")).href,
			);
		}
	});

	it("resolves @okfit/core/package.json to the built manifest and refuses a subpath it does not export", () => {
		const answers = probe(HOOK, ["@okfit/core/package.json", "@okfit/core/src/index.ts"]);
		assert.strictEqual(
			answers["@okfit/core/package.json"],
			pathToFileURL(join(ROOT, "packages", "core", "dist", "prod", "npm", "pkg", "package.json")).href,
		);
		const refused = answers["@okfit/core/src/index.ts"];
		assert.isObject(refused);
		assert.include((refused as { error: string }).error, '"@okfit/core/src/index.ts"');
	});
});
